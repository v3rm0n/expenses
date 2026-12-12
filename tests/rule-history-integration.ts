import assert from "node:assert/strict";
import { mock } from "node:test";
import pg from "pg";
import { NextRequest } from "next/server";
import type { BankTransaction } from "../src/lib/types";
import { handleMcpApi } from "../src/server/api";
import { importBankTransactions } from "../src/server/banking";
import { query } from "../src/server/db";

async function measureQueries<T>(run: () => Promise<T>) {
  const calls: string[] = [];
  const original = pg.Client.prototype.query;
  let returnedProductItems = 0;
  const instrumented = mock.method(
    pg.Client.prototype,
    "query",
    function (
      this: pg.Client,
      statement: string | pg.QueryConfig,
      ...args: unknown[]
    ) {
      const sql = typeof statement === "string" ? statement : statement.text;
      calls.push(sql);
      const result = Reflect.apply(original, this, [statement, ...args]);
      if (sql.startsWith("SELECT i.id,i.receipt_id")) {
        return result.then((rows: pg.QueryResult) => {
          returnedProductItems += rows.rows.length;
          return rows;
        });
      }
      return result;
    },
  );
  try {
    const result = await run();
    return {
      result,
      total: calls.length,
      returnedProductItems,
      categories: calls.filter((sql) =>
        sql.includes("bool_and(a.source='manual')"),
      ).length,
      receiptChoices: calls.filter((sql) =>
        sql.startsWith("SELECT DISTINCT t.merchant,t.receipt_not_required"),
      ).length,
      rules: calls.filter(
        (sql) =>
          sql ===
          "SELECT * FROM rules WHERE enabled ORDER BY priority,created_at",
      ).length,
      paymentLocks: calls.filter(
        (sql) => sql === "SELECT * FROM transactions WHERE id=$1 FOR UPDATE",
      ).length,
      productCandidates: calls.filter((sql) =>
        sql.startsWith("SELECT receipt_id,description FROM receipt_items"),
      ).length,
      productItems: calls.filter((sql) =>
        sql.startsWith("SELECT i.id,i.receipt_id"),
      ).length,
    };
  } finally {
    instrumented.mock.restore();
  }
}

