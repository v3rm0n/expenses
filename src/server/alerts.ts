import { monthInTimeZone } from "../lib/dates";
import { randomUUID } from "node:crypto";
import {
  backupHealth,
  DEFAULT_ALERT_CATEGORIES,
  DEFAULT_BUDGET_THRESHOLD_PERCENT,
  evaluateAlerts,
  formatWebhookRequest,
  maskWebhookUrl,
  selectAlertsToDispatch,
  validateWebhookUrl,
  workerHealth,
  type AlertCategoriesConfig,
  type AlertConfigSummary,
  type BankConnectionHealth,
  type BackupScheduleStatus,
  type BudgetUsageItem,
  type OperationalAlert,
  type SentAlertMap,
  type WebhookFormat,
} from "../lib/alerts";
import { getBackupSchedule } from "./backup";
import { config } from "./config";
import { decrypt, encrypt } from "./crypto";
import { query, pool, transaction, type DB } from "./db";
import { AppError } from "./errors";
import { lidlStatus } from "./lidl";
import { dateWindow } from "./reporting";
import { loadSpendingPlan } from "./spending-plan";

const ALERTS_CONFIG_KEY = "alerts:config";
const ALERTS_SENT_KEY = "alerts:sent";
const ALERT_DISPATCH_LOCK_ID = 4317003;

type AlertSecrets = {
  webhookUrl: string;
  token: string;
};

type StoredAlertConfig = {
  enabled: boolean;
  format: WebhookFormat;
  categories: AlertCategoriesConfig;
  budgetThresholdPercent: number;
  cipher: string | null;
  deliveryId: string | null;
  webhookHost: string | null;
  webhookMasked: string | null;
  hasToken: boolean;
  lastDispatchedAt: string | null;
  lastError: string | null;
};

function defaultStoredConfig(): StoredAlertConfig {
  return {
    enabled: false,
    format: "generic",
    categories: { ...DEFAULT_ALERT_CATEGORIES },
    budgetThresholdPercent: DEFAULT_BUDGET_THRESHOLD_PERCENT,
    cipher: null,
    deliveryId: null,
    webhookHost: null,
    webhookMasked: null,
    hasToken: false,
    lastDispatchedAt: null,
    lastError: null,
  };
}

function normalizeStoredConfig(raw: unknown): StoredAlertConfig {
  const base = defaultStoredConfig();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Partial<StoredAlertConfig>;
  return {
    enabled: Boolean(obj.enabled),
    format: obj.format === "ntfy" ? "ntfy" : "generic",
    categories: {
      consent: obj.categories?.consent ?? true,
      sync: obj.categories?.sync ?? true,
      worker: obj.categories?.worker ?? true,
      backup: obj.categories?.backup ?? true,
      budget: obj.categories?.budget ?? true,
    },
    budgetThresholdPercent:
      typeof obj.budgetThresholdPercent === "number" &&
      Number.isFinite(obj.budgetThresholdPercent)
        ? Math.min(100, Math.max(50, Math.round(obj.budgetThresholdPercent)))
        : DEFAULT_BUDGET_THRESHOLD_PERCENT,
    cipher: typeof obj.cipher === "string" && obj.cipher ? obj.cipher : null,
    deliveryId: typeof obj.deliveryId === "string" ? obj.deliveryId : null,
    webhookHost: typeof obj.webhookHost === "string" ? obj.webhookHost : null,
    webhookMasked:
      typeof obj.webhookMasked === "string" ? obj.webhookMasked : null,
    hasToken: Boolean(obj.hasToken),
    lastDispatchedAt:
      typeof obj.lastDispatchedAt === "string" ? obj.lastDispatchedAt : null,
    lastError: typeof obj.lastError === "string" ? obj.lastError : null,
  };
}

function toSummary(stored: StoredAlertConfig): AlertConfigSummary {
  return {
    enabled: stored.enabled,
    format: stored.format,
    hasWebhook: Boolean(stored.cipher && stored.webhookHost),
    webhookHost: stored.webhookHost,
    webhookMasked: stored.webhookMasked,
    hasToken: stored.hasToken,
    categories: stored.categories,
    budgetThresholdPercent: stored.budgetThresholdPercent,
    lastDispatchedAt: stored.lastDispatchedAt,
    lastError: stored.lastError,
  };
}

