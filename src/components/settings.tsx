"use client";
import { ISODateInput } from "./iso-date-input";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Landmark,
  ArrowUpRight,
  RefreshCw,
  Link2,
  ShieldCheck,
  CheckCheck,
  Trash2,
  Plus,
  Eye,
  EyeOff,
  Copy,
  Mail,
  Activity,
  Bell,
  HardDrive,
  Send,
} from "lucide-react";
import type {
  AlertConfigSummary,
  BackupFrequency,
  BackupScheduleStatus,
  OperationalAlert,
  WebhookFormat,
} from "../lib/alerts";
import {
  api,
  useData,
  Loading,
  ErrorMessage,
  Empty,
  Badge,
  SectionTitle,
  dateTime,
  shortDate,
  initials,
  type AppContext,
  type Category,
  type Account,
} from "./ui";
import { formatMoney, parseMoney } from "../lib/money";
import type { EmailMessage } from "../lib/email-message";
import { MerchantGroups } from "./merchants";
import { AmazonImport } from "./amazon-import";

type Bank = { name: string; country: string; maximum_consent_validity: number };
type Connection = {
  id: string;
  bank_name: string;
  country: string;
  status: string;
  valid_until: string;
  last_sync_at: string | null;
  last_error: string | null;
};
function AccountNickname({
  account,
  context: ctx,
}: {
  account: Account;
  context: AppContext;
}) {
  const [nickname, setNickname] = useState(account.nickname || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setNickname(account.nickname || ""), [account.nickname]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`accounts/${account.id}`, { nickname });
      ctx.refresh();
      ctx.notify(
        nickname.trim()
          ? "Account nickname saved."
          : "Account nickname removed.",
      );
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="account-nickname" onSubmit={save}>
      <label>
        Nickname
        <input
          value={nickname}
          onChange={(event) => setNickname(event.target.value)}
          placeholder={account.name}
          maxLength={100}
          disabled={busy}
        />
      </label>
      <small className="muted">Leave blank to use the original name.</small>
      <ErrorMessage message={error} />
      <button
        className="button secondary"
        disabled={busy || nickname.trim() === (account.nickname || "")}
      >
        {busy ? "Saving…" : "Save nickname"}
      </button>
    </form>
  );
}

function AccountSync({
  account,
  context: ctx,
}: {
  account: Account;
  context: AppContext;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`accounts/${account.id}/ignore`, { ignored: !account.ignored });
      ctx.refresh();
      ctx.notify(
        account.ignored
          ? "Account included. Refresh the bank to import its transactions."
          : "Account ignored. Transactions are hidden and future imports will skip it.",
      );
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="account-sync">
      {account.ignored && <Badge variant="warning">Ignored</Badge>}
      <small className="muted">
        {account.ignored
          ? "Transactions are hidden from lists and reports, and imports are stopped. Include the account to show its history again."
          : "Ignore this account to hide its transactions from lists and reports and stop new imports. Its history is kept."}
      </small>
      <ErrorMessage message={error} />
      <button
        className="button secondary"
        type="button"
        disabled={busy}
        onClick={toggle}
      >
        {busy
          ? "Saving…"
          : account.ignored
            ? "Include account"
            : "Ignore account"}
      </button>
    </div>
  );
}

