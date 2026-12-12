import { formatMoney } from "./money";

export type AlertSeverity = "critical" | "warning" | "info";
export type AlertCategory = "consent" | "sync" | "worker" | "backup" | "budget";
export type WebhookFormat = "generic" | "ntfy";
export type BackupFrequency = "off" | "daily" | "weekly";

export type OperationalAlert = {
  id: string;
  fingerprint: string;
  severity: AlertSeverity;
  category: AlertCategory;
  title: string;
  detail: string;
  href: string;
};

export type AlertCategoriesConfig = {
  consent: boolean;
  sync: boolean;
  worker: boolean;
  backup: boolean;
  budget: boolean;
};

export type AlertConfigSummary = {
  enabled: boolean;
  format: WebhookFormat;
  hasWebhook: boolean;
  webhookHost: string | null;
  webhookMasked: string | null;
  hasToken: boolean;
  categories: AlertCategoriesConfig;
  budgetThresholdPercent: number;
  lastDispatchedAt: string | null;
  lastError: string | null;
};

export type SentAlertRecord = {
  sentAt: string;
  severity: AlertSeverity;
};

export type SentAlertMap = Record<string, SentAlertRecord>;

export type BackupScheduleStatus = {
  frequency: BackupFrequency;
  enabledAt: string | null;
  retentionCount: number;
  lastBackupAt: string | null;
  lastBackupFile: string | null;
  lastBackupSize: number | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
  lastAutomaticFailureAt: string | null;
};

type BackupHealthInput = Pick<
  BackupScheduleStatus,
  "frequency" | "enabledAt" | "lastBackupAt" | "lastStatus"
>;

export type BankConnectionHealth = {
  id: string;
  bank_name: string;
  status: string;
  valid_until: string;
  last_error: string | null;
};

export type BudgetUsageItem = {
  month: string;
  currency: string;
  categoryId: string;
  categoryName: string;
  budgetAmount: number;
  spentAmount: number;
};

export type AlertEvaluationInput = {
  bankConnections: BankConnectionHealth[];
  lidlError: string | null;
  lidlEnabled: boolean;
  workerAt: string | null;
  backup: BackupHealthInput;
  failedEmailsCount: number;
  budgets: BudgetUsageItem[];
};

export const DEFAULT_BUDGET_THRESHOLD_PERCENT = 85;
export const DEFAULT_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const WORKER_STALE_MS = 10 * 60 * 1000;
const BACKUP_GRACE_MS = 30 * 60 * 1000;
export const CONSENT_WARNING_DAYS = 10;
export const DEFAULT_BACKUP_RETENTION = 7;

export const DEFAULT_ALERT_CATEGORIES: AlertCategoriesConfig = {
  consent: true,
  sync: true,
  worker: true,
  backup: true,
  budget: true,
};

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  info: 1,
  warning: 2,
  critical: 3,
};

const CATEGORY_ORDER: Record<AlertCategory, number> = {
  worker: 0,
  backup: 1,
  consent: 2,
  sync: 3,
  budget: 4,
};

export function workerHealth(workerAt: string | null, now: Date) {
  if (!workerAt) return "missing";
  const timestamp = Date.parse(workerAt);
  return Number.isFinite(timestamp) &&
    now.valueOf() - timestamp <= WORKER_STALE_MS
    ? "ok"
    : "stale";
}

export function backupHealth(schedule: BackupHealthInput, now: Date) {
  if (schedule.frequency === "off") return "off";
  if (schedule.lastStatus === "error") return "failed";
  const afterGrace = new Date(now.valueOf() - BACKUP_GRACE_MS);
  if (
    schedule.lastBackupAt &&
    Number.isFinite(Date.parse(schedule.lastBackupAt))
  ) {
    return isBackupDue(schedule, afterGrace) ? "overdue" : "ok";
  }
  const enabledAt = Date.parse(schedule.enabledAt ?? "");
  return enabledAt > afterGrace.valueOf() ? "ok" : "overdue";
}

export function severityRank(severity: AlertSeverity): number {
  return SEVERITY_RANK[severity];
}