async function loadStoredAlertConfig(
  db: DB = pool,
  forUpdate = false,
): Promise<StoredAlertConfig> {
  const [row] = await query<{ value: unknown }>(
    `SELECT value FROM settings WHERE key=$1${forUpdate ? " FOR UPDATE" : ""}`,
    [ALERTS_CONFIG_KEY],
    db,
  );
  return normalizeStoredConfig(row?.value);
}

async function saveStoredAlertConfig(value: StoredAlertConfig, db: DB = pool) {
  await query(
    "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
    [ALERTS_CONFIG_KEY, JSON.stringify(value)],
    db,
  );
}

function decryptSecrets(stored: StoredAlertConfig): AlertSecrets {
  if (!stored.cipher) return { webhookUrl: "", token: "" };
  try {
    const parsed = decrypt<Partial<AlertSecrets>>(stored.cipher);
    return {
      webhookUrl:
        typeof parsed.webhookUrl === "string" ? parsed.webhookUrl : "",
      token: typeof parsed.token === "string" ? parsed.token : "",
    };
  } catch {
    return { webhookUrl: "", token: "" };
  }
}

export async function getAlertConfigSummary(
  db: DB = pool,
): Promise<AlertConfigSummary> {
  return toSummary(await loadStoredAlertConfig(db));
}

export async function saveAlertConfig(input: {
  enabled: boolean;
  format: WebhookFormat;
  webhookUrl?: string;
  token?: string;
  clearToken?: boolean;
  clearWebhook?: boolean;
  categories: Omit<AlertCategoriesConfig, "backup"> & { backup?: boolean };
  budgetThresholdPercent: number;
}): Promise<AlertConfigSummary> {
  return transaction(async (db) => {
    await query(
      "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING",
      [ALERTS_CONFIG_KEY, JSON.stringify(defaultStoredConfig())],
      db,
    );
    const existing = await loadStoredAlertConfig(db, true);
    const prevSecrets = decryptSecrets(existing);

    let webhookUrl = prevSecrets.webhookUrl;
    if (input.clearWebhook) {
      webhookUrl = "";
    } else if (input.webhookUrl && input.webhookUrl.trim()) {
      try {
        webhookUrl = validateWebhookUrl(input.webhookUrl).toString();
      } catch (error) {
        throw new AppError(
          error instanceof Error ? error.message : "Enter a valid webhook URL.",
        );
      }
    }

    let token = prevSecrets.token;
    if (input.clearToken || input.clearWebhook) {
      token = "";
    } else if (input.token && input.token.trim()) {
      token = input.token.trim();
    }

    const enabled = input.clearWebhook ? false : input.enabled;
    if (enabled && !webhookUrl) {
      throw new AppError("Enter a webhook URL before enabling notifications.");
    }

    const masked = webhookUrl ? maskWebhookUrl(webhookUrl) : null;
    const secretsChanged =
      webhookUrl !== prevSecrets.webhookUrl ||
      token !== prevSecrets.token ||
      (input.clearWebhook && Boolean(existing.cipher));
    const destinationChanged =
      secretsChanged || input.format !== existing.format;
    const next: StoredAlertConfig = {
      enabled,
      format: input.format,
      categories: {
        consent: Boolean(input.categories.consent),
        sync: Boolean(input.categories.sync),
        worker: Boolean(input.categories.worker),
        backup: input.categories.backup ?? existing.categories.backup,
        budget: Boolean(input.categories.budget),
      },
      budgetThresholdPercent: Math.min(
        100,
        Math.max(50, Math.round(input.budgetThresholdPercent)),
      ),
      cipher: secretsChanged
        ? webhookUrl || token
          ? encrypt({ webhookUrl, token })
          : null
        : existing.cipher,
      deliveryId:
        destinationChanged || enabled !== existing.enabled
          ? randomUUID()
          : existing.deliveryId,
      webhookHost: masked?.host ?? null,
      webhookMasked: masked?.masked ?? null,
      hasToken: Boolean(token),
      lastDispatchedAt: destinationChanged ? null : existing.lastDispatchedAt,
      lastError: null,
    };

    await saveStoredAlertConfig(next, db);
    if (destinationChanged) {
      await query("DELETE FROM settings WHERE key=$1", [ALERTS_SENT_KEY], db);
    }
    return toSummary(next);
  });
}

