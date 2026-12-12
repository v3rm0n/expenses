import { normalize } from "./classification";
import {
  billCadenceMonths,
  billDueDate,
  type SpendingPlanBill,
} from "./spending-plan";

export const recurringCadences = ["monthly", "quarterly", "yearly"] as const;
export type RecurringCadence = (typeof recurringCadences)[number];

export type RecurringHistoryTransaction = {
  id: string;
  merchant: string;
  description: string;
  amount: number;
  currency: string;
  bookedAt: string;
  categoryId: string | null;
};

export type RecurringCharge = {
  key: string;
  merchant: string;
  currency: string;
  cadence: RecurringCadence;
  confidence: "high" | "medium";
  occurrences: number;
  typicalAmount: number;
  latestAmount: number;
  previousAmount: number | null;
  priceChangeAmount: number | null;
  priceChangePercent: number | null;
  priceChanged: boolean;
  lastDate: string;
  nextExpectedDate: string;
  expectedDueDay: number;
  monthlyCost: number;
  categoryId: string | null;
  dismissed: boolean;
};

export type RecurringOverview = {
  currency: string;
  month: string;
  items: RecurringCharge[];
  dismissed: RecurringCharge[];
  totalMonthlyCost: number;
};

export type MatchableTransaction = {
  id: string;
  merchant: string;
  merchantGroup?: string | null;
  description: string;
  amount: number;
  currency: string;
  kind: string;
  status: "BOOK" | "PDNG";
  date: string | null;
  settledFromIds?: string[];
};

export type BillPayment = Pick<
  MatchableTransaction,
  "id" | "merchant" | "amount" | "date" | "status"
>;

export type BillMatchResult = {
  billId: string;
  savedStatus: "unpaid" | "pending" | "paid";
  effectiveStatus: "unpaid" | "pending" | "paid";
  autoMatched: boolean;
  transactionId: string | null;
  matchedAmount: number | null;
  matchedDate: string | null;
  matchedMerchant: string | null;
  review: "ambiguous" | "unlikely" | "unavailable" | null;
  candidateIds: string[];
};

const CADENCE_WINDOWS: Array<{
  cadence: RecurringCadence;
  minDays: number;
  maxDays: number;
  staleDays: number;
}> = [
  { cadence: "monthly", minDays: 25, maxDays: 35, staleDays: 95 },
  {
    cadence: "quarterly",
    minDays: 80,
    maxDays: 100,
    staleDays: 210,
  },
  { cadence: "yearly", minDays: 350, maxDays: 380, staleDays: 450 },
];

const MS_PER_DAY = 86_400_000;

function parseUtcDay(isoDate: string): number {
  return Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
}

function diffDays(earlier: string, later: string): number {
  return Math.round((parseUtcDay(later) - parseUtcDay(earlier)) / MS_PER_DAY);
}

