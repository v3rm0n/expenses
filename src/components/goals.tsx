"use client";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { decimalMoney, formatMoney, parseMoney } from "../lib/money";
import { monthLabel } from "../lib/dates";
import { normalize } from "../lib/classification";
import {
  emptyPlan,
  projectsDailyPace,
  type SpendingPlan,
  type SpendingPlanSnapshot,
  type FinancialOverview,
} from "../lib/spending-plan";
import type {
  BillMatchResult,
  RecurringCadence,
  RecurringCharge,
  RecurringOverview,
} from "../lib/recurring";
import {
  api,
  ApiError,
  useData,
  Loading,
  ErrorMessage,
  Badge,
  SectionTitle,
  TextLink,
  shortDate,
  type AppContext,
} from "./ui";
import { GoalProgress } from "./financial-overview";
import { ContributionHistory } from "./overview";
import { ISODateInput } from "./iso-date-input";

export function GoalsView({ context: ctx }: { context: AppContext }) {
  const { data, error, loading } = useData<FinancialOverview>(
    `financial-overview?month=${ctx.month}&currency=${ctx.currency}`,
    ctx.revision,
  );
  const [queuedBill, setQueuedBill] = useState<{
    seq: number;
    charge: RecurringCharge;
  } | null>(null);
  const [draftMatchKeys, setDraftMatchKeys] = useState<string[] | null>(null);
  const billsSectionRef = useRef<HTMLFieldSetElement | null>(null);

  const existingMatchKeys = useMemo(() => {
    if (draftMatchKeys !== null) return new Set(draftMatchKeys);
    return new Set(
      (data?.plan.bills ?? [])
        .map((bill) => normalize(bill.matchMerchant || bill.name))
        .filter(Boolean),
    );
  }, [draftMatchKeys, data?.plan.bills]);

  if (!data)
    return (
      <>
        <ErrorMessage message={error} />
        {loading && <Loading />}
      </>
    );
  return (
    <div className="view-stack">
      <ErrorMessage message={error} />
      <div className="overview-context">
        <span>
          {monthLabel(ctx.month)} · {ctx.currency}
        </span>
        <TextLink onClick={() => ctx.navigate("/")}>Back to overview</TextLink>
      </div>
      <section className="panel">
        <SectionTitle
          title="Investment and pension goals"
          description="Progress uses net bank contributions, not portfolio values. Annual targets are shared across this year; monthly plans are saved separately."
        />
        <GoalProgress data={data} currency={ctx.currency} />
      </section>
      <PlanForm
        key={`${ctx.month}-${ctx.currency}`}
        context={ctx}
        initial={data}
        billMatches={data.billMatches}
        queuedBill={queuedBill}
        billsSectionRef={billsSectionRef}
        onDraftMatchKeysChange={setDraftMatchKeys}
      />
      <RecurringChargesPanel
        context={ctx}
        existingMatchKeys={existingMatchKeys}
        onAddBill={(charge) => {
          setQueuedBill((previous) => ({
            seq: (previous?.seq ?? 0) + 1,
            charge,
          }));
          billsSectionRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        }}
      />
      <ContributionHistory
        context={ctx}
        months={Number(ctx.month.slice(5, 7))}
      />
    </div>
  );
}

const moneyFields = [
  "income",
  "spendingLimit",
  "buffer",
  "investmentMonthly",
  "pensionMonthly",
  "investmentAnnual",
  "pensionAnnual",
  "cashBalance",
] as const;
type MoneyField = (typeof moneyFields)[number];
type DraftBill = Omit<
  SpendingPlan["bills"][number],
  "amount" | "matchMerchant" | "matchPattern"
> & {
  amount: string;
  matchMerchant: string;
  matchPattern: string;
};
type Draft = Record<MoneyField, string> & {
  nextPayday: string;
  budgets: (Omit<SpendingPlan["budgets"][number], "amount"> & {
    amount: string;
  })[];
  bills: DraftBill[];
};
function draftFrom(plan: SpendingPlan, currency: string): Draft {
  const values = Object.fromEntries(
    moneyFields.map((field) => [
      field,
      plan[field] === null ? "" : decimalMoney(plan[field], currency),
    ]),
  ) as Record<MoneyField, string>;
  return {
    ...values,
    nextPayday: plan.nextPayday || "",
    budgets: plan.budgets.map((row) => ({
      ...row,
      amount: decimalMoney(row.amount, currency),
    })),
    bills: plan.bills.map((row) => ({
      ...row,
      amount: decimalMoney(row.amount, currency),
      matchMerchant: row.matchMerchant || "",
      matchPattern: row.matchPattern || "",
    })),
  };
}

