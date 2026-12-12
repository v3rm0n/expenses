"use client";
import {
  ArrowUpRight,
  CalendarDays,
  Landmark,
  Target,
  TrendingUp,
  WalletCards,
} from "lucide-react";
import { monthLabel } from "../lib/dates";
import { amountFormatter } from "../lib/amount-display";
import { earnSpendSummary } from "../lib/spending-analysis";
import type { FinancialOverview } from "../lib/spending-plan";
import {
  useData,
  Loading,
  ErrorMessage,
  Badge,
  SectionTitle,
  TextLink,
  dateTime,
  shortDate,
  type AppContext,
} from "./ui";

export function GoalProgress({
  data,
  currency,
  percentages = false,
}: {
  data: FinancialOverview;
  currency: string;
  percentages?: boolean;
}) {
  return (
    <div className="goal-cards">
      {(["investment", "pension"] as const).map((kind) => {
        const goal = data.outlook[kind];
        const fmt = amountFormatter(currency, percentages, goal.target);
        const annualFmt = amountFormatter(currency, percentages, goal.annual);
        const statusLabel =
          goal.target > 0
            ? goal.remaining === 0
              ? goal.net >= goal.target
                ? "Funded"
                : "Pending completion"
              : "Contribution needed"
            : goal.annual > 0
              ? "Annual goal funded"
              : "No target set";
        const statusVariant =
          goal.target > 0
            ? goal.remaining === 0
              ? "success"
              : "warning"
            : goal.annual > 0
              ? "success"
              : "neutral";
        return (
          <article className="goal-card" key={kind}>
            <div className="goal-heading">
              {kind === "investment" ? (
                <TrendingUp size={16} />
              ) : (
                <Landmark size={16} />
              )}
              <h3>{kind === "investment" ? "Investments" : "Pension"}</h3>
              <Badge variant={statusVariant}>{statusLabel}</Badge>
            </div>
            <p className="goal-amount">
              <strong>{fmt(goal.net)}</strong>
              <span>
                {goal.target > 0
                  ? ` / ${fmt(goal.target)} this month`
                  : " contributed this month"}
              </span>
            </p>
            <div
              className="progress"
              role="progressbar"
              aria-label={`${kind === "investment" ? "Investment" : "Pension"} monthly progress`}
              aria-valuenow={Math.round(goal.monthlyPercent)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <i style={{ width: `${goal.monthlyPercent}%` }} />
            </div>
            <p className="form-help">
              {goal.target > 0
                ? `${fmt(goal.remaining)} still to contribute`
                : goal.annual > 0
                  ? "Annual goal reached. Add a monthly target to keep contributing."
                  : "Set a monthly or annual contribution target."}
              {goal.pending > 0 && ` · ${fmt(goal.pending)} pending`}
            </p>
            {goal.annual > 0 && (
              <>
                <p className="goal-annual">
                  {annualFmt(goal.yearNet)} / {annualFmt(goal.annual)} in{" "}
                  {data.month.slice(0, 4)}
                </p>
                <div
                  className="progress"
                  role="progressbar"
                  aria-label={`${kind === "investment" ? "Investment" : "Pension"} annual progress`}
                  aria-valuenow={Math.round(goal.annualPercent)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <i style={{ width: `${goal.annualPercent}%` }} />
                </div>
                <p className="form-help">
                  {annualFmt(goal.annualRemaining)} remaining this year ·
                  monthly target includes the pace needed to reach it.
                </p>
              </>
            )}
          </article>
        );
      })}
    </div>
  );
}

export function FinancialOverviewView({
  context: ctx,
}: {
  context: AppContext;
}) {
  const { data, error, loading } = useData<FinancialOverview>(
    `financial-overview?month=${ctx.month}&currency=${ctx.currency}`,
    ctx.revision,
    30000,
  );
  if (!data)
    return (
      <>
        <ErrorMessage message={error} />
        {loading && <Loading />}
      </>
    );
  const outlook = data.outlook;
  const percentages = ctx.showPercentages ?? false;
  const base =
    outlook.incomeBasis && outlook.incomeBasis > 0
      ? outlook.incomeBasis
      : outlook.spendingLimit && outlook.spendingLimit > 0
        ? outlook.spendingLimit
        : Math.max(0, data.spending);
  const fmt = amountFormatter(ctx.currency, percentages, base);
  const baseLabel =
    outlook.incomeBasis && outlook.incomeBasis > 0
      ? "monthly income basis"
      : outlook.spendingLimit && outlook.spendingLimit > 0
        ? "monthly spending limit"
        : "monthly net spending";
  const current = outlook.status === "current";
  const bankCash = data.bankCash;
  const excludedWallets = bankCash
    ? bankCash.inactive + bankCash.stale + bankCash.missing
    : 0;
  const balanceIssues = [
    bankCash?.missing ? `${bankCash.missing} missing or failed` : null,
    bankCash?.stale ? `${bankCash.stale} stale` : null,
    bankCash?.inactive ? `${bankCash.inactive} unlinked or inactive` : null,
  ]
    .filter(Boolean)
    .join(", ");

  const past = outlook.status === "past";
  const allowance = outlook.allowance;
  const overrun = outlook.forecastOverrun ?? 0;
  const bankAccounts = ctx.state.accounts.filter(
    (account) =>
      account.source === "bank" &&
      !account.ignored &&
      (!account.currency || account.currency === ctx.currency),
  );
  const syncs = bankAccounts
    .flatMap((account) => (account.last_sync_at ? [account.last_sync_at] : []))
    .sort();
  const stale =
    current &&
    bankAccounts.some(
      (account) =>
        !account.last_sync_at ||
        Date.now() - new Date(account.last_sync_at).getTime() > 48 * 3600000,
    );
  const categories = outlook.categories
    .filter((row) => row.amount !== 0 || row.budget !== null || row.overrun > 0)
    .slice(0, 5);
  const query = `from=${ctx.month}-01&to=${ctx.month}-${String(outlook.days).padStart(2, "0")}&currency=${ctx.currency}`;
  const trendSummary = earnSpendSummary(data.trend);
  const trendFmt = amountFormatter(
    ctx.currency,
    percentages,
    Math.max(0, trendSummary.income),
  );
  const trendMax = Math.max(
    1,
    ...data.trend.map((point) => Math.abs(point.income - point.spending)),
  );
  const forecastActive = current && outlook.elapsed >= 3;
  const billMatchById = new Map(
    (data.billMatches ?? []).map((item) => [item.billId, item]),
  );
  const matchedPendingBills = !past
    ? data.plan.bills.flatMap((bill) => {
        const match = billMatchById.get(bill.id);
        return match?.transactionId && match.effectiveStatus === "pending"
          ? [{ bill, match }]
          : [];
      })
    : [];
  const autoMatchedPaidCount = (data.billMatches ?? []).filter(
    (item) => item.autoMatched && item.effectiveStatus === "paid",
  ).length;
  return (
    <div className="view-stack financial-overview">
      <ErrorMessage message={error} />
      {percentages && (
        <p className="muted small" role="status">
          Amounts are percentages of {baseLabel}. Goals use their monthly or
          annual targets; history uses each month’s income. — means no positive
          base is available.
        </p>
      )}
      <div className="overview-context">
        <span>
          {monthLabel(ctx.month)} ·{" "}
          {past
            ? "Completed month"
            : current
              ? `${outlook.remainingDays} days remaining`
              : "Planned month"}
        </span>
        <TextLink onClick={() => ctx.navigate("/goals")}>
          Edit spending plan
        </TextLink>
      </div>
      {!bankAccounts.length && (
        <div className="notice subtle">
          <span>
            Connect your bank for a fuller overview, or keep recording cash
            entries.
          </span>
          <TextLink onClick={() => ctx.navigate("/connections")}>
            Connect a bank
          </TextLink>
        </div>
      )}
      <section
        className={`allowance-panel ${allowance !== null && allowance < 0 ? "is-negative" : ""}`}
        aria-label="Spending allowance"
      >
        <div>
          <span className="eyebrow">
            {past
              ? "Month-end spending headroom"
              : "Remaining spending allowance"}
          </span>
          <h2>
            {allowance === null
              ? "No spending plan set"
              : allowance < 0
                ? `${fmt(-allowance)} short of your plan`
                : `${fmt(allowance)} ${past ? "under your limit" : "left to spend"}`}
          </h2>
          <p>
            {allowance === null
              ? "Set expected take-home income, bills, and contribution targets to see what you can afford."
              : outlook.incomeBasis === null
                ? "Budget headroom only. Set expected income to check affordability and contribution goals."
                : "After reserving your contribution targets, unpaid bills, pending spending, and a buffer."}
          </p>
        </div>
        {!past && outlook.dailyAllowance !== null && (
          <div className="allowance-pace">
            <strong>
              {fmt(outlook.dailyAllowance * Math.min(7, outlook.allowanceDays))}
            </strong>
            <span>
              {outlook.allowanceDays === 1
                ? "for today"
                : `for the next ${Math.min(7, outlook.allowanceDays)} days${current ? ", including today" : ""}`}
            </span>
            <small>{fmt(outlook.dailyAllowance)} per day</small>
          </div>
        )}
      </section>
      {current &&
        outlook.cashBeforePayday !== null &&
        outlook.cashBeforePayday < 0 && (
          <div className="notice planning-warning">
            <p>
              Your recorded cash balance is {fmt(-outlook.cashBeforePayday)}{" "}
              short of bills, pending payments, and buffer before payday. The
              monthly allowance includes expected income that may not have
              arrived yet.
            </p>
          </div>
        )}
      {!data.saved && (
        <div className="notice subtle">
          <span>
            {data.inheritedFrom
              ? `Using your ${monthLabel(data.inheritedFrom)} spending plan as a starting point (bills reset to unpaid).`
              : "No plan saved for this month. Figures use received income and recorded spending until you add a plan."}
          </span>
          <TextLink onClick={() => ctx.navigate("/goals")}>
            {data.inheritedFrom ? "Review & save plan" : "Set up this month"}
          </TextLink>
        </div>
      )}
      <div className="metric-grid financial-metrics">
        <OverviewMetric
          label="Living expenses"
          amount={data.spending}
          formatAmount={fmt}
          caption={`${fmt(data.income)} income received · refunds included`}
          icon={<ArrowUpRight size={16} />}
        />
        <OverviewMetric
          label="Surplus before contributions"
          amount={outlook.surplus}
          formatAmount={fmt}
          caption="Received income minus living expenses"
          icon={<WalletCards size={16} />}
        />
        <OverviewMetric
          label="Remaining after contributions"
          amount={outlook.afterContributions}
          formatAmount={fmt}
          caption="Actual surplus after net investments and pension"
          icon={<Target size={16} />}
        />
        <OverviewMetric
          label={past ? "Spending limit" : "Expected month-end spending"}
          amount={
            past
              ? outlook.spendingLimit
              : forecastActive
                ? outlook.forecastSpending
                : null
          }
          formatAmount={fmt}
          caption={
            past
              ? "Income and goal commitments, capped by your limit"
              : forecastActive
                ? outlook.spendingLimit === null
                  ? "Estimate · set income or a limit to check your pace"
                  : overrun > 0
                    ? `Estimate · ${fmt(overrun)} over your limit`
                    : `Estimate · ${fmt(outlook.spendingLimit - outlook.forecastSpending)} under your limit`
                : current
                  ? "Forecast starts after three days of this month"
                  : "Forecast available once this month is underway"
          }
          icon={<CalendarDays size={16} />}
        />
      </div>
      {current && forecastActive && (
        <p className="form-help">
          Forecast: {fmt(data.spending)} spent + {fmt(data.pending.spending)}{" "}
          pending + {fmt(outlook.unpaidTotal)} unpaid bills +{" "}
          {fmt(outlook.variableRemaining)} remaining everyday spending.{" "}
          {fmt(outlook.excludedFromPace)} of recorded spending is excluded from
          daily pace.
        </p>
      )}
      {current && forecastActive && outlook.forecastRemaining !== null && (
        <div className={`notice ${overrun > 0 ? "planning-warning" : ""}`}>
          <p>
            {overrun > 0
              ? `At the current pace, reduce remaining spending by ${fmt(overrun)} to stay within your limit.`
              : "Your current spending pace fits your income and contribution plan."}{" "}
            Estimated month-end balance from this month’s income after goals and
            buffer: <strong>{fmt(outlook.forecastRemaining)}</strong>.
          </p>
        </div>
      )}
      <section className="panel">
        <SectionTitle
          title="Goal progress"
          description="Net contributions, including money returned. Targets stay visible even before your first contribution."
          action={
            <TextLink onClick={() => ctx.navigate("/goals")}>
              Manage goals
            </TextLink>
          }
        />
        <GoalProgress
          data={data}
          currency={ctx.currency}
          percentages={percentages}
        />
      </section>
      <div className="planning-columns">
        <section className="panel">
          <SectionTitle
            title="Where to adjust spending"
            description={planDescription(data)}
            action={
              <TextLink onClick={() => ctx.navigate("/analysis")}>
                Spending analysis
              </TextLink>
            }
          />
          {categories.length ? (
            <div className="planning-category-list">
              {categories.map((row) => (
                <button
                  key={row.id}
                  onClick={() =>
                    ctx.navigate(
                      `/transactions?category=${row.id}&status=BOOK&${query}`,
                    )
                  }
                >
                  <div className="planning-category-heading">
                    <span>
                      <i style={{ background: row.color }} />
                      {row.name}
                      {!row.flexible && <small> · counted once</small>}
                    </span>
                    <strong>{fmt(row.amount)}</strong>
                  </div>
                  <div className="planning-category-caption">
                    <span>
                      {row.budget === null
                        ? "No category limit"
                        : `${fmt(row.budget)} budget`}
                    </span>
                    <span className={row.overrun > 0 ? "negative" : "muted"}>
                      {row.overrun > 0
                        ? `${fmt(row.overrun)} ${current ? "projected over" : "over"}`
                        : row.budget !== null
                          ? `${fmt(Math.max(0, row.budget - row.amount))} unspent`
                          : current
                            ? `${fmt(row.projected)} projected`
                            : "Booked spending"}
                    </span>
                  </div>
                  {row.budget !== null && row.budget > 0 && (
                    <div className="progress">
                      <i
                        style={{
                          width: `${Math.max(0, Math.min(100, (row.amount / row.budget) * 100))}%`,
                          background:
                            row.overrun > 0 ? "var(--danger)" : undefined,
                        }}
                      />
                    </div>
                  )}
                </button>
              ))}
            </div>
          ) : (
            <p className="planning-empty">
              Record expenses or add category limits to see where to adjust.
            </p>
          )}
          {!data.plan.budgets.length && (
            <div className="planning-footer">
              <TextLink onClick={() => ctx.navigate("/goals")}>
                Add category limits
              </TextLink>
            </div>
          )}
        </section>
        <section className="panel">
          <SectionTitle
            title={past ? "Recorded commitments" : "Upcoming commitments"}
            description="Bills are reserved in their due month. Review uncertain payment matches in Goals."
            action={
              <TextLink onClick={() => ctx.navigate("/goals")}>
                Manage bills
              </TextLink>
            }
          />
          <div className="commitment-list">
            {outlook.unpaidBills.map((bill) => (
              <div key={bill.id}>
                <div>
                  <strong>{bill.name}</strong>
                  <small>
                    {shortDate(bill.date)}
                    {billMatchById.get(bill.id)?.review
                      ? " · review payment in Goals"
                      : current && bill.date < data.today
                        ? " · overdue or not marked paid"
                        : ""}
                  </small>
                </div>
                <strong>{fmt(bill.amount)}</strong>
              </div>
            ))}
            {matchedPendingBills.map(({ bill, match }) => (
              <div key={bill.id} className="commitment-auto-pending">
                <div>
                  <span className="commitment-title">
                    <strong>{bill.name}</strong>
                    <Badge variant="warning">
                      {match.autoMatched
                        ? "Pending · auto-matched"
                        : "Pending · linked"}
                    </Badge>
                  </span>
                  <small>
                    {match.matchedDate
                      ? shortDate(match.matchedDate)
                      : "Pending payment"}{" "}
                    · included in pending spending
                    {match.transactionId && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="inline-link"
                          onClick={() =>
                            ctx.navigate(
                              `/transactions/${match.transactionId}?returnTo=/`,
                            )
                          }
                        >
                          View payment
                        </button>
                      </>
                    )}
                  </small>
                </div>
                <strong>{fmt(match.matchedAmount ?? bill.amount)}</strong>
              </div>
            ))}
            {!past && outlook.investment.remaining > 0 && (
              <div>
                <div>
                  <strong>Investment contribution</strong>
                  <small>Remaining goal this month</small>
                </div>
                <strong>{fmt(outlook.investment.remaining)}</strong>
              </div>
            )}
            {!past && outlook.pension.remaining > 0 && (
              <div>
                <div>
                  <strong>Pension contribution</strong>
                  <small>Remaining goal this month</small>
                </div>
                <strong>{fmt(outlook.pension.remaining)}</strong>
              </div>
            )}
            {!outlook.unpaidBills.length &&
              !matchedPendingBills.length &&
              (past ||
                outlook.investment.remaining + outlook.pension.remaining ===
                  0) && (
                <p className="planning-empty">
                  {past
                    ? "See your plan for this month’s bill checklist."
                    : autoMatchedPaidCount > 0
                      ? "All recorded bills for this month have been matched to payments."
                      : "No unpaid commitments recorded. Add bills to make your allowance more complete."}
                </p>
              )}
          </div>
          {autoMatchedPaidCount > 0 && (
            <p className="planning-footer muted">
              {autoMatchedPaidCount}{" "}
              {autoMatchedPaidCount === 1 ? "bill" : "bills"} auto-matched as
              paid this month.
            </p>
          )}
          {current && (
            <div
              className={`cash-check ${outlook.cashBeforePayday !== null && outlook.cashBeforePayday < 0 ? "planning-warning" : ""}`}
            >
              <strong>
                Cash check
                {data.plan.nextPayday && data.plan.nextPayday >= data.today
                  ? ` before ${shortDate(data.plan.nextPayday)}`
                  : " this month"}
              </strong>
              <p>
                {outlook.cashBeforePayday === null
                  ? "Add your booked cash balance and next payday to check coverage."
                  : outlook.cashBeforePayday < 0
                    ? `${fmt(-outlook.cashBeforePayday)} short for recorded bills, pending payments, and buffer.`
                    : `${fmt(outlook.cashBeforePayday)} left after recorded bills, pending payments, and buffer.`}
              </p>
              <small>
                {bankCash?.included
                  ? `Using ${excludedWallets ? "partial bank balances" : "bank balances"} refreshed since ${dateTime(bankCash.refreshedAt, ctx.state.timeZone)}. `
                  : data.cashBalanceSource === "manual" && data.cashUpdatedAt
                    ? `Cash balance entered ${dateTime(data.cashUpdatedAt, ctx.state.timeZone)}. `
                    : ""}
                {excludedWallets > 0 && `Wallets excluded: ${balanceIssues}. `}
                {!!bankCash?.available &&
                  "For wallets that only report an available balance, the check assumes the bank already deducted their holds. Coverage may differ if the bank handles holds another way. "}
                This check excludes income not yet received and contributions
                without a due date.
                {data.plan.nextPayday &&
                  data.plan.nextPayday < data.today &&
                  " Your recorded payday has passed; update it. Until then, all unpaid bills this month are reserved."}
              </small>
            </div>
          )}
        </section>
      </div>
      <section className="panel">
        <SectionTitle
          title="Recent spending balance"
          description="Income minus living expenses each month, before contributions."
          action={
            <TextLink onClick={() => ctx.navigate("/analysis")}>
              Explore history
            </TextLink>
          }
        />
        {trendSummary.activeMonths > 0 && (
          <div
            className={`notice ${trendSummary.surplus < 0 ? "planning-warning" : ""}`}
          >
            <p>
              <strong>
                {trendSummary.months}-month total:{" "}
                {trendSummary.surplus < 0
                  ? `${trendFmt(-trendSummary.surplus)} overspent`
                  : `${trendFmt(trendSummary.surplus)} surplus`}
              </strong>{" "}
              ({trendFmt(trendSummary.income)} earned ·{" "}
              {trendFmt(trendSummary.spending)} living expenses
              {trendSummary.spendingRate !== null &&
                trendSummary.savingsRate !== null &&
                ` · ${trendSummary.spendingRate.toFixed(1)}% of income spent · ${trendSummary.savingsRate.toFixed(1)}% saved`}
              ).
            </p>
          </div>
        )}
        <div className="surplus-trend">
          {data.trend.map((point) => {
            const surplus = point.income - point.spending;
            const width = (Math.abs(surplus) / trendMax) * 48;
            return (
              <button
                key={point.month}
                onClick={() => ctx.setMonth(point.month)}
              >
                <span>
                  {monthLabel(point.month, true)}
                  {point.month === data.today.slice(0, 7) ? " · so far" : ""}
                </span>
                <span className="surplus-track" aria-hidden="true">
                  <i
                    className={surplus < 0 ? "deficit" : ""}
                    style={{
                      left: `${surplus < 0 ? 50 - width : 50}%`,
                      width: `${width}%`,
                    }}
                  />
                </span>
                <strong className={surplus < 0 ? "negative" : ""}>
                  {amountFormatter(
                    ctx.currency,
                    percentages,
                    Math.max(0, point.income),
                  )(surplus)}
                </strong>
              </button>
            );
          })}
        </div>
        {data.comparison && outlook.status !== "future" && (
          <p className="planning-footer muted">
            Spending is{" "}
            {fmt(Math.abs(data.spending - data.comparison.spending))}{" "}
            {data.spending > data.comparison.spending ? "above" : "below"} the
            average of {data.comparison.months} earlier{" "}
            {current
              ? `months through day ${outlook.elapsed}`
              : "completed months"}{" "}
            with imported activity.
          </p>
        )}
      </section>
      {(data.uncategorized.count > 0 ||
        data.unallocatedCash > 0 ||
        (current && data.pending.count > 0)) && (
        <div className="notice planning-data-note">
          <strong>Figures may change</strong>
          <span>
            {data.uncategorized.count > 0 &&
              `${fmt(data.uncategorized.amount)} in ${data.uncategorized.count} uncategorized payments. `}
            {data.unallocatedCash > 0 &&
              `${fmt(data.unallocatedCash)} in cash still needs allocation; it is not counted as spending until purchases are recorded. `}
            {current &&
              data.pending.count > 0 &&
              `${fmt(data.pending.outgoing)} outgoing pending payments; expense and contribution payments are reserved in the plan. `}
          </span>
          <TextLink onClick={() => ctx.navigate(`/review?${query}`)}>
            Review payments
          </TextLink>
        </div>
      )}
      <p className={`planning-footnote ${stale ? "negative" : ""}`}>
        {bankAccounts.length
          ? syncs.length
            ? `Oldest account sync: ${dateTime(syncs[0], ctx.state.timeZone)}. ${stale ? "Some accounts are missing a recent sync. Refresh Connections before relying on estimates. " : ""}`
            : "Bank accounts have not been synced. "
          : "Based on manual entries. "}
        Forecasts extend everyday spending only. Fixed and occasional
        categories, paid bills and payments marked One-off purchase are excluded
        from daily pace. Category pace can be changed in Goals. Missing bills,
        imports, or classifications can change the result.{" "}
        <TextLink onClick={() => ctx.navigate("/connections")}>
          Connections
        </TextLink>
      </p>
    </div>
  );
}

function planDescription(data: FinancialOverview) {
  return data.plan.budgets.length
    ? "Largest expected overruns first. Flexible categories offer the clearest opportunities to cut back."
    : "Your largest categories. Add limits to highlight expected overruns.";
}

function OverviewMetric({
  label,
  amount,
  formatAmount,
  caption,
  icon,
}: {
  label: string;
  amount: number | null;
  formatAmount: (amount: number) => string;
  caption: string;
  icon: React.ReactNode;
}) {
  return (
    <div className="metric">
      <div className="metric-label">
        {label}
        <span>{icon}</span>
      </div>
      <div
        className={`metric-value ${amount !== null && amount < 0 ? "negative" : ""}`}
      >
        {amount === null ? "—" : formatAmount(amount)}
      </div>
      <div className="metric-caption">{caption}</div>
    </div>
  );
}

export function ReceiptCoverage({ context: ctx }: { context: AppContext }) {
  const { data, error } = useData<{
    receipt_required_count: number;
    receipt_count: number;
    receipt_partial_count: number;
    receipt_invalid_count: number;
    receipt_excluded_count: number;
    receipt_pending_count: number;
  }>(
    `overview?month=${ctx.month}&currency=${ctx.currency}`,
    ctx.revision,
    30000,
  );
  if (!data) return <ErrorMessage message={error} />;
  const percent = data.receipt_required_count
    ? Math.round((data.receipt_count / data.receipt_required_count) * 100)
    : null;
  return (
    <section className="panel receipt-coverage-summary">
      <SectionTitle
        title="Receipt coverage"
        description={[
          monthLabel(ctx.month),
          ctx.currency,
          data.receipt_required_count
            ? `${data.receipt_count} of ${data.receipt_required_count} required payments complete (${percent}%)`
            : "No receipts required",
          data.receipt_partial_count
            ? `${data.receipt_partial_count} partial`
            : "",
          data.receipt_invalid_count
            ? `${data.receipt_invalid_count} to validate`
            : "",
          data.receipt_excluded_count
            ? `${data.receipt_excluded_count} exempt`
            : "",
          data.receipt_pending_count
            ? `${data.receipt_pending_count} pending`
            : "",
        ]
          .filter(Boolean)
          .join(" · ")}
        action={
          <TextLink
            onClick={() =>
              ctx.navigate(
                `/transactions?month=${ctx.month}&currency=${ctx.currency}&receipt=missing&status=BOOK`,
              )
            }
          >
            Find outstanding receipts
          </TextLink>
        }
      />
      <ErrorMessage message={error} />
    </section>
  );
}
