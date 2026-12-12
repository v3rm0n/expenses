"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, LoaderCircle, Inbox } from "lucide-react";
import type { OperationalAlert } from "../lib/alerts";
export function updateQuery(
  values: Record<string, string | null>,
  resetPage = false,
) {
  const url = new URL(window.location.href);
  if (resetPage) url.searchParams.delete("page");
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  window.history.replaceState(null, "", `${url.pathname}${url.search}`);
}
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}
export async function api<T = unknown>(
  path: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers:
      body instanceof FormData || body === undefined
        ? {}
        : { "Content-Type": "application/json" },
    body:
      body === undefined
        ? undefined
        : body instanceof FormData
          ? body
          : JSON.stringify(body),
    cache: "no-store",
  });
  let data: Record<string, unknown> | null = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("auth/"))
      window.dispatchEvent(new Event("expenses:unauthorized"));
    throw new ApiError(
      (typeof data?.error === "string" && data.error) ||
        "Something went wrong. Please retry.",
      response.status,
    );
  }
  if (data === null) throw new Error("Unexpected response from the server.");
  return data as T;
}
export function useData<T>(path: string | null, revision = 0, poll = 0) {
  const [result, setResult] = useState<{
      data: T;
      path: string;
      revision: number;
    }>(),
    [error, setError] = useState<string | null>(null),
    [loading, setLoading] = useState(true);
  const previous = useRef(path);
  useEffect(() => {
    if (!path) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    if (previous.current !== path) {
      setResult(undefined);
      previous.current = path;
    }
    const load = async () => {
      setLoading(true);
      try {
        const value = await api<T>(path);
        if (!cancelled) {
          setResult({ data: value, path, revision });
          setError(null);
        }
      } catch (e) {
        if (!cancelled)
          setError(
            e instanceof Error ? e.message : "Could not load this view.",
          );
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    const timer = poll ? window.setInterval(load, poll) : null;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [path, revision, poll]);
  return {
    data: result?.data,
    current: result?.path === path && result.revision === revision,
    error,
    loading,
  };
}
export function Loading() {
  return (
    <div className="loading">
      <LoaderCircle size={22} className="spin" />
      <span>Loading your expenses…</span>
    </div>
  );
}
export function ErrorMessage({ message }: { message: string | null }) {
  return message ? (
    <div className="notice error" role="alert">
      {message}
    </div>
  ) : null;
}
export function Empty({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Inbox size={25} strokeWidth={1.6} />
      </span>
      <h3>{title}</h3>
      <p>{text}</p>
      {children && <div className="empty-actions">{children}</div>}
    </div>
  );
}
export function Badge({
  children,
  variant = "neutral",
}: {
  children: ReactNode;
  variant?: string;
}) {
  return <span className={`badge ${variant}`}>{children}</span>;
}
export function SectionTitle({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="section-heading">
      <div>
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {action}
    </div>
  );
}
export function TextLink({
  children,
  onClick,
}: {
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button className="text-link" onClick={onClick}>
      {children}
      <ArrowRight size={15} />
    </button>
  );
}
export { shortDate, dateTime } from "../lib/dates";
import { shortDate } from "../lib/dates";
export function initials(name: string) {
  return name
    .split(/[\s/]+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
}
export type Category = { id: string; name: string; color: string };
export type Account = {
  id: string;
  name: string;
  nickname: string | null;
  ignored: boolean;
  source: string;
  bank_name?: string;
  linked?: boolean;
  connection_status?: string | null;
  balance_refreshed_at?: string | null;
  balance_error?: string | null;
  currency: string | null;
  iban: string | null;
  history_from: string | null;
  history_to: string | null;
  last_sync_at: string | null;
  balance?: {
    balances?: Array<{
      balance_amount: { amount: string; currency: string };
      balance_type: string;
    }>;
  };
};
export type Entry = {
  id: string;
  account_id: string;
  account_name: string;
  source: string;
  merchant: string;
  merchant_group?: string;
  description: string;
  amount: number;
  currency: string;
  kind: string;
  status: string;
  booked_at: string | null;
  manual: boolean;
  note: string;
  receipt_count?: number;
  payment_direction_conflict?: boolean;
  bank_revision_conflict?: {
    message: string;
    amount: number;
    currency: string;
  } | null;
  receipt_not_required: boolean;
  receipt_completeness?:
    | "not_applicable"
    | "pending"
    | "exempt"
    | "missing"
    | "partial"
    | "invalid"
    | "complete";
  receipt_review_required?: boolean;
  income_review_group_size?: number;
  identifiable_income_sender?: boolean;
  forecast_excluded: boolean;
  allocations: Array<{
    category_id: string;
    amount: number;
    name: string;
    color?: string;
    source: string;
  }>;
  receipts?: Array<{
    id: string;
    filename: string;
    merchant: string;
    total: number;
    currency: string;
    linked_amount: number;
    status: string;
  }>;
  raw?: unknown;
};
export type Receipt = {
  id: string;
  filename: string;
  retailer: string;
  merchant: string | null;
  purchased_at: string | null;
  currency: string;
  total: number | null;
  receipt_number: string | null;
  status: string;
  issues: string[];
  error: string | null;
  source: string;
  linked_amount: number;
  item_count: number;
  manual: boolean;
  created_at: string;
  updated_at: string;
  content_type: string;
  text: string;
  matched_items?: Array<{ description: string; amount: number }>;
};
export type ReceiptDetail = Receipt & {
  suggested_categories: Category[];
  items: Array<{
    id: string;
    description: string;
    quantity: string | null;
    unit: string | null;
    amount: number;
    category_id: string;
  }>;
  links: Array<{
    transaction_id: string;
    amount: number;
    merchant: string;
    description: string;
    status: string;
    booked_at: string | null;
    account_name: string;
    source: string;
  }>;
  candidates: Array<{
    id: string;
    merchant: string;
    description: string;
    status: string;
    booked_at: string | null;
    amount: number;
    available_amount: number;
    account_name: string;
  }>;
};
export type AppState = {
  owner: string;
  categories: Category[];
  accounts: Account[];
  currencies: string[];
  review: { transactions: number; receipts: number; emails: number };
  alerts: OperationalAlert[];
  appUrl: string;
  timeZone: string;
};
export type AppContext = {
  showPercentages?: boolean;
  state: AppState;
  month: string;
  currency: string;
  revision: number;
  refresh: () => void;
  navigate: (path: string) => void;
  notify: (message: string) => void;
  setMonth: (value: string) => void;
};
export function EntryTable({
  entries,
  navigate,
  returnTo,
  selection,
}: {
  entries: Entry[];
  navigate: (path: string) => void;
  returnTo?: string;
  selection?: {
    ids: string[];
    disabled: boolean;
    toggle: (id: string) => void;
  };
}) {
  return (
    <div className="table-wrap entry-table">
      <table>
        <thead>
          <tr>
            <th>Merchant / description</th>
            <th>Date</th>
            <th>Category</th>
            <th>Account</th>
            <th className="right">Amount</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id}>
              <td>
                <div className="entry-merchant">
                  {selection && ["expense", "refund"].includes(entry.kind) && (
                    <label className="entry-select">
                      <input
                        type="checkbox"
                        aria-label={`Select transaction ${entry.merchant} ${shortDate(entry.booked_at)} ${money(entry.amount, entry.currency)}`}
                        checked={selection.ids.includes(entry.id)}
                        disabled={selection.disabled}
                        onChange={() => selection.toggle(entry.id)}
                      />
                    </label>
                  )}
                  <button
                    className="merchant-link"
                    onClick={() =>
                      navigate(
                        `/transactions/${entry.id}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`,
                      )
                    }
                  >
                    <span>
                      <strong>{entry.merchant_group || entry.merchant}</strong>
                      {entry.merchant_group &&
                        entry.merchant_group !== entry.merchant && (
                          <small>{entry.merchant}</small>
                        )}
                      <small>
                        {entry.description ||
                          (entry.kind === "transfer"
                            ? "Account transfer"
                            : entry.source === "cash"
                              ? "Cash payment"
                              : "Bank transaction")}
                      </small>
                    </span>
                  </button>
                </div>
              </td>
              <td className="entry-date nowrap">
                {shortDate(entry.booked_at)}
                {entry.status === "PDNG" && (
                  <div>
                    <Badge>Pending</Badge>
                  </div>
                )}
              </td>
              <td className="entry-category">
                {entry.allocations.length === 1 ? (
                  <Badge
                    variant={
                      entry.allocations[0].category_id === "uncategorized"
                        ? "warning"
                        : "neutral"
                    }
                  >
                    <i style={{ background: entry.allocations[0].color }} />
                    {entry.allocations[0].name}
                  </Badge>
                ) : entry.allocations.length > 1 ? (
                  <Badge>{entry.allocations.length} categories</Badge>
                ) : (
                  <Badge>
                    {entry.kind
                      .replace("_", " ")
                      .replace(/^./, (char) => char.toUpperCase())}
                  </Badge>
                )}
              </td>
              <td className="entry-account muted small">
                {entry.account_name}
                {entry.receipt_not_required && (
                  <div className="receipt-marker">Receipt not required</div>
                )}
                {Boolean(entry.receipt_count) && (
                  <div className="receipt-marker">Receipt linked</div>
                )}
              </td>
              <td
                className={`entry-amount right amount ${entry.amount > 0 ? "positive" : ""}`}
              >
                {entry.amount > 0 ? "+" : ""}
                {money(entry.amount, entry.currency)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
import { formatMoney as money } from "../lib/money";
