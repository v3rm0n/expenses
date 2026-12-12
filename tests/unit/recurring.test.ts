import { describe, expect, it } from "vitest";
import {
  detectRecurringCharges,
  matchBillsToTransactions,
  type MatchableTransaction,
  type RecurringHistoryTransaction,
} from "../../src/lib/recurring";
import type { SpendingPlanBill } from "../../src/lib/spending-plan";

function historyTx(
  overrides: Partial<RecurringHistoryTransaction> & {
    id: string;
    merchant: string;
    amount: number;
    bookedAt: string;
  },
): RecurringHistoryTransaction {
  return {
    description: "",
    currency: "EUR",
    categoryId: "subscriptions",
    ...overrides,
  };
}

function matchTx(
  overrides: Partial<MatchableTransaction> & {
    id: string;
    merchant: string;
    amount: number;
  },
): MatchableTransaction {
  return {
    merchantGroup: overrides.merchant,
    description: "",
    currency: "EUR",
    kind: "expense",
    status: "BOOK",
    date: "2026-10-05",
    ...overrides,
  };
}

function bill(
  overrides: Partial<SpendingPlanBill> & { id: string; name: string },
): SpendingPlanBill {
  return {
    amount: 1000,
    dueDay: 5,
    status: "unpaid",
    categoryId: "subscriptions",
    matchMerchant: null,
    matchPattern: null,
    ...overrides,
  };
}