export function ConnectionsView({ context: ctx }: { context: AppContext }) {
  const search = useSearchParams();
  const [country, setCountry] = useState("EE"),
    [filter, setFilter] = useState(""),
    [busy, setBusy] = useState(""),
    [actionError, setActionError] = useState<string | null>(null);
  const banks = useData<Bank[]>(`banks?country=${country}`, ctx.revision),
    connections = useData<Connection[]>("connections", ctx.revision, 10000);
  const preferred = /lhv|seb|revolut/i;
  const options =
    banks.data
      ?.filter(
        (bank) =>
          !filter || bank.name.toLowerCase().includes(filter.toLowerCase()),
      )
      .sort(
        (a, b) =>
          Number(preferred.test(b.name)) - Number(preferred.test(a.name)) ||
          a.name.localeCompare(b.name),
      ) || [];
  const connect = async (bank: Bank) => {
    setBusy(bank.name);
    setActionError(null);
    try {
      const response = await api<{ url: string }>("connections/start", {
        bank: bank.name,
        country: bank.country,
      });
      window.location.assign(response.url);
    } catch (e) {
      setActionError((e as Error).message);
      setBusy("");
    }
  };
  const action = async (connection: Connection, disconnect = false) => {
    if (
      disconnect &&
      !confirm(
        `Stop synchronizing ${connection.bank_name}? Your imported data will remain available.`,
      )
    )
      return;
    setBusy(connection.id);
    setActionError(null);
    try {
      await api(
        disconnect
          ? `connections/${connection.id}`
          : `connections/${connection.id}/sync`,
        disconnect ? undefined : {},
        disconnect ? "DELETE" : "POST",
      );
      ctx.refresh();
      ctx.notify(disconnect ? "Bank disconnected." : "Synchronization queued.");
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  return (
    <div className="view-stack">
      <ErrorMessage
        message={
          actionError || search.get("error") || banks.error || connections.error
        }
      />
      {(connections.data?.length || 0) > 0 && (
        <section className="panel">
          <SectionTitle title="Connected banks" />
          <div className="connection-grid">
            {connections.data!.map((connection) => {
              const days = Math.ceil(
                (new Date(connection.valid_until).valueOf() - Date.now()) /
                  86400000,
              );
              return (
                <article key={connection.id} className="connection-card">
                  <div className="connection-top">
                    <span className="bank-symbol">
                      {initials(connection.bank_name)}
                    </span>
                    <div>
                      <h3>{connection.bank_name}</h3>
                      <span>{connection.country}</span>
                    </div>
                    <Badge
                      variant={
                        connection.status === "active" ? "success" : "warning"
                      }
                    >
                      {connection.status}
                    </Badge>
                  </div>
                  <div className="connection-facts">
                    <div>
                      <span>Last complete import</span>
                      <strong>
                        {dateTime(connection.last_sync_at, ctx.state.timeZone)}
                      </strong>
                    </div>
                    <div>
                      <span>Consent expires</span>
                      <strong>{shortDate(connection.valid_until)}</strong>
                    </div>
                  </div>
                  {days <= 10 && connection.status !== "disconnected" && (
                    <div className="notice warning">
                      {days <= 0
                        ? "Consent has expired. Reconnect to resume imports."
                        : `Renew your consent within ${days} days to keep imports running.`}
                    </div>
                  )}
                  {connection.last_error && (
                    <ErrorMessage message={connection.last_error} />
                  )}
                  <div className="button-row">
                    {connection.status === "active" ? (
                      <button
                        className="button secondary"
                        disabled={Boolean(busy)}
                        onClick={() => action(connection)}
                      >
                        <RefreshCw size={15} />
                        Refresh
                      </button>
                    ) : null}
                    <button
                      className="button primary"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        connect({
                          name: connection.bank_name,
                          country: connection.country,
                          maximum_consent_validity: 0,
                        })
                      }
                    >
                      <Link2 size={15} />
                      Reconnect
                    </button>
                    {connection.status !== "disconnected" && (
                      <button
                        className="icon-button"
                        aria-label={`Disconnect ${connection.bank_name}`}
                        disabled={Boolean(busy)}
                        onClick={() => action(connection, true)}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
      {ctx.state.accounts.length > 0 && (
        <section className="panel">
          <SectionTitle title="Accounts" />
          <div className="account-grid">
            {ctx.state.accounts.map((account) => (
              <div className="account-card" key={account.id}>
                <span className="account-bank">
                  {account.bank_name ||
                    (account.source === "cash" ? "Cash" : "Bank account")}
                </span>
                <h3>{account.nickname || account.name}</h3>
                {account.nickname && <p>Original name: {account.name}</p>}
                <p>
                  {account.iban
                    ? `•••• ${account.iban.slice(-4)}`
                    : account.source === "cash"
                      ? "Cash account"
                      : "Linked bank account"}{" "}
                  · {account.currency || "Multiple currencies"}
                </p>
                {account.source === "bank" && (
                  <div className="connection-facts">
                    <div>
                      {!account.ignored &&
                        account.connection_status === "active" &&
                        !account.linked && (
                          <Badge variant="warning">Missing from consent</Badge>
                        )}
                      {!account.ignored &&
                        account.connection_status === "disconnected" && (
                          <Badge variant="warning">Disconnected</Badge>
                        )}
                      <span>Last successful import</span>
                      <strong>
                        {dateTime(account.last_sync_at, ctx.state.timeZone)}
                      </strong>
                    </div>
                    <div>
                      <span>Last balance refresh</span>
                      <strong>
                        {dateTime(
                          account.balance_refreshed_at,
                          ctx.state.timeZone,
                        )}
                      </strong>
                    </div>
                  </div>
                )}
                {!account.ignored &&
                  account.linked &&
                  account.connection_status === "active" && (
                    <ErrorMessage message={account.balance_error ?? null} />
                  )}
                {account.balance?.balances
                  ?.filter(
                    (b) =>
                      b?.balance_amount &&
                      ["CLBD", "CLAV", "ITBD", "ITAV"].includes(
                        b.balance_type,
                      ) &&
                      typeof b.balance_amount.amount === "string" &&
                      /^[-+]?\d+(?:\.\d+)?$/.test(b.balance_amount.amount) &&
                      /^[A-Z]{3}$/.test(b.balance_amount.currency),
                  )
                  .slice(0, 2)
                  .map((balance, i) => (
                    <strong key={i}>
                      {formatMoney(
                        parseMoney(
                          balance.balance_amount.amount,
                          balance.balance_amount.currency,
                        ),
                        balance.balance_amount.currency,
                      )}
                      <small>{balance.balance_type}</small>
                    </strong>
                  ))}
                {account.source === "bank" && (
                  <small>
                    History:{" "}
                    {account.history_from
                      ? shortDate(account.history_from)
                      : "Not imported yet"}
                    {account.history_to
                      ? ` – ${shortDate(account.history_to)}`
                      : ""}
                  </small>
                )}
                <AccountNickname account={account} context={ctx} />
                {account.source === "bank" && (
                  <AccountSync account={account} context={ctx} />
                )}
              </div>
            ))}
          </div>
        </section>
      )}
      <section className="panel">
        <SectionTitle
          title="Add a bank"
          action={
            <select
              aria-label="Bank country"
              value={country}
              onChange={(e) => setCountry(e.target.value)}
            >
              <option value="EE">Estonia</option>
              <option value="LT">Lithuania · Revolut</option>
              <option value="LV">Latvia</option>
              <option value="FI">Finland</option>
              <option value="DE">Germany</option>
              <option value="IE">Ireland</option>
              <option value="FR">France</option>
              <option value="SE">Sweden</option>
              <option value="NL">Netherlands</option>
            </select>
          }
        />
        <div className="padded-form">
          <label>
            Find a bank
            <input
              placeholder="Search available banks…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>
        </div>
        {banks.loading && !banks.data ? (
          <Loading />
        ) : options.length ? (
          <div className="bank-grid">
            {options.map((bank) => (
              <button
                className="bank-option"
                disabled={Boolean(busy)}
                key={`${bank.country}:${bank.name}`}
                onClick={() => connect(bank)}
              >
                <span
                  className={`bank-symbol bank-${bank.name.toLowerCase().includes("seb") ? "seb" : bank.name.toLowerCase().includes("revolut") ? "revolut" : "other"}`}
                >
                  {initials(bank.name)}
                </span>
                <span>
                  <strong>{bank.name}</strong>
                  <small>{bank.country}</small>
                </span>
                <ArrowUpRight size={18} />
              </button>
            ))}
          </div>
        ) : (
          <Empty
            title="No banks found"
            text="Try another country or search. For Revolut, also check Lithuania."
          />
        )}
      </section>
    </div>
  );
}
type Rule = {
  id: string;
  field: string;
  pattern: string;
  category_id: string;
  category_name: string;
  priority: number;
  enabled: boolean;
};
type SimilarRule = {
  merchant: string;
  pattern: string;
  kind: "expense" | "refund";
  currency: string;
  category_name: string;
};
export function RulesView({ context: ctx }: { context: AppContext }) {
  const rules = useData<Rule[]>("rules", ctx.revision),
    similarRules = useData<SimilarRule[]>("rules/similar", ctx.revision),
    [field, setField] = useState("merchant"),
    [pattern, setPattern] = useState(""),
    [category, setCategory] = useState("groceries"),
    [priority, setPriority] = useState(100),
    [applyExisting, setApplyExisting] = useState(false),
    [preview, setPreview] = useState<{
      count: number;
      examples: string[];
    } | null>(null),
    [error, setError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const perform = async (fn: () => Promise<unknown>, message?: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (message) ctx.notify(message);
      ctx.refresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (
      await perform(
        () =>
          api("rules", {
            field,
            pattern,
            category_id: category,
            priority,
            applyExisting,
          }),
        "Rule created.",
      )
    ) {
      setPattern("");
      setPreview(null);
    }
  };
  return (
    <div className="view-stack">
      <ErrorMessage message={error || rules.error} />
      <div className="notice subtle">
        <ShieldCheck size={18} />
        <span>
          Manual corrections take priority. Rules and remembered categories for
          similar transactions apply next, with the most recent one winning,
          followed by receipt details and merchant suggestions.
        </span>
      </div>
      <div className="detail-grid">
        <section className="panel">
          <SectionTitle
            title="Saved rules"
            description="Lower priority numbers run first."
            action={
              <button
                className="button secondary"
                disabled={busy}
                onClick={() =>
                  perform(
                    () => api("rules/apply", {}),
                    "Rules applied. Manual corrections were preserved.",
                  )
                }
              >
                <RefreshCw size={15} />
                Apply to history
              </button>
            }
          />
          {rules.data?.length ? (
            <div className="rule-list">
              {rules.data.map((rule) => (
                <div className="rule-row" key={rule.id}>
                  <div>
                    <strong>
                      {rule.field} contains “{rule.pattern}”
                    </strong>
                    <small>
                      {rule.category_name} · Priority {rule.priority}
                    </small>
                  </div>
                  <Badge variant={rule.enabled ? "success" : "neutral"}>
                    {rule.enabled ? "Enabled" : "Paused"}
                  </Badge>
                  <button
                    className="button secondary small-button"
                    disabled={busy}
                    onClick={() =>
                      perform(
                        () =>
                          api(`rules/${rule.id}`, {
                            enabled: !rule.enabled,
                            priority: rule.priority,
                          }),
                        "Rule updated.",
                      )
                    }
                  >
                    {rule.enabled ? "Pause" : "Enable"}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`Delete rule ${rule.pattern}`}
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          "Delete this rule and reclassify automatic entries?",
                        )
                      )
                        void perform(
                          () => api(`rules/${rule.id}`, undefined, "DELETE"),
                          "Rule deleted.",
                        );
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
            </div>
          ) : rules.loading ? (
            <Loading />
          ) : (
            <Empty
              title="No rules yet"
              text="Create a rule for a merchant, payment description, or receipt product. Corrections can also remember product categories."
            />
          )}
        </section>
        <section className="panel">
          <SectionTitle
            title="Create a rule"
            description="Match plain text, without complex expressions."
          />
          <form className="padded-form" onSubmit={save}>
            <label>
              Match against
              <select
                value={field}
                onChange={(e) => {
                  setField(e.target.value);
                  setPreview(null);
                }}
              >
                <option value="merchant">Merchant name</option>
                <option value="description">Payment description</option>
                <option value="product">Receipt product name</option>
              </select>
            </label>
            <label>
              Contains
              <input
                required
                value={pattern}
                onChange={(e) => {
                  setPattern(e.target.value);
                  setPreview(null);
                }}
                placeholder="For example, Netflix"
                maxLength={200}
              />
            </label>
            <label>
              Assign category
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                {ctx.state.categories
                  .filter(
                    (c) =>
                      field !== "product" ||
                      !["investments", "pension"].includes(c.id),
                  )
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
              <span className="form-help">
                Investment transfers and pension contributions classify outgoing
                payments separately from spending.
              </span>
            </label>
            <label>
              Priority
              <input
                type="number"
                min={0}
                max={10000}
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
              />
            </label>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={applyExisting}
                onChange={(e) => setApplyExisting(e.target.checked)}
              />
              Also apply to existing automatic entries
            </label>
            <button
              type="button"
              className="button secondary wide"
              disabled={!pattern || busy}
              onClick={() =>
                perform(async () => {
                  setPreview(await api("rules/preview", { field, pattern }));
                })
              }
            >
              Preview matches
            </button>
            {preview && (
              <div className="notice">
                <div>
                  <strong>{preview.count} existing matches</strong>
                  {preview.examples.map((example, i) => (
                    <p key={i}>{example}</p>
                  ))}
                </div>
              </div>
            )}
            <button className="button primary wide" disabled={busy}>
              <Plus size={16} />
              Create rule
            </button>
          </form>
        </section>
      </div>
      <section className="panel">
        <SectionTitle
          title="Remembered similar transactions"
          description="Saved when you apply a payment's category to similar transactions. Delete one to let rules and receipts decide again."
        />
        <ErrorMessage message={similarRules.error} />
        {similarRules.data?.length ? (
          <div className="rule-list">
            {similarRules.data.map((rule) => (
              <div
                className="rule-row"
                key={`${rule.merchant}|${rule.pattern}|${rule.kind}|${rule.currency}`}
              >
                <div>
                  <strong>
                    {rule.merchant}
                    {rule.pattern
                      ? ` · description contains “${rule.pattern}”`
                      : ""}
                  </strong>
                  <small>
                    {rule.category_name} ·{" "}
                    {rule.kind === "refund" ? "Refunds" : "Expenses"} in{" "}
                    {rule.currency}
                  </small>
                </div>
                <button
                  className="icon-button"
                  aria-label={`Delete remembered category for ${rule.merchant}${rule.pattern ? ` ${rule.pattern}` : ""}`}
                  disabled={busy}
                  onClick={() => {
                    if (
                      confirm(
                        "Forget this category and reclassify automatic entries?",
                      )
                    )
                      void perform(
                        () =>
                          api(
                            "rules/similar",
                            {
                              merchant: rule.merchant,
                              pattern: rule.pattern,
                              kind: rule.kind,
                              currency: rule.currency,
                            },
                            "DELETE",
                          ),
                        "Remembered category deleted.",
                      );
                  }}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </div>
        ) : similarRules.loading ? (
          <Loading />
        ) : (
          <Empty
            title="Nothing remembered yet"
            text="Choose “Apply category to similar transactions” when categorizing a payment to remember its category."
          />
        )}
      </section>
    </div>
  );
}
type Settings = {
  importStartDate: string;
  receiptReviewRequired: boolean;
  appUrl: string;
  bankingRedirect: string;
  port: number;
  host: string;
  bankingConfigured: boolean;
  workerAt: string | null;
  inboundUrl: string;
  lidl: {
    user: string;
    enabled: boolean;
    hasPassword: boolean;
    lastSyncAt: string | null;
    error: string | null;
  } | null;
};
export function SettingsView({ context: ctx }: { context: AppContext }) {
  const [selectedEmail, setSelectedEmail] = useState<string | null>(null);
  const message = useData<EmailMessage>(
    selectedEmail ? `emails/${selectedEmail}` : null,
    ctx.revision,
  );
  const settings = useData<Settings>("settings", ctx.revision, 30000),
    emails = useData<
      Array<{
        id: string;
        subject: string;
        sender: string;
        status: string;
        error: string | null;
        received_at: string;
        resolved_at: string | null;
        retry_requested: boolean;
      }>
    >("emails", ctx.revision, 10000),
    imports = useData<
      Array<{
        id: string;
        type: string;
        status: string;
        count: number;
        error: string | null;
        started_at: string;
      }>
    >("imports", ctx.revision, 15000);
  const [token, setToken] = useState(""),
    [error, setError] = useState<string | null>(null),
    [check, setCheck] = useState<{
      active: boolean;
      environment: string;
    } | null>(null);
  const reveal = async () => {
    try {
      if (token) setToken("");
      else
        setToken(
          (await api<{ token: string }>("settings/inbound-token", {})).token,
        );
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!settings.data)
    return (
      <>
        <ErrorMessage message={settings.error} />
        {settings.loading && <Loading />}
      </>
    );
  const s = settings.data;
  return (
    <div className="view-stack">
      <ErrorMessage message={error || settings.error} />
      <MerchantGroups context={ctx} />
      <section className="panel">
        <SectionTitle
          title="Review queue"
          description="Choose whether missing receipts flag transactions for review."
        />
        <div className="padded-form">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={s.receiptReviewRequired}
              onChange={async (event) => {
                setError(null);
                try {
                  await api("settings/review", {
                    receiptReviewRequired: event.target.checked,
                  });
                  ctx.refresh();
                  ctx.notify(
                    event.target.checked
                      ? "Missing receipts will be flagged in Review."
                      : "Review now focuses on uncategorized spending and unverified income.",
                  );
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            />
            Require receipts for expenses in Review
          </label>
          <p className="form-help">
            Turn this off if you only want Review to highlight uncategorized
            expenses and unrecognized incoming payments.
          </p>
        </div>
      </section>
      <section className="panel">
        <SectionTitle
          title="Import period"
          description="Keep transactions and receipts from this date onward."
        />
        <ImportWindowForm
          key={s.importStartDate}
          startDate={s.importStartDate}
          context={ctx}
        />
      </section>
      <div className="settings-grid">
        <AlertsSettingsPanel context={ctx} />
        <BackupSchedulePanel context={ctx} />
      </div>
      <div className="settings-grid">
        <section className="panel">
          <SectionTitle
            title="Workspace"
            description="Local services and your public address"
          />
          <div className="settings-facts">
            <div>
              <span>Web application</span>
              <code>
                {s.host}:{s.port}
              </code>
            </div>
            <div>
              <span>Public address</span>
              <a href={s.appUrl}>{s.appUrl}</a>
            </div>
            <div>
              <span>Bank callback</span>
              <code>{s.bankingRedirect}</code>
            </div>
            <div>
              <span>Timezone</span>
              <strong>{ctx.state.timeZone}</strong>
            </div>
            <div>
              <span>Last worker heartbeat</span>
              <strong>{dateTime(s.workerAt, ctx.state.timeZone)}</strong>
            </div>
            <div>
              <span>Banking credentials</span>
              <Badge variant={s.bankingConfigured ? "success" : "warning"}>
                {check
                  ? check.active
                    ? `${check.environment} · Active`
                    : "Inactive application"
                  : s.bankingConfigured
                    ? "Configured"
                    : "Missing"}
              </Badge>
            </div>
          </div>
          <div className="padded-form">
            <button
              className="button secondary"
              onClick={async () => {
                try {
                  setCheck(await api("settings/banking-check", {}));
                  ctx.notify("Enable Banking credentials checked.");
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              <ShieldCheck size={16} />
              Verify banking access
            </button>
          </div>
        </section>
        <section className="panel">
          <SectionTitle
            title="Receipt email bridge"
            description="Forward receipts with Cloudflare Email Routing."
          />
          <div className="padded-form">
            <p className="muted">
              Forward emails to a dedicated address such as{" "}
              <strong>receipts@receipts.example.com</strong>. The included Email
              Worker delivers the original email here and buffers it for up to
              seven days while your machine is offline.
            </p>
            <label>
              Inbound API endpoint
              <code className="copy-field">{s.inboundUrl}</code>
            </label>
            <div className="button-row">
              <button className="button secondary" onClick={reveal}>
                {token ? <EyeOff size={16} /> : <Eye size={16} />}
                {token ? "Hide bridge token" : "Reveal bridge token"}
              </button>
              {token && (
                <button
                  className="button secondary"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(token);
                      ctx.notify("Bridge token copied.");
                    } catch {
                      setError(
                        "Clipboard access was unavailable. Select and copy the token.",
                      );
                    }
                  }}
                >
                  <Copy size={15} />
                  Copy
                </button>
              )}
            </div>
            {token && <code className="secret-field">{token}</code>}
            <p className="muted small">
              Use this token as the Worker’s <code>INBOUND_EMAIL_TOKEN</code>{" "}
              secret. The deployable bridge and setup instructions are in{" "}
              <code>integrations/cloudflare</code>. No bank keys are sent to
              Cloudflare.
            </p>
            <a
              className="text-link"
              href="https://developers.cloudflare.com/email-service/platform/pricing/"
              target="_blank"
              rel="noopener noreferrer"
            >
              Cloudflare free plan details
              <ArrowUpRight size={15} />
            </a>
          </div>
        </section>
      </div>
      <section className="panel">
        <SectionTitle
          title="Lidl Plus receipts"
          description="Import digital purchase receipts from your Lidl Estonia account daily."
        />
        <LidlForm context={ctx} connection={s.lidl} />
      </section>
      <AmazonImport context={ctx} />
      <section className="panel">
        <SectionTitle
          title="Received email"
          description="Open forwarding confirmations here to read the code or follow Gmail’s confirmation link."
        />
        <ErrorMessage message={emails.error} />
        <div className="padded-form">
          <p className="muted small">
            Add your receipt address in Gmail’s forwarding settings, then open
            the confirmation email below. Copy its code into Gmail or open the
            confirmation link, then return to Gmail to enable forwarding or
            create a filter for receipts.
          </p>
        </div>
        {selectedEmail && (
          <div className="email-message source-details" aria-live="polite">
            <div className="button-row">
              <strong>{message.data?.subject || "Loading email…"}</strong>
              <button
                className="text-link"
                onClick={() => setSelectedEmail(null)}
              >
                Close message
              </button>
            </div>
            <ErrorMessage message={message.error} />
            {message.loading && !message.data && <Loading />}
            {message.data && (
              <>
                <p className="muted small">{message.data.sender}</p>
                {message.data.verification && (
                  <div className="notice">
                    <div>
                      <strong>Forwarding verification</strong>
                      <p>
                        Confirm only if you requested this forwarding setup.
                      </p>
                      <div className="button-row">
                        {message.data.verification.code && (
                          <>
                            <code>{message.data.verification.code}</code>
                            <button
                              className="button secondary small-button"
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(
                                    message.data!.verification!.code!,
                                  );
                                  ctx.notify("Confirmation code copied.");
                                } catch {
                                  setError(
                                    "Could not copy the code. Select and copy it manually.",
                                  );
                                }
                              }}
                            >
                              <Copy size={14} />
                              Copy code
                            </button>
                          </>
                        )}
                        {message.data.verification.url && (
                          <a
                            className="button secondary small-button"
                            href={message.data.verification.url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open Gmail confirmation
                            <ArrowUpRight size={14} />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                <pre>
                  {message.data.text ||
                    "This email has no readable message body. Download the original to inspect its attachments."}
                </pre>
              </>
            )}
          </div>
        )}
        {emails.loading && !emails.data ? (
          <Loading />
        ) : !emails.data?.length ? (
          <div className="padded-form">
            <p>No emails received yet.</p>
            <p className="muted">
              Messages appear here as soon as they reach the app, even if no
              receipt is recognized. If you have sent a message, check your
              Cloudflare routing rule and Worker delivery logs.
            </p>
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Subject / sender</th>
                  <th>Received</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {emails.data!.map((email) => (
                  <tr key={email.id}>
                    <td>
                      <strong>{email.subject || "Receipt email"}</strong>
                      <small>{email.sender || "Processing…"}</small>
                      {email.error && (
                        <small className="danger-text">{email.error}</small>
                      )}
                    </td>
                    <td>{dateTime(email.received_at, ctx.state.timeZone)}</td>
                    <td>
                      <Badge
                        variant={
                          email.status === "complete" || email.resolved_at
                            ? "success"
                            : "warning"
                        }
                      >
                        {email.resolved_at ? "resolved" : email.status}
                      </Badge>
                    </td>
                    <td>
                      <div className="button-row">
                        <button
                          className="text-link"
                          onClick={() => setSelectedEmail(email.id)}
                        >
                          Open message
                        </button>
                        <a
                          className="text-link"
                          href={`/api/emails/${email.id}/file`}
                        >
                          Original
                        </a>
                        {!email.resolved_at &&
                          !["complete", "verification"].includes(
                            email.status,
                          ) && (
                            <button
                              className="text-link"
                              disabled={email.retry_requested}
                              onClick={async () => {
                                try {
                                  await api(`emails/${email.id}/retry`, {});
                                  ctx.notify("Email queued for retry.");
                                  ctx.refresh();
                                } catch (e) {
                                  setError((e as Error).message);
                                }
                              }}
                            >
                              {email.retry_requested ? "Retry queued" : "Retry"}
                            </button>
                          )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <div className="settings-grid">
        <section className="panel">
          <SectionTitle title="Categories" />
          <div className="category-edit-list">
            {ctx.state.categories.map((category) => (
              <CategoryEditor
                key={category.id}
                category={category}
                context={ctx}
              />
            ))}
            <CategoryEditor context={ctx} />
          </div>
        </section>
        <section className="panel">
          <SectionTitle
            title="Account password"
            description="Changing it signs out your other sessions."
          />
          <PasswordForm context={ctx} />
          <div className="export-options">
            <h3>Export data</h3>
            <p>
              Download expenses, category allocations, or individual receipt
              products.
            </p>
            <div className="button-row">
              {[
                ["expenses", "Expenses"],
                ["allocations", "Categories"],
                ["items", "Products"],
              ].map(([type, label]) => (
                <a
                  className="button secondary"
                  key={type}
                  href={`/api/export?type=${type}`}
                >
                  {label} CSV
                </a>
              ))}
            </div>
            <p className="small muted">
              Encrypted backups: <code>npm run backup</code>. Restore
              instructions are in the project README.
            </p>
          </div>
        </section>
      </div>
      <section className="panel">
        <SectionTitle
          title="Import activity"
          description="Progress and errors from the background worker"
        />
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Started</th>
                <th>Source</th>
                <th>Status</th>
                <th>Imported</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {imports.data?.map((run) => (
                <tr key={run.id}>
                  <td>{dateTime(run.started_at, ctx.state.timeZone)}</td>
                  <td className="capitalize">{run.type}</td>
                  <td>
                    <Badge
                      variant={
                        run.status === "complete"
                          ? "success"
                          : run.status === "error"
                            ? "warning"
                            : "neutral"
                      }
                    >
                      {run.status}
                    </Badge>
                  </td>
                  <td>{run.count}</td>
                  <td className="muted small">{run.error || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {imports.data?.length === 0 && (
          <Empty
            title="No imports yet"
            text="Bank and receipt activity will appear here."
          />
        )}
      </section>
    </div>
  );
}
function LidlForm({
  context: ctx,
  connection,
}: {
  context: AppContext;
  connection: Settings["lidl"];
}) {
  const [user, setUser] = useState(connection?.user || "");
  const [password, setPassword] = useState("");
  const [enabled, setEnabled] = useState(connection?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      ctx.refresh();
      ctx.notify(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="padded-form"
      onSubmit={(e) => {
        e.preventDefault();
        void act(
          async () => {
            await api("settings/lidl", { user, password, enabled });
            setPassword("");
          },
          enabled
            ? "Lidl connection saved and import queued."
            : "Lidl automatic imports paused.",
        );
      }}
    >
      <ErrorMessage message={error || connection?.error || null} />
      <div className="form-grid">
        <label>
          Lidl email
          <input
            type="email"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            autoComplete="off"
            required
            maxLength={254}
          />
        </label>
        <label>
          Lidl password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            required={!connection?.hasPassword || user !== connection.user}
            placeholder={
              connection?.hasPassword
                ? "Leave blank to keep saved password"
                : "Account password"
            }
          />
        </label>
      </div>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        Import receipts daily
      </label>
      <div className="button-row">
        <button className="button primary" disabled={busy}>
          {busy ? "Saving…" : "Save Lidl connection"}
        </button>
        {connection && (
          <>
            <button
              type="button"
              className="button secondary"
              disabled={busy || !connection.enabled}
              onClick={() =>
                void act(
                  () => api("settings/lidl/sync", {}),
                  "Lidl import queued.",
                )
              }
            >
              <RefreshCw size={15} />
              Import now
            </button>
            <button
              type="button"
              className="text-link"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api("settings/lidl", undefined, "DELETE");
                  setPassword("");
                }, "Lidl disconnected. Imported receipts are retained.")
              }
            >
              Disconnect
            </button>
          </>
        )}
        <span className="muted small">
          Last import: {dateTime(connection?.lastSyncAt, ctx.state.timeZone)}
        </span>
      </div>
      <p className="muted small">
        Credentials and the saved sign-in session are encrypted. Imported
        receipts use the same review and payment matching as uploads. Lidl may
        require verification when signing in again.
      </p>
    </form>
  );
}
function CategoryEditor({
  category,
  context: ctx,
}: {
  category?: Category;
  context: AppContext;
}) {
  const [name, setName] = useState(category?.name || ""),
    [color, setColor] = useState(category?.color || "#447a5d"),
    [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (category) {
      setName(category.name);
      setColor(category.color);
    }
  }, [category?.name, category?.color]);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await api("categories", { id: category?.id, name, color });
          if (!category) setName("");
          ctx.refresh();
          ctx.notify("Category saved.");
          setError(null);
        } catch (e) {
          setError((e as Error).message);
        }
      }}
    >
      <input
        type="color"
        aria-label={`${category?.name || "New category"} color`}
        value={color}
        onChange={(e) => setColor(e.target.value)}
      />
      <input
        aria-label={`${category?.name || "New category"} name`}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Add a category…"
        required
        maxLength={80}
      />
      <button
        className="icon-button"
        aria-label={category ? `Save ${category.name}` : "Add category"}
      >
        {category ? <CheckCheck size={17} /> : <Plus size={17} />}
      </button>
      {error && <small className="danger-text">{error}</small>}
    </form>
  );
}
function PasswordForm({ context: ctx }: { context: AppContext }) {
  const [current, setCurrent] = useState(""),
    [password, setPassword] = useState(""),
    [confirm, setConfirm] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  return (
    <form
      className="padded-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setError(null);
        if (password !== confirm) {
          setError("The passwords do not match.");
          return;
        }
        setBusy(true);
        try {
          await api("settings/password", {
            currentPassword: current,
            password,
          });
          setCurrent("");
          setPassword("");
          setConfirm("");
          ctx.notify("Password changed.");
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <ErrorMessage message={error} />
      <label>
        Current password
        <input
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
      </label>
      <label>
        New password
        <input
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={12}
          maxLength={256}
          required
        />
      </label>
      <label>
        Confirm new password
        <input
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          minLength={12}
          required
        />
      </label>
      <button className="button primary" disabled={busy}>
        {busy ? "Updating…" : "Change password"}
      </button>
    </form>
  );
}

function ImportWindowForm({
  startDate,
  context: ctx,
}: {
  startDate: string;
  context: AppContext;
}) {
  const [date, setDate] = useState(startDate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="padded-form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const result = await api<{
            removedTransactions: number;
            removedReceipts: number;
          }>("settings/import-window", { startDate: date });
          ctx.refresh();
          ctx.notify(
            `Import start date saved. Removed ${result.removedTransactions} transactions and ${result.removedReceipts} receipts.`,
          );
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <ErrorMessage message={error} />
      <label>
        Import start date
        <ISODateInput
          value={date}
          onChange={(event) => setDate(event.target.value)}
          required
          disabled={busy}
        />
      </label>
      <p className="form-help">
        Saving removes records before this date and skips them during future
        imports. Undated records stay until their date is known. Moving the date
        earlier allows older records to be imported again.
      </p>
      <button className="button primary" disabled={busy}>
        {busy ? "Saving…" : "Save start date"}
      </button>
    </form>
  );
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function AlertsSettingsPanel({ context: ctx }: { context: AppContext }) {
  const alertsData = useData<{
    alerts: OperationalAlert[];
    config: AlertConfigSummary;
  }>("alerts", ctx.revision);
  const cfg = alertsData.data?.config;

  const [enabled, setEnabled] = useState(false);
  const [format, setFormat] = useState<WebhookFormat>("generic");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [token, setToken] = useState("");
  const [consent, setConsent] = useState(true);
  const [sync, setSync] = useState(true);
  const [worker, setWorker] = useState(true);
  const [backup, setBackup] = useState(true);
  const [budget, setBudget] = useState(true);
  const [budgetThresholdPercent, setBudgetThresholdPercent] = useState(85);
  const [initialized, setInitialized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!cfg || initialized) return;
    setEnabled(cfg.enabled);
    setFormat(cfg.format);
    setConsent(cfg.categories.consent);
    setSync(cfg.categories.sync);
    setWorker(cfg.categories.worker);
    setBackup(cfg.categories.backup);
    setBudget(cfg.categories.budget);
    setBudgetThresholdPercent(cfg.budgetThresholdPercent);
    setInitialized(true);
  }, [cfg, initialized]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api<AlertConfigSummary>("settings/alerts", {
        enabled,
        format,
        webhookUrl: webhookUrl.trim() || undefined,
        token: token.trim() || undefined,
        categories: { consent, sync, worker, backup, budget },
        budgetThresholdPercent,
      });
      setWebhookUrl("");
      setToken("");
      ctx.refresh();
      ctx.notify("Alert notification settings saved.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setTesting(true);
    setError(null);
    try {
      await api("settings/alerts/test", {});
      ctx.refresh();
      ctx.notify("Test alert delivered.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  const clearToken = async () => {
    setBusy(true);
    setError(null);
    try {
      await api("settings/alerts", {
        enabled,
        format,
        clearToken: true,
        categories: { consent, sync, worker, backup, budget },
        budgetThresholdPercent,
      });
      setToken("");
      ctx.refresh();
      ctx.notify("Saved bearer token removed.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <SectionTitle
        title="Proactive alerts & notifications"
        description="Send deduplicated operational and budget alerts to a webhook or ntfy topic."
      />
      {alertsData.loading && !cfg ? (
        <Loading />
      ) : (
        <form className="padded-form" onSubmit={save}>
          <ErrorMessage
            message={error || alertsData.error || cfg?.lastError || null}
          />
          <label className="checkbox">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              disabled={busy}
            />
            Enable outbound webhook notifications
          </label>
          <div className="form-grid">
            <label>
              Webhook format
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as WebhookFormat)}
                disabled={busy}
              >
                <option value="generic">Generic JSON POST</option>
                <option value="ntfy">ntfy topic</option>
              </select>
            </label>
            <label>
              Budget warning threshold (%)
              <input
                type="number"
                min={50}
                max={100}
                value={budgetThresholdPercent}
                onChange={(e) =>
                  setBudgetThresholdPercent(Number(e.target.value))
                }
                disabled={busy}
              />
            </label>
          </div>
          <label>
            Webhook URL
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder={
                cfg?.webhookMasked
                  ? `${cfg.webhookMasked} (leave blank to keep)`
                  : format === "ntfy"
                    ? "https://ntfy.sh/your-topic"
                    : "https://hooks.example.com/expenses"
              }
              autoComplete="off"
              maxLength={2048}
              disabled={busy}
            />
            <span className="form-help">
              HTTPS required (HTTP allowed only for localhost). Stored encrypted
              at rest.
            </span>
          </label>
          <label>
            Bearer token (optional)
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={
                cfg?.hasToken
                  ? "Leave blank to keep saved token"
                  : "Optional Authorization: Bearer token"
              }
              autoComplete="new-password"
              maxLength={1000}
              disabled={busy}
            />
          </label>
          <fieldset className="alert-category-fieldset">
            <legend>Alert categories</legend>
            <div className="alert-category-grid">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                  disabled={busy}
                />
                Bank consent expiry
              </label>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={sync}
                  onChange={(e) => setSync(e.target.checked)}
                  disabled={busy}
                />
                Sync &amp; email errors
              </label>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={worker}
                  onChange={(e) => setWorker(e.target.checked)}
                  disabled={busy}
                />
                Worker heartbeat
              </label>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={backup}
                  onChange={(e) => setBackup(e.target.checked)}
                  disabled={busy}
                />
                Scheduled backup health
              </label>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={budget}
                  onChange={(e) => setBudget(e.target.checked)}
                  disabled={busy}
                />
                Monthly budget thresholds
              </label>
            </div>
          </fieldset>
          <div className="button-row">
            <button className="button primary" disabled={busy || testing}>
              <Bell size={15} />
              {busy ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || testing || !cfg?.hasWebhook}
              onClick={sendTest}
            >
              <Send size={15} />
              {testing ? "Sending…" : "Send test alert"}
            </button>
            {cfg?.hasToken && (
              <button
                type="button"
                className="text-link"
                disabled={busy || testing}
                onClick={clearToken}
              >
                Clear token
              </button>
            )}
          </div>
          <p className="muted small">
            Last notification sent:{" "}
            {cfg?.lastDispatchedAt
              ? dateTime(cfg.lastDispatchedAt, ctx.state.timeZone)
              : "Never"}
          </p>
        </form>
      )}
    </section>
  );
}

function BackupSchedulePanel({ context: ctx }: { context: AppContext }) {
  const showBackups = useSearchParams().get("section") === "backups";
  const panelRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!showBackups) return;
    panelRef.current?.focus({ preventScroll: true });
    panelRef.current?.scrollIntoView({ block: "start" });
  }, [showBackups]);

  const backup = useData<BackupScheduleStatus>(
    "settings/backup",
    ctx.revision,
    15000,
  );
  const data = backup.data;

  const [frequency, setFrequency] = useState<BackupFrequency>("off");
  const [retentionCount, setRetentionCount] = useState(7);
  const [initialized, setInitialized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!data || initialized) return;
    setFrequency(data.frequency);
    setRetentionCount(data.retentionCount);
    setInitialized(true);
  }, [data, initialized]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api<BackupScheduleStatus>("settings/backup", {
        frequency,
        retentionCount,
      });
      ctx.refresh();
      ctx.notify("Backup schedule saved.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runNow = async () => {
    setRunning(true);
    setError(null);
    try {
      const result = await api<BackupScheduleStatus>("settings/backup/run", {});
      ctx.refresh();
      ctx.notify(
        result.lastBackupFile
          ? `Encrypted backup saved (${formatBytes(result.lastBackupSize)}).`
          : "Encrypted backup completed.",
      );
    } catch (e) {
      setError((e as Error).message);
      ctx.refresh();
    } finally {
      setRunning(false);
    }
  };

  return (
    <section
      className="panel"
      ref={panelRef}
      tabIndex={-1}
      aria-label="Scheduled backups"
    >
      <SectionTitle
        title="Scheduled backups"
        description="Run encrypted backups automatically and keep the latest scheduled archives."
      />
      {backup.loading && !data ? (
        <Loading />
      ) : (
        <>
          <div className="settings-facts">
            <div>
              <span>Last backup</span>
              <strong>
                {data?.lastBackupAt
                  ? dateTime(data.lastBackupAt, ctx.state.timeZone)
                  : "Never"}
              </strong>
            </div>
            <div>
              <span>Status</span>
              <Badge
                variant={
                  data?.lastStatus === "ok"
                    ? "success"
                    : data?.lastStatus === "error"
                      ? "warning"
                      : "neutral"
                }
              >
                {data?.lastStatus === "ok"
                  ? "Healthy"
                  : data?.lastStatus === "error"
                    ? "Failed"
                    : "Not run yet"}
              </Badge>
            </div>
            <div>
              <span>Latest archive</span>
              <code>{data?.lastBackupFile || "—"}</code>
            </div>
            <div>
              <span>Archive size</span>
              <strong>{formatBytes(data?.lastBackupSize ?? null)}</strong>
            </div>
          </div>
          <form className="padded-form" onSubmit={save}>
            <ErrorMessage
              message={error || backup.error || data?.lastError || null}
            />
            <div className="form-grid">
              <label>
                Schedule frequency
                <select
                  value={frequency}
                  onChange={(e) =>
                    setFrequency(e.target.value as BackupFrequency)
                  }
                  disabled={busy || running}
                >
                  <option value="off">Off (manual only)</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                </select>
              </label>
              <label>
                Keep latest scheduled backups
                <input
                  type="number"
                  min={1}
                  max={90}
                  value={retentionCount}
                  onChange={(e) => setRetentionCount(Number(e.target.value))}
                  disabled={busy || running}
                />
              </label>
            </div>
            <div className="button-row">
              <button className="button primary" disabled={busy || running}>
                {busy ? "Saving…" : "Save schedule"}
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy || running}
                onClick={runNow}
              >
                <HardDrive size={15} />
                {running ? "Running backup…" : "Run backup now"}
              </button>
            </div>
            <p className="muted small">
              Run backup now saves an archive outside scheduled retention and
              resets the interval until the next automatic backup.
            </p>
          </form>
        </>
      )}
    </section>
  );
}