function PlanForm({
  context: ctx,
  initial,
  billMatches,
  queuedBill,
  billsSectionRef,
  onDraftMatchKeysChange,
}: {
  context: AppContext;
  initial: SpendingPlanSnapshot;
  billMatches: BillMatchResult[];
  queuedBill: { seq: number; charge: RecurringCharge } | null;
  billsSectionRef: React.RefObject<HTMLFieldSetElement | null>;
  onDraftMatchKeysChange: (keys: string[]) => void;
}) {
  const spendingCategories = ctx.state.categories.filter(
    (category) => !["investments", "pension"].includes(category.id),
  );
  const [draft, setDraft] = useState(() =>
    draftFrom(initial.plan, ctx.currency),
  );
  const [revisions, setRevisions] = useState(initial.revisions);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const lastQueuedSeq = useRef(0);
  const matchByBillId = useMemo(
    () => new Map(billMatches.map((item) => [item.billId, item])),
    [billMatches],
  );

  useEffect(() => {
    onDraftMatchKeysChange(
      draft.bills
        .map((bill) => normalize(bill.matchMerchant || bill.name))
        .filter(Boolean),
    );
  }, [draft.bills, onDraftMatchKeysChange]);

  useEffect(() => {
    if (!queuedBill || queuedBill.seq === lastQueuedSeq.current) return;
    lastQueuedSeq.current = queuedBill.seq;
    const { charge } = queuedBill;
    const validCategory =
      charge.categoryId &&
      spendingCategories.some((category) => category.id === charge.categoryId)
        ? charge.categoryId
        : null;
    setDraft((previous) => ({
      ...previous,
      bills: [
        ...previous.bills,
        {
          id: crypto.randomUUID(),
          name: charge.merchant.slice(0, 100),
          amount: decimalMoney(charge.latestAmount, ctx.currency),
          dueDay: charge.expectedDueDay,
          status: "unpaid" as const,
          categoryId: validCategory,
          matchMerchant: charge.merchant,
          matchPattern: "",
        },
      ],
    }));
    setMessage(
      `Added ${charge.merchant} to bills. Review details and save your spending plan.`,
    );
  }, [queuedBill, ctx.currency, spendingCategories]);
  const update = (field: MoneyField | "nextPayday", value: string) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setMessage("");
  };
  const money = (value: string) => parseMoney(value || "0", ctx.currency);
  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setMessage("");
    setBusy(true);
    try {
      const fields = Object.fromEntries(
        moneyFields.map((field) => [
          field,
          ["income", "spendingLimit", "cashBalance"].includes(field) &&
          draft[field].trim() === ""
            ? null
            : money(draft[field]),
        ]),
      ) as Pick<SpendingPlan, MoneyField>;
      const plan: SpendingPlan = {
        ...fields,
        nextPayday: draft.nextPayday || null,
        budgets: draft.budgets.map((row) => ({
          ...row,
          amount: money(row.amount),
        })),
        bills: draft.bills.map((row) => ({
          id: row.id,
          name: row.name,
          amount: money(row.amount),
          dueDay: row.dueDay,
          status: row.status,
          categoryId: row.categoryId,
          matchMerchant: row.matchMerchant.trim() || null,
          matchPattern: row.matchPattern.trim() || null,
        })),
      };
      const saved = await api<SpendingPlanSnapshot>("spending-plan", {
        month: ctx.month,
        currency: ctx.currency,
        plan,
        revisions,
      });
      setRevisions(saved.revisions);
      setConflict(false);
      setMessage(
        "Plan saved. Overview estimates and goal progress are updated.",
      );
      ctx.refresh();
      ctx.notify("Spending plan saved.");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      setError(e instanceof Error ? e.message : "Could not save your plan.");
    } finally {
      setBusy(false);
    }
  }
  async function reloadPlan() {
    setBusy(true);
    try {
      const latest = await api<SpendingPlanSnapshot>(
        `spending-plan?month=${ctx.month}&currency=${ctx.currency}`,
      );
      setDraft(draftFrom(latest.plan, ctx.currency));
      setRevisions(latest.revisions);
      setConflict(false);
      setError(null);
      setMessage("Latest plan loaded.");
      ctx.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reload your plan.");
    } finally {
      setBusy(false);
    }
  }
  async function copyPrevious() {
    setError(null);
    setMessage("");
    setBusy(true);
    try {
      const date = new Date(`${ctx.month}-01T12:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() - 1);
      const result = await api<{ plan: SpendingPlan; saved: boolean }>(
        `spending-plan?month=${date.toISOString().slice(0, 7)}&currency=${ctx.currency}`,
      );
      if (!result.saved)
        throw new Error("No plan was saved for the previous month.");
      const plan = {
        ...emptyPlan(),
        ...result.plan,
        cashBalance: null,
        nextPayday: null,
        bills: result.plan.bills.map((bill) => ({
          ...bill,
          status: "unpaid" as const,
        })),
      };
      setDraft((previous) => ({
        ...draftFrom(plan, ctx.currency),
        investmentAnnual: previous.investmentAnnual,
        pensionAnnual: previous.pensionAnnual,
      }));
      setMessage(
        "Previous month copied. Check dates and amounts, then save this month’s plan.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not copy your plan.");
    } finally {
      setBusy(false);
    }
  }
  const field = (name: MoneyField, label: string, help?: string) => (
    <label>
      {label}
      <input
        aria-label={label}
        inputMode="decimal"
        value={draft[name]}
        onChange={(event) => update(name, event.target.value)}
        placeholder={
          name === "income" ||
          name === "spendingLimit" ||
          name === "cashBalance"
            ? "Optional"
            : "0.00"
        }
        disabled={busy}
      />
      {help && <small className="form-help">{help}</small>}
    </label>
  );
  return (
    <section className="panel">
      <SectionTitle
        title="Monthly spending plan"
        description={`${monthLabel(ctx.month)} · amounts in ${ctx.currency}. Only saved plans affect the overview.`}
        action={
          <button
            className="button subtle"
            type="button"
            disabled={busy}
            onClick={copyPrevious}
          >
            Copy previous month
          </button>
        }
      />
      <form className="spending-plan-form" onSubmit={save}>
        <ErrorMessage message={error} />
        {conflict && (
          <div className="notice">
            <p>
              Your draft is still here. Reloading replaces it with the latest
              saved values.
            </p>
            <button
              type="button"
              className="button subtle"
              disabled={busy}
              onClick={reloadPlan}
            >
              Reload latest plan
            </button>
          </div>
        )}
        {message && (
          <p className="notice" role="status">
            {message}
          </p>
        )}
        <fieldset disabled={busy}>
          <legend>Income and spending</legend>
          <div className="form-grid three">
            {field(
              "income",
              "Expected take-home income",
              "Total income for this month, including what you have already received.",
            )}
            {field(
              "spendingLimit",
              "Monthly living-expense limit",
              "Optional cap. The overview uses the lower of this cap and what income can support.",
            )}
            {field(
              "buffer",
              "Cash buffer",
              "Reserve this amount in addition to your contribution targets.",
            )}
          </div>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>Contribution targets</legend>
          <div className="form-grid">
            {field("investmentMonthly", "Monthly investment target")}
            {field("pensionMonthly", "Monthly pension target")}
            {field(
              "investmentAnnual",
              `Investment target for ${ctx.month.slice(0, 4)}`,
            )}
            {field(
              "pensionAnnual",
              `Pension target for ${ctx.month.slice(0, 4)}`,
            )}
          </div>
          <p className="form-help">
            The overview reserves the larger of your monthly target and the
            monthly pace needed to complete your annual target. Money returned
            reduces progress.
          </p>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>Category limits</legend>
          <p className="form-help">
            Enable daily pace only for spending that repeats throughout the
            month. Everyday categories use daily pace by default; fixed bills
            and occasional purchases count once.
          </p>
          <div className="plan-rows">
            {draft.budgets.map((row, index) => (
              <div className="budget-edit-row" key={index}>
                <label>
                  Category
                  <select
                    aria-label={`Budget category ${index + 1}`}
                    value={row.categoryId}
                    onChange={(event) =>
                      setDraft((previous) => ({
                        ...previous,
                        budgets: previous.budgets.map((item, i) =>
                          i === index
                            ? { ...item, categoryId: event.target.value }
                            : item,
                        ),
                      }))
                    }
                  >
                    {spendingCategories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Monthly limit
                  <input
                    aria-label={`Budget amount ${index + 1}`}
                    inputMode="decimal"
                    required
                    value={row.amount}
                    onChange={(event) =>
                      setDraft((previous) => ({
                        ...previous,
                        budgets: previous.budgets.map((item, i) =>
                          i === index
                            ? { ...item, amount: event.target.value }
                            : item,
                        ),
                      }))
                    }
                  />
                </label>
                <label className="plan-checkbox">
                  <input
                    type="checkbox"
                    checked={row.flexible}
                    onChange={(event) =>
                      setDraft((previous) => ({
                        ...previous,
                        budgets: previous.budgets.map((item, i) =>
                          i === index
                            ? { ...item, flexible: event.target.checked }
                            : item,
                        ),
                      }))
                    }
                  />
                  Project daily spending pace
                </label>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Remove budget ${index + 1}`}
                  onClick={() =>
                    setDraft((previous) => ({
                      ...previous,
                      budgets: previous.budgets.filter((_, i) => i !== index),
                    }))
                  }
                >
                  <Trash2 size={17} />
                </button>
              </div>
            ))}
          </div>
          <button
            className="button subtle"
            type="button"
            disabled={draft.budgets.length >= spendingCategories.length}
            onClick={() => {
              const category = spendingCategories.find(
                (category) =>
                  !draft.budgets.some((row) => row.categoryId === category.id),
              );
              if (category)
                setDraft((previous) => ({
                  ...previous,
                  budgets: [
                    ...previous.budgets,
                    {
                      categoryId: category.id,
                      amount: "",
                      flexible: projectsDailyPace(category.id),
                    },
                  ],
                }));
            }}
          >
            <Plus size={16} />
            Add category limit
          </button>
        </fieldset>
        <fieldset disabled={busy} ref={billsSectionRef}>
          <legend>Bills and recurring commitments</legend>
          <p className="form-help">
            Add bills you expect this month. Optionally set a merchant name (and
            description pattern) to auto-match booked or pending payments so
            they are not reserved twice. Manual Booked or Pending status is
            always respected.
          </p>
          <div className="plan-rows">
            {draft.bills.map((bill, index) => {
              const change = (values: Partial<Draft["bills"][number]>) =>
                setDraft((previous) => ({
                  ...previous,
                  bills: previous.bills.map((item, i) =>
                    i === index ? { ...item, ...values } : item,
                  ),
                }));
              const match = matchByBillId.get(bill.id);
              return (
                <div className="bill-edit-card" key={bill.id}>
                  <div className="bill-edit-row">
                    <label>
                      Bill name
                      <input
                        required
                        maxLength={100}
                        aria-label={`Bill name ${index + 1}`}
                        value={bill.name}
                        onChange={(event) =>
                          change({ name: event.target.value })
                        }
                      />
                    </label>
                    <label>
                      Amount
                      <input
                        required
                        inputMode="decimal"
                        aria-label={`Bill amount ${index + 1}`}
                        value={bill.amount}
                        onChange={(event) =>
                          change({ amount: event.target.value })
                        }
                      />
                    </label>
                    <label>
                      Due day
                      <input
                        type="number"
                        required
                        min={1}
                        max={31}
                        aria-label={`Bill due day ${index + 1}`}
                        value={bill.dueDay}
                        onChange={(event) =>
                          change({ dueDay: Number(event.target.value) })
                        }
                      />
                    </label>
                    <label>
                      Category
                      <select
                        aria-label={`Bill category ${index + 1}`}
                        value={bill.categoryId || ""}
                        onChange={(event) =>
                          change({ categoryId: event.target.value || null })
                        }
                      >
                        <option value="">Not assigned</option>
                        {spendingCategories.map((category) => (
                          <option key={category.id} value={category.id}>
                            {category.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Payment status
                      <select
                        aria-label={`Bill status ${index + 1}`}
                        value={bill.status}
                        onChange={(event) =>
                          change({
                            status: event.target
                              .value as SpendingPlan["bills"][number]["status"],
                          })
                        }
                      >
                        <option value="unpaid">Unpaid</option>
                        <option value="pending">Pending in app</option>
                        <option value="paid">Booked in app</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove bill ${index + 1}`}
                      onClick={() =>
                        setDraft((previous) => ({
                          ...previous,
                          bills: previous.bills.filter(
                            (item) => item.id !== bill.id,
                          ),
                        }))
                      }
                    >
                      <Trash2 size={17} />
                    </button>
                  </div>
                  <div className="bill-match-row">
                    <label>
                      Match merchant
                      <input
                        maxLength={200}
                        aria-label={`Bill match merchant ${index + 1}`}
                        placeholder="Optional, e.g. Spotify"
                        value={bill.matchMerchant}
                        onChange={(event) =>
                          change({ matchMerchant: event.target.value })
                        }
                      />
                    </label>
                    <label>
                      Match pattern
                      <input
                        maxLength={200}
                        aria-label={`Bill match pattern ${index + 1}`}
                        placeholder="Optional description text"
                        value={bill.matchPattern}
                        onChange={(event) =>
                          change({ matchPattern: event.target.value })
                        }
                      />
                    </label>
                  </div>
                  {match?.autoMatched && (
                    <div className="bill-match-status">
                      <Badge
                        variant={
                          match.effectiveStatus === "paid"
                            ? "success"
                            : "warning"
                        }
                      >
                        {match.effectiveStatus === "paid"
                          ? "Auto-paid"
                          : "Auto-pending"}
                      </Badge>
                      <span>
                        Matched{" "}
                        {match.matchedAmount !== null
                          ? formatMoney(match.matchedAmount, ctx.currency)
                          : ""}
                        {match.matchedDate
                          ? ` on ${shortDate(match.matchedDate)}`
                          : ""}
                        {match.matchedMerchant
                          ? ` · ${match.matchedMerchant}`
                          : ""}
                      </span>
                      {match.transactionId && (
                        <button
                          type="button"
                          className="inline-link"
                          onClick={() =>
                            ctx.navigate(
                              `/transactions/${match.transactionId}?returnTo=/goals`,
                            )
                          }
                        >
                          View payment
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <button
            className="button subtle"
            type="button"
            onClick={() =>
              setDraft((previous) => ({
                ...previous,
                bills: [
                  ...previous.bills,
                  {
                    id: crypto.randomUUID(),
                    name: "",
                    amount: "",
                    dueDay: 1,
                    status: "unpaid" as const,
                    categoryId: null,
                    matchMerchant: "",
                    matchPattern: "",
                  },
                ],
              }))
            }
          >
            <Plus size={16} />
            Add bill
          </button>
        </fieldset>
        <fieldset disabled={busy}>
          <legend>Cash before payday</legend>
          <div className="form-grid">
            {field(
              "cashBalance",
              "Cash balance before pending payments",
              "Optional booked balance across cash and spending accounts. Update it as money moves; excludes investments.",
            )}
            <label>
              Next payday
              <ISODateInput
                value={draft.nextPayday}
                min={`${ctx.month}-01`}
                onChange={(event) => update("nextPayday", event.target.value)}
              />
            </label>
          </div>
          <p className="form-help">
            The cash check deducts outgoing pending payments, recorded bills due
            before payday, and your buffer. It checks current liquidity
            separately from this month’s spending allowance.
          </p>
        </fieldset>
        <div className="plan-save">
          <span className="muted small">
            Plans are saved per month and currency. Annual goals apply to the
            whole selected year.
          </span>
          <button
            type="submit"
            className="button primary"
            disabled={busy || conflict}
          >
            {busy ? "Saving…" : "Save spending plan"}
          </button>
        </div>
      </form>
    </section>
  );
}

function cadenceLabel(cadence: RecurringCadence): string {
  return cadence === "monthly"
    ? "Monthly"
    : cadence === "quarterly"
      ? "Quarterly"
      : "Yearly";
}

function RecurringChargesPanel({
  context: ctx,
  existingMatchKeys,
  onAddBill,
}: {
  context: AppContext;
  existingMatchKeys: Set<string>;
  onAddBill: (charge: RecurringCharge) => void;
}) {
  const { data, error, loading } = useData<RecurringOverview>(
    `recurring?currency=${ctx.currency}&month=${ctx.month}`,
    ctx.revision,
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showDismissed, setShowDismissed] = useState(false);

  const categoryById = useMemo(
    () =>
      new Map(ctx.state.categories.map((category) => [category.id, category])),
    [ctx.state.categories],
  );

  async function toggleDismiss(key: string, dismissed: boolean) {
    setBusyKey(key);
    setActionError(null);
    try {
      await api("recurring/dismiss", { key, dismissed });
      ctx.refresh();
      ctx.notify(
        dismissed
          ? "Recurring suggestion dismissed."
          : "Recurring suggestion restored.",
      );
    } catch (e) {
      setActionError(
        e instanceof Error
          ? e.message
          : "Could not update recurring suggestion.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="panel">
      <SectionTitle
        title="Recurring charges & subscriptions"
        description={
          data
            ? data.items.length
              ? `${data.items.length} detected in ${ctx.currency} · ${formatMoney(data.totalMonthlyCost, ctx.currency)}/mo estimated`
              : `No recurring charges detected in ${ctx.currency} history yet.`
            : "Analyzing booked expense history for recurring subscriptions and bills."
        }
      />
      <ErrorMessage message={error || actionError} />
      {loading && !data && <Loading />}
      {data && data.items.length > 0 && (
        <div className="recurring-list">
          {data.items.map((item) => {
            const category = item.categoryId
              ? categoryById.get(item.categoryId)
              : undefined;
            const inBills = existingMatchKeys.has(item.key);
            return (
              <div className="recurring-row" key={item.key}>
                <div className="recurring-info">
                  <div className="recurring-title">
                    <strong>{item.merchant}</strong>
                    <Badge>{cadenceLabel(item.cadence)}</Badge>
                    {category && (
                      <Badge>
                        <i style={{ background: category.color }} />
                        {category.name}
                      </Badge>
                    )}
                    {item.priceChanged && item.priceChangeAmount !== null && (
                      <Badge
                        variant={
                          item.priceChangeAmount > 0 ? "warning" : "success"
                        }
                      >
                        {item.priceChangeAmount > 0 ? "+" : ""}
                        {formatMoney(item.priceChangeAmount, ctx.currency)}
                        {item.priceChangePercent !== null
                          ? ` (${item.priceChangePercent > 0 ? "+" : ""}${item.priceChangePercent}%)`
                          : ""}
                      </Badge>
                    )}
                  </div>
                  <small className="recurring-meta">
                    Last {shortDate(item.lastDate)} · Next expected{" "}
                    {shortDate(item.nextExpectedDate)} · {item.occurrences}{" "}
                    charges
                  </small>
                </div>
                <div className="recurring-actions">
                  <div className="recurring-amount">
                    <strong>
                      {formatMoney(item.latestAmount, ctx.currency)}
                    </strong>
                    {item.cadence !== "monthly" ? (
                      <small>
                        {formatMoney(item.monthlyCost, ctx.currency)}/mo
                      </small>
                    ) : item.latestAmount !== item.typicalAmount ? (
                      <small>
                        Typical {formatMoney(item.typicalAmount, ctx.currency)}
                      </small>
                    ) : null}
                  </div>
                  <div className="recurring-buttons">
                    {inBills ? (
                      <Badge variant="success">In bills</Badge>
                    ) : (
                      <button
                        type="button"
                        className="button subtle"
                        onClick={() => onAddBill(item)}
                      >
                        <Plus size={15} />
                        Add to bills
                      </button>
                    )}
                    <button
                      type="button"
                      className="button subtle"
                      disabled={busyKey === item.key}
                      onClick={() => toggleDismiss(item.key, true)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {data && data.items.length === 0 && (
        <p className="planning-empty">
          Charges that repeat monthly, quarterly, or yearly across your booked
          expenses will appear here so you can track price changes or add them
          to your bills.
        </p>
      )}
      {data && data.dismissed.length > 0 && (
        <div className="recurring-dismissed-section">
          <button
            type="button"
            className="inline-link"
            onClick={() => setShowDismissed((value) => !value)}
          >
            {showDismissed ? "Hide" : "Show"} dismissed suggestions (
            {data.dismissed.length})
          </button>
          {showDismissed && (
            <div className="recurring-list is-dismissed">
              {data.dismissed.map((item) => (
                <div className="recurring-row" key={item.key}>
                  <div className="recurring-info">
                    <div className="recurring-title">
                      <strong>{item.merchant}</strong>
                      <Badge>{cadenceLabel(item.cadence)}</Badge>
                    </div>
                    <small className="recurring-meta">
                      {formatMoney(item.typicalAmount, ctx.currency)} · Last{" "}
                      {shortDate(item.lastDate)}
                    </small>
                  </div>
                  <div className="recurring-actions">
                    <button
                      type="button"
                      className="button subtle"
                      disabled={busyKey === item.key}
                      onClick={() => toggleDismiss(item.key, false)}
                    >
                      <RotateCcw size={14} />
                      Restore
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