async function currentMonthBudgetUsage(): Promise<BudgetUsageItem[]> {
  const month = monthInTimeZone(config.timeZone);
  const { from, to } = dateWindow(month);

  const planKeys = await query<{ key: string }>(
    "SELECT key FROM settings WHERE key LIKE 'spending-plan:%'",
  );
  const currencies = [
    ...new Set(
      planKeys
        .map((row) => row.key.split(":")[1])
        .filter((code): code is string =>
          Boolean(code && /^[A-Z]{3}$/.test(code)),
        ),
    ),
  ];
  if (!currencies.length) return [];

  const categoryRows = await query<{ id: string; name: string }>(
    "SELECT id,name FROM categories",
  );
  const categoryNames = new Map(categoryRows.map((c) => [c.id, c.name]));

  const items: BudgetUsageItem[] = [];
  for (const currency of currencies) {
    const { plan } = await loadSpendingPlan(month, currency);
    const activeBudgets = plan.budgets.filter((b) => b.amount > 0);
    if (!activeBudgets.length) continue;

    const spentRows = await query<{ category_id: string; amount: number }>(
      `SELECT a.category_id, sum(a.amount)::bigint AS amount
       FROM ledger_allocations a
       JOIN ledger_transactions t ON t.id=a.transaction_id
       WHERE t.status='BOOK' AND t.kind IN ('expense','refund')
         AND t.currency=$1 AND t.booked_at >= $2 AND t.booked_at < $3
       GROUP BY a.category_id`,
      [currency, from, to],
    );
    const spentMap = new Map(spentRows.map((r) => [r.category_id, r.amount]));

    for (const budget of activeBudgets) {
      items.push({
        month,
        currency,
        categoryId: budget.categoryId,
        categoryName: categoryNames.get(budget.categoryId) || budget.categoryId,
        budgetAmount: budget.amount,
        spentAmount: spentMap.get(budget.categoryId) ?? 0,
      });
    }
  }
  return items;
}

async function loadOperationsStatus(): Promise<{
  workerAt: string | null;
  backup: BackupScheduleStatus;
}> {
  const [heartbeatRows, backup] = await Promise.all([
    query<{ updated_at: string }>(
      "SELECT updated_at::text AS updated_at FROM settings WHERE key='worker_heartbeat'",
    ),
    getBackupSchedule(),
  ]);
  return { workerAt: heartbeatRows[0]?.updated_at ?? null, backup };
}

export async function getOperationsHealth() {
  const status = await loadOperationsStatus();
  const now = new Date();
  const worker = workerHealth(status.workerAt, now);
  const backup = backupHealth(status.backup, now);
  return {
    ok: worker === "ok" && (backup === "ok" || backup === "off"),
    worker,
    backup,
  };
}

export async function getActiveAlerts(
  budgetThresholdPercent?: number,
): Promise<OperationalAlert[]> {
  const [
    threshold,
    bankConnections,
    operations,
    failedEmailRows,
    lidl,
    budgets,
  ] = await Promise.all([
    budgetThresholdPercent ??
      loadStoredAlertConfig().then((stored) => stored.budgetThresholdPercent),
    query<BankConnectionHealth>(
      "SELECT id, bank_name, status, valid_until::text AS valid_until, last_error FROM bank_connections WHERE status <> 'disconnected' ORDER BY bank_name",
    ),
    loadOperationsStatus(),
    query<{ count: number }>(
      "SELECT count(*)::int AS count FROM inbound_emails WHERE status='error' AND resolved_at IS NULL",
    ),
    lidlStatus(),
    currentMonthBudgetUsage(),
  ]);

  return evaluateAlerts(
    {
      bankConnections,
      lidlEnabled: Boolean(lidl?.enabled),
      lidlError: lidl?.error ?? null,
      ...operations,
      failedEmailsCount: failedEmailRows[0]?.count ?? 0,
      budgets,
    },
    { budgetThresholdPercent: threshold },
  );
}