describe("detectRecurringCharges", () => {
  it("detects monthly, quarterly, and yearly recurring expenses with integer monthly cost", () => {
    const txs: RecurringHistoryTransaction[] = [
      historyTx({
        id: "m1",
        merchant: "StreamBox",
        amount: 1299,
        bookedAt: "2026-07-05",
      }),
      historyTx({
        id: "m2",
        merchant: "StreamBox",
        amount: 1299,
        bookedAt: "2026-08-05",
      }),
      historyTx({
        id: "m3",
        merchant: "StreamBox",
        amount: 1299,
        bookedAt: "2026-09-05",
      }),
      historyTx({
        id: "q1",
        merchant: "WaterWorks",
        amount: 4500,
        bookedAt: "2026-04-10",
        categoryId: "utilities",
      }),
      historyTx({
        id: "q2",
        merchant: "WaterWorks",
        amount: 4500,
        bookedAt: "2026-07-10",
        categoryId: "utilities",
      }),
      historyTx({
        id: "q3",
        merchant: "WaterWorks",
        amount: 4500,
        bookedAt: "2026-10-09",
        categoryId: "utilities",
      }),
      historyTx({
        id: "y1",
        merchant: "CloudVault Annual",
        amount: 12000,
        bookedAt: "2025-10-15",
      }),
      historyTx({
        id: "y2",
        merchant: "CloudVault Annual",
        amount: 12000,
        bookedAt: "2026-10-15",
      }),
    ];

    const result = detectRecurringCharges(txs, { asOf: "2026-10-20" });
    expect(result).toHaveLength(3);

    const water = result.find((item) => item.merchant === "WaterWorks")!;
    expect(water.cadence).toBe("quarterly");
    expect(water.confidence).toBe("high");
    expect(water.monthlyCost).toBe(1500);
    expect(water.categoryId).toBe("utilities");
    expect(water.nextExpectedDate).toBe("2027-01-09");

    const stream = result.find((item) => item.merchant === "StreamBox")!;
    expect(stream.cadence).toBe("monthly");
    expect(stream.confidence).toBe("high");
    expect(stream.monthlyCost).toBe(1299);
    expect(stream.expectedDueDay).toBe(5);
    expect(stream.nextExpectedDate).toBe("2026-10-05");
    expect(stream.priceChanged).toBe(false);

    const vault = result.find((item) => item.merchant === "CloudVault Annual")!;
    expect(vault.cadence).toBe("yearly");
    expect(vault.confidence).toBe("medium");
    expect(vault.monthlyCost).toBe(1000);
    expect(vault.nextExpectedDate).toBe("2027-10-15");
  });

  it("flags meaningful price increases and decreases", () => {
    const txs: RecurringHistoryTransaction[] = [
      historyTx({
        id: "p1",
        merchant: "MusicPulse",
        amount: 1000,
        bookedAt: "2026-07-01",
      }),
      historyTx({
        id: "p2",
        merchant: "MusicPulse",
        amount: 1000,
        bookedAt: "2026-08-01",
      }),
      historyTx({
        id: "p3",
        merchant: "MusicPulse",
        amount: 1200,
        bookedAt: "2026-09-01",
      }),
      historyTx({
        id: "s1",
        merchant: "SmallChange",
        amount: 5000,
        bookedAt: "2026-07-02",
      }),
      historyTx({
        id: "s2",
        merchant: "SmallChange",
        amount: 5000,
        bookedAt: "2026-08-02",
      }),
      historyTx({
        id: "s3",
        merchant: "SmallChange",
        amount: 5020,
        bookedAt: "2026-09-02",
      }),
    ];

    const result = detectRecurringCharges(txs, { asOf: "2026-09-20" });
    const pulse = result.find((item) => item.merchant === "MusicPulse")!;
    expect(pulse.priceChanged).toBe(true);
    expect(pulse.priceChangeAmount).toBe(200);
    expect(pulse.priceChangePercent).toBe(20);
    expect(pulse.latestAmount).toBe(1200);
    expect(pulse.previousAmount).toBe(1000);

    const small = result.find((item) => item.merchant === "SmallChange")!;
    expect(small.priceChanged).toBe(false);
    expect(small.priceChangeAmount).toBe(20);
    expect(small.priceChangePercent).toBe(0.4);
  });

  it("ignores irregular frequent shopping and wildly different two-off monthly visits", () => {
    const txs: RecurringHistoryTransaction[] = [
      historyTx({
        id: "g1",
        merchant: "Corner Market",
        amount: 2300,
        bookedAt: "2026-09-01",
        categoryId: "groceries",
      }),
      historyTx({
        id: "g2",
        merchant: "Corner Market",
        amount: 1850,
        bookedAt: "2026-09-04",
        categoryId: "groceries",
      }),
      historyTx({
        id: "g3",
        merchant: "Corner Market",
        amount: 3100,
        bookedAt: "2026-09-08",
        categoryId: "groceries",
      }),
      historyTx({
        id: "c1",
        merchant: "Random Bistro",
        amount: 600,
        bookedAt: "2026-08-10",
        categoryId: "restaurants",
      }),
      historyTx({
        id: "c2",
        merchant: "Random Bistro",
        amount: 4200,
        bookedAt: "2026-09-10",
        categoryId: "restaurants",
      }),
    ];

    expect(detectRecurringCharges(txs, { asOf: "2026-09-20" })).toEqual([]);
  });

  it("marks dismissed suggestions and filters stale cancelled subscriptions when asOf is provided", () => {
    const txs: RecurringHistoryTransaction[] = [
      historyTx({
        id: "a1",
        merchant: "ActiveGym",
        amount: 4900,
        bookedAt: "2026-08-03",
      }),
      historyTx({
        id: "a2",
        merchant: "ActiveGym",
        amount: 4900,
        bookedAt: "2026-09-03",
      }),
      historyTx({
        id: "a3",
        merchant: "ActiveGym",
        amount: 4900,
        bookedAt: "2026-10-03",
      }),
      historyTx({
        id: "o1",
        merchant: "OldNews",
        amount: 999,
        bookedAt: "2025-11-01",
      }),
      historyTx({
        id: "o2",
        merchant: "OldNews",
        amount: 999,
        bookedAt: "2025-12-01",
      }),
      historyTx({
        id: "o3",
        merchant: "OldNews",
        amount: 999,
        bookedAt: "2026-01-01",
      }),
    ];

    const result = detectRecurringCharges(txs, {
      asOf: "2026-10-20",
      dismissedKeys: ["activegym"],
    });
    expect(result).toHaveLength(1);
    expect(result[0].merchant).toBe("ActiveGym");
    expect(result[0].dismissed).toBe(true);
  });

  it("clamps month-end next expected dates in short months", () => {
    const txs: RecurringHistoryTransaction[] = [
      historyTx({
        id: "e1",
        merchant: "MonthEndClub",
        amount: 1500,
        bookedAt: "2025-12-31",
      }),
      historyTx({
        id: "e2",
        merchant: "MonthEndClub",
        amount: 1500,
        bookedAt: "2026-01-31",
      }),
    ];
    const [charge] = detectRecurringCharges(txs);
    expect(charge.nextExpectedDate).toBe("2026-02-28");
  });
});

