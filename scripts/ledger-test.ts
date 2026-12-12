import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { BankTransaction } from "../src/lib/types";
import { decimalMoney } from "../src/lib/money";
import { isolatedDatabase } from "./test-database";

const database = await isolatedDatabase("ledger");
process.env.DATABASE_URL = database.url;
const { pool, migrate, query } = await import("../src/server/db");

try {
  const { handleMcpApi } = await import("../src/server/api");
  const { importBankTransactions } = await import("../src/server/banking");
  const { overview } = await import("../src/server/reporting");
  const { transactionReviewQueue, saveReceiptReviewRequired } =
    await import("../src/server/transaction-review");

  await migrate();
  await query(
    "INSERT INTO owner(id,name,password_hash) VALUES(1,'Ledger test','unused')",
  );
  const [account] = await query<{ id: string }>(
    "INSERT INTO accounts(identification_hash,name,currency) VALUES('ledger-test','Test bank','EUR') RETURNING id",
  );

  async function api(
    route: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) {
    const response = await handleMcpApi(
      new NextRequest(`http://localhost/api/${route}`, {
        method,
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
      route.split("/"),
      "synthetic-session",
    );
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }

  type Item = [categoryId: string, amount: number];

  async function receipt(date: string, items: Item[], merchant = "Shop") {
    const id = randomUUID();
    await query(
      `INSERT INTO receipts(id,file_hash,filename,content_type,storage_path)
       VALUES($1::uuid,($1::uuid)::text,'test.txt','text/plain','unused')`,
      [id],
    );
    await editReceipt(id, date, items, merchant);
    return id;
  }

  function editReceipt(
    id: string,
    date: string,
    items: Item[],
    merchant = "Shop",
  ) {
    return api(`receipts/${id}`, {
      merchant,
      retailer: "unknown",
      currency: "EUR",
      purchased_at: date,
      total: decimalMoney(items.reduce((sum, [, amount]) => sum + amount, 0)),
      items: items.map(([category_id, amount]) => ({
        category_id,
        amount: decimalMoney(amount),
        description: category_id,
      })),
    });
  }

  async function bank(
    date: string,
    records: Array<
      [key: string, amount: number, merchant: string, description?: string]
    >,
  ) {
    const rows: BankTransaction[] = records.map(
      ([key, amount, merchant, description]) => ({
        entry_reference: key,
        credit_debit_indicator: amount > 0 ? "CRDT" : "DBIT",
        creditor: amount < 0 ? { name: merchant } : undefined,
        debtor: amount > 0 ? { name: merchant } : undefined,
        remittance_information: description ? [description] : [],
        transaction_amount: {
          amount: decimalMoney(Math.abs(amount)),
          currency: "EUR",
        },
        booking_date: date,
        status: "BOOK",
      }),
    );
    await importBankTransactions(account.id, rows);
    const payments = await query<{
      source_reference: string;
      id: string;
      kind: string;
    }>(
      "SELECT source_reference,id,kind FROM transactions WHERE account_id=$1 AND source_reference=ANY($2)",
      [account.id, records.map(([key]) => key)],
    );
    return Object.fromEntries(
      payments.map((row) => [row.source_reference, row]),
    );
  }

  const link = (receiptId: string, transactionId: string, amount: number) =>
    api(`receipts/${receiptId}/link`, {
      transactionId,
      amount: decimalMoney(amount),
    });
  const unlink = (receiptId: string, transactionId: string) =>
    api(`receipts/${receiptId}/unlink`, { transactionId });

  async function cash(receiptId: string) {
    return (
      await query<{
        id: string;
        kind: string;
        amount: number;
        manual: boolean;
      }>("SELECT id,kind,amount,manual FROM transactions WHERE source_key=$1", [
        `receipt:${receiptId}`,
      ])
    )[0];
  }

  async function allocations(id: string) {
    const rows = await query<{ category_id: string; amount: number }>(
      "SELECT category_id,amount FROM ledger_allocations WHERE transaction_id=$1 ORDER BY category_id",
      [id],
    );
    return Object.fromEntries(rows.map((row) => [row.category_id, row.amount]));
  }

  async function review(date: string) {
    return (
      await transactionReviewQueue(
        new URLSearchParams({ from: date, to: date }),
      )
    ).ids;
  }

  function categoryTotals(
    summary: Awaited<ReturnType<typeof overview>>,
  ): Record<string, number> {
    return Object.fromEntries(
      summary.categories.map((row) => [row.id, row.amount]),
    );
  }

  const refundDate = "2028-01-05";
  const refundId = await receipt(refundDate, [
    ["groceries", -700],
    ["household", -300],
  ]);
  await query(
    "INSERT INTO rules(field,pattern,category_id) VALUES('merchant','Shop','transport')",
  );
  const { card } = await bank(refundDate, [
    ["card", 250, "Card merchant", "Refund"],
  ]);
  await link(refundId, card.id, 250);
  await api(`receipts/${refundId}/cash`, {});
  const cashId = (await cash(refundId)).id;
  assert.equal((await cash(refundId)).kind, "refund");
  assert.equal((await cash(refundId)).amount, 750);
  const splitRefund = await overview("2028-01", "EUR");
  assert.equal(splitRefund.income, 0);
  assert.equal(splitRefund.spending, -1000);
  assert.deepEqual(categoryTotals(splitRefund), {
    groceries: -700,
    household: -300,
  });

  await unlink(refundId, card.id);
  // Recreate the historical failure and verify the review flag and top-up.
  await query("UPDATE transactions SET kind='income' WHERE id=$1", [cashId]);
  await saveReceiptReviewRequired(false);
  assert.ok((await review(refundDate)).includes(cashId));
  assert.equal(
    (await api(`transactions/${cashId}`)).payment_direction_conflict,
    true,
  );
  await api(`receipts/${refundId}/cash`, {});
  assert.equal((await cash(refundId)).id, cashId);
  assert.equal((await cash(refundId)).amount, 1000);
  assert.equal((await cash(refundId)).kind, "refund");
  assert.deepEqual(await allocations(cashId), {
    groceries: -700,
    household: -300,
  });

  await query("UPDATE transactions SET kind='income' WHERE id=$1", [cashId]);
  await api("rules/apply", {});
  assert.equal((await cash(refundId)).kind, "refund");
  assert.ok(!(await review(refundDate)).includes(cashId));

  await query("UPDATE transactions SET kind='income',manual=true WHERE id=$1", [
    cashId,
  ]);
  await api("rules/apply", {});
  assert.equal((await cash(refundId)).kind, "income");
  assert.ok((await review(refundDate)).includes(cashId));
  await api(`transactions/${cashId}`, {
    kind: "refund",
    allocations: [{ category_id: "gifts", amount: "-10.00" }],
  });
  await editReceipt(refundId, refundDate, [
    ["groceries", -800],
    ["household", -300],
  ]);
  await api(`receipts/${refundId}/cash`, {});
  await api("rules/apply", {});
  assert.equal((await cash(refundId)).manual, true);
  assert.deepEqual(await allocations(cashId), { gifts: -1100 });
  await unlink(refundId, cashId);
  assert.equal(await cash(refundId), undefined);
  assert.equal((await overview("2028-01", "EUR")).refunds, 250);
  console.log(
    "✓ Cash refunds split, top up, survive rule reapplication and disappear after unlinking",
  );

  await query(
    `INSERT INTO rules(field,pattern,category_id) VALUES
     ('merchant','Lightyear','groceries'),('merchant','Pensionikeskus','household')`,
  );
  const ruleDate = "2028-02-05";
  const entries = await bank(ruleDate, [
    ["withdrawal", 10000, "Lightyear", "Withdrawal"],
    ["pension", 4200, "Pensionikeskus", "Väljamakse"],
    ["actual-refund", 200, "Lightyear", "Refund"],
    ["salary", 34000, "Lightyear", "Salary"],
    ["debit", -875, "Lightyear", "Card payment"],
  ]);
  assert.deepEqual(
    Object.values(entries)
      .map(({ kind }) => kind)
      .sort(),
    ["expense", "income", "investment", "pension", "refund"],
  );
  assert.deepEqual(await allocations(entries["actual-refund"].id), {
    groceries: -200,
  });

  await query(
    "UPDATE transactions SET kind='expense' WHERE id=ANY($1::uuid[])",
    [[entries.withdrawal.id, entries.pension.id]],
  );
  await query("UPDATE transactions SET manual=true WHERE id=$1", [
    entries.pension.id,
  ]);
  assert.ok((await review(ruleDate)).includes(entries.withdrawal.id));
  assert.ok((await review(ruleDate)).includes(entries.pension.id));
  await api("rules/apply", {});
  assert.ok(!(await review(ruleDate)).includes(entries.withdrawal.id));
  assert.ok((await review(ruleDate)).includes(entries.pension.id));
  await api(`transactions/${entries.pension.id}`, { kind: "pension" });
  const ruleSummary = await overview("2028-02", "EUR");
  assert.equal(ruleSummary.investment.withdrawn, 10000);
  assert.equal(ruleSummary.pension.withdrawn, 4200);
  assert.equal(ruleSummary.income, 34000);
  assert.equal(ruleSummary.spending, 675);
  assert.deepEqual(categoryTotals(ruleSummary), { groceries: 675 });
  console.log(
    "✓ Rule classification distinguishes withdrawals, refunds, salary and purchases and flags legacy conflicts",
  );

  const linkedDate = "2028-03-05";
  const linkedRefund = await receipt(linkedDate, [["health", -500]]);
  const { linked } = await bank(linkedDate, [
    ["linked", 500, "Broker", "Refund"],
  ]);
  await link(linkedRefund, linked.id, 500);
  await bank(linkedDate, [
    ["linked", 500, "Lightyear", "Investment account withdrawal"],
  ]);
  assert.equal((await api(`transactions/${linked.id}`)).kind, "refund");
  await unlink(linkedRefund, linked.id);
  assert.equal((await api(`transactions/${linked.id}`)).kind, "investment");
  console.log(
    "✓ An existing bank link preserves refund direction on reimport and releases it on unlink",
  );

  const pendingReceipt = await receipt(linkedDate, [["health", -300]]);
  await importBankTransactions(account.id, [
    {
      entry_reference: "pending-refund",
      credit_debit_indicator: "CRDT",
      debtor: { name: "Other merchant" },
      remittance_information: ["Refund"],
      transaction_amount: { amount: "3.00", currency: "EUR" },
      booking_date: linkedDate,
      status: "PDNG",
    },
  ]);
  const [pending] = await query<{ id: string }>(
    "SELECT id FROM transactions WHERE source_reference='pending-refund'",
  );
  await link(pendingReceipt, pending.id, 300);
  const { booked } = await bank(linkedDate, [
    ["booked", 300, "Other merchant"],
  ]);
  assert.equal((await api(`transactions/${booked.id}`)).kind, "refund");
  assert.deepEqual(await allocations(booked.id), { health: -300 });
  console.log(
    "✓ A booked bank credit inherits the pending refund's receipt even without a refund keyword",
  );

  const splitDate = "2028-04-05";
  const cents = await receipt(splitDate, [
    ["groceries", 1],
    ["household", 1],
  ]);
  const coins = await bank(splitDate, [
    ["coin1", -1, "Test merchant"],
    ["coin2", -1, "Test merchant"],
  ]);
  const [first, second] = [coins.coin1.id, coins.coin2.id].sort();
  await Promise.all([link(cents, second, 1), link(cents, first, 1)]);
  assert.deepEqual(await allocations(first), { groceries: 1 });
  assert.deepEqual(await allocations(second), { household: 1 });
  assert.deepEqual(categoryTotals(await overview("2028-04", "EUR")), {
    groceries: 1,
    household: 1,
  });
  await unlink(cents, first);
  assert.deepEqual(await allocations(second), { groceries: 1 });
  await unlink(cents, second);
  await link(cents, first, 1);
  await link(cents, second, 1);
  assert.deepEqual(await allocations(first), { groceries: 1 });
  assert.deepEqual(await allocations(second), { household: 1 });
  await editReceipt(cents, splitDate, [
    ["transport", 1],
    ["health", 1],
  ]);
  assert.deepEqual(await allocations(first), { transport: 1 });
  assert.deepEqual(await allocations(second), { health: 1 });
  console.log(
    "✓ Two concurrent one-cent links reconcile regardless of link order and refresh on edits and unlink",
  );

  const unevenDate = "2028-05-05";
  const uneven = await receipt(unevenDate, [
    ["groceries", 8],
    ["household", 6],
    ["transport", -3],
  ]);
  const payments = await bank(unevenDate, [
    ["odd1", -2, "Test merchant"],
    ["odd2", -4, "Test merchant"],
    ["odd3", -5, "Test merchant"],
  ]);
  await link(uneven, payments.odd2.id, 4);
  await link(uneven, payments.odd1.id, 2);
  assert.equal(
    Object.values(categoryTotals(await overview("2028-05", "EUR"))).reduce(
      (a, b) => a + b,
    ),
    11,
  );
  for (const [id, amount] of [
    [payments.odd2.id, 4],
    [payments.odd1.id, 2],
  ] as const) {
    const posted = await allocations(id);
    assert.equal(
      Object.values(posted).reduce((a, b) => a + b),
      amount,
    );
    assert.equal(posted.uncategorized, undefined);
  }
  await link(uneven, payments.odd3.id, 5);
  assert.deepEqual(categoryTotals(await overview("2028-05", "EUR")), {
    groceries: 8,
    household: 6,
    transport: -3,
  });
  await api(`transactions/${payments.odd2.id}`, {
    kind: "expense",
    allocations: [{ category_id: "gifts", amount: "0.04" }],
  });
  await editReceipt(uneven, unevenDate, [
    ["groceries", 9],
    ["household", 5],
    ["transport", -3],
  ]);
  await api("rules/apply", {});
  assert.deepEqual(await allocations(payments.odd2.id), { gifts: 4 });
  console.log(
    "✓ Uneven partial receipts balance, discounts reconcile, and manual allocations survive edits",
  );
} finally {
  await pool.end();
  await database.dispose();
}
