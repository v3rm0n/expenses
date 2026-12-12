"use client";
import { ReceiptCoverage } from "./financial-overview";
import { useDialogFocus } from "../hooks/use-dialog-focus";
import { useReviewShortcuts } from "../hooks/use-review-shortcuts";
import { ReviewShortcuts } from "./review-shortcuts";
import { dateInTimeZone } from "../lib/dates";
import { ISODateInput } from "./iso-date-input";
import { TransactionJournal } from "./accounting";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { randomEntryId } from "../lib/ids";
import { suggestedDescriptionPattern } from "../lib/similar-transactions";
import {
  ArrowLeft,
  Plus,
  Upload,
  ReceiptText,
  ExternalLink,
  Trash2,
  Link2,
  WalletCards,
  RefreshCw,
  X,
  Search,
  ChevronLeft,
  ChevronRight,
  CheckCheck,
  Clock3,
  SlidersHorizontal,
} from "lucide-react";
import {
  api,
  updateQuery,
  useData,
  Loading,
  ErrorMessage,
  Empty,
  Badge,
  SectionTitle,
  EntryTable,
  TextLink,
  shortDate,
  dateTime,
  type AppContext,
  type Entry,
  type Receipt,
  type ReceiptDetail,
} from "./ui";
import { decimalMoney, formatMoney, parseMoney, validDate } from "../lib/money";
import {
  ProductInsightsPanel,
  RETAILER_OPTIONS,
  retailerLabel,
} from "./product-insights";