export async function testRuleHistory() {
  const [visible, ignored] = await query(
    `INSERT INTO accounts(identification_hash,name,currency,ignored)
    VALUES('rule42-visible','Rule history test','CHF',false),
      ('rule42-ignored','Ignored rule history test','CHF',true) RETURNING id`,
  );
  await query(
    "INSERT INTO owner(id,name,password_hash) VALUES(1,'Rule history test','unused')",
  );
  const ruleRequest = (method: string, suffix = "", body?: object) =>
    handleMcpApi(
      new NextRequest(`http://localhost/api/rules${suffix}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
      ["rules", ...suffix.split("/").filter(Boolean)],
      "rule-history-integration",
    );

  const names = [
    "Issue42 Merchant",
    "Issue42 Split",
    "Issue42 Conflict",
    "Issue42 Ignored",
  ];
  try {
    const teach = async (
      account: string,
      key: string,
      merchant: string,
      categories: string[],
      receiptChoice: boolean,
    ) => {
      const [{ id }] = await query(
        `INSERT INTO transactions(account_id,source_key,amount,currency,kind,booked_at,merchant,manual,receipt_not_required)
        VALUES($1,$2,-100,'CHF','expense','2028-05-01',$3,true,$4) RETURNING id`,
        [account, key, merchant, receiptChoice],
      );
      for (const category of categories)
        await query(
          "INSERT INTO allocations(transaction_id,category_id,amount,source) VALUES($1,$2,$3,'manual')",
          [id, category, 100 / categories.length],
        );
      await query(
        "INSERT INTO corrections(entity,entity_id,change) VALUES('transaction',$1,$2)",
        [id, JSON.stringify({ receiptNotRequired: receiptChoice })],
      );
    };
    await teach(
      visible.id,
      "rule42-merchant",
      "Ｉssue42   MERCHANT",
      ["health"],
      true,
    );
    await teach(
      ignored.id,
      "rule42-hidden-conflict",
      names[0],
      ["transport"],
      false,
    );
    await teach(
      visible.id,
      "rule42-split",
      names[1],
      ["health", "transport"],
      true,
    );
    await teach(visible.id, "rule42-conflict-a", names[2], ["health"], true);
    await teach(
      visible.id,
      "rule42-conflict-b",
      names[2],
      ["transport"],
      false,
    );
    await teach(ignored.id, "rule42-hidden-only", names[3], ["health"], true);

    await query(
      "UPDATE transactions SET description='Issue42 target' WHERE source_key='rule42-merchant'",
    );
    await teach(
      visible.id,
      "ref:rule42-moving",
      "Issue42 Old Merchant",
      ["health"],
      true,
    );
    const movingRecords: BankTransaction[] = [
      {
        entry_reference: "rule42-before-move",
        creditor: { name: "Issue42 Old Merchant" },
      },
      {
        entry_reference: "rule42-moving",
        creditor: { name: "Issue42 New Merchant" },
      },
      {
        entry_reference: "rule42-after-move-old",
        creditor: { name: "Issue42 Old Merchant" },
      },
      {
        entry_reference: "rule42-after-move-new",
        creditor: { name: "Issue42 New Merchant" },
      },
    ].map((record) => ({
      ...record,
      transaction_amount: { amount: "1.00", currency: "CHF" },
      credit_debit_indicator: "DBIT",
      status: "BOOK",
      booking_date: "2028-05-02",
    }));
    assert.equal(await importBankTransactions(visible.id, movingRecords), 3);
    const moved = await query(
      `SELECT t.source_key,t.receipt_not_required,a.category_id
      FROM transactions t JOIN allocations a ON a.transaction_id=t.id
      WHERE t.source_key IN ('ref:rule42-before-move','ref:rule42-after-move-old','ref:rule42-after-move-new')
      ORDER BY t.source_key`,
    );
    assert.deepEqual(moved, [
      {
        source_key: "ref:rule42-after-move-new",
        category_id: "health",
        receipt_not_required: true,
      },
      {
        source_key: "ref:rule42-after-move-old",
        category_id: "uncategorized",
        receipt_not_required: false,
      },
      {
        source_key: "ref:rule42-before-move",
        category_id: "health",
        receipt_not_required: true,
      },
    ]);

    const records: BankTransaction[] = Array.from({ length: 256 }, (_, i) => ({
      entry_reference: `rule42-import-${i}`,
      transaction_amount: { amount: "1.00", currency: "CHF" },
      credit_debit_indicator: "DBIT",
      status: "BOOK",
      booking_date: "2028-05-02",
      creditor: {
        name: i === 0 ? "Ｉssue42\u00a0Merchant" : names[i % names.length],
      },
      remittance_information:
        i < 3 ? ["Issue42\tTarget"] : ["Ordinary payment"],
    }));
    const first = await measureQueries(() =>
      importBankTransactions(visible.id, records),
    );
    assert.equal(first.result, records.length);
    assert.deepEqual(
      [first.categories, first.receiptChoices, first.rules],
      [1, 1, 1],
    );
    assert.ok(
      first.total <= 10 * records.length + 16,
      `Import used ${first.total} queries`,
    );

    const payments = () =>
      query(
        `SELECT t.id,t.source_key,t.receipt_not_required,a.category_id,a.source
      FROM transactions t JOIN allocations a ON a.transaction_id=t.id
      WHERE t.account_id=$1 AND t.source_key LIKE 'ref:rule42-import-%'`,
        [visible.id],
      );
    for (const payment of await payments()) {
      const i = Number(payment.source_key.split("-").at(-1)) % names.length;
      assert.equal(payment.category_id, i === 0 ? "health" : "uncategorized");
      assert.equal(payment.receipt_not_required, i < 2);
    }

    // Reimport leaves an explicit receipt decision intact.
    const linkedPayment = (await payments()).find(
      ({ source_key }) => source_key === "ref:rule42-import-4",
    )!;
    await query(
      "UPDATE transactions SET receipt_not_required=false WHERE id=$1",
      [linkedPayment.id],
    );
    await query(
      `INSERT INTO corrections(entity,entity_id,change) VALUES('transaction',$1,'{"receiptNotRequired":false}')`,
      [linkedPayment.id],
    );
    const repeated = await measureQueries(() =>
      importBankTransactions(visible.id, records),
    );
    assert.equal(repeated.result, 0);
    assert.deepEqual(
      [repeated.categories, repeated.receiptChoices, repeated.rules],
      [1, 0, 1],
    );
    assert.equal(
      (await payments()).find(({ id }) => id === linkedPayment.id)
        ?.receipt_not_required,
      false,
    );

    const paymentRule = await ruleRequest("POST", "", {
      field: "description",
      pattern: "Issue42 target",
      category_id: "groceries",
      applyExisting: true,
    });
    assert.equal(paymentRule.status, 201);
    const { id: paymentRuleId } = await paymentRule.json();
    assert.equal(
      (await payments()).filter(({ source }) => source === "rule").length,
      3,
    );

    const removed = await measureQueries(() =>
      ruleRequest("DELETE", `/${paymentRuleId}`),
    );
    assert.equal(removed.result.status, 200);
    assert.deepEqual(
      [
        removed.categories,
        removed.rules,
        removed.paymentLocks,
        removed.productItems,
      ],
      [1, 1, 3, 0],
    );
    assert.ok(
      removed.total <= 25,
      `Scoped rule deletion used ${removed.total} queries`,
    );
    assert.equal(
      (await payments()).filter(({ source }) => source === "rule").length,
      0,
    );
    assert.equal(
      (
        await query(
          "SELECT category_id FROM allocations a JOIN transactions t ON t.id=a.transaction_id WHERE t.source_key='rule42-merchant'",
        )
      )[0].category_id,
      "health",
    );

    await query(
      `WITH unrelated AS (
        INSERT INTO receipts(file_hash,filename,content_type,storage_path)
        SELECT 'rule42-unrelated-'||n,'unrelated.txt','text/plain','synthetic'
        FROM generate_series(1,128) n RETURNING id
      )
      INSERT INTO receipt_items(receipt_id,position,description,amount,category_id,parsed_category_id)
      SELECT id,0,'Unrelated item',100,'groceries','groceries' FROM unrelated`,
    );
    const [{ id: receiptId }] = await query(
      `INSERT INTO receipts(file_hash,filename,content_type,storage_path,retailer,total,currency,status)
      VALUES('rule42-linked','rule42.txt','text/plain','synthetic','wolt',100,'CHF','matched') RETURNING id`,
    );
    await query(
      `INSERT INTO receipt_items(receipt_id,position,description,amount,category_id,parsed_category_id,manual)
      VALUES($1,0,'Ｉssue42 beverage',130,'restaurants','restaurants',false),
        ($1,1,'Discount',-40,'restaurants','restaurants',false),
        ($1,2,'Issue42 beverage add-on',10,'health','restaurants',true),
        ($1,3,'Issue42 future rule item',0,'restaurants','restaurants',false)`,
      [receiptId],
    );
    await query(
      "INSERT INTO receipt_payments(receipt_id,transaction_id,amount) VALUES($1,$2,100)",
      [receiptId, linkedPayment.id],
    );
    assert.equal(
      (
        await ruleRequest("POST", "", {
          field: "product",
          pattern: "Issue42 future rule item",
          category_id: "utilities",
        })
      ).status,
      201,
    );
    const productRule = {
      field: "product",
      pattern: "Issue42 beverage",
      category_id: "groceries",
      applyExisting: true,
    };
    const receiptCategories = async () =>
      (
        await query(
          "SELECT category_id FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
          [receiptId],
        )
      ).map(({ category_id }) => category_id);
    const linkedCategories = async () =>
      await query(
        "SELECT category_id,amount,source FROM allocations WHERE transaction_id=$1 ORDER BY category_id",
        [linkedPayment.id],
      );
    const rejectJournal = async (operation: () => Promise<Response>) => {
      // The update reaches the linked payment after changing the receipt lines.
      await query(`CREATE FUNCTION issue42_fail_history() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.transaction_id = TG_ARGV[0]::uuid THEN
            RAISE EXCEPTION 'injected issue42 historical allocation failure';
          END IF;
          RETURN NEW;
        END $$`);
      await query(`CREATE TRIGGER issue42_fail_history BEFORE INSERT ON allocations
        FOR EACH ROW EXECUTE FUNCTION issue42_fail_history('${linkedPayment.id}')`);
      try {
        assert.equal((await operation()).status, 500);
      } finally {
        await query("DROP TRIGGER issue42_fail_history ON allocations");
        await query("DROP FUNCTION issue42_fail_history()");
      }
    };

    const originalAllocation = await linkedCategories();
    await rejectJournal(() => ruleRequest("POST", "", productRule));
    assert.equal(
      (
        await query("SELECT id FROM rules WHERE pattern=$1", [
          productRule.pattern,
        ])
      ).length,
      0,
    );
    assert.deepEqual(await receiptCategories(), [
      "restaurants",
      "restaurants",
      "health",
      "restaurants",
    ]);
    assert.deepEqual(await linkedCategories(), originalAllocation);

    const created = await measureQueries(() =>
      ruleRequest("POST", "", productRule),
    );
    assert.equal(created.result.status, 201);
    assert.deepEqual(
      [
        created.productCandidates,
        created.productItems,
        created.paymentLocks,
        created.categories,
      ],
      [1, 1, 1, 0],
    );
    assert.equal(created.returnedProductItems, 4);
    const { id: productRuleId } = await created.result.json();
    assert.deepEqual(await receiptCategories(), [
      "groceries",
      "groceries",
      "health",
      "restaurants",
    ]);
    const ruledAllocation = [
      { category_id: "groceries", amount: 90, source: "receipt" },
      { category_id: "health", amount: 10, source: "receipt" },
    ];
    assert.deepEqual(await linkedCategories(), ruledAllocation);

    await rejectJournal(() =>
      ruleRequest("POST", `/${productRuleId}`, { enabled: false, priority: 1 }),
    );
    await rejectJournal(() => ruleRequest("DELETE", `/${productRuleId}`));
    assert.deepEqual(
      (
        await query("SELECT enabled,priority FROM rules WHERE id=$1", [
          productRuleId,
        ])
      )[0],
      { enabled: true, priority: 100 },
    );
    assert.deepEqual(await receiptCategories(), [
      "groceries",
      "groceries",
      "health",
      "restaurants",
    ]);
    assert.deepEqual(await linkedCategories(), ruledAllocation);
    assert.equal(
      (await ruleRequest("DELETE", `/${productRuleId}`)).status,
      200,
    );
    assert.deepEqual(await receiptCategories(), [
      "restaurants",
      "restaurants",
      "health",
      "restaurants",
    ]);
    assert.deepEqual(await linkedCategories(), [
      { category_id: "health", amount: 10, source: "receipt" },
      { category_id: "restaurants", amount: 90, source: "receipt" },
    ]);

    console.log(
      `  Rule history query counts: ${records.length} payments imported with ${first.total} queries, reimported with ${repeated.total}; scoped payment and product rule changes used ${removed.total} and ${created.total} queries.`,
    );
  } finally {
    const accounts = [visible.id, ignored.id];
    await query(
      "DELETE FROM rules WHERE pattern IN ('Issue42 target','Issue42 beverage','Issue42 future rule item')",
    );
    await query(
      "DELETE FROM receipts WHERE file_hash='rule42-linked' OR file_hash LIKE 'rule42-unrelated-%'",
    );
    await query(
      "DELETE FROM corrections WHERE entity='transaction' AND entity_id IN (SELECT id::text FROM transactions WHERE account_id=ANY($1::uuid[]))",
      [accounts],
    );
    await query("DELETE FROM transactions WHERE account_id=ANY($1::uuid[])", [
      accounts,
    ]);
    await query("DELETE FROM accounts WHERE id=ANY($1::uuid[])", [accounts]);
    await query("DELETE FROM owner WHERE id=1");
  }
}