export function evaluateAlerts(
  input: AlertEvaluationInput,
  options?: { budgetThresholdPercent?: number; now?: Date },
): OperationalAlert[] {
  const now = options?.now ?? new Date();
  const nowMs = now.valueOf();
  const threshold = Math.min(
    100,
    Math.max(
      1,
      Math.round(
        options?.budgetThresholdPercent ?? DEFAULT_BUDGET_THRESHOLD_PERCENT,
      ),
    ),
  );
  const alerts: OperationalAlert[] = [];

  // 1. Background worker heartbeat
  const worker = workerHealth(input.workerAt, now);
  if (worker === "missing") {
    alerts.push({
      id: "worker:missing",
      fingerprint: "worker:stale",
      severity: "critical",
      category: "worker",
      title: "Background worker has not reported",
      detail:
        "Start the background worker to enable automatic bank syncs, email parsing, and scheduled backups.",
      href: "/settings",
    });
  } else if (worker === "stale") {
    const workerMs = Date.parse(input.workerAt ?? "");
    const minutes = Number.isFinite(workerMs)
      ? Math.max(1, Math.round((nowMs - workerMs) / 60000))
      : null;
    alerts.push({
      id: "worker:stale",
      fingerprint: "worker:stale",
      severity: "critical",
      category: "worker",
      title: "Background worker heartbeat is stale",
      detail: minutes
        ? `Last worker heartbeat was ${minutes} minutes ago. Automatic imports and scheduled backups may be paused.`
        : "Last worker heartbeat timestamp is invalid. Check the background worker service.",
      href: "/settings",
    });
  }

  const backup = backupHealth(input.backup, now);
  if (backup === "failed" || backup === "overdue") {
    const fingerprint = `backup:${input.backup.lastBackupAt ?? input.backup.enabledAt ?? "first"}`;
    alerts.push({
      id: `${fingerprint}:${backup}`,
      fingerprint,
      severity: backup === "failed" ? "critical" : "warning",
      category: "backup",
      title:
        backup === "failed"
          ? "Scheduled backup failed"
          : "Scheduled backup is overdue",
      detail:
        backup === "failed"
          ? "Review the backup error and run a retry in Settings."
          : "Check the background worker and run an encrypted backup in Settings.",
      href: "/settings?section=backups",
    });
  }

  // 2. Bank consents and sync errors
  for (const conn of input.bankConnections) {
    if (conn.status === "disconnected") continue;
    const validMs = new Date(conn.valid_until).valueOf();
    const days = Math.ceil((validMs - nowMs) / 86400000);
    if (conn.status === "expired" || !Number.isFinite(validMs) || days <= 0) {
      alerts.push({
        id: `consent:${conn.id}:expired`,
        fingerprint: `consent:${conn.id}`,
        severity: "critical",
        category: "consent",
        title: `${conn.bank_name} consent expired`,
        detail: `Reconnect ${conn.bank_name} to resume automatic bank imports.`,
        href: "/connections",
      });
    } else if (days <= CONSENT_WARNING_DAYS) {
      const dayLabel = days === 1 ? "1 day" : `${days} days`;
      alerts.push({
        id: `consent:${conn.id}:expiring`,
        fingerprint: `consent:${conn.id}`,
        severity: "warning",
        category: "consent",
        title: `${conn.bank_name} consent expires in ${dayLabel}`,
        detail: `Renew your ${conn.bank_name} consent soon to avoid interrupted bank imports.`,
        href: "/connections",
      });
    }

    if (conn.last_error && conn.last_error.trim()) {
      alerts.push({
        id: `sync:bank:${conn.id}`,
        fingerprint: `sync:bank:${conn.id}`,
        severity: "warning",
        category: "sync",
        title: `${conn.bank_name} sync failed`,
        detail: conn.last_error.trim(),
        href: "/connections",
      });
    }
  }

  // 3. Lidl Plus error
  if (input.lidlEnabled && input.lidlError && input.lidlError.trim()) {
    alerts.push({
      id: "sync:lidl",
      fingerprint: "sync:lidl",
      severity: "warning",
      category: "sync",
      title: "Lidl Plus receipt sync failed",
      detail: input.lidlError.trim(),
      href: "/settings",
    });
  }

  // 4. Failed inbound emails
  if (input.failedEmailsCount > 0) {
    const count = input.failedEmailsCount;
    alerts.push({
      id: "sync:emails:error",
      fingerprint: "sync:emails:error",
      severity: "warning",
      category: "sync",
      title: `${count} forwarded ${count === 1 ? "email" : "emails"} failed to import`,
      detail:
        "Inspect or retry failed receipt emails in the imports review queue.",
      href: "/review?tab=imports",
    });
  }

  // 5. Monthly category budget alerts
  for (const item of input.budgets) {
    if (item.budgetAmount <= 0 || item.spentAmount <= 0) continue;
    const ratio = item.spentAmount / item.budgetAmount;
    const percent = Math.round(ratio * 100);
    const params = new URLSearchParams({
      month: item.month,
      currency: item.currency,
      category: item.categoryId,
    });
    const href = `/goals?${params}`;
    if (item.spentAmount > item.budgetAmount) {
      alerts.push({
        id: `budget:${item.month}:${item.currency}:${item.categoryId}:over`,
        fingerprint: `budget:${item.month}:${item.currency}:${item.categoryId}`,
        severity: "critical",
        category: "budget",
        title: `${item.categoryName} exceeded budget (${percent}%)`,
        detail: `${formatMoney(item.spentAmount, item.currency)} spent of ${formatMoney(item.budgetAmount, item.currency)} planned for ${item.month}.`,
        href,
      });
    } else if (percent >= threshold) {
      alerts.push({
        id: `budget:${item.month}:${item.currency}:${item.categoryId}:near`,
        fingerprint: `budget:${item.month}:${item.currency}:${item.categoryId}`,
        severity: "warning",
        category: "budget",
        title: `${item.categoryName} at ${percent}% of ${item.month} budget`,
        detail: `${formatMoney(item.spentAmount, item.currency)} spent of ${formatMoney(item.budgetAmount, item.currency)} planned.`,
        href,
      });
    }
  }

  return alerts.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] ||
      a.title.localeCompare(b.title),
  );
}