async function deliverWebhook(
  webhookUrl: string,
  format: WebhookFormat,
  alerts: OperationalAlert[],
  token?: string | null,
): Promise<void> {
  let validated: URL;
  try {
    validated = validateWebhookUrl(webhookUrl);
  } catch (error) {
    throw new AppError(
      error instanceof Error ? error.message : "Invalid webhook URL.",
    );
  }

  const { headers, body } = formatWebhookRequest(
    format,
    alerts,
    config.appUrl,
    token,
  );

  let response: Response;
  try {
    response = await fetch(validated.toString(), {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "Could not reach the webhook endpoint. Check the URL and network connectivity.",
      502,
    );
  }

  if (!response.ok) {
    throw new AppError(
      `Webhook endpoint returned HTTP ${response.status}.`,
      502,
    );
  }
}

async function updateDeliveryMetadata(
  stored: StoredAlertConfig,
  metadata: Partial<Pick<StoredAlertConfig, "lastDispatchedAt" | "lastError">>,
  db: DB,
): Promise<boolean> {
  const [updated] = await query(
    `UPDATE settings SET value=value || $2::jsonb,updated_at=now()
     WHERE key=$1 AND value->>'deliveryId' IS NOT DISTINCT FROM $3
     RETURNING key`,
    [ALERTS_CONFIG_KEY, JSON.stringify(metadata), stored.deliveryId],
    db,
  );
  return Boolean(updated);
}

async function saveSentAlerts(sent: SentAlertMap, db: DB) {
  await query(
    "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
    [ALERTS_SENT_KEY, JSON.stringify(sent)],
    db,
  );
}

export async function dispatchPendingAlerts(): Promise<{ sent: number }> {
  return transaction(async (db) => {
    const [lock] = await query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_xact_lock($1) AS acquired",
      [ALERT_DISPATCH_LOCK_ID],
      db,
    );
    if (!lock.acquired) return { sent: 0 };

    const stored = await loadStoredAlertConfig(db);
    if (!stored.enabled || !stored.cipher) return { sent: 0 };

    const { webhookUrl, token } = decryptSecrets(stored);
    if (!webhookUrl) return { sent: 0 };

    const alerts = await getActiveAlerts(stored.budgetThresholdPercent);
    const [sentRow] = await query<{ value: unknown }>(
      "SELECT value FROM settings WHERE key=$1",
      [ALERTS_SENT_KEY],
      db,
    );
    const sentMap: SentAlertMap =
      sentRow?.value && typeof sentRow.value === "object"
        ? (sentRow.value as SentAlertMap)
        : {};
    const { toSend, nextSent } = selectAlertsToDispatch(alerts, sentMap, {
      enabledCategories: stored.categories,
    });
    if (toSend.length === 0) {
      if (Object.keys(nextSent).length !== Object.keys(sentMap).length) {
        const current = await loadStoredAlertConfig(db, true);
        if (current.deliveryId === stored.deliveryId) {
          await saveSentAlerts(nextSent, db);
        }
      }
      return { sent: 0 };
    }

    try {
      await deliverWebhook(webhookUrl, stored.format, toSend, token);
    } catch (error) {
      const lastError =
        error instanceof AppError ? error.message : "Webhook delivery failed.";
      await updateDeliveryMetadata(stored, { lastError }, db);
      return { sent: 0 };
    }

    const updated = await updateDeliveryMetadata(
      stored,
      { lastDispatchedAt: new Date().toISOString(), lastError: null },
      db,
    );
    if (updated) await saveSentAlerts(nextSent, db);
    return { sent: toSend.length };
  });
}

export async function sendTestAlert(): Promise<{ ok: true }> {
  const stored = await loadStoredAlertConfig();
  const { webhookUrl, token } = decryptSecrets(stored);
  if (!webhookUrl) {
    throw new AppError("Save a webhook URL before sending a test alert.");
  }

  const testAlert: OperationalAlert = {
    id: "test:ping",
    fingerprint: "test:ping",
    severity: "info",
    category: "worker",
    title: "Test alert from Expenses",
    detail: "Proactive alert notifications are configured and working.",
    href: "/settings",
  };

  try {
    await deliverWebhook(webhookUrl, stored.format, [testAlert], token);
    await updateDeliveryMetadata(
      stored,
      { lastDispatchedAt: new Date().toISOString(), lastError: null },
      pool,
    );
    return { ok: true };
  } catch (error) {
    const message =
      error instanceof AppError ? error.message : "Webhook delivery failed.";
    await updateDeliveryMetadata(stored, { lastError: message }, pool);
    throw error instanceof AppError ? error : new AppError(message, 502);
  }
}