describe("matchBillsToTransactions", () => {
  it("matches unpaid bills to booked and pending transactions and respects manual status", () => {
    const bills: SpendingPlanBill[] = [
      bill({
        id: "b-booked",
        name: "Streaming",
        amount: 1299,
        dueDay: 5,
        status: "unpaid",
        matchMerchant: "StreamBox",
      }),
      bill({
        id: "b-pending",
        name: "Internet",
        amount: 3500,
        dueDay: 12,
        status: "unpaid",
        matchMerchant: "CityFiber",
      }),
      bill({
        id: "b-manual",
        name: "Rent",
        amount: 80000,
        dueDay: 1,
        status: "paid",
        matchMerchant: "Landlord Holdings",
      }),
      bill({
        id: "b-unmatched",
        name: "Gym",
        amount: 4900,
        dueDay: 20,
        status: "unpaid",
        matchMerchant: "ActiveGym",
      }),
    ];

    const transactions: MatchableTransaction[] = [
      matchTx({
        id: "tx-stream",
        merchant: "STREAMBOX EU",
        merchantGroup: "StreamBox",
        amount: -1299,
        status: "BOOK",
        date: "2026-10-05",
      }),
      matchTx({
        id: "tx-fiber",
        merchant: "CityFiber OÜ",
        merchantGroup: "CityFiber",
        amount: -3500,
        status: "PDNG",
        date: "2026-10-12",
      }),
      matchTx({
        id: "tx-rent",
        merchant: "Landlord Holdings",
        amount: -80000,
        status: "BOOK",
        date: "2026-10-01",
      }),
    ];

    const matches = matchBillsToTransactions(bills, transactions, {
      currency: "EUR",
      month: "2026-10",
    });

    expect(matches).toMatchObject([
      {
        billId: "b-booked",
        savedStatus: "unpaid",
        effectiveStatus: "paid",
        autoMatched: true,
        transactionId: "tx-stream",
        matchedAmount: 1299,
        matchedDate: "2026-10-05",
        matchedMerchant: "StreamBox",
      },
      {
        billId: "b-pending",
        savedStatus: "unpaid",
        effectiveStatus: "pending",
        autoMatched: true,
        transactionId: "tx-fiber",
        matchedAmount: 3500,
        matchedDate: "2026-10-12",
        matchedMerchant: "CityFiber",
      },
      {
        billId: "b-manual",
        savedStatus: "paid",
        effectiveStatus: "paid",
        autoMatched: false,
        transactionId: null,
        matchedAmount: null,
        matchedDate: null,
        matchedMerchant: null,
      },
      {
        billId: "b-unmatched",
        savedStatus: "unpaid",
        effectiveStatus: "unpaid",
        autoMatched: false,
        transactionId: null,
        matchedAmount: null,
        matchedDate: null,
        matchedMerchant: null,
      },
    ]);
  });

  it("keeps a second bill reserved when one booking may explain a manual status", () => {
    const manual = bill({
      id: "manual",
      name: "Provider",
      amount: 4000,
      status: "paid",
    });
    const automatic = bill({
      id: "automatic",
      name: "Second service",
      amount: 4000,
      matchMerchant: "Provider",
    });
    const first = matchTx({ id: "first", merchant: "Provider", amount: -4000 });
    const second = matchTx({
      id: "second",
      merchant: "Provider",
      amount: -4000,
    });
    const options = { currency: "EUR", month: "2026-10" };

    const [paid, reserved] = matchBillsToTransactions(
      [manual, automatic],
      [first],
      options,
    );
    expect(paid).toMatchObject({
      effectiveStatus: "paid",
      transactionId: null,
      candidateIds: ["first"],
    });
    expect(reserved).toMatchObject({
      effectiveStatus: "unpaid",
      transactionId: null,
      review: "ambiguous",
      candidateIds: ["first"],
    });
    const confirmed = { ...manual, paymentId: "first" };
    expect(
      matchBillsToTransactions([confirmed, automatic], [first], options).map(
        (match) => match.transactionId,
      ),
    ).toEqual(["first", null]);
    expect(
      matchBillsToTransactions(
        [automatic, confirmed],
        [first, second],
        options,
      ).map((match) => match.transactionId),
    ).toEqual(["second", "first"]);
  });

  it("requires confirmation for equally plausible payments and overlapping rules", () => {
    const options = { currency: "EUR", month: "2026-10" };
    const first = matchTx({
      id: "first",
      merchant: "Provider",
      amount: -4000,
      description: "Internet",
    });
    const second = { ...first, id: "second" };
    const internet = bill({
      id: "internet",
      name: "Internet",
      amount: 4000,
      matchMerchant: "Provider",
      matchPattern: "Internet",
    });
    const broad = bill({
      id: "broad",
      name: "Phone",
      amount: 4000,
      matchMerchant: "Provider",
    });
    expect(
      matchBillsToTransactions([internet, broad], [first], options).map(
        (match) => match.review,
      ),
    ).toEqual(["ambiguous", "ambiguous"]);
    expect(
      matchBillsToTransactions([internet], [first, second], options)[0],
    ).toMatchObject({
      transactionId: null,
      review: "ambiguous",
      candidateIds: ["first", "second"],
    });
    expect(
      matchBillsToTransactions(
        [{ ...internet, rejectedPaymentIds: ["first"] }],
        [first, second],
        options,
      )[0].transactionId,
    ).toBe("second");
    expect(
      matchBillsToTransactions(
        [broad],
        [{ ...first, merchant: "Other Provider", merchantGroup: null }],
        options,
      )[0],
    ).toMatchObject({
      transactionId: null,
      review: "unlikely",
      candidateIds: ["first"],
    });
    expect(
      matchBillsToTransactions(
        [broad],
        [{ ...first, date: "2026-10-28" }],
        options,
      )[0],
    ).toMatchObject({ transactionId: null, review: "unlikely" });
  });

  it("follows pending confirmations and rejections through settlement", () => {
    const options = { currency: "EUR", month: "2026-10" };
    const pending = matchTx({
      id: "pending",
      merchant: "Provider",
      amount: -1000,
      status: "PDNG",
    });
    const booked = {
      ...pending,
      id: "booked",
      status: "BOOK" as const,
      settledFromIds: ["pending"],
    };
    const linked = bill({
      id: "linked",
      name: "Linked",
      status: "pending",
      paymentId: "pending",
    });
    const duplicate = bill({
      id: "duplicate",
      name: "Duplicate",
      paymentId: "booked",
    });
    const rejected = bill({
      id: "rejected",
      name: "Rejected",
      matchMerchant: "Provider",
      rejectedPaymentIds: ["pending"],
    });
    expect(
      matchBillsToTransactions([linked], [pending], options)[0],
    ).toMatchObject({
      effectiveStatus: "pending",
      transactionId: "pending",
      autoMatched: false,
    });
    expect(
      matchBillsToTransactions([rejected, linked], [pending, booked], options),
    ).toMatchObject([
      { effectiveStatus: "unpaid", candidateIds: [] },
      { effectiveStatus: "paid", transactionId: "booked", autoMatched: false },
    ]);
    expect(
      matchBillsToTransactions([linked, duplicate], [booked], options).map(
        (match) => match.review,
      ),
    ).toEqual(["unavailable", "unavailable"]);
    expect(
      matchBillsToTransactions([rejected], [booked], options)[0],
    ).toMatchObject({ transactionId: null, candidateIds: [] });
  });

  it("uses matchPattern to disambiguate multiple bills from the same merchant without double-matching", () => {
    const bills: SpendingPlanBill[] = [
      bill({
        id: "mobile",
        name: "Mobile plan",
        amount: 1500,
        dueDay: 10,
        matchMerchant: "NordTel",
        matchPattern: "mobile",
      }),
      bill({
        id: "home-net",
        name: "Home internet",
        amount: 3200,
        dueDay: 10,
        matchMerchant: "NordTel",
        matchPattern: "fiber",
      }),
    ];

    const transactions: MatchableTransaction[] = [
      matchTx({
        id: "tx-fiber",
        merchant: "NordTel",
        description: "Invoice 2026-10 home fiber",
        amount: -3200,
        date: "2026-10-10",
      }),
      matchTx({
        id: "tx-mobile",
        merchant: "NordTel",
        description: "Invoice 2026-10 mobile plan",
        amount: -1500,
        date: "2026-10-10",
      }),
    ];

    const matches = matchBillsToTransactions(bills, transactions, {
      currency: "EUR",
      month: "2026-10",
    });

    expect(matches[0].transactionId).toBe("tx-mobile");
    expect(matches[1].transactionId).toBe("tx-fiber");
  });

  it("matches variable utility bills and ignores wrong currency, income, or other months", () => {
    const bills: SpendingPlanBill[] = [
      bill({
        id: "power",
        name: "Electricity",
        amount: 8000,
        dueDay: 15,
        matchMerchant: "NordGrid Power",
      }),
    ];

    const transactions: MatchableTransaction[] = [
      matchTx({
        id: "tx-usd",
        merchant: "NordGrid Power",
        amount: -8000,
        currency: "USD",
        date: "2026-10-15",
      }),
      matchTx({
        id: "tx-refund",
        merchant: "NordGrid Power",
        amount: 8000,
        kind: "refund",
        date: "2026-10-15",
      }),
      matchTx({
        id: "tx-prev-month",
        merchant: "NordGrid Power",
        amount: -8000,
        date: "2026-09-15",
      }),
      matchTx({
        id: "tx-actual",
        merchant: "NordGrid Power",
        amount: -11250,
        date: "2026-10-16",
      }),
    ];

    const [match] = matchBillsToTransactions(bills, transactions, {
      currency: "EUR",
      month: "2026-10",
    });
    expect(match.autoMatched).toBe(true);
    expect(match.effectiveStatus).toBe("paid");
    expect(match.transactionId).toBe("tx-actual");
    expect(match.matchedAmount).toBe(11250);
  });

  it("prefers booked transactions over pending and disables pending in past months", () => {
    const bills: SpendingPlanBill[] = [
      bill({
        id: "b1",
        name: "CloudVault",
        amount: 999,
        dueDay: 8,
        matchMerchant: "CloudVault",
      }),
    ];

    const transactions: MatchableTransaction[] = [
      matchTx({
        id: "tx-pdng",
        merchant: "CloudVault",
        amount: -999,
        status: "PDNG",
        date: "2026-10-08",
      }),
      matchTx({
        id: "tx-book",
        merchant: "CloudVault",
        amount: -999,
        status: "BOOK",
        date: "2026-10-08",
      }),
    ];

    const [currentMatch] = matchBillsToTransactions(bills, transactions, {
      currency: "EUR",
      month: "2026-10",
      allowPending: true,
    });
    expect(currentMatch.transactionId).toBe("tx-book");
    expect(currentMatch.effectiveStatus).toBe("paid");

    const [pastMatch] = matchBillsToTransactions(bills, [transactions[0]], {
      currency: "EUR",
      month: "2026-10",
      allowPending: false,
    });
    expect(pastMatch.autoMatched).toBe(false);
    expect(pastMatch.effectiveStatus).toBe("unpaid");
  });
});