export function selectAlertsToDispatch(
  alerts: OperationalAlert[],
  sent: SentAlertMap,
  options?: {
    now?: Date;
    cooldownMs?: number;
    enabledCategories?: AlertCategoriesConfig;
  },
): { toSend: OperationalAlert[]; nextSent: SentAlertMap } {
  const now = options?.now ?? new Date();
  const nowMs = now.valueOf();
  const cooldownMs = options?.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
  const enabled = options?.enabledCategories ?? DEFAULT_ALERT_CATEGORIES;

  const eligible = alerts.filter((alert) => enabled[alert.category] !== false);
  const activeFingerprints = new Set(eligible.map((a) => a.fingerprint));
  const toSend: OperationalAlert[] = [];
  const nextSent: SentAlertMap = {};

  // Keep recent history for active alerts or entries within 7 days.
  const retentionMs = 7 * 24 * 60 * 60 * 1000;
  for (const [fp, record] of Object.entries(sent)) {
    const sentMs = new Date(record.sentAt).valueOf();
    if (
      activeFingerprints.has(fp) ||
      (Number.isFinite(sentMs) && nowMs - sentMs < retentionMs)
    ) {
      nextSent[fp] = record;
    }
  }

  for (const alert of eligible) {
    const prev = sent[alert.fingerprint];
    const prevMs = prev ? new Date(prev.sentAt).valueOf() : Number.NaN;
    const escalated =
      prev !== undefined &&
      severityRank(alert.severity) > severityRank(prev.severity);
    const expiredCooldown =
      !prev || !Number.isFinite(prevMs) || nowMs - prevMs >= cooldownMs;

    if (!prev || escalated || expiredCooldown) {
      toSend.push(alert);
      nextSent[alert.fingerprint] = {
        sentAt: now.toISOString(),
        severity: alert.severity,
      };
    }
  }

  return { toSend, nextSent };
}

function isBlockedIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = octets;
  // Allow explicit loopback 127.0.0.1 for local dev; block all other 127/8.
  if (a === 127) return host !== "127.0.0.1";
  // 0.0.0.0/8 (this network)
  if (a === 0) return true;
  // 10.0.0.0/8 (private)
  if (a === 10) return true;
  // 100.64.0.0/10 (carrier-grade NAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (private)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && octets[2] === 0) return true;
  // 192.168.0.0/16 (private)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  if (!rawHost.includes(":")) return false;
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return false;
  // Block unspecified, IPv4-mapped (::ffff:...), link-local (fe80::/10), ULA (fc00::/7), multicast (ff00::/8)
  if (
    host === "::" ||
    host === "0:0:0:0:0:0:0:0" ||
    host.startsWith("::ffff:") ||
    host.startsWith("0:0:0:0:0:ffff:") ||
    /^fe[89ab][0-9a-f]:/i.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^ff[0-9a-f]{2}:/i.test(host)
  ) {
    return true;
  }
  return false;
}

function isDevLocalhost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