function addMonthsClamped(isoDate: string, months: number): string {
  const [year, month, day] = isoDate.slice(0, 10).split("-").map(Number);
  const totalMonths = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

function medianInteger(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function dominantCategory(
  transactions: RecurringHistoryTransaction[],
): string | null {
  const counts = new Map<string, { count: number; lastIndex: number }>();
  transactions.forEach((tx, index) => {
    if (!tx.categoryId || tx.categoryId === "uncategorized") return;
    const current = counts.get(tx.categoryId);
    counts.set(tx.categoryId, {
      count: (current?.count ?? 0) + 1,
      lastIndex: index,
    });
  });
  if (counts.size > 0) {
    return [...counts.entries()].sort(
      (a, b) => b[1].count - a[1].count || b[1].lastIndex - a[1].lastIndex,
    )[0][0];
  }
  return transactions[transactions.length - 1]?.categoryId ?? null;
}

export function detectRecurringCharges(
  transactions: RecurringHistoryTransaction[],
  options: {
    asOf?: string;
    dismissedKeys?: Iterable<string>;
  } = {},
): RecurringCharge[] {
  const dismissedSet = new Set(
    Array.from(options.dismissedKeys ?? [], (key) => normalize(key)).filter(
      Boolean,
    ),
  );
  const groups = new Map<string, RecurringHistoryTransaction[]>();

  for (const tx of transactions) {
    if (tx.amount <= 0) continue;
    const key = normalize(tx.merchant);
    if (!key) continue;
    const list = groups.get(key);
    if (list) list.push(tx);
    else groups.set(key, [tx]);
  }

  const detected: RecurringCharge[] = [];

  for (const [key, list] of groups.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort(
      (a, b) =>
        a.bookedAt.localeCompare(b.bookedAt) || a.id.localeCompare(b.id),
    );
    const intervals: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      intervals.push(diffDays(sorted[i - 1].bookedAt, sorted[i].bookedAt));
    }
    const medianGap = medianInteger(intervals);
    const matchedWindow = CADENCE_WINDOWS.find(
      (window) => medianGap >= window.minDays && medianGap <= window.maxDays,
    );
    if (!matchedWindow) continue;

    const matchingIntervals = intervals.filter(
      (gap) => gap >= matchedWindow.minDays && gap <= matchedWindow.maxDays,
    ).length;
    const intervalConsistency = matchingIntervals / intervals.length;
    if (intervalConsistency < 0.6) continue;

    // Two-occurrence monthly series are prone to false positives from occasional visits;
    // require reasonable amount consistency unless we have 3+ occurrences.
    if (matchedWindow.cadence === "monthly" && sorted.length === 2) {
      const [first, second] = sorted;
      const diff = Math.abs(second.amount - first.amount);
      const maxAmount = Math.max(first.amount, second.amount);
      if (diff > 200 && diff / maxAmount > 0.25) continue;
    }

    const latest = sorted[sorted.length - 1];
    if (options.asOf) {
      const daysSinceLast = diffDays(latest.bookedAt, options.asOf);
      if (daysSinceLast > matchedWindow.staleDays) continue;
    }

    const amounts = sorted.map((tx) => tx.amount);
    const typicalAmount = medianInteger(amounts);
    const latestAmount = latest.amount;
    const previousAmount =
      sorted.length >= 2 ? sorted[sorted.length - 2].amount : null;
    const priceChangeAmount =
      previousAmount !== null ? latestAmount - previousAmount : null;
    const priceChangePercent =
      previousAmount !== null && previousAmount > 0
        ? Math.round(
            ((latestAmount - previousAmount) / previousAmount) * 1000,
          ) / 10
        : null;
    const priceChanged =
      priceChangeAmount !== null &&
      priceChangeAmount !== 0 &&
      (Math.abs(priceChangeAmount) >= 100 ||
        (priceChangePercent !== null && Math.abs(priceChangePercent) >= 5));

    const dueDays = sorted.map((tx) => Number(tx.bookedAt.slice(8, 10)));
    const expectedDueDay = Math.max(1, Math.min(31, medianInteger(dueDays)));
    const interval = billCadenceMonths[matchedWindow.cadence];
    const nextExpectedDate = addMonthsClamped(latest.bookedAt, interval);
    const monthlyCost = Math.round(typicalAmount / interval);
    const confidence =
      sorted.length >= 3 && intervalConsistency >= 0.75 ? "high" : "medium";

    detected.push({
      key,
      merchant: latest.merchant,
      currency: latest.currency,
      cadence: matchedWindow.cadence,
      confidence,
      occurrences: sorted.length,
      typicalAmount,
      latestAmount,
      previousAmount,
      priceChangeAmount,
      priceChangePercent,
      priceChanged,
      lastDate: latest.bookedAt,
      nextExpectedDate,
      expectedDueDay,
      monthlyCost,
      categoryId: dominantCategory(sorted),
      dismissed: dismissedSet.has(key),
    });
  }

  return detected.sort(
    (a, b) =>
      b.monthlyCost - a.monthlyCost || a.merchant.localeCompare(b.merchant),
  );
}

type BillMatchOptions = {
  currency: string;
  month: string;
  allowPending?: boolean;
  fallbackExactNameMatch?: boolean;
};

export function eligibleBillPayments(
  transactions: MatchableTransaction[],
  { currency, month, allowPending = true }: BillMatchOptions,
) {
  const superseded = new Set(
    transactions.flatMap((tx) => tx.settledFromIds ?? []),
  );
  return transactions.filter(
    (tx) =>
      !superseded.has(tx.id) &&
      tx.currency === currency &&
      tx.kind === "expense" &&
      tx.amount < 0 &&
      (tx.status === "BOOK"
        ? tx.date?.startsWith(`${month}-`)
        : allowPending && (!tx.date || tx.date.startsWith(`${month}-`))),
  );
}

type RankedPayment = {
  tx: MatchableTransaction;
  strong: boolean;
  amountDifference: number;
  dayDifference: number;
};

function comparePayments(a: RankedPayment, b: RankedPayment) {
  return (
    Number(b.strong) - Number(a.strong) ||
    Number(b.tx.status === "BOOK") - Number(a.tx.status === "BOOK") ||
    a.amountDifference - b.amountDifference ||
    a.dayDifference - b.dayDifference
  );
}

function paymentCandidates(
  bill: SpendingPlanBill,
  due: string,
  payments: MatchableTransaction[],
  fallbackExactNameMatch: boolean,
): RankedPayment[] {
  const merchant = normalize(bill.matchMerchant || "");
  const pattern = normalize(bill.matchPattern || "");
  const name = normalize(bill.name);
  const manual = bill.status !== "unpaid";
  const rejected = new Set(
    bill.rejectedPaymentIds?.map((id) => id.toLowerCase()),
  );
  return payments
    .flatMap((tx) => {
      if (
        rejected.has(tx.id.toLowerCase()) ||
        tx.settledFromIds?.some((id) => rejected.has(id.toLowerCase()))
      )
        return [];
      const group = normalize(tx.merchantGroup || tx.merchant);
      const raw = normalize(tx.merchant);
      const exact = Boolean(
        merchant && (raw === merchant || group === merchant),
      );
      const merchantMatches =
        !merchant || raw.includes(merchant) || group.includes(merchant);
      const patternMatches =
        !pattern ||
        normalize(
          `${tx.merchantGroup || ""} ${tx.merchant} ${tx.description}`,
        ).includes(pattern);
      const nameMatches = Boolean(name && (raw === name || group === name));
      const rulesMatch =
        merchant || pattern
          ? merchantMatches && patternMatches
          : fallbackExactNameMatch && nameMatches;
      const amountDifference = Math.abs(Math.abs(tx.amount) - bill.amount);
      const dayDifference = tx.date ? Math.abs(diffDays(due, tx.date)) : 8;
      const nearAmount = amountDifference <= Math.max(100, bill.amount / 2);
      if (manual) {
        const plausible =
          ((rulesMatch || nameMatches) && (nearAmount || pattern)) ||
          (!merchant && !pattern && amountDifference === 0);
        if (!plausible) return [];
      } else if (!rulesMatch) {
        return [];
      }
      // Substring rules may suggest a payment. Automatic matches also need
      // exact merchant evidence or a description pattern, with a nearby amount and date.
      const nearDate = dayDifference <= 7;
      const strong = Boolean(
        rulesMatch &&
        nearAmount &&
        ((pattern && nearDate) ||
          ((exact || (!merchant && fallbackExactNameMatch && nameMatches)) &&
            (nearDate || (!tx.date && amountDifference === 0)))),
      );
      return [{ tx, strong, amountDifference, dayDifference }];
    })
    .sort(comparePayments);
}

export function matchBillsToTransactions(
  bills: SpendingPlanBill[],
  transactions: MatchableTransaction[],
  options: BillMatchOptions,
): BillMatchResult[] {
  const payments = eligibleBillPayments(transactions, options);
  const byId = new Map(payments.map((tx) => [tx.id.toLowerCase(), tx]));
  for (const tx of payments)
    for (const predecessor of tx.settledFromIds ?? [])
      byId.set(predecessor.toLowerCase(), tx);

  const entries = bills.map((bill) => {
    const due = billDueDate(bill, options.month);
    return {
      bill,
      due,
      confirmed:
        due && bill.paymentId
          ? byId.get(bill.paymentId.toLowerCase())
          : undefined,
    };
  });

  // Count claims by canonical transaction so a pending ID and its booking
  // cannot clear two separate obligations.
  const claims = new Map<string, number>();
  for (const { confirmed } of entries)
    if (confirmed)
      claims.set(confirmed.id, (claims.get(confirmed.id) ?? 0) + 1);

  const candidates = entries.map(({ bill, due }) =>
    due
      ? paymentCandidates(
          bill,
          due,
          payments,
          options.fallbackExactNameMatch ?? false,
        )
      : [],
  );
  const manualClaims = new Set<string>();
  for (const [index, { bill }] of entries.entries()) {
    if (bill.status === "unpaid" || bill.paymentId) continue;
    for (const { tx } of candidates[index])
      if (!claims.has(tx.id)) manualClaims.add(tx.id);
  }

  const best = entries.map(({ bill }, index) => {
    if (bill.status !== "unpaid" || bill.paymentId) return [];
    const available = candidates[index].filter(
      ({ tx }) => !claims.has(tx.id) && !manualClaims.has(tx.id),
    );
    return available.filter(
      (candidate) => comparePayments(candidate, available[0]) === 0,
    );
  });
  const contenders = new Map<string, number>();
  for (const group of best)
    for (const { tx } of group)
      contenders.set(tx.id, (contenders.get(tx.id) ?? 0) + 1);

  return entries.map(({ bill, due, confirmed }, index) => {
    const [top] = best[index];
    const uniqueTop =
      top && best[index].length === 1 && contenders.get(top.tx.id) === 1;
    const automatic = Boolean(top?.strong && uniqueTop);
    const match =
      confirmed && claims.get(confirmed.id) === 1
        ? confirmed
        : automatic
          ? top.tx
          : undefined;
    // Keep payments that need a manual decision visible, including those
    // possibly explained by an unlinked manual status.
    const options = candidates[index].filter(({ tx }) => !claims.has(tx.id));
    const review =
      !due || match
        ? null
        : bill.paymentId
          ? "unavailable"
          : bill.status !== "unpaid" || !options.length
            ? null
            : uniqueTop
              ? "unlikely"
              : "ambiguous";
    return {
      billId: bill.id,
      savedStatus: bill.status,
      effectiveStatus: match
        ? match.status === "BOOK"
          ? "paid"
          : "pending"
        : bill.paymentId
          ? "unpaid"
          : bill.status,
      autoMatched: automatic,
      transactionId: match?.id ?? null,
      matchedAmount: match ? Math.abs(match.amount) : null,
      matchedDate: match?.date ?? null,
      matchedMerchant: match ? match.merchantGroup || match.merchant : null,
      review,
      candidateIds: options.map(({ tx }) => tx.id),
    };
  });
}
