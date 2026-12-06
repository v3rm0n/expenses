import { normalize } from "./classification";
import type { SpendingPlanBill } from "./spending-plan";

export type RecurringCadence = "monthly" | "quarterly" | "yearly";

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
};

export type BillMatchResult = {
  billId: string;
  savedStatus: "unpaid" | "pending" | "paid";
  effectiveStatus: "unpaid" | "pending" | "paid";
  autoMatched: boolean;
  transactionId: string | null;
  matchedAmount: number | null;
  matchedDate: string | null;
  matchedMerchant: string | null;
};

const CADENCE_WINDOWS: Array<{
  cadence: RecurringCadence;
  minDays: number;
  maxDays: number;
  months: number;
  staleDays: number;
}> = [
  { cadence: "monthly", minDays: 25, maxDays: 35, months: 1, staleDays: 95 },
  {
    cadence: "quarterly",
    minDays: 80,
    maxDays: 100,
    months: 3,
    staleDays: 210,
  },
  { cadence: "yearly", minDays: 350, maxDays: 380, months: 12, staleDays: 450 },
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
    const nextExpectedDate = addMonthsClamped(
      latest.bookedAt,
      matchedWindow.months,
    );
    const monthlyCost =
      matchedWindow.months === 1
        ? typicalAmount
        : Math.round(typicalAmount / matchedWindow.months);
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

function transactionMatchesBill(
  tx: MatchableTransaction,
  bill: SpendingPlanBill,
  fallbackExactNameMatch: boolean,
): boolean {
  const merchantNeedle = bill.matchMerchant
    ? normalize(bill.matchMerchant)
    : "";
  const patternNeedle = bill.matchPattern ? normalize(bill.matchPattern) : "";

  if (!merchantNeedle && !patternNeedle) {
    if (!fallbackExactNameMatch) return false;
    const nameNeedle = normalize(bill.name);
    if (!nameNeedle) return false;
    const group = normalize(tx.merchantGroup || tx.merchant);
    const raw = normalize(tx.merchant);
    return group === nameNeedle || raw === nameNeedle;
  }

  const group = normalize(tx.merchantGroup || tx.merchant);
  const raw = normalize(tx.merchant);
  const fullText = normalize(
    `${tx.merchantGroup || ""} ${tx.merchant} ${tx.description}`,
  );

  if (merchantNeedle) {
    const merchantMatches =
      group === merchantNeedle ||
      raw === merchantNeedle ||
      group.includes(merchantNeedle) ||
      raw.includes(merchantNeedle);
    if (!merchantMatches) return false;
  }

  if (patternNeedle && !fullText.includes(patternNeedle)) {
    return false;
  }

  // Guard against wildly unrelated amounts (e.g. 0.01 verification charge matching a 500 EUR bill),
  // while still accommodating variable utilities or explicit pattern rules.
  if (!patternNeedle && bill.amount > 0) {
    const actual = Math.abs(tx.amount);
    const diff = Math.abs(actual - bill.amount);
    if (
      diff > 1000 &&
      (actual < bill.amount * 0.25 || actual > bill.amount * 3.0)
    ) {
      return false;
    }
  }

  return true;
}

export function matchBillsToTransactions(
  bills: SpendingPlanBill[],
  transactions: MatchableTransaction[],
  options: {
    currency: string;
    month: string;
    allowPending?: boolean;
    fallbackExactNameMatch?: boolean;
  },
): BillMatchResult[] {
  const allowPending = options.allowPending ?? true;
  const fallbackExactNameMatch = options.fallbackExactNameMatch ?? false;

  const eligibleTransactions = transactions.filter((tx) => {
    if (tx.currency !== options.currency) return false;
    if (tx.kind !== "expense" || tx.amount >= 0) return false;
    if (tx.status === "BOOK") {
      return Boolean(tx.date && tx.date.startsWith(`${options.month}-`));
    }
    if (tx.status === "PDNG") {
      if (!allowPending) return false;
      return tx.date === null || tx.date.startsWith(`${options.month}-`);
    }
    return false;
  });

  const usedTransactionIds = new Set<string>();
  const results = new Map<string, BillMatchResult>();

  // Respect manually marked bills without touching or double-counting them.
  for (const bill of bills) {
    if (bill.status !== "unpaid") {
      results.set(bill.id, {
        billId: bill.id,
        savedStatus: bill.status,
        effectiveStatus: bill.status,
        autoMatched: false,
        transactionId: null,
        matchedAmount: null,
        matchedDate: null,
        matchedMerchant: null,
      });
    }
  }

  // Match unpaid bills: prioritize more specific rules (with matchPattern) first.
  const unpaidBills = bills
    .filter((bill) => bill.status === "unpaid")
    .sort(
      (a, b) =>
        Number(Boolean(b.matchPattern)) - Number(Boolean(a.matchPattern)) ||
        Number(Boolean(b.matchMerchant)) - Number(Boolean(a.matchMerchant)),
    );

  for (const bill of unpaidBills) {
    const candidates = eligibleTransactions
      .filter(
        (tx) =>
          !usedTransactionIds.has(tx.id) &&
          transactionMatchesBill(tx, bill, fallbackExactNameMatch),
      )
      .sort((a, b) => {
        // Prefer booked over pending
        const statusOrder =
          Number(b.status === "BOOK") - Number(a.status === "BOOK");
        if (statusOrder !== 0) return statusOrder;
        // Prefer closest amount to planned bill amount
        const amountDiff =
          Math.abs(Math.abs(a.amount) - bill.amount) -
          Math.abs(Math.abs(b.amount) - bill.amount);
        if (amountDiff !== 0) return amountDiff;
        // Tie-break by closest day of month to dueDay
        const dayA = a.date ? Number(a.date.slice(8, 10)) : bill.dueDay;
        const dayB = b.date ? Number(b.date.slice(8, 10)) : bill.dueDay;
        const dayDiff =
          Math.abs(dayA - bill.dueDay) - Math.abs(dayB - bill.dueDay);
        if (dayDiff !== 0) return dayDiff;
        return a.id.localeCompare(b.id);
      });

    const match = candidates[0];
    if (match) {
      usedTransactionIds.add(match.id);
      results.set(bill.id, {
        billId: bill.id,
        savedStatus: "unpaid",
        effectiveStatus: match.status === "BOOK" ? "paid" : "pending",
        autoMatched: true,
        transactionId: match.id,
        matchedAmount: Math.abs(match.amount),
        matchedDate: match.date,
        matchedMerchant: match.merchantGroup || match.merchant,
      });
    } else {
      results.set(bill.id, {
        billId: bill.id,
        savedStatus: "unpaid",
        effectiveStatus: "unpaid",
        autoMatched: false,
        transactionId: null,
        matchedAmount: null,
        matchedDate: null,
        matchedMerchant: null,
      });
    }
  }

  return bills.map((bill) => results.get(bill.id)!);
}