export function validateWebhookUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error("Enter a valid webhook URL.");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid webhook URL.");
  }
  if (!["https:", "http:"].includes(url.protocol)) {
    throw new Error("Webhook URL must use HTTPS.");
  }
  if (url.username || url.password) {
    throw new Error(
      "Do not include credentials in the webhook URL. Use the Bearer token field instead.",
    );
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    throw new Error("Enter a valid webhook URL.");
  }
  if (url.protocol === "http:" && !isDevLocalhost(hostname)) {
    throw new Error(
      "Webhook URL must use HTTPS (HTTP is only permitted for localhost).",
    );
  }
  if (
    hostname === "metadata" ||
    hostname === "metadata.google.internal" ||
    hostname === "metadata.goog" ||
    hostname === "instance-data" ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".local")
  ) {
    throw new Error("Webhook URL cannot target internal or metadata hosts.");
  }
  if (isBlockedIpv4(hostname) || isBlockedIpv6(hostname)) {
    throw new Error(
      "Webhook URL cannot target private, link-local, or metadata IP addresses.",
    );
  }
  return url;
}

export function maskWebhookUrl(rawUrl: string): {
  host: string;
  masked: string;
} {
  const url = new URL(rawUrl);
  const hasPath = url.pathname && url.pathname !== "/";
  const masked = `${url.protocol}//${url.host}${hasPath ? "/••••" : ""}`;
  return { host: url.host, masked };
}

function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[^\x20-\x7e]+/g, " ")
    .trim()
    .slice(0, 200);
}

export function formatWebhookRequest(
  format: WebhookFormat,
  alerts: OperationalAlert[],
  appUrl: string,
  token?: string | null,
): { headers: Record<string, string>; body: string } {
  const sorted = [...alerts].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  );
  const top = sorted[0];
  const baseUrl = appUrl.replace(/\/$/, "");
  const targetUrl = top ? `${baseUrl}${top.href}` : baseUrl;
  const severity: AlertSeverity = top?.severity ?? "info";
  const title =
    sorted.length > 1
      ? `${top.title} (+${sorted.length - 1} more)`
      : (top?.title ?? "Expenses notification");
  const detail =
    sorted.length > 1
      ? sorted
          .map((a) => `• [${a.severity.toUpperCase()}] ${a.title}: ${a.detail}`)
          .join("\n")
      : (top?.detail ?? "");

  const authHeader: Record<string, string> =
    token && token.trim() ? { Authorization: `Bearer ${token.trim()}` } : {};

  if (format === "ntfy") {
    const headerTitle = `Expenses: ${title}`;
    const safeTitle = sanitizeHeaderValue(headerTitle);
    const priority =
      severity === "critical"
        ? "high"
        : severity === "warning"
          ? "default"
          : "low";
    return {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: safeTitle === headerTitle ? safeTitle : "Expenses notification",
        Priority: priority,
        Click: targetUrl,
        ...authHeader,
      },
      body:
        safeTitle !== headerTitle && sorted.length === 1 && detail
          ? `${title}\n\n${detail}`
          : detail || title,
    };
  }

  return {
    headers: {
      "Content-Type": "application/json",
      ...authHeader,
    },
    body: JSON.stringify({
      app: "expenses",
      severity,
      title,
      detail,
      url: targetUrl,
      alerts: sorted,
    }),
  };
}

export const AUTOMATED_BACKUP_PATTERN =
  /^expenses-scheduled-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9-]{36}\.enc$/;

export function selectBackupsToPrune(
  filenames: string[],
  retentionCount: number,
): string[] {
  const keep = Math.max(1, Math.floor(retentionCount));
  const automated = filenames
    .filter((name) => AUTOMATED_BACKUP_PATTERN.test(name))
    .sort((a, b) => b.localeCompare(a));
  return automated.slice(keep);
}

export function isBackupDue(
  schedule: Pick<BackupScheduleStatus, "frequency" | "lastBackupAt"> &
    Partial<Pick<BackupScheduleStatus, "lastAutomaticFailureAt">>,
  now: Date = new Date(),
): boolean {
  if (schedule.frequency === "off") return false;
  const failedAt = Date.parse(schedule.lastAutomaticFailureAt ?? "");
  if (now.valueOf() - failedAt < 60 * 60 * 1000) return false;
  if (!schedule.lastBackupAt) return true;
  const lastMs = new Date(schedule.lastBackupAt).valueOf();
  if (!Number.isFinite(lastMs)) return true;
  const intervalMs =
    schedule.frequency === "weekly"
      ? 7 * 24 * 60 * 60 * 1000
      : 24 * 60 * 60 * 1000;
  return now.valueOf() - lastMs >= intervalMs;
}