export function TransactionsView({ context: ctx }: { context: AppContext }) {
  const searchParams = useSearchParams();
  const search = searchParams.get("search") || "",
    merchantGroup = searchParams.get("merchantGroup"),
    category = searchParams.get("category") || "",
    account = searchParams.get("account") || "",
    kind = searchParams.get("kind") || "",
    receipt = searchParams.get("receipt") || "",
    status = searchParams.get("status") || "",
    history = searchParams.get("history") === "true",
    from = searchParams.get("from") || "",
    to = searchParams.get("to") || "",
    page = Math.max(1, Math.floor(Number(searchParams.get("page")) || 1)),
    minimum = searchParams.get("minimum") || "",
    maximum = searchParams.get("maximum") || "";
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [showNew, setShowNew] = useState(searchParams.get("new") === "true");
  useEffect(
    () => setShowNew(searchParams.get("new") === "true"),
    [searchParams],
  );
  const setFilter = (key: string, value: string) =>
    updateQuery({ [key]: value }, true);
  const params = new URLSearchParams({
    currency: ctx.currency,
    page: String(page),
    ...(from || to
      ? { ...(from ? { from } : {}), ...(to ? { to } : {}) }
      : history
        ? {}
        : { month: ctx.month }),
    ...(search ? { search } : {}),
    ...(merchantGroup !== null ? { merchantGroup } : {}),
    ...(category ? { category } : {}),
    ...(account ? { account } : {}),
    ...(kind ? { kind } : {}),
    ...(receipt ? { receipt } : {}),
    ...(status ? { status } : {}),
    ...(minimum ? { minimum } : {}),
    ...(maximum ? { maximum } : {}),
  });
  const { data, error, loading } = useData<{
    rows: Entry[];
    count: number;
    limit: number;
    bookedTotal: number;
    categoryTotal: number | null;
  }>(`transactions?${params}`, ctx.revision, 30000);
  const categoryName = ctx.state.categories.find(
    (row) => row.id === category,
  )?.name;
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const selectionKey = params.toString();
  useEffect(() => {
    setSelected([]);
    setBulkError(null);
  }, [selectionKey]);
  const visibleSelected = selected.filter((id) =>
    data?.rows.some((row) => row.id === id),
  );
  const selectable =
    data?.rows.filter((row) => ["expense", "refund"].includes(row.kind)) || [];
  const bulkReceiptRequirement = async (value: boolean) => {
    setBulkBusy(true);
    setBulkError(null);
    try {
      const result = await api<{ count: number }>(
        "transactions/receipt-requirement",
        {
          ids: visibleSelected,
          receiptNotRequired: value,
        },
      );
      setSelected([]);
      ctx.notify(
        `${result.count} transactions marked receipt ${value ? "not required" : "required"}.`,
      );
      ctx.refresh();
    } catch (error) {
      setBulkError((error as Error).message);
    } finally {
      setBulkBusy(false);
    }
  };
  const activeFilters = [
    {
      key: "category",
      value: category,
      label:
        ctx.state.categories.find((row) => row.id === category)?.name ||
        category,
    },
    {
      key: "account",
      value: account,
      label:
        ctx.state.accounts.find((row) => row.id === account)?.nickname ||
        ctx.state.accounts.find((row) => row.id === account)?.name ||
        account,
    },
    {
      key: "kind",
      value: kind,
      label:
        kind === "spending"
          ? "Expenses and refunds"
          : kind.replaceAll("_", " "),
    },
    {
      key: "merchantGroup",
      value: merchantGroup === null ? "" : "active",
      label: merchantGroup || "Unknown merchant",
    },
    {
      key: "receipt",
      value: receipt,
      label:
        receipt === "missing"
          ? "Receipt outstanding"
          : `Receipt ${receipt.replaceAll("_", " ")}`,
    },
    {
      key: "status",
      value: status,
      label: status === "PDNG" ? "Pending" : "Booked",
    },
    { key: "minimum", value: minimum, label: `Min ${minimum}` },
    { key: "maximum", value: maximum, label: `Max ${maximum}` },
  ].filter((filter) => filter.value);
  const clearFilters = () =>
    updateQuery(
      {
        category: "",
        merchantGroup: "",
        account: "",
        kind: "",
        receipt: "",
        status: "",
        minimum: "",
        maximum: "",
      },
      true,
    );
  const exportParams = new URLSearchParams(params);
  exportParams.delete("page");
  const returnTo = `/transactions?${searchParams.toString()}`;
  return (
    <div className="view-stack">
      <div className="action-row transaction-actions">
        <div className="tabs">
          <button
            className={!history && !from && !to ? "selected" : ""}
            onClick={() => updateQuery({ history: "", from: "", to: "" }, true)}
          >
            Selected month
          </button>
          <button
            className={history && !from && !to ? "selected" : ""}
            onClick={() =>
              updateQuery({ history: "true", from: "", to: "" }, true)
            }
          >
            All history
          </button>
        </div>
        <div className="button-row">
          <a className="button secondary" href={`/api/export?${exportParams}`}>
            Export CSV
          </a>
          <button
            className="button primary"
            onClick={() => updateQuery({ new: "true" })}
          >
            <Plus size={16} />
            Cash entry
          </button>
        </div>
      </div>
      {(from || to) && (
        <p className="muted" role="status">
          Transactions for {from || "the beginning"} – {to || "today"}
        </p>
      )}
      <section className="panel">
        <div className="transaction-search">
          <label className="search-field">
            <Search size={17} />
            <input
              aria-label="Search transactions"
              placeholder="Search merchant, description, or product…"
              value={search}
              onChange={(e) => setFilter("search", e.target.value)}
            />
          </label>
          <button
            className={`button secondary mobile-filter-toggle ${activeFilters.length ? "has-filters" : ""}`}
            aria-expanded={filtersOpen}
            aria-controls="transaction-filters"
            onClick={() => setFiltersOpen((value) => !value)}
          >
            <SlidersHorizontal size={18} /> Filters
            {activeFilters.length > 0 && (
              <span className="filter-count">{activeFilters.length}</span>
            )}
          </button>
        </div>
        <div
          id="transaction-filters"
          className={`transaction-filter-fields ${filtersOpen ? "open" : ""}`}
        >
          <div className="filters">
            <label className="transaction-filter-label">
              <span>Category</span>
              <select
                aria-label="Filter category"
                value={category}
                onChange={(e) => setFilter("category", e.target.value)}
              >
                <option value="">All categories</option>
                {ctx.state.categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="transaction-filter-label">
              <span>Account</span>
              <select
                aria-label="Filter account"
                value={account}
                onChange={(e) => setFilter("account", e.target.value)}
              >
                <option value="">All accounts</option>
                {ctx.state.accounts
                  .filter((a) => !a.ignored)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.nickname || a.name}
                      {a.currency ? ` · ${a.currency}` : ""}
                    </option>
                  ))}
              </select>
            </label>
            <label className="transaction-filter-label">
              <span>Payment type</span>
              <select
                aria-label="Filter payment type"
                value={kind}
                onChange={(e) => setFilter("kind", e.target.value)}
              >
                <option value="">All types</option>
                {[
                  ["spending", "Expenses and refunds"],
                  ["expense", "Expense"],
                  ["income", "Income"],
                  ["refund", "Refund"],
                  ["transfer", "Transfer"],
                  ["cash_movement", "Cash movement"],
                  ["investment", "Investment"],
                  ["pension", "Pension"],
                ].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="filters secondary-filters">
            <label className="transaction-filter-label">
              <span>Receipt status</span>
              <select
                aria-label="Filter receipt status"
                value={receipt}
                onChange={(e) => setFilter("receipt", e.target.value)}
              >
                <option value="">Any receipt status</option>
                <option value="linked">Receipt linked</option>
                <option value="missing">Receipt outstanding</option>
                <option value="not_required">Receipt not required</option>
              </select>
            </label>
            <label className="transaction-filter-label">
              <span>Booking status</span>
              <select
                aria-label="Filter booking status"
                value={status}
                onChange={(e) => setFilter("status", e.target.value)}
              >
                <option value="">Booked & pending</option>
                <option value="BOOK">Booked</option>
                <option value="PDNG">Pending</option>
              </select>
            </label>
            <label className="transaction-filter-label">
              <span>Minimum amount</span>
              <input
                aria-label="Minimum amount"
                placeholder="Min amount"
                inputMode="decimal"
                value={minimum}
                onChange={(e) => setFilter("minimum", e.target.value)}
              />
            </label>
            <label className="transaction-filter-label">
              <span>Maximum amount</span>
              <input
                aria-label="Maximum amount"
                placeholder="Max amount"
                inputMode="decimal"
                value={maximum}
                onChange={(e) => setFilter("maximum", e.target.value)}
              />
            </label>
          </div>
          <div className="mobile-filter-footer">
            <button
              className="text-link"
              disabled={!activeFilters.length}
              onClick={clearFilters}
            >
              Clear filters
            </button>
            <button
              className="button primary"
              onClick={() => setFiltersOpen(false)}
            >
              Show results
            </button>
          </div>
        </div>
        {activeFilters.length > 0 && (
          <div
            className="active-transaction-filters"
            aria-label="Active filters"
          >
            {activeFilters.map((filter) => (
              <button
                key={filter.key}
                aria-label={`Remove ${filter.key} filter`}
                onClick={() => setFilter(filter.key, "")}
              >
                <span>
                  {
                    (
                      {
                        category: "Category",
                        merchantGroup: "Merchant",
                        account: "Account",
                        kind: "Type",
                        receipt: "Receipt",
                        status: "Status",
                        minimum: "Amount",
                        maximum: "Amount",
                      } as Record<string, string>
                    )[filter.key]
                  }
                  : {filter.label}
                </span>
                <X size={14} />
              </button>
            ))}
            <button onClick={clearFilters}>Clear all</button>
          </div>
        )}
        <ErrorMessage message={error || bulkError} />
        {selectable.length > 0 && (
          <div
            className={`action-row bulk-receipt-actions ${visibleSelected.length ? "has-selection" : ""}`}
          >
            <label className="checkbox">
              <input
                type="checkbox"
                aria-label="Select all payments on this page"
                checked={selectable.every((row) =>
                  visibleSelected.includes(row.id),
                )}
                disabled={bulkBusy}
                onChange={(e) =>
                  setSelected(
                    e.target.checked ? selectable.map((row) => row.id) : [],
                  )
                }
              />
              {visibleSelected.length
                ? `${visibleSelected.length} selected`
                : "Select payments"}
            </label>
            <div className="button-row">
              <button
                className="button secondary"
                disabled={bulkBusy || !visibleSelected.length}
                onClick={() => void bulkReceiptRequirement(true)}
              >
                Mark receipt not required
              </button>
              <button
                className="button secondary"
                disabled={bulkBusy || !visibleSelected.length}
                onClick={() => void bulkReceiptRequirement(false)}
              >
                Require receipts
              </button>
            </div>
          </div>
        )}
        {!data && loading ? (
          <Loading />
        ) : data?.rows.length ? (
          <EntryTable
            entries={data.rows}
            navigate={ctx.navigate}
            returnTo={returnTo}
            selection={{
              ids: visibleSelected,
              disabled: bulkBusy,
              toggle: (id) =>
                setSelected((ids) =>
                  ids.includes(id)
                    ? ids.filter((value) => value !== id)
                    : [...ids, id],
                ),
            }}
          />
        ) : (
          <Empty
            title="No matching transactions"
            text="Adjust your filters, connect a bank, or add a cash expense."
          />
        )}
        {data && (
          <div className="pagination">
            <span>
              {data.count
                ? `${(page - 1) * data.limit + 1}–${Math.min(page * data.limit, data.count)} of ${data.count}`
                : "0 transactions"}
              {data.count > 0 &&
                (data.categoryTotal !== null && category
                  ? ` · ${formatMoney(data.categoryTotal, ctx.currency)} booked in ${categoryName || "this category"}`
                  : ` · Net ${formatMoney(data.bookedTotal, ctx.currency)} booked`)}
            </span>
            <div>
              <button
                className="icon-button"
                disabled={page === 1}
                aria-label="Previous page"
                onClick={() => updateQuery({ page: String(page - 1) })}
              >
                <ChevronLeft size={18} />
              </button>
              <span>Page {page}</span>
              <button
                className="icon-button"
                disabled={page * data.limit >= data.count}
                aria-label="Next page"
                onClick={() => updateQuery({ page: String(page + 1) })}
              >
                <ChevronRight size={18} />
              </button>
            </div>
          </div>
        )}
      </section>
      {showNew && (
        <CashModal
          context={ctx}
          close={() => {
            setShowNew(false);
            updateQuery({ new: null });
          }}
        />
      )}
    </div>
  );
}
function CashModal({
  context: ctx,
  close,
}: {
  context: AppContext;
  close: () => void;
}) {
  const [merchant, setMerchant] = useState(""),
    [amount, setAmount] = useState(""),
    [date, setDate] = useState(() => dateInTimeZone(ctx.state.timeZone)),
    [currency, setCurrency] = useState(ctx.currency),
    [category, setCategory] = useState("uncategorized"),
    [kind, setKind] = useState("expense"),
    [error, setError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLElement>(null);
  useDialogFocus(dialog, () => {
    if (!busy) close();
  });
  const key = useRef(randomEntryId());
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("transactions", {
        merchant,
        amount,
        date,
        currency,
        category,
        kind,
        idempotencyKey: key.current,
      });
      ctx.notify("Cash entry recorded.");
      ctx.refresh();
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="modal-backdrop"
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) close();
      }}
    >
      <section
        ref={dialog}
        tabIndex={-1}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cash-title"
      >
        <div className="modal-heading">
          <h2 id="cash-title">Record a cash entry</h2>
          <button
            className="icon-button"
            aria-label="Close cash entry"
            onClick={close}
            disabled={busy}
          >
            <X size={20} />
          </button>
        </div>
        <p className="muted">For purchases, income, or refunds paid in cash.</p>
        <form onSubmit={save}>
          <ErrorMessage message={error} />
          <label>
            Merchant or description
            <input
              required
              data-dialog-autofocus
              value={merchant}
              onChange={(e) => setMerchant(e.target.value)}
              maxLength={200}
              placeholder="Where did the money go?"
            />
          </label>
          <div className="form-grid">
            <label>
              Amount
              <input
                inputMode="decimal"
                required
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
              />
            </label>
            <label>
              Currency
              <input
                required
                pattern="[A-Z]{3}"
                maxLength={3}
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              />
            </label>
            <label>
              Date
              <ISODateInput
                required
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </label>
            <label>
              Type
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="expense">Expense</option>
                <option value="income">Income</option>
                <option value="refund">Refund</option>
              </select>
            </label>
          </div>
          {kind !== "income" && (
            <label>
              Category
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                {ctx.state.categories
                  .filter((c) => !["investments", "pension"].includes(c.id))
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <button className="button primary wide" disabled={busy}>
            {busy ? "Saving…" : "Record entry"}
          </button>
        </form>
      </section>
    </div>
  );
}
function categoryRows(entry: Entry) {
  return entry.allocations.length
    ? entry.allocations.map((a) => ({
        category_id: a.category_id,
        amount: decimalMoney(Number(a.amount), entry.currency),
      }))
    : [
        {
          category_id: "uncategorized",
          amount: decimalMoney(-entry.amount, entry.currency),
        },
      ];
}

export function TransactionDetailView({
  context: ctx,
  id,
  review,
}: {
  context: AppContext;
  id: string;
  review?: {
    returnTo: string;
    advancing: boolean;
    onNext: () => Promise<void>;
  };
}) {
  const searchParams = useSearchParams();
  const requestedReturn = searchParams.get("returnTo") || "";
  const returnTo = /^\/(?:transactions|review)(?:\?|$)/.test(requestedReturn)
    ? requestedReturn
    : "/transactions";
  const { data, error, loading } = useData<Entry>(
    `transactions/${id}`,
    ctx.revision,
  );
  const [applySimilar, setApplySimilar] = useState(false),
    [includeManual, setIncludeManual] = useState(false),
    [similarPattern, setSimilarPattern] = useState("");
  const [receiptNotRequired, setReceiptNotRequired] = useState(false),
    [receiptBusy, setReceiptBusy] = useState(false);
  const loadedClassification = useRef<string | null>(null);
  const [forecastExcluded, setForecastExcluded] = useState(false),
    [forecastBusy, setForecastBusy] = useState(false);
  const [kind, setKind] = useState("expense"),
    [note, setNote] = useState(""),
    [automatic, setAutomatic] = useState(false),
    [rows, setRows] = useState<Array<{ category_id: string; amount: string }>>(
      [],
    ),
    [saveError, setSaveError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const shortcutRef = useReviewShortcuts(
    busy || receiptBusy || Boolean(review?.advancing),
  );
  const canApplySimilar =
    Boolean(data?.merchant.trim()) &&
    !automatic &&
    rows.length === 1 &&
    kind === data?.kind &&
    ["expense", "refund"].includes(kind);
  const savedNote = data?.note;
  useEffect(() => {
    if (savedNote !== undefined) setNote(savedNote);
  }, [id, savedNote]);
  const similar = useData<{
    count: number;
    examples: Array<{
      id: string;
      description: string;
      booked_at: string;
      amount: number;
      currency: string;
    }>;
  }>(
    applySimilar && canApplySimilar
      ? `transactions/${id}/similar?${new URLSearchParams({ pattern: similarPattern, includeManual: String(includeManual) })}`
      : null,
    ctx.revision,
  );
  useEffect(() => {
    if (data) {
      setReceiptNotRequired(data.receipt_not_required);
      setForecastExcluded(data.forecast_excluded);
      const signature = JSON.stringify([
        data.id,
        data.kind,
        data.manual,
        data.allocations,
      ]);
      // A receipt action refreshes this record too. Keep unsaved category edits
      // when only receipt links or the payment's flags have changed.
      if (loadedClassification.current === signature) return;
      loadedClassification.current = signature;
      setApplySimilar(false);
      setIncludeManual(false);
      setSimilarPattern(suggestedDescriptionPattern(data.description));
      setKind(data.kind);
      setAutomatic(!data.manual);
      setRows(categoryRows(data));
    }
  }, [data]);
  if (!data)
    return (
      <>
        <ErrorMessage message={error} />
        {loading && <Loading />}
      </>
    );
  const receiptState = receiptNotRequired
    ? "exempt"
    : data.receipt_completeness;
  const receiptNeedsReview =
    data.receipt_review_required &&
    (receiptState === "missing" ||
      receiptState === "partial" ||
      receiptState === "invalid");
  const needsCategory =
    !data.allocations.length ||
    data.allocations.some(
      (a) => a.category_id === "uncategorized" && a.amount !== 0,
    );
  const purchase = ["expense", "refund"].includes(data.kind);
  const incomeGroupSize = data.income_review_group_size || 0;
  const similarSelected = applySimilar && canApplySimilar;
  const classificationChanged =
    kind !== data.kind ||
    automatic === data.manual ||
    similarSelected ||
    (!automatic && JSON.stringify(rows) !== JSON.stringify(categoryRows(data)));
  const noteChanged = note !== data.note;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setSaveError(null);
    try {
      if (classificationChanged) {
        const result = await api<{ count: number }>(`transactions/${id}`, {
          kind,
          automatic,
          allocations: automatic ? [] : rows,
          ...(noteChanged ? { note } : {}),
          ...(similarSelected
            ? { similarPattern, similarIncludeManual: includeManual }
            : {}),
        });
        ctx.notify(
          similarSelected
            ? `${result.count} transactions categorized.`
            : "Transaction updated.",
        );
      } else if (noteChanged) {
        await api(`transactions/${id}/note`, { note });
        ctx.notify("Note saved.");
      }
      if (classificationChanged || noteChanged) ctx.refresh();
      if (review) await review.onNext();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const confirmIncome = async () => {
    setBusy(true);
    setSaveError(null);
    try {
      await api(`transactions/${id}/confirm-income`, {});
      ctx.notify("Income confirmed.");
      ctx.refresh();
      if (review && !classificationChanged && !noteChanged)
        await review.onNext();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const updateReceiptRequirement = async (value: boolean) => {
    const previous = receiptNotRequired;
    setReceiptNotRequired(value);
    setReceiptBusy(true);
    setSaveError(null);
    try {
      await api(`transactions/${id}/receipt-requirement`, {
        receiptNotRequired: value,
      });
      ctx.notify(
        value
          ? "Payment excluded from receipt coverage."
          : "Payment included in receipt coverage.",
      );
      ctx.refresh();
    } catch (e) {
      setReceiptNotRequired(previous);
      setSaveError((e as Error).message);
    } finally {
      setReceiptBusy(false);
    }
  };
  const updateForecastExclusion = async (value: boolean) => {
    const previous = forecastExcluded;
    setForecastExcluded(value);
    setForecastBusy(true);
    setSaveError(null);
    try {
      await api(`transactions/${id}/forecast-exclusion`, {
        forecastExcluded: value,
      });
      ctx.notify(
        value
          ? "Payment excluded from the forecast pace."
          : "Payment included in the forecast pace.",
      );
      ctx.refresh();
    } catch (e) {
      setForecastExcluded(previous);
      setSaveError((e as Error).message);
    } finally {
      setForecastBusy(false);
    }
  };
  const remove = async () => {
    if (!confirm("Delete this cash entry and remove its receipt links?"))
      return;
    try {
      await api(`transactions/${id}`, undefined, "DELETE");
      ctx.refresh();
      ctx.notify("Cash entry deleted.");
      if (review) await review.onNext();
      else ctx.navigate(returnTo);
    } catch (e) {
      setSaveError((e as Error).message);
    }
  };
  return (
    <div className="view-stack" ref={shortcutRef}>
      <ReviewShortcuts
        actions={[
          ["Ctrl/⌘ + Enter", review ? "Save and next" : "Save changes"],
          ...(review ? [["N", "Skip for now"] as [string, string]] : []),
          ["C", "Focus category"],
          ["R", "Toggle receipt requirement"],
          ["U", "Import receipt"],
        ]}
      />
      {!review && (
        <TextLink onClick={() => ctx.navigate(returnTo)}>
          <ArrowLeft size={15} />
          All transactions
        </TextLink>
      )}
      <ErrorMessage message={error || saveError} />
      {data.bank_revision_conflict && (
        <div className="notice warning">
          {data.bank_revision_conflict.message} The bank reported{" "}
          {formatMoney(
            data.bank_revision_conflict.amount,
            data.bank_revision_conflict.currency,
          )}
          . The previous payment is still in use.
        </div>
      )}
      <div className="detail-grid">
        <section className="panel">
          <div className="payment-heading">
            <div className="large-avatar">
              <WalletCards size={30} />
            </div>
            <div>
              <h2>{data.merchant}</h2>
              <p>{data.description || "Bank transaction"}</p>
            </div>
            <strong className="payment-amount">
              {formatMoney(data.amount, data.currency)}
            </strong>
          </div>
          <div className="detail-facts">
            <div>
              <span>Date</span>
              <strong>{shortDate(data.booked_at)}</strong>
            </div>
            <div>
              <span>Account</span>
              <strong>{data.account_name}</strong>
            </div>
            <div>
              <span>Status</span>
              <Badge variant={data.status === "BOOK" ? "success" : "warning"}>
                {data.status === "BOOK" ? "Booked" : "Pending"}
              </Badge>
            </div>
          </div>
          {review && purchase && (
            <div className="review-checks">
              <Badge variant={needsCategory ? "warning" : "success"}>
                {needsCategory ? "Needs category" : "Category set"}
              </Badge>
              <Badge variant={receiptNeedsReview ? "warning" : "success"}>
                {receiptState === "exempt"
                  ? "Receipt not required"
                  : receiptState === "complete"
                    ? "Receipt linked"
                    : !data.receipt_review_required
                      ? "Receipt review off"
                      : receiptState === "invalid"
                        ? "Receipt needs validation"
                        : receiptState === "partial"
                          ? "Receipt partially linked"
                          : "Receipt missing"}
              </Badge>
            </div>
          )}
          {data.kind === "income" &&
            data.status === "BOOK" &&
            data.source !== "cash" && (
              <div className="padded-form">
                <div>
                  <Badge variant={incomeGroupSize ? "warning" : "success"}>
                    {incomeGroupSize ? "Unverified income" : "Confirmed income"}
                  </Badge>
                </div>
                {incomeGroupSize > 0 && (
                  <>
                    <p className="form-help">
                      {data.identifiable_income_sender
                        ? "Confirmation applies to matching booked income from this sender, including future imports."
                        : "Confirmation applies to this payment."}{" "}
                      For a transfer or refund, change the payment type below.
                    </p>
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy || review?.advancing}
                      onClick={confirmIncome}
                    >
                      {incomeGroupSize > 1
                        ? `Confirm income for ${incomeGroupSize} payments`
                        : "Confirm income"}
                    </button>
                  </>
                )}
              </div>
            )}
          <form onSubmit={save} className="padded-form">
            {data.payment_direction_conflict && (
              <div className="notice warning">
                Check that the payment type and linked receipts match the
                direction and currency of this payment.
              </div>
            )}
            <SectionTitle
              title="Classification"
              description={
                data.manual
                  ? "Saved mode · Manual classification"
                  : "Saved mode · Automatic classification"
              }
            />
            <label>
              Payment type
              <select
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value);
                  setAutomatic(false);
                }}
              >
                <option value="expense" disabled={data.amount > 0}>
                  Expense
                </option>
                <option value="income" disabled={data.amount < 0}>
                  Income
                </option>
                <option value="refund" disabled={data.amount < 0}>
                  Refund
                </option>
                <option value="transfer">Transfer between my accounts</option>
                <option value="investment">Investment transfer</option>
                <option value="pension">Pension contribution</option>
                <option value="cash_movement">
                  Cash withdrawal / movement
                </option>
              </select>
            </label>
            {["investment", "pension"].includes(kind) && (
              <p className="form-help">
                {data.amount < 0 ? "Contribution" : "Money returned"} · Shown
                separately from spending and income.
              </p>
            )}
            <label className="checkbox">
              <input
                type="checkbox"
                checked={automatic}
                onChange={(e) => setAutomatic(e.target.checked)}
              />
              Use automatic classification
            </label>
            <p className="form-help">
              Automatic classification uses payment details, rules and receipts.
              Editing the type or category makes a manual override.
            </p>
            {["expense", "refund"].includes(kind) && (
              <>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={forecastExcluded}
                    disabled={forecastBusy}
                    onChange={(e) => updateForecastExclusion(e.target.checked)}
                  />
                  One-off purchase
                </label>
                <p className="form-help">
                  Count this payment in actual spending, but do not project
                  repeats in the month-end forecast. Saved immediately.
                </p>
              </>
            )}
            {["expense", "refund"].includes(kind) && (
              <>
                <div className="allocation-list">
                  {rows.map((row, i) => (
                    <div className="allocation-row" key={i}>
                      <select
                        data-shortcut={i === 0 ? "c" : undefined}
                        data-shortcut-focus
                        aria-keyshortcuts={i === 0 ? "C" : undefined}
                        aria-label={`Category ${i + 1}`}
                        value={row.category_id}
                        onChange={(e) => {
                          setAutomatic(false);
                          setRows((items) =>
                            items.map((r, n) =>
                              n === i
                                ? { ...r, category_id: e.target.value }
                                : r,
                            ),
                          );
                        }}
                      >
                        {ctx.state.categories
                          .filter(
                            (c) => !["investments", "pension"].includes(c.id),
                          )
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                      <input
                        aria-label={`Category amount ${i + 1}`}
                        inputMode="decimal"
                        value={row.amount}
                        onChange={(e) => {
                          setAutomatic(false);
                          setRows((items) =>
                            items.map((r, n) =>
                              n === i ? { ...r, amount: e.target.value } : r,
                            ),
                          );
                        }}
                      />
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove category ${i + 1}`}
                        onClick={() => {
                          setAutomatic(false);
                          setRows((items) => items.filter((_, n) => n !== i));
                        }}
                      >
                        <X size={16} />
                      </button>
                    </div>
                  ))}
                </div>
                <div className="allocation-footer">
                  <button
                    type="button"
                    className="text-link"
                    onClick={() => {
                      setAutomatic(false);
                      setRows((items) => [
                        ...items,
                        {
                          category_id: "uncategorized",
                          amount: decimalMoney(0, data.currency),
                        },
                      ]);
                    }}
                  >
                    <Plus size={15} />
                    Split another category
                  </button>
                  <span>
                    Total must equal {formatMoney(-data.amount, data.currency)}
                  </span>
                </div>
              </>
            )}
            {canApplySimilar && (
              <div className="view-stack">
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={applySimilar}
                    onChange={(e) => setApplySimilar(e.target.checked)}
                  />
                  Apply category to similar transactions
                </label>
                {applySimilar && (
                  <>
                    <label>
                      Description contains
                      <input
                        value={similarPattern}
                        maxLength={200}
                        onChange={(e) => setSimilarPattern(e.target.value)}
                        placeholder="Leave blank to match all payments to this merchant"
                      />
                    </label>
                    <p className="form-help">
                      Same merchant ({data.merchant}), payment type and
                      currency, across all history and future imports.
                      Receipt-linked payments are skipped. Manual corrections
                      are kept unless included below. Each payment keeps its own
                      amount and note.
                    </p>
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={includeManual}
                        onChange={(e) => setIncludeManual(e.target.checked)}
                      />
                      Include manually categorized transactions
                    </label>
                    <ErrorMessage message={similar.error} />
                    {similar.loading ? (
                      <Loading />
                    ) : (
                      similar.data && (
                        <div aria-live="polite">
                          <p>
                            {similar.data.count} other matching transactions
                            will be categorized on save.
                          </p>
                          <p className="form-help">
                            Future matching transactions will use this category
                            automatically.
                          </p>
                          {similar.data.examples.map((entry) => (
                            <p className="form-help" key={entry.id}>
                              {shortDate(entry.booked_at)} ·{" "}
                              {entry.description || data.merchant} ·{" "}
                              {formatMoney(entry.amount, entry.currency)}
                            </p>
                          ))}
                        </div>
                      )
                    )}
                  </>
                )}
              </div>
            )}
            <label>
              Personal note
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={2000}
                placeholder="Anything you’d like to remember…"
              />
            </label>
            <div className="button-row">
              <button
                className="button primary"
                data-shortcut="save"
                aria-keyshortcuts="Control+Enter Meta+Enter"
                disabled={
                  busy ||
                  receiptBusy ||
                  review?.advancing ||
                  (applySimilar &&
                    canApplySimilar &&
                    (similar.loading ||
                      Boolean(similar.error) ||
                      !similar.data))
                }
              >
                {busy
                  ? "Saving…"
                  : review
                    ? "Save and next"
                    : applySimilar && canApplySimilar
                      ? `Save and categorize ${1 + (similar.data?.count || 0)} transactions`
                      : "Save changes"}
              </button>
              {review && (
                <button
                  type="button"
                  className="button secondary"
                  data-shortcut="n"
                  aria-keyshortcuts="N"
                  disabled={busy || receiptBusy || review.advancing}
                  onClick={() => void review.onNext().catch(() => {})}
                >
                  Skip for now
                </button>
              )}
              {data.source === "cash" && (
                <button
                  type="button"
                  className="button danger"
                  onClick={remove}
                >
                  <Trash2 size={16} />
                  Delete cash entry
                </button>
              )}
            </div>
          </form>
        </section>
        <aside className="panel">
          <SectionTitle title="Receipts" />
          {["expense", "refund"].includes(data.kind) && (
            <div className="padded-form">
              <label className="checkbox">
                <input
                  type="checkbox"
                  data-shortcut="r"
                  aria-keyshortcuts="R"
                  checked={receiptNotRequired}
                  disabled={receiptBusy || busy || review?.advancing}
                  onChange={(e) =>
                    void updateReceiptRequirement(e.target.checked)
                  }
                />
                Receipt not required
              </label>
              <p className="form-help">
                Exclude this payment from receipt coverage and the missing
                receipts list. This choice is saved immediately.
              </p>
              <SimilarReceiptRequirements
                entry={data}
                context={ctx}
                disabled={receiptBusy || busy || Boolean(review?.advancing)}
              />
            </div>
          )}
          {data.receipts?.length ? (
            <div className="linked-list">
              {data.receipts.map((receipt) => (
                <button
                  key={receipt.id}
                  onClick={() =>
                    ctx.navigate(
                      `/receipts/${receipt.id}${review ? `?returnTo=${encodeURIComponent(review.returnTo)}&transaction=${encodeURIComponent(id)}` : ""}`,
                    )
                  }
                >
                  <ReceiptText size={21} />
                  <div>
                    <strong>{receipt.merchant || receipt.filename}</strong>
                    <small>{receipt.filename}</small>
                  </div>
                  <ExternalLink size={15} />
                </button>
              ))}
            </div>
          ) : (
            <Empty
              title={
                receiptNotRequired
                  ? "Receipt not required"
                  : "No receipt linked"
              }
              text={
                receiptNotRequired
                  ? "This payment is excluded from receipt coverage. You can still attach a receipt if you find one."
                  : "Upload the retailer receipt to split this payment into product categories."
              }
            >
              <button
                data-shortcut="u"
                aria-keyshortcuts="U"
                className="button secondary"
                onClick={() =>
                  ctx.navigate(
                    review
                      ? `/receipts?returnTo=${encodeURIComponent(review.returnTo)}&transaction=${id}`
                      : "/receipts",
                  )
                }
              >
                <Upload size={16} />
                Import receipt
              </button>
            </Empty>
          )}
          {review &&
          data.receipts?.length &&
          receiptState !== "complete" &&
          !receiptNotRequired ? (
            <div className="padded-form">
              <button
                data-shortcut="u"
                aria-keyshortcuts="U"
                className="button secondary"
                onClick={() =>
                  ctx.navigate(
                    `/receipts?returnTo=${encodeURIComponent(review.returnTo)}&transaction=${encodeURIComponent(id)}`,
                  )
                }
              >
                <Upload size={16} />
                Import or link another receipt
              </button>
            </div>
          ) : null}
          <TransactionJournal
            id={id}
            currency={data.currency}
            revision={ctx.revision}
          />
          {data.source === "bank" && (
            <details className="source-details">
              <summary>Original bank data</summary>
              <pre>{JSON.stringify(data.raw, null, 2)}</pre>
            </details>
          )}
        </aside>
      </div>
    </div>
  );
}
const RECEIPT_STATUS_OPTIONS: Array<[string, string]> = [
  ["review", "Needs review"],
  ["ready", "Ready to link"],
  ["matched", "Linked"],
  ["processing", "Processing"],
  ["error", "Error"],
];

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try {
    validDate(value);
    return true;
  } catch {
    return false;
  }
}

export function ReceiptsView({ context: ctx }: { context: AppContext }) {
  const searchParams = useSearchParams();
  const requestedReturn = searchParams.get("returnTo") || "";
  const reviewReturn = /^\/review(?:\?|$)/.test(requestedReturn)
    ? requestedReturn
    : null;
  const tab = searchParams.get("tab") === "products" ? "products" : "receipts";
  const filter = searchParams.get("retailer") || "",
    status = searchParams.get("status") || "",
    from = searchParams.get("from") || "",
    to = searchParams.get("to") || "",
    search = searchParams.get("search") || "",
    reviewOnly = searchParams.get("review") === "true",
    page = Math.max(1, Math.floor(Number(searchParams.get("page")) || 1));
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [fromDraft, setFromDraft] = useState(from);
  const [toDraft, setToDraft] = useState(to);
  useEffect(() => setFromDraft(from), [from]);
  useEffect(() => setToDraft(to), [to]);

  const setReceiptFilter = (key: string, value: string) =>
    updateQuery({ [key]: value }, true);

  const params = new URLSearchParams({
    page: String(page),
    ...(filter ? { retailer: filter } : {}),
    ...(status ? { status } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(search ? { search } : {}),
    ...(reviewOnly ? { review: "true" } : {}),
  });
  const { data, error, loading } = useData<{
    rows: Receipt[];
    count: number;
    page: number;
    limit: number;
  }>(tab === "receipts" ? `receipts?${params}` : null, ctx.revision, 5000);
  const [files, setFiles] = useState<File[]>([]),
    [retailer, setRetailer] = useState("unknown"),
    [busy, setBusy] = useState(false),
    [uploadError, setUploadError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const upload = async () => {
    setBusy(true);
    setUploadError(null);
    try {
      const form = new FormData();
      form.set("retailer", retailer);
      files.forEach((file) => form.append("files", file));
      const result = await api<{
        results: Array<{
          filename: string;
          error?: string;
          duplicate?: boolean;
        }>;
      }>("receipts/upload", form);
      const errors = result.results.filter((r) => r.error);
      if (errors.length)
        setUploadError(
          errors.map((r) => `${r.filename}: ${r.error}`).join(" "),
        );
      if (result.results.length > errors.length) {
        ctx.notify(
          `${result.results.length - errors.length} files received. Receipts are being processed.`,
        );
        setFiles([]);
        ctx.refresh();
      }
    } catch (e) {
      setUploadError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const receipts = data?.rows || [];
  const activeFilters = [
    {
      key: "retailer",
      value: filter,
      label: retailerLabel(filter),
    },
    {
      key: "status",
      value: status,
      label:
        RECEIPT_STATUS_OPTIONS.find(([value]) => value === status)?.[1] ||
        status,
    },
    { key: "from", value: from, label: shortDate(from) },
    { key: "to", value: to, label: shortDate(to) },
    { key: "review", value: reviewOnly ? "true" : "", label: "Needs review" },
  ].filter((item) => item.value);
  const clearFilters = () =>
    updateQuery(
      {
        retailer: "",
        status: "",
        from: "",
        to: "",
        review: "",
      },
      true,
    );
  return (
    <div className="view-stack">
      <ReceiptCoverage context={ctx} />
      {reviewReturn && (
        <TextLink onClick={() => ctx.navigate(reviewReturn)}>
          <ArrowLeft size={15} />
          Back to review
        </TextLink>
      )}
      <div className="action-row receipt-view-tabs">
        <div className="tabs" role="tablist" aria-label="Receipt views">
          <button
            role="tab"
            aria-selected={tab === "receipts"}
            className={tab === "receipts" ? "selected" : ""}
            onClick={() =>
              updateQuery(
                { tab: "", category: "", sort: "", months: "", product: "" },
                true,
              )
            }
          >
            Receipts
          </button>
          <button
            role="tab"
            aria-selected={tab === "products"}
            className={tab === "products" ? "selected" : ""}
            onClick={() =>
              updateQuery(
                { tab: "products", status: "", from: "", to: "", review: "" },
                true,
              )
            }
          >
            Product insights
          </button>
        </div>
      </div>
      {tab === "products" ? (
        <ProductInsightsPanel context={ctx} />
      ) : (
        <>
          <section
            className="upload-panel"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (!busy) setFiles(Array.from(e.dataTransfer.files));
            }}
          >
            <div className="upload-icon">
              <Upload size={26} strokeWidth={1.5} />
            </div>
            <div>
              <h2>Import receipts</h2>
              <p>
                Drop your receipts here or choose files. PDF, PNG, JPEG, CSV,
                TXT, forwarded EML emails, and Amazon invoice packs.
              </p>
              <small>
                Up to 20 files · 15 MB per receipt · 20 MB per email · 70 MB per
                Amazon pack
              </small>
            </div>
            <div className="upload-actions">
              <input
                ref={input}
                type="file"
                multiple
                accept=".pdf,.png,.jpg,.jpeg,.csv,.txt,.eml,.amazon.json"
                className="visually-hidden"
                aria-label="Receipt files"
                onChange={(e) => setFiles(Array.from(e.target.files || []))}
              />
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => input.current?.click()}
              >
                Choose files
              </button>
              <select
                aria-label="Receipt retailer"
                value={retailer}
                onChange={(e) => setRetailer(e.target.value)}
              >
                <option value="unknown">Detect retailer</option>
                <option value="rimi">Rimi</option>
                <option value="partnerkaart">Partnerkaart</option>
                <option value="coop">Coop</option>
                <option value="maxima">Maxima</option>
                <option value="lidl">Lidl</option>
                <option value="wolt">Wolt</option>
                <option value="amazon">Amazon.de</option>
              </select>
            </div>
          </section>
          {files.length > 0 && (
            <div className="selected-files">
              <div>
                <strong>{files.length} files selected</strong>
                <span>{files.map((f) => f.name).join(", ")}</span>
              </div>
              <button
                className="button primary"
                disabled={busy}
                onClick={upload}
              >
                {busy ? "Uploading…" : "Import receipts"}
                <Upload size={16} />
              </button>
            </div>
          )}
          <ErrorMessage message={uploadError || error} />
          <section className="panel">
            <SectionTitle title="Imported receipts" />
            <div className="transaction-search">
              <label className="search-field">
                <Search size={17} />
                <input
                  aria-label="Search receipts"
                  placeholder="Search merchant, product, or receipt…"
                  value={search}
                  onChange={(e) => setReceiptFilter("search", e.target.value)}
                />
              </label>
              <button
                className={`button secondary mobile-filter-toggle ${activeFilters.length ? "has-filters" : ""}`}
                aria-expanded={filtersOpen}
                aria-controls="receipt-filters"
                onClick={() => setFiltersOpen((value) => !value)}
              >
                <SlidersHorizontal size={18} /> Filters
                {activeFilters.length > 0 && (
                  <span className="filter-count">{activeFilters.length}</span>
                )}
              </button>
            </div>
            <div
              id="receipt-filters"
              className={`transaction-filter-fields ${filtersOpen ? "open" : ""}`}
            >
              <div className="filters">
                <label className="transaction-filter-label">
                  <span>Retailer</span>
                  <select
                    aria-label="Filter retailer"
                    value={filter}
                    onChange={(e) =>
                      setReceiptFilter("retailer", e.target.value)
                    }
                  >
                    <option value="">All retailers</option>
                    {RETAILER_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="transaction-filter-label">
                  <span>Status</span>
                  <select
                    aria-label="Filter receipt status"
                    value={status}
                    onChange={(e) => setReceiptFilter("status", e.target.value)}
                  >
                    <option value="">All statuses</option>
                    {RECEIPT_STATUS_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="transaction-filter-label">
                  <span>From date</span>
                  <ISODateInput
                    aria-label="Purchase date from"
                    value={fromDraft}
                    max={to || undefined}
                    onChange={(e) => {
                      const next = e.target.value;
                      setFromDraft(next);
                      if (!next || isValidIsoDate(next))
                        setReceiptFilter("from", next);
                    }}
                  />
                </label>
                <label className="transaction-filter-label">
                  <span>To date</span>
                  <ISODateInput
                    aria-label="Purchase date to"
                    value={toDraft}
                    min={from || undefined}
                    onChange={(e) => {
                      const next = e.target.value;
                      setToDraft(next);
                      if (!next || isValidIsoDate(next))
                        setReceiptFilter("to", next);
                    }}
                  />
                </label>
                <label className="checkbox receipt-review-toggle">
                  <input
                    type="checkbox"
                    checked={reviewOnly}
                    onChange={(e) =>
                      setReceiptFilter("review", e.target.checked ? "true" : "")
                    }
                  />
                  Needs review
                </label>
              </div>
              <div className="mobile-filter-footer">
                <button
                  className="text-link"
                  disabled={!activeFilters.length}
                  onClick={clearFilters}
                >
                  Clear filters
                </button>
                <button
                  className="button primary"
                  onClick={() => setFiltersOpen(false)}
                >
                  Show results
                </button>
              </div>
            </div>
            {activeFilters.length > 0 && (
              <div
                className="active-transaction-filters"
                aria-label="Active receipt filters"
              >
                {activeFilters.map((item) => (
                  <button
                    key={item.key}
                    aria-label={`Remove ${item.key} filter`}
                    onClick={() => setReceiptFilter(item.key, "")}
                  >
                    <span>
                      {
                        (
                          {
                            retailer: "Retailer",
                            status: "Status",
                            from: "From",
                            to: "To",
                            review: "Filter",
                          } as Record<string, string>
                        )[item.key]
                      }
                      : {item.label}
                    </span>
                    <X size={14} />
                  </button>
                ))}
                <button onClick={clearFilters}>Clear all</button>
              </div>
            )}
            {!data && loading ? (
              <Loading />
            ) : receipts.length ? (
              <ReceiptTable
                receipts={receipts}
                context={ctx}
                returnTo={reviewReturn || `/receipts?${searchParams}`}
                transactionId={
                  reviewReturn
                    ? searchParams.get("transaction") || undefined
                    : undefined
                }
              />
            ) : (
              <Empty
                title="No matching receipts"
                text="Import receipt files or adjust your search and filter criteria."
              />
            )}
            {data && (
              <div className="pagination">
                <span>
                  {data.count
                    ? `${(data.page - 1) * data.limit + 1}–${Math.min(data.page * data.limit, data.count)} of ${data.count}`
                    : "0 receipts"}
                </span>
                <div>
                  <button
                    className="icon-button"
                    aria-label="Previous page"
                    disabled={data.page === 1}
                    onClick={() => updateQuery({ page: String(data.page - 1) })}
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <span>Page {data.page}</span>
                  <button
                    className="icon-button"
                    aria-label="Next page"
                    disabled={data.page * data.limit >= data.count}
                    onClick={() => updateQuery({ page: String(data.page + 1) })}
                  >
                    <ChevronRight size={18} />
                  </button>
                </div>
              </div>
            )}
          </section>
          <div className="notice subtle">
            <ReceiptText size={18} />
            <span>
              Linked receipts do not add to spending. Record a cash payment to
              count an unlinked receipt as an expense.
            </span>
          </div>
        </>
      )}
    </div>
  );
}
function ReceiptTable({
  receipts,
  context: ctx,
  returnTo,
  transactionId,
}: {
  receipts: Receipt[];
  context: AppContext;
  returnTo?: string;
  transactionId?: string;
}) {
  return (
    <div className="table-wrap receipt-table">
      <table>
        <thead>
          <tr>
            <th>Receipt</th>
            <th>Purchase date</th>
            <th>Products</th>
            <th>Status</th>
            <th className="right">Total</th>
          </tr>
        </thead>
        <tbody>
          {receipts.map((receipt) => (
            <tr key={receipt.id}>
              <td>
                <button
                  className="merchant-link"
                  onClick={() =>
                    ctx.navigate(
                      `/receipts/${receipt.id}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}${transactionId ? `&transaction=${transactionId}` : ""}` : ""}`,
                    )
                  }
                >
                  <span
                    className={`merchant-avatar retailer-${receipt.retailer}`}
                  >
                    <ReceiptText size={18} />
                  </span>
                  <span>
                    <strong>{receipt.merchant || receipt.filename}</strong>
                    <small>{receipt.filename}</small>
                    {receipt.matched_items &&
                      receipt.matched_items.length > 0 && (
                        <span className="receipt-matched-items">
                          {receipt.matched_items.map((item, idx) => (
                            <span key={idx} className="badge neutral">
                              {item.description} ·{" "}
                              {formatMoney(item.amount, receipt.currency)}
                            </span>
                          ))}
                        </span>
                      )}
                  </span>
                </button>
              </td>
              <td className="receipt-date nowrap">
                {receipt.purchased_at
                  ? shortDate(receipt.purchased_at)
                  : "To review"}
              </td>
              <td className="receipt-products">
                <span className="mobile-product-label">Products: </span>
                {receipt.item_count || "—"}
              </td>
              <td className="receipt-status">
                <ReceiptStatus receipt={receipt} />
              </td>
              <td className="receipt-amount right amount">
                {receipt.total === null
                  ? "—"
                  : formatMoney(receipt.total, receipt.currency)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function ReceiptStatus({ receipt }: { receipt: Receipt }) {
  const label =
    receipt.status === "matched"
      ? receipt.linked_amount < Math.abs(receipt.total || 0)
        ? "Partially linked"
        : "Linked"
      : receipt.status === "ready"
        ? "Ready to link"
        : receipt.status === "review"
          ? "Needs review"
          : receipt.status === "error"
            ? "Error"
            : "Processing";
  return (
    <Badge
      variant={
        label === "Linked"
          ? "success"
          : ["Needs review", "Partially linked", "Error"].includes(label)
            ? "warning"
            : "neutral"
      }
    >
      {label}
    </Badge>
  );
}
type Draft = {
  merchant: string;
  retailer: string;
  purchased_at: string;
  receipt_number: string;
  currency: string;
  total: string;
  items: Array<{
    description: string;
    quantity: string | null;
    unit: string | null;
    amount: string;
    category_id: string;
  }>;
  remember: boolean;
};
export function ReceiptDetailView({
  context: ctx,
  id,
}: {
  context: AppContext;
  id: string;
}) {
  const searchParams = useSearchParams();
  const requestedReturn = searchParams.get("returnTo") || "";
  const returnTo = /^\/(?:receipts|review)(?:\?|$)/.test(requestedReturn)
    ? requestedReturn
    : "/receipts";
  const { data, error, loading } = useData<ReceiptDetail>(
    `receipts/${id}${searchParams.get("transaction") ? `?transaction=${encodeURIComponent(searchParams.get("transaction")!)}` : ""}`,
    ctx.revision,
    5000,
  );
  const [draft, setDraft] = useState<Draft | null>(null),
    [editing, setEditing] = useState(false),
    [saveError, setSaveError] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [candidate, setCandidate] = useState(""),
    [linkAmount, setLinkAmount] = useState("");
  const shortcutRef = useReviewShortcuts();
  const receiptReview =
    returnTo.startsWith("/review") &&
    new URLSearchParams(returnTo.split("?")[1]).get("tab") === "imports";
  const reviewQueue = useData<{ nextReceiptId: string | null }>(
    receiptReview ? `review/receipts/next?after=${id}` : null,
    ctx.revision,
  );
  const reviewReady = reviewQueue.current && !reviewQueue.error;
  const nextReceiptId = reviewQueue.data?.nextReceiptId;
  const selectedHint = useRef(false);
  useEffect(() => {
    if (!data || selectedHint.current) return;
    const target = data.candidates.find(
      (c) => c.id === searchParams.get("transaction"),
    );
    if (target) {
      const remaining =
        Math.abs(data.total || 0) -
        data.links.reduce((sum, link) => sum + link.amount, 0);
      setCandidate(target.id);
      setLinkAmount(
        decimalMoney(
          Math.min(remaining, target.available_amount),
          data.currency,
        ),
      );
      selectedHint.current = true;
    }
  }, [data, searchParams]);
  useEffect(() => {
    if (data && !editing)
      setDraft({
        merchant: data.merchant || "",
        retailer: data.retailer,
        purchased_at: data.purchased_at || "",
        receipt_number: data.receipt_number || "",
        currency: data.currency,
        total: decimalMoney(data.total || 0, data.currency),
        items: data.items.map((item) => ({
          ...item,
          amount: decimalMoney(Number(item.amount), data.currency),
        })),
        remember: false,
      });
  }, [data, editing]);
  if (!data || !draft)
    return (
      <>
        <ErrorMessage message={error} />
        {loading && <Loading />}
      </>
    );
  const fmt = (value: number) => formatMoney(value, data.currency),
    paid = data.links.reduce((sum, link) => sum + link.amount, 0),
    remaining = Math.abs(data.total || 0) - paid;
  const isRefund = (data.total || 0) < 0;
  const perform = async (path: string, body?: unknown, method?: string) => {
    setBusy(true);
    setSaveError(null);
    try {
      await api(path, body, method);
      ctx.refresh();
      ctx.notify("Receipt updated.");
      return true;
    } catch (e) {
      setSaveError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (await perform(`receipts/${id}`, draft)) setEditing(false);
  };
  const remove = async () => {
    if (
      !confirm(
        "Delete this receipt and any duplicate copies? Linked payments will remain in Transactions.",
      )
    )
      return;
    setBusy(true);
    setSaveError(null);
    try {
      await api(`receipts/${id}`, undefined, "DELETE");
      ctx.refresh();
      ctx.notify("Receipt deleted.");
      ctx.navigate(returnTo);
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const change = (field: keyof Draft, value: unknown) =>
    setDraft((d) => (d ? { ...d, [field]: value } : d));
  const changeItem = (index: number, field: string, value: string) =>
    setDraft((d) =>
      d
        ? {
            ...d,
            items: d.items.map((item, i) =>
              i === index ? { ...item, [field]: value } : item,
            ),
          }
        : d,
    );
  const categorySuggestions = (
    index: number,
    onSelect: (categoryId: string) => void,
  ) => (
    <div
      className="receipt-category-suggestions"
      role="group"
      aria-label={`Quick categories for product ${index + 1}`}
    >
      {data.suggested_categories.map((category) => (
        <button
          key={category.id}
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={() => onSelect(category.id)}
        >
          {category.name}
        </button>
      ))}
    </div>
  );
  let lineTotal: number | null = null;
  try {
    lineTotal = draft.items.reduce(
      (sum, item) => sum + parseMoney(item.amount, draft.currency),
      0,
    );
  } catch {
    /* Display an invalid amount notice until corrected. */
  }
  return (
    <div className="view-stack" ref={shortcutRef}>
      <ReviewShortcuts
        actions={[
          ["Ctrl/⌘ + Enter", "Save and validate"],
          ["E", "Edit / cancel editing"],
          ["L", "Link selected payment"],
          ["B", "Back to list"],
          ...(receiptReview ? [["N", "Next receipt"] as [string, string]] : []),
        ]}
      />
      {receiptReview && (
        <div className="button-row">
          <button
            className="button secondary"
            data-shortcut="n"
            aria-keyshortcuts="N"
            disabled={busy || editing || !reviewReady}
            onClick={() =>
              ctx.navigate(
                nextReceiptId
                  ? `/receipts/${nextReceiptId}?returnTo=${encodeURIComponent(returnTo)}`
                  : returnTo,
              )
            }
          >
            {reviewQueue.error
              ? "Receipt queue unavailable"
              : !reviewReady
                ? "Updating receipt queue…"
                : nextReceiptId
                  ? "Next receipt"
                  : "Finish receipt review"}
            <ChevronRight size={16} />
          </button>
          <small className="form-help">
            Skipped receipts stay in the review list. Save or cancel edits
            before moving on.
          </small>
        </div>
      )}
      <button
        className="text-link"
        data-shortcut="b"
        aria-keyshortcuts="B"
        disabled={busy || editing}
        onClick={() => ctx.navigate(returnTo)}
      >
        <ArrowLeft size={15} />
        {returnTo.startsWith("/review") ? "Back to review" : "All receipts"}
      </button>
      <ErrorMessage
        message={error || saveError || data.error || reviewQueue.error}
      />
      {data.issues.length > 0 && (
        <div className="notice warning">
          <div>
            <strong>A quick review is needed</strong>
            {data.issues.map((issue) => (
              <p key={issue}>{issue}</p>
            ))}
          </div>
        </div>
      )}
      <div className="detail-grid">
        <section className="panel">
          <SectionTitle
            title={data.merchant || data.filename}
            description={data.filename}
            action={
              <div className="button-row">
                <ReceiptStatus receipt={{ ...data, linked_amount: paid }} />
                <button
                  className="button secondary"
                  disabled={busy}
                  data-shortcut="e"
                  aria-keyshortcuts="E"
                  onClick={() => setEditing(!editing)}
                >
                  {editing ? "Cancel editing" : "Edit receipt"}
                </button>
              </div>
            }
          />
          <form onSubmit={save} className="padded-form receipt-form">
            {editing ? (
              <>
                <div className="form-grid">
                  <label>
                    Merchant
                    <input
                      value={draft.merchant}
                      onChange={(e) => change("merchant", e.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Retailer
                    <select
                      value={draft.retailer}
                      onChange={(e) => change("retailer", e.target.value)}
                    >
                      <option value="unknown">Other</option>
                      <option value="rimi">Rimi</option>
                      <option value="partnerkaart">Partnerkaart</option>
                      <option value="coop">Coop</option>
                      <option value="maxima">Maxima</option>
                      <option value="lidl">Lidl</option>
                      <option value="wolt">Wolt</option>
                      <option value="amazon">Amazon.de</option>
                    </select>
                  </label>
                  <label>
                    Purchase date
                    <ISODateInput
                      value={draft.purchased_at}
                      onChange={(e) => change("purchased_at", e.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Receipt number
                    <input
                      value={draft.receipt_number}
                      onChange={(e) => change("receipt_number", e.target.value)}
                    />
                  </label>
                  <label>
                    Total
                    <input
                      inputMode="decimal"
                      value={draft.total}
                      onChange={(e) => change("total", e.target.value)}
                      required
                    />
                  </label>
                  <label>
                    Currency
                    <input
                      value={draft.currency}
                      onChange={(e) =>
                        change("currency", e.target.value.toUpperCase())
                      }
                      maxLength={3}
                      pattern="[A-Z]{3}"
                      required
                    />
                  </label>
                </div>
                <SectionTitle
                  title="Products and adjustments"
                  description="Include discounts as negative amounts. The lines must reconcile exactly."
                />
                <div className="receipt-edit-items">
                  {draft.items.map((item, i) => (
                    <div className="receipt-edit-item" key={i}>
                      <input
                        aria-label={`Product ${i + 1}`}
                        value={item.description}
                        onChange={(e) =>
                          changeItem(i, "description", e.target.value)
                        }
                        placeholder="Product or discount"
                        required
                      />
                      <input
                        aria-label={`Product amount ${i + 1}`}
                        inputMode="decimal"
                        value={item.amount}
                        onChange={(e) =>
                          changeItem(i, "amount", e.target.value)
                        }
                        required
                      />
                      <select
                        aria-label={`Product category ${i + 1}`}
                        value={item.category_id}
                        onChange={(e) =>
                          changeItem(i, "category_id", e.target.value)
                        }
                      >
                        {ctx.state.categories
                          .filter(
                            (c) => !["investments", "pension"].includes(c.id),
                          )
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove product ${i + 1}`}
                        onClick={() =>
                          change(
                            "items",
                            draft.items.filter((_, n) => n !== i),
                          )
                        }
                      >
                        <X size={16} />
                      </button>
                      {item.category_id === "uncategorized" &&
                        categorySuggestions(i, (categoryId) =>
                          changeItem(i, "category_id", categoryId),
                        )}
                    </div>
                  ))}
                </div>
                <div className="allocation-footer">
                  <button
                    type="button"
                    className="text-link"
                    onClick={() =>
                      change("items", [
                        ...draft.items,
                        {
                          description: "",
                          amount: "0.00",
                          category_id: "uncategorized",
                          quantity: null,
                          unit: null,
                        },
                      ])
                    }
                  >
                    <Plus size={15} />
                    Add product
                  </button>
                  <strong>
                    Line total:{" "}
                    {lineTotal === null
                      ? "Check amounts"
                      : formatMoney(lineTotal, draft.currency)}
                  </strong>
                </div>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={draft.remember}
                    onChange={(e) => change("remember", e.target.checked)}
                  />
                  Remember these product categories for future receipts
                </label>
                <button
                  className="button primary"
                  data-shortcut="save"
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  disabled={busy}
                >
                  {busy ? "Saving…" : "Save and validate"}
                </button>
              </>
            ) : (
              <>
                <div className="detail-facts">
                  <div>
                    <span>Purchase date</span>
                    <strong>
                      {data.purchased_at
                        ? shortDate(data.purchased_at)
                        : "Missing"}
                    </strong>
                  </div>
                  <div>
                    <span>Total</span>
                    <strong>
                      {data.total === null ? "Missing" : fmt(data.total)}
                    </strong>
                  </div>
                  <div>
                    <span>Receipt number</span>
                    <strong>{data.receipt_number || "Not found"}</strong>
                  </div>
                </div>
                {data.items.length ? (
                  <div className="table-wrap">
                    <table className="product-table">
                      <thead>
                        <tr>
                          <th>Product</th>
                          <th>Category</th>
                          <th className="right">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.items.map((item, i) => (
                          <tr key={i}>
                            <td>
                              <strong>{item.description}</strong>
                              {item.quantity && (
                                <small>
                                  {item.quantity} {item.unit}
                                </small>
                              )}
                            </td>
                            <td>
                              <Badge
                                variant={
                                  item.category_id === "uncategorized"
                                    ? "warning"
                                    : "neutral"
                                }
                              >
                                {
                                  ctx.state.categories.find(
                                    (c) => c.id === item.category_id,
                                  )?.name
                                }
                              </Badge>
                              {item.category_id === "uncategorized" &&
                                categorySuggestions(i, (categoryId) => {
                                  void perform(`receipts/${id}/item-category`, {
                                    itemId: item.id,
                                    categoryId,
                                  });
                                })}
                            </td>
                            <td className="right amount">{fmt(item.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty
                    title="Receipt details missing"
                    text="Open the original receipt, then edit the date, total, and product lines."
                  />
                )}
              </>
            )}
          </form>
          <details className="source-details">
            <summary>Extracted receipt text</summary>
            <pre>{data.text || "No text was extracted."}</pre>
          </details>
        </section>
        <aside className="view-stack">
          <section className="panel">
            <SectionTitle title="Link payment" />
            <div className="padded-form">
              {data.links.map((link) => (
                <div className="payment-link" key={link.transaction_id}>
                  <button
                    className="text-link"
                    onClick={() =>
                      ctx.navigate(`/transactions/${link.transaction_id}`)
                    }
                  >
                    {link.merchant === "Bank transaction" && link.description
                      ? link.description
                      : link.merchant}
                  </button>
                  {link.status === "PDNG" && (
                    <Badge variant="warning">Pending bank payment</Badge>
                  )}
                  <small>
                    {shortDate(link.booked_at)} · {link.account_name}
                  </small>
                  <div>
                    <strong>{fmt(link.amount)}</strong>
                    <button
                      className="text-link danger-text"
                      disabled={busy}
                      onClick={async () => {
                        if (link.source === "cash") {
                          if (
                            confirm("Remove this cash expense from the ledger?")
                          )
                            await perform(
                              `transactions/${link.transaction_id}`,
                              undefined,
                              "DELETE",
                            );
                        } else
                          await perform(`receipts/${id}/unlink`, {
                            transactionId: link.transaction_id,
                          });
                      }}
                    >
                      {link.source === "cash" ? "Remove cash entry" : "Unlink"}
                    </button>
                  </div>
                </div>
              ))}
              {remaining > 0 && ["ready", "matched"].includes(data.status) ? (
                <>
                  <p className="muted small">
                    {fmt(remaining)} still to link. For a split payment, choose
                    the amount paid by each account.
                  </p>
                  <label>
                    Bank payment
                    <select
                      value={candidate}
                      onChange={(e) => {
                        setCandidate(e.target.value);
                        const item = data.candidates.find(
                          (c) => c.id === e.target.value,
                        );
                        setLinkAmount(
                          item
                            ? decimalMoney(
                                Math.min(remaining, item.available_amount),
                                data.currency,
                              )
                            : "",
                        );
                      }}
                    >
                      <option value="">Choose a payment…</option>
                      {data.candidates.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.merchant === "Bank transaction" && c.description
                            ? c.description
                            : c.merchant}
                          {c.status === "PDNG" ? " · Pending" : ""} ·{" "}
                          {shortDate(c.booked_at)} · {fmt(Math.abs(c.amount))} ·{" "}
                          {c.account_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {data.candidates.some((c) => c.status === "PDNG") && (
                    <p className="muted small">
                      Pending payments can be linked now. They enter spending
                      totals when the bank books them.
                    </p>
                  )}
                  <label>
                    Amount to link
                    <input
                      inputMode="decimal"
                      value={linkAmount}
                      onChange={(e) => setLinkAmount(e.target.value)}
                      placeholder={decimalMoney(remaining, data.currency)}
                    />
                  </label>
                  <button
                    className="button primary wide"
                    data-shortcut="l"
                    aria-keyshortcuts="L"
                    disabled={!candidate || busy || editing}
                    onClick={() =>
                      perform(`receipts/${id}/link`, {
                        transactionId: candidate,
                        amount: linkAmount,
                      })
                    }
                  >
                    <Link2 size={16} />
                    Link payment
                  </button>
                  <div className="or-divider">
                    {isRefund
                      ? "or, if refunded in cash"
                      : "or, if paid in cash"}
                  </div>
                  <button
                    className="button secondary wide"
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          `Record the remaining ${fmt(remaining)} as a cash ${isRefund ? "refund" : "purchase"}?`,
                        )
                      )
                        void perform(`receipts/${id}/cash`, {});
                    }}
                  >
                    <WalletCards size={16} />
                    {isRefund ? "Record cash refund" : "Record cash payment"}
                  </button>
                </>
              ) : remaining <= 0 && data.links.length ? (
                <div
                  className={`notice ${data.links.some((link) => link.status === "PDNG") ? "warning" : "success"}`}
                >
                  {data.links.some((link) => link.status === "PDNG") ? (
                    <Clock3 size={18} />
                  ) : (
                    <CheckCheck size={18} />
                  )}
                  {data.links.some((link) => link.status === "PDNG")
                    ? "Receipt linked. Waiting for the bank to book the pending payment."
                    : "This receipt is fully accounted for."}
                </div>
              ) : (
                <div className="notice">
                  Review and validate the receipt before linking a payment.
                </div>
              )}
            </div>
          </section>
          <section className="panel">
            <SectionTitle title="Original receipt" />
            <div className="padded-form">
              {data.content_type.startsWith("image/") && (
                <img
                  className="receipt-preview"
                  src={`/api/receipts/${id}/file`}
                  alt="Original receipt"
                />
              )}
              <a
                className="button secondary wide"
                href={`/api/receipts/${id}/file`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={16} />
                Open original
              </a>
              {!data.manual && (
                <button
                  className="text-link"
                  disabled={busy || data.status === "processing"}
                  onClick={() => perform(`receipts/${id}/retry`, {})}
                >
                  <RefreshCw size={14} />
                  Retry extraction
                </button>
              )}
              <button
                type="button"
                className="button danger wide"
                disabled={busy}
                onClick={() => void remove()}
              >
                <Trash2 size={16} />
                Delete receipt
              </button>
              <small className="muted">
                Imported {dateTime(data.created_at, ctx.state.timeZone)} ·{" "}
                {data.source}
              </small>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
export function ImportReviewView({ context: ctx }: { context: AppContext }) {
  const params = useSearchParams();
  const receipts = useData<Receipt[]>("review/receipts", ctx.revision, 10000);
  const resolved = params.get("emailStatus") === "resolved";
  const emailParams = new URLSearchParams({
    status: resolved ? "resolved" : "unresolved",
    page: params.get("emailPage") || "1",
  });
  const emails = useData<{
    rows: Array<{
      id: string;
      subject: string | null;
      error: string | null;
      sender: string | null;
      retry_requested: boolean;
    }>;
    count: number;
    page: number;
    limit: number;
  }>(`review/emails?${emailParams}`, ctx.revision, 10000);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const perform = async (
    id: string,
    action: "retry" | "resolve" | "reopen",
  ) => {
    setBusy(true);
    setActionError(null);
    try {
      await api(`emails/${id}/${action}`, {});
      ctx.notify(
        {
          retry: "Email queued for retry.",
          resolve: "Email resolved.",
          reopen: "Email reopened.",
        }[action],
      );
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      ctx.refresh();
      setBusy(false);
    }
  };
  const emailPage = emails.data;
  const canAct = emails.current && !busy;
  return (
    <div className="view-stack">
      <ErrorMessage message={receipts.error} />
      {receipts.data === undefined && receipts.loading && <Loading />}
      {Boolean(receipts.data?.length) && (
        <section className="panel">
          <SectionTitle
            title="Receipts to review or link"
            description="Validate amounts and connect each receipt to its payment."
          />
          <ReceiptTable
            receipts={receipts.data!}
            context={ctx}
            returnTo={`/review?${params}`}
          />
        </section>
      )}
      <section className="panel">
        <SectionTitle
          title="Email imports"
          action={
            <div
              className="button-row"
              role="group"
              aria-label="Email review status"
            >
              <button
                className={`button ${resolved ? "secondary" : "primary"}`}
                aria-pressed={!resolved}
                onClick={() =>
                  updateQuery({ emailStatus: null, emailPage: null })
                }
              >
                Needs review
              </button>
              <button
                className={`button ${resolved ? "primary" : "secondary"}`}
                aria-pressed={resolved}
                onClick={() =>
                  updateQuery({ emailStatus: "resolved", emailPage: null })
                }
              >
                Resolved
              </button>
            </div>
          }
        />
        <ErrorMessage message={actionError || emails.error} />
        {emailPage ? (
          <>
            {!emailPage.count && (
              <Empty
                title={
                  resolved
                    ? "No resolved email imports"
                    : "No email imports to review"
                }
                text={
                  resolved
                    ? "Resolved emails can be reopened here."
                    : "Failed or unreadable email imports appear here."
                }
              />
            )}
            {emailPage.rows.map((email) => (
              <div key={email.id} className="email-review">
                <div>
                  <strong>{email.subject || "Receipt email"}</strong>
                  <small className="muted">{email.sender}</small>
                  <p>{email.error}</p>
                </div>
                <div className="button-row">
                  <a
                    className="button secondary"
                    href={`/api/emails/${email.id}/file`}
                  >
                    Download email
                  </a>
                  {!resolved && (
                    <button
                      className="button secondary"
                      disabled={!canAct || email.retry_requested}
                      onClick={() => void perform(email.id, "retry")}
                    >
                      {email.retry_requested ? "Retry queued" : "Retry"}
                    </button>
                  )}
                  <button
                    className="button secondary"
                    disabled={!canAct}
                    onClick={() =>
                      void perform(email.id, resolved ? "reopen" : "resolve")
                    }
                  >
                    {resolved ? "Reopen" : "Resolve"}
                  </button>
                </div>
              </div>
            ))}
            {emailPage.count > 0 && (
              <div className="pagination">
                <span aria-live="polite">
                  {(emailPage.page - 1) * emailPage.limit + 1}–
                  {Math.min(emailPage.page * emailPage.limit, emailPage.count)}{" "}
                  of {emailPage.count} emails
                </span>
                <div>
                  <button
                    className="icon-button"
                    aria-label="Previous email page"
                    disabled={!canAct || emailPage.page === 1}
                    onClick={() =>
                      updateQuery({ emailPage: String(emailPage.page - 1) })
                    }
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <span>Page {emailPage.page}</span>
                  <button
                    className="icon-button"
                    aria-label="Next email page"
                    disabled={
                      !canAct ||
                      emailPage.page * emailPage.limit >= emailPage.count
                    }
                    onClick={() =>
                      updateQuery({ emailPage: String(emailPage.page + 1) })
                    }
                  >
                    <ChevronRight size={18} />
                  </button>
                </div>
              </div>
            )}
          </>
        ) : emails.loading ? (
          <Loading />
        ) : null}
      </section>
    </div>
  );
}

function SimilarReceiptRequirements({
  entry,
  context: ctx,
  disabled,
}: {
  entry: Entry;
  context: AppContext;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pattern, setPattern] = useState("");
  const [value, setValue] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setOpen(false);
    setPattern(suggestedDescriptionPattern(entry.description));
    setValue(true);
    setError(null);
  }, [entry.id, entry.description]);
  const preview = useData<{
    count: number;
    examples: Array<{
      id: string;
      description: string;
      booked_at: string;
      amount: number;
      currency: string;
    }>;
  }>(
    open
      ? `transactions/${entry.id}/similar?${new URLSearchParams({
          purpose: "receipt",
          pattern,
          receiptNotRequired: String(value),
        })}`
      : null,
    ctx.revision,
  );
  const count =
    (preview.data?.count || 0) + Number(entry.receipt_not_required !== value);
  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ count: number }>(
        `transactions/${entry.id}/receipt-requirement`,
        {
          receiptNotRequired: value,
          similarPattern: pattern,
        },
      );
      ctx.notify(
        `${result.count} transactions marked receipt ${value ? "not required" : "required"}.`,
      );
      ctx.refresh();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!entry.merchant.trim()) return null;
  return (
    <div className="view-stack">
      <label className="checkbox">
        <input
          type="checkbox"
          checked={open}
          disabled={disabled || busy}
          onChange={(e) => setOpen(e.target.checked)}
        />
        Update receipt requirement for similar transactions
      </label>
      {open && (
        <>
          <label>
            Receipt requirement
            <select
              value={String(value)}
              disabled={disabled || busy}
              onChange={(e) => setValue(e.target.value === "true")}
            >
              <option value="true">Receipt not required</option>
              <option value="false">Receipt required</option>
            </select>
          </label>
          <label>
            Receipt description contains
            <input
              value={pattern}
              maxLength={200}
              disabled={disabled || busy}
              onChange={(e) => setPattern(e.target.value)}
              placeholder="Leave blank for all payments to this merchant"
            />
          </label>
          <p className="form-help">
            Same merchant ({entry.merchant}), payment type and currency, across
            all history. Receipt-linked payments are skipped. Categories,
            amounts and notes are kept.
          </p>
          <ErrorMessage message={error || preview.error} />
          {preview.loading ? (
            <Loading />
          ) : (
            preview.data && (
              <div aria-live="polite">
                <p>
                  {preview.data.count} other matching transactions will change.
                </p>
                {preview.data.examples.map((row) => (
                  <p className="form-help" key={row.id}>
                    {shortDate(row.booked_at)} ·{" "}
                    {row.description || entry.merchant} ·{" "}
                    {formatMoney(row.amount, row.currency)}
                  </p>
                ))}
              </div>
            )
          )}
          <button
            className="button secondary"
            disabled={
              disabled ||
              busy ||
              preview.loading ||
              Boolean(preview.error) ||
              !preview.data ||
              !count
            }
            onClick={() => void apply()}
          >
            {busy
              ? "Updating…"
              : `Mark ${count} transactions receipt ${value ? "not required" : "required"}`}
          </button>
        </>
      )}
    </div>
  );
}
