import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { isolatedDatabase } from "./test-database";
import {
  receiptText,
  textPdf,
  scannedPdf,
  selverCsv,
  selverPdfText,
  selverLegacyPdfText,
  woltReceiptText,
  woltOrderId,
  lidlReceiptText,
  coopReceiptText,
  amazonReceiptText,
  amazonOrderId,
} from "../tests/fixtures";
import type { BankTransaction } from "../src/lib/types";
const database = await isolatedDatabase("integration"),
  restored = await isolatedDatabase("restore");
const temporary = await mkdtemp(path.join(tmpdir(), "expenses-test-"));
const databaseInDifferentTimeZone = new URL(database.url);
databaseInDifferentTimeZone.searchParams.set("options", "-c TimeZone=UTC");
process.env.DATABASE_URL = databaseInDifferentTimeZone.toString();
process.env.DATA_DIR = path.join(temporary, "originals");
const signingKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ type: "pkcs8", format: "pem" });
await writeFile(path.join(temporary, "test-signing-key.pem"), signingKey, {
  mode: 0o600,
});
process.env.ENABLE_BANKING_APP_ID = "test-application";
process.env.ENABLE_BANKING_PRIVATE_KEY_PATH = path.join(
  temporary,
  "test-signing-key.pem",
);
const { query, transaction, migrate, pool } = await import("../src/server/db");
const {
  importBankTransactions,
  bankFingerprint,
  syncBank,
  completeBankAuthorization,
} = await import("../src/server/banking");
const { storeReceipt, processReceipt, extractDocument, storageFile } =
  await import("../src/server/receipts");
const { overview, spendingAnalysis, receiptDetail, receiptPage, receiptList } =
  await import("../src/server/reporting");
const {
  emailReviewPage,
  processEmail,
  readEmailMessage,
  receiveEmail,
  retryEmail,
  setEmailResolved,
} = await import("../src/server/email");
const { applyAllocations, autoMatchReceipt, linkReceipt, reclassify } =
  await import("../src/server/ledger");
const { getQueue } = await import("../src/server/queue");
const { writeBackup, restoreBackup } = await import("./archive");
const { config } = await import("../src/server/config");
const { encrypt, digest } = await import("../src/server/crypto");
const { importStartDate, saveImportStartDate, removeReceipts } =
  await import("../src/server/import-window");
let checks = 0;
const check = (message: string, fn: () => Promise<void>) =>
  fn().then(() => {
    checks++;
    console.log(`✓ ${message}`);
  });
try {
  await migrate();
  await check(
    "operations health tracks worker outages and scheduled backup recovery",
    async () => {
      const { NextRequest } = await import("next/server");
      const { handleApi } = await import("../src/server/api");
      const { getActiveAlerts } = await import("../src/server/alerts");
      const { runScheduledBackup, saveBackupSchedule } =
        await import("../src/server/backup");
      const endpoint = (segments: string[]) =>
        handleApi(
          new NextRequest(`${config.appUrl}/api/${segments.join("/")}`),
          segments,
        );
      const health = async (status: number, worker: string, backup: string) => {
        const liveness = await endpoint(["health"]);
        assert.equal(liveness.status, 200);
        assert.deepEqual(await liveness.json(), { ok: true });

        const operations = await endpoint(["health", "operations"]);
        assert.equal(operations.status, status);
        assert.deepEqual(await operations.json(), {
          ok: status === 200,
          worker,
          backup,
        });
        assert.match(operations.headers.get("cache-control") ?? "", /no-store/);
      };
      const backupAlert = async () =>
        (await getActiveAlerts()).find((alert) => alert.category === "backup");
      await health(503, "missing", "off");
      await query(
        "INSERT INTO settings (key,value,updated_at) VALUES ('worker_heartbeat','true',now()-interval '11 minutes')",
      );
      await health(503, "stale", "off");
      await query(
        "UPDATE settings SET updated_at=now() WHERE key='worker_heartbeat'",
      );
      await health(200, "ok", "off");

      await saveBackupSchedule({ frequency: "daily", retentionCount: 2 });
      await health(200, "ok", "ok");
      await query(`UPDATE settings SET value=value || '{"enabledAt":"2000-01-01T00:00:00Z"}'
      WHERE key='backup:schedule'`);
      await health(503, "ok", "overdue");
      assert.equal((await backupAlert())?.href, "/settings?section=backups");

      const unusableDirectory = path.join(temporary, "unusable-backup-dir");
      await writeFile(unusableDirectory, "test fixture");
      assert.equal(
        (await runScheduledBackup({ backupDir: unusableDirectory })).lastStatus,
        "error",
      );
      await health(503, "ok", "failed");
      assert.equal((await backupAlert())?.severity, "critical");
      await saveBackupSchedule({ frequency: "off", retentionCount: 2 });
      await health(200, "ok", "off");
      assert.equal(await backupAlert(), undefined);

      await saveBackupSchedule({ frequency: "daily", retentionCount: 2 });
      // Re-enabling the schedule must respect the automatic retry backoff.
      assert.equal(
        (await runScheduledBackup({ backupDir: unusableDirectory })).lastStatus,
        "error",
      );
      await query(`UPDATE settings SET value=value || '{"lastAutomaticFailureAt":"2000-01-01T00:00:00Z"}'
        WHERE key='backup:schedule'`);
      const recovered = await runScheduledBackup({
        backupDir: path.join(temporary, "scheduled-backups"),
      });
      assert.equal(
        recovered.lastStatus,
        "ok",
        recovered.lastError ?? undefined,
      );
      await health(200, "ok", "ok");
      assert.equal(await backupAlert(), undefined);
      await query(
        "DELETE FROM settings WHERE key IN ('worker_heartbeat','backup:schedule')",
      );
    },
  );

  await check(
    "webhook delivery preserves concurrent alert settings and destination-specific deduplication",
    async () => {
      const {
        dispatchPendingAlerts,
        getAlertConfigSummary,
        saveAlertConfig,
        sendTestAlert,
      } = await import("../src/server/alerts");
      const categories = {
        consent: false,
        sync: false,
        worker: true,
        backup: false,
        budget: false,
      };
      const original = {
        enabled: true,
        format: "generic" as const,
        webhookUrl: "https://old.example.com/topic",
        categories,
        budgetThresholdPercent: 85,
      };
      const fetch = globalThis.fetch;
      try {
        await saveAlertConfig(original);
        globalThis.fetch = async (url) => {
          assert.equal(String(url), original.webhookUrl);
          return new Response(null, { status: 503 });
        };
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 0 });
        assert.match(
          (await getAlertConfigSummary()).lastError ?? "",
          /HTTP 503/,
        );

        // Change an unrelated setting while delivery is running and reject duplicate dispatch.
        globalThis.fetch = async (url) => {
          assert.equal(String(url), original.webhookUrl);
          assert.deepEqual(await dispatchPendingAlerts(), { sent: 0 });
          const saved = await saveAlertConfig({
            ...original,
            budgetThresholdPercent: 92,
          });
          assert.equal(saved.budgetThresholdPercent, 92);
          return new Response(null, { status: 204 });
        };
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 1 });
        const delivered = await getAlertConfigSummary();
        assert.equal(delivered.budgetThresholdPercent, 92);
        assert.ok(delivered.lastDispatchedAt);
        assert.equal(delivered.lastError, null);
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 0 });

        const next = {
          ...original,
          webhookUrl: "https://next.example.com/topic",
        };
        await saveAlertConfig(next);
        globalThis.fetch = async (url) => {
          assert.equal(String(url), next.webhookUrl);
          await saveAlertConfig({ ...next, enabled: false });
          return new Response(null, { status: 503 });
        };
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 0 });
        const disabled = await getAlertConfigSummary();
        assert.equal(disabled.enabled, false);
        assert.equal(disabled.lastError, null);
        assert.equal(disabled.lastDispatchedAt, null);

        const replacement = {
          ...original,
          webhookUrl: "https://replacement.example.com/topic",
        };
        await saveAlertConfig(next);
        globalThis.fetch = async (url) => {
          assert.equal(String(url), next.webhookUrl);
          await saveAlertConfig(replacement);
          return new Response(null, { status: 204 });
        };
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 1 });
        const replaced = await getAlertConfigSummary();
        assert.equal(replaced.webhookHost, "replacement.example.com");
        assert.equal(replaced.lastDispatchedAt, null);

        globalThis.fetch = async (url) => {
          assert.equal(String(url), replacement.webhookUrl);
          return new Response(null, { status: 204 });
        };
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 1 });
        assert.deepEqual(await dispatchPendingAlerts(), { sent: 0 });

        globalThis.fetch = async (url) => {
          assert.equal(String(url), replacement.webhookUrl);
          await saveAlertConfig({ ...original, clearWebhook: true });
          return new Response(null, { status: 503 });
        };
        await assert.rejects(sendTestAlert(), /HTTP 503/);
        const cleared = await getAlertConfigSummary();
        assert.equal(cleared.hasWebhook, false);
        assert.equal(cleared.enabled, false);
        assert.equal(cleared.lastDispatchedAt, null);
        assert.equal(cleared.lastError, null);
      } finally {
        globalThis.fetch = fetch;
        await query(
          "DELETE FROM settings WHERE key IN ('alerts:config','alerts:sent')",
        );
      }
    },
  );

  await check(
    "rule history is atomic and bounded by affected records",
    async () => {
      const { testRuleHistory } =
        await import("../tests/rule-history-integration");
      await testRuleHistory();
    },
  );
  await check(
    "ignoring accounts hides stored transactions and totals reversibly",
    async () => {
      const { transactionList, transactionFilters, applicationState } =
        await import("../src/server/reporting");
      const { transactionReviewQueue } =
        await import("../src/server/transaction-review");
      const { trialBalance } = await import("../src/server/accounting");
      const { journalPage, financialStatements } =
        await import("../src/server/bookkeeping");
      const wallets = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('visibility-kept','Kept','PLN'),('visibility-hidden','Hidden','PLN') RETURNING id",
      );
      const entries: string[] = [];
      await query(
        "INSERT INTO owner(id,name,password_hash) VALUES(1,'Visibility test','unused')",
      );
      const [receipt] = await query(
        "INSERT INTO receipts(file_hash,filename,content_type,storage_path,purchased_at,total,currency) VALUES('visibility-test','visibility.txt','text/plain','visibility-test','2028-01-05',500,'PLN') RETURNING id",
      );
      try {
        for (const wallet of wallets) {
          await importBankTransactions(wallet.id, [
            {
              entry_reference: `expense-${wallet.id}`,
              transaction_amount: { amount: "5.00", currency: "PLN" },
              credit_debit_indicator: "DBIT",
              status: "BOOK",
              booking_date: "2028-01-05",
              creditor: { name: "Visibility shop" },
            },
            {
              entry_reference: `pending-${wallet.id}`,
              transaction_amount: { amount: "2.00", currency: "PLN" },
              credit_debit_indicator: "DBIT",
              status: "PDNG",
              booking_date: "2028-01-06",
              creditor: { name: "Visibility shop" },
            },
          ]);
        }
        entries.push(
          ...(
            await query(
              "SELECT id FROM transactions WHERE account_id=ANY($1::uuid[])",
              [wallets.map((w) => w.id)],
            )
          ).map((t) => t.id),
        );
        const filters = new URLSearchParams({
          currency: "PLN",
          from: "2028-01-01",
          to: "2028-01-31",
          limit: "1",
        });
        const baselineReview = (await applicationState()).review.transactions;
        for (const ignored of [false, true, false]) {
          await query("UPDATE accounts SET ignored=$2 WHERE id=$1", [
            wallets[1].id,
            ignored,
          ]);
          const expected = ignored ? 1 : 2;
          assert.equal(
            (await receiptDetail(receipt.id)).candidates.length,
            expected * 2,
          );
          const list = await transactionList(filters);
          assert.equal(list.count, expected * 2);
          assert.equal(list.rows.length, 1);
          assert.equal(
            (
              await transactionList(
                new URLSearchParams({
                  currency: "PLN",
                  account: wallets[1].id,
                }),
              )
            ).count,
            ignored ? 0 : 2,
          );
          const { where, values } = transactionFilters(filters);
          assert.equal(
            (
              await query(
                `SELECT count(*)::int AS count FROM transactions t WHERE ${where}`,
                values,
              )
            )[0].count,
            expected * 2,
          );
          const summary = await overview("2028-01", "PLN");
          assert.equal(summary.spending, expected * 500);
          assert.equal(summary.transactions, expected);
          assert.equal(summary.pending.count, expected);
          assert.equal(summary.pending.amount, expected * 200);
          assert.equal(
            summary.categories.reduce((sum, c) => sum + c.amount, 0),
            expected * 500,
          );
          const analysis = await spendingAnalysis("2028-01", "PLN");
          assert.equal(analysis.months.at(-1)?.spending, expected * 500);
          assert.equal(
            (await transactionReviewQueue(filters)).ids.length,
            expected,
          );
          assert.equal(
            (await applicationState()).review.transactions,
            baselineReview - (ignored ? 1 : 0),
          );
          const journals = await journalPage({ currency: "PLN" });
          assert.equal(journals.count, expected);
          const balance = await trialBalance("PLN");
          assert.equal(balance.debit, expected * 500);
          assert.equal(balance.credit, expected * 500);
          assert.equal(
            (await financialStatements("PLN", "2028-01-01", "2028-01-31"))
              .expenses,
            expected * 500,
          );
          assert.equal(
            (
              await query(
                "SELECT count(*)::int AS count FROM transactions WHERE id=ANY($1::uuid[])",
                [entries],
              )
            )[0].count,
            4,
          );
        }
      } finally {
        await query("DELETE FROM receipts WHERE id=$1", [receipt.id]);
        await query("DELETE FROM owner WHERE id=1");
        await query(
          "DELETE FROM transactions WHERE account_id=ANY($1::uuid[])",
          [wallets.map((w) => w.id)],
        );
        await query("DELETE FROM accounts WHERE id=ANY($1::uuid[])", [
          wallets.map((w) => w.id),
        ]);
      }
    },
  );
  await check(
    "imports learn consistent owner categories and receipt exemptions",
    async () => {
      const { setReceiptRequirements } =
        await import("../src/server/receipt-requirements");
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency,source) VALUES('history-learning','History learning','EUR','bank') RETURNING id",
      );
      const record = (
        id: string,
        merchant = "Test catering",
        currency = "EUR",
      ): BankTransaction => ({
        entry_reference: id,
        transaction_amount: { amount: "8.50", currency },
        credit_debit_indicator: "DBIT",
        booking_date: "2026-11-01",
        status: "BOOK",
        creditor: { name: merchant },
        remittance_information: [`Changing reference ${id}`],
      });
      const get = async (id: string) =>
        (
          await query(
            "SELECT t.*,a.category_id,a.source FROM transactions t JOIN allocations a ON a.transaction_id=t.id WHERE t.account_id=$1 AND source_reference=$2",
            [account.id, id],
          )
        )[0];
      try {
        await importBankTransactions(account.id, [record("owner")]);
        const owner = await get("owner");
        await transaction(async (db) => {
          await db.query("UPDATE transactions SET manual=true WHERE id=$1", [
            owner.id,
          ]);
          await db.query(
            "UPDATE allocations SET category_id='restaurants',source='manual' WHERE transaction_id=$1",
            [owner.id],
          );
          await setReceiptRequirements([owner.id], true, db);
        });
        await importBankTransactions(account.id, [
          record("next", " TEST Catering "),
          record("different", "Other catering"),
          record("currency", "Test catering", "USD"),
        ]);
        const next = await get("next");
        assert.equal(next.category_id, "restaurants");
        assert.equal(next.source, "merchant");
        assert.equal(next.manual, false);
        assert.equal(next.receipt_not_required, true);
        assert.equal((await get("different")).category_id, "uncategorized");
        assert.equal((await get("currency")).receipt_not_required, false);
        await transaction((db) => setReceiptRequirements([next.id], false, db));
        await importBankTransactions(account.id, [
          record("next", " TEST Catering "),
          record("conflict"),
        ]);
        assert.equal((await get("next")).receipt_not_required, false);
        assert.equal((await get("conflict")).receipt_not_required, false);
        // Conflicting owner categories disable inference; automatic results cannot vote.
        await query("UPDATE transactions SET manual=true WHERE id=$1", [
          next.id,
        ]);
        await query(
          "UPDATE allocations SET category_id='gifts',source='manual' WHERE transaction_id=$1",
          [next.id],
        );
        await importBankTransactions(account.id, [record("ambiguous")]);
        assert.equal((await get("ambiguous")).category_id, "uncategorized");
        // Explicit rules still take precedence over history.
        const [rule] = await query(
          "INSERT INTO rules(field,pattern,category_id) VALUES('merchant','Test catering','subscriptions') RETURNING id",
        );
        try {
          await importBankTransactions(account.id, [record("explicit")]);
          assert.equal((await get("explicit")).category_id, "subscriptions");
        } finally {
          await query("DELETE FROM rules WHERE id=$1", [rule.id]);
        }
      } finally {
        await query(
          "DELETE FROM corrections WHERE entity_id IN (SELECT id::text FROM transactions WHERE account_id=$1)",
          [account.id],
        );
        await query("DELETE FROM transactions WHERE account_id=$1", [
          account.id,
        ]);
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
      }
    },
  );
  await check(
    "saved similar categories apply to future bank imports with the same matching criteria",
    async () => {
      const { saveSimilarCategoryRule } =
        await import("../src/server/similar-transactions");
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency,source) VALUES('similar-future-test','Future category test','EUR','bank') RETURNING id",
      );
      const merchant = "Future matching merchant";
      const entry = { merchant, kind: "expense", currency: "EUR" };
      const record = (
        id: string,
        description = "Package fee - November",
        name = merchant,
        currency = "EUR",
        direction: "DBIT" | "CRDT" = "DBIT",
        status = "BOOK",
      ): BankTransaction => ({
        entry_reference: id,
        transaction_amount: { amount: "4.50", currency },
        credit_debit_indicator: direction,
        booking_date: "2026-11-01",
        status,
        creditor: { name },
        remittance_information: [description],
      });
      const allocation = async (id: string) =>
        (
          await query(
            "SELECT a.*,t.manual FROM allocations a JOIN transactions t ON t.id=a.transaction_id WHERE t.account_id=$1 AND t.source_reference=$2",
            [account.id, id],
          )
        )[0];
      try {
        await transaction((db) =>
          saveSimilarCategoryRule(entry, "Package fee", "fees_taxes", db),
        );
        await importBankTransactions(account.id, [
          record(
            "match",
            "Package fee - November",
            " FUTURE matching merchant ",
          ),
          record(
            "pending",
            "Package fee - December",
            merchant,
            "EUR",
            "DBIT",
            "PDNG",
          ),
          record("other-description", "Unrelated purchase"),
          record("other-merchant", undefined, `${merchant} extra`),
          record("other-currency", undefined, merchant, "USD"),
          record("refund", "Package fee refund", merchant, "EUR", "CRDT"),
        ]);
        for (const id of ["match", "pending"]) {
          const row = await allocation(id);
          assert.equal(row.category_id, "fees_taxes");
          assert.equal(row.source, "rule");
          assert.equal(row.amount, 450);
          assert.equal(row.manual, false);
        }
        for (const id of [
          "other-description",
          "other-merchant",
          "other-currency",
          "refund",
        ])
          assert.equal((await allocation(id)).category_id, "uncategorized");

        // Repeating the action updates the saved category rather than creating duplicates.
        await transaction((db) =>
          saveSimilarCategoryRule(entry, "package FEE", "subscriptions", db),
        );
        const [saved] = await query(
          "SELECT count(*) AS count FROM similar_category_rules WHERE merchant=$1",
          [merchant.toLowerCase()],
        );
        assert.equal(saved.count, 1);
        await importBankTransactions(account.id, [record("next-month")]);
        assert.equal(
          (await allocation("next-month")).category_id,
          "subscriptions",
        );

        await query(
          "UPDATE transactions SET manual=true WHERE account_id=$1 AND source_reference='match'",
          [account.id],
        );
        await importBankTransactions(account.id, [record("match")]);
        assert.equal((await allocation("match")).category_id, "fees_taxes");

        const [receipt] = await query(
          "INSERT INTO receipts(file_hash,filename,content_type,storage_path,merchant,total,currency,status) VALUES('similar-future-receipt','future.txt','text/plain','future.txt',$1,450,'EUR','ready') RETURNING id",
          [merchant],
        );
        const [payment] = await query(
          "SELECT id FROM transactions WHERE account_id=$1 AND source_reference='next-month'",
          [account.id],
        );
        try {
          await query(
            "INSERT INTO receipt_items(receipt_id,position,description,amount,category_id) VALUES($1,1,'Food',450,'groceries')",
            [receipt.id],
          );
          await transaction((db) =>
            linkReceipt(receipt.id, payment.id, 450, false, db),
          );
          assert.equal(
            (await allocation("next-month")).category_id,
            "groceries",
          );
        } finally {
          await query("DELETE FROM receipts WHERE id=$1", [receipt.id]);
        }

        await transaction((db) =>
          saveSimilarCategoryRule(entry, "", "gifts", db),
        );
        await importBankTransactions(account.id, [
          record("merchant-only", "A new purchase"),
        ]);
        assert.equal((await allocation("merchant-only")).category_id, "gifts");
      } finally {
        await query("DELETE FROM transactions WHERE account_id=$1", [
          account.id,
        ]);
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
        await query("DELETE FROM similar_category_rules WHERE merchant=$1", [
          merchant.toLowerCase(),
        ]);
      }
    },
  );
  await check(
    "spending plans persist per currency and month and reserve external pending payments once",
    async () => {
      const { saveSpendingPlan, loadSpendingPlan, financialOverview } =
        await import("../src/server/spending-plan");
      const { emptyPlan } = await import("../src/lib/spending-plan");
      const { dateInTimeZone } = await import("../src/lib/dates");
      const today = dateInTimeZone(config.timeZone);
      const month = today.slice(0, 7);
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('planning-test','Planning test','BRL') RETURNING id",
      );
      const add = async (
        key: string,
        amount: number,
        kind: string,
        status = "PDNG",
        date: string | null = null,
        currency = "BRL",
      ) => {
        const [entry] = await query(
          "INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency) VALUES($1,$2,$3,$4,$5,$6,'Planning test',$7) RETURNING id",
          [account.id, key, amount, kind, status, date, currency],
        );
        if (status === "BOOK" && kind === "expense")
          await query(
            "INSERT INTO allocations VALUES($1,'groceries',$2,'manual')",
            [entry.id, -amount],
          );
      };
      try {
        await add("income", 100000, "income", "BOOK", today);
        await add("expense", -10000, "expense", "BOOK", today);
        await add("investment", -1000, "investment", "BOOK", today);
        await add("pending-expense", -2000, "expense");
        await add("pending-investment", -1000, "investment");
        await add("pending-internal", -50000, "transfer");
        await add("pending-cash", -50000, "cash_movement");
        await add(
          "pending-other-currency",
          -50000,
          "expense",
          "PDNG",
          null,
          "AUD",
        );
        const plan = {
          ...emptyPlan(),
          income: 100000,
          investmentMonthly: 5000,
          buffer: 1000,
          cashBalance: 10000,
          investmentAnnual: 12000,
          budgets: [{ categoryId: "groceries", amount: 20000, flexible: true }],
        };
        const initial = await loadSpendingPlan(month, "BRL");
        const saved = await saveSpendingPlan(
          month,
          "BRL",
          plan,
          initial.revisions,
        );
        assert.ok(saved.cashUpdatedAt);
        assert.deepEqual((await loadSpendingPlan(month, "BRL")).plan, plan);
        const same = await saveSpendingPlan(
          month,
          "BRL",
          {
            ...plan,
            income: 110000,
          },
          saved.revisions,
        );
        assert.equal(same.cashUpdatedAt, saved.cashUpdatedAt);
        const other = await loadSpendingPlan(
          `${month.slice(0, 4)}-${month.endsWith("-01") ? "02" : "01"}`,
          "BRL",
        );
        assert.equal(other.saved, false);
        assert.equal(other.plan.income, month.endsWith("-01") ? 110000 : null);
        assert.equal(other.plan.investmentAnnual, 12000);
        assert.equal(
          (await loadSpendingPlan(month, "AUD")).plan.investmentAnnual,
          0,
        );
        const report = await financialOverview(month, "BRL");
        assert.equal(report.pending.spending, 2000);
        assert.equal(report.pending.investment, 1000);
        assert.equal(report.pending.outgoing, 3000);
        assert.equal(report.outlook.cashBeforePayday, 6000);
        assert.equal(
          report.outlook.investment.remaining,
          Math.max(5000, Math.ceil(12000 / (13 - Number(month.slice(5, 7))))) -
            2000,
        );
        // One-off flags alter only the forecast pace, not booked totals or goals.
        await query(
          "UPDATE transactions SET forecast_excluded=true WHERE account_id=$1 AND source_key='expense'",
          [account.id],
        );
        const oneOff = await financialOverview(month, "BRL");
        assert.equal(oneOff.spending, report.spending);
        assert.equal(
          oneOff.categories.find((c) => c.id === "groceries")?.oneOffAmount,
          10000,
        );
        assert.equal(oneOff.outlook.variableSpent, 0);
        assert.equal(
          oneOff.outlook.forecastSpending,
          report.spending + report.pending.spending,
        );
        await query(
          "UPDATE transactions SET forecast_excluded=false WHERE account_id=$1",
          [account.id],
        );
        await assert.rejects(
          saveSpendingPlan(
            month,
            "BRL",
            {
              ...plan,
              budgets: [
                { categoryId: "nonexistent", amount: 10, flexible: true },
              ],
            },
            same.revisions,
          ),
          /existing spending categories/,
        );
      } finally {
        await transaction(async (db) => {
          await db.query("DELETE FROM transactions WHERE account_id=$1", [
            account.id,
          ]);
          await db.query("DELETE FROM accounts WHERE id=$1", [account.id]);
          await db.query("DELETE FROM settings WHERE key IN ($1,$2)", [
            `spending-plan:BRL:${month}`,
            `annual-goals:BRL:${month.slice(0, 4)}`,
          ]);
        });
      }
    },
  );
  await check(
    "plan revisions guard concurrent edits, shared years and inherited plans",
    async () => {
      const { saveSpendingPlan, loadSpendingPlan } =
        await import("../src/server/spending-plan");
      const currency = "ISK";
      const [january, february, march] = ["2030-01", "2030-02", "2030-03"];
      const status409 = { status: 409 };
      try {
        const blank = await loadSpendingPlan(january, currency);
        const competing = await Promise.allSettled(
          [10, 20].map((buffer) =>
            saveSpendingPlan(
              january,
              currency,
              { ...blank.plan, buffer },
              blank.revisions,
            ),
          ),
        );
        const [winner] = competing.filter(
          (result) => result.status === "fulfilled",
        );
        const [loser] = competing.filter(
          (result) => result.status === "rejected",
        );
        assert.ok(winner);
        assert.equal(loser?.reason.status, 409);
        const first = await loadSpendingPlan(january, currency);
        assert.deepEqual(first, winner.value);

        const inherited = await loadSpendingPlan(february, currency);
        assert.equal(inherited.inheritedFrom, january);
        await saveSpendingPlan(
          january,
          currency,
          { ...first.plan, buffer: 42 },
          first.revisions,
        );
        await assert.rejects(
          saveSpendingPlan(
            february,
            currency,
            { ...inherited.plan, spendingLimit: 50 },
            inherited.revisions,
          ),
          status409,
        );

        const olderSource = await loadSpendingPlan(march, currency);
        const freshFebruary = await loadSpendingPlan(february, currency);
        const savedFebruary = await saveSpendingPlan(
          february,
          currency,
          { ...freshFebruary.plan, spendingLimit: 50 },
          freshFebruary.revisions,
        );
        await assert.rejects(
          saveSpendingPlan(
            march,
            currency,
            olderSource.plan,
            olderSource.revisions,
          ),
          status409,
        );
        assert.equal(
          (await loadSpendingPlan(march, currency)).inheritedFrom,
          february,
        );

        const freshJanuary = await loadSpendingPlan(january, currency);
        const januaryWithTarget = await saveSpendingPlan(
          january,
          currency,
          { ...freshJanuary.plan, investmentAnnual: 5000 },
          freshJanuary.revisions,
        );
        assert.equal(
          januaryWithTarget.revisions.monthly,
          freshJanuary.revisions.monthly,
        );
        await assert.rejects(
          saveSpendingPlan(
            february,
            currency,
            { ...savedFebruary.plan, buffer: 30 },
            savedFebruary.revisions,
          ),
          status409,
        );
        const currentFebruary = await loadSpendingPlan(february, currency);
        assert.equal(currentFebruary.plan.investmentAnnual, 5000);
        assert.equal(currentFebruary.plan.buffer, 42);
        assert.equal(
          currentFebruary.revisions.monthly,
          savedFebruary.revisions.monthly,
        );
        const reconciled = await saveSpendingPlan(
          february,
          currency,
          { ...currentFebruary.plan, buffer: 30 },
          currentFebruary.revisions,
        );
        assert.equal(reconciled.plan.buffer, 30);
        assert.equal(reconciled.plan.investmentAnnual, 5000);
        assert.equal(
          reconciled.revisions.annual,
          januaryWithTarget.revisions.annual,
        );
      } finally {
        await query("DELETE FROM settings WHERE key=ANY($1::text[])", [
          [january, february, march]
            .map((month) => `spending-plan:${currency}:${month}`)
            .concat(`annual-goals:${currency}:2030`),
        ]);
      }
    },
  );
  await check(
    "pending windows use the app day across DST even in a different database timezone",
    async () => {
      const { financialOverview } = await import("../src/server/spending-plan");
      const { monthBillMatchTransactions } =
        await import("../src/server/recurring");
      const zone = config.timeZone;
      const currency = "NZD";
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('timezone-test','Timezone test',$1) RETURNING id",
        [currency],
      );
      try {
        config.timeZone = "America/New_York";
        const [databaseZone] = await query(
          "SELECT current_setting('TimeZone') AS zone",
        );
        assert.equal(databaseZone.zone, "UTC");
        await query(
          `INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,value_at,merchant,currency,created_at)
         VALUES ($1,'outside',-10,'expense','PDNG',NULL,NULL,'Outside',$2,'2026-03-08T04:59:00Z'),
                ($1,'inside',-20,'expense','PDNG',NULL,NULL,'Inside',$2,'2026-03-08T05:00:00Z'),
                ($1,'calendar-date',-30,'expense','PDNG',NULL,'2026-03-08','Calendar',$2,'2026-03-08T04:59:00Z')`,
          [account.id, currency],
        );
        const before = new Date("2026-04-07T03:59:00Z");
        const after = new Date("2026-04-07T04:00:00Z");
        assert.equal(
          (await overview("2026-04", currency, 1, before)).pending.amount,
          60,
        );
        assert.equal(
          (await overview("2026-04", currency, 1, after)).pending.amount,
          50,
        );
        const report = await financialOverview("2026-04", currency, after);
        assert.equal(report.today, "2026-04-07");
        assert.equal(report.pending.spending, 50);
        // Outstanding holds can span months, but April bills only match April payments.
        assert.deepEqual(
          await monthBillMatchTransactions("2026-04", currency, report.today),
          [],
        );
        await query(
          `INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,value_at,merchant,currency,created_at)
         VALUES ($1,'previous-month',-10,'expense','PDNG',NULL,NULL,'Outside',$2,'2026-04-01T03:59:00Z'),
                ($1,'start-of-month',-20,'expense','PDNG',NULL,NULL,'Inside',$2,'2026-04-01T04:00:00Z'),
                ($1,'explicit-date',-30,'expense','PDNG',NULL,'2026-04-01','Calendar',$2,'2026-04-01T03:59:00Z')`,
          [account.id, currency],
        );
        assert.deepEqual(
          (await monthBillMatchTransactions("2026-04", currency, report.today))
            .map(({ merchant, date }) => [merchant, date])
            .sort(),
          [
            ["Calendar", "2026-04-01"],
            ["Inside", "2026-04-01"],
          ],
        );
      } finally {
        config.timeZone = zone;
        await query("DELETE FROM transactions WHERE account_id=$1", [
          account.id,
        ]);
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
      }
    },
  );
  await check(
    "bill payment allocation and settlement preserve actuals and reserve ambiguous obligations",
    async () => {
      const { saveSpendingPlan, loadSpendingPlan, financialOverview } =
        await import("../src/server/spending-plan");
      const { emptyPlan } = await import("../src/lib/spending-plan");
      const today = new Intl.DateTimeFormat("sv-SE", {
        timeZone: config.timeZone,
      }).format(new Date());
      const month = today.slice(0, 7);
      const currency = "ISK";
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('bill-allocations-test','Bill allocation test',$1) RETURNING id",
        [currency],
      );
      const add = async (
        merchant: string,
        amount: number,
        status: "BOOK" | "PDNG" = "BOOK",
        excluded = false,
      ) => {
        const [row] = await query<{ id: string }>(
          `INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency,forecast_excluded)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [
            account.id,
            randomUUID(),
            amount,
            amount > 0 ? "refund" : "expense",
            status,
            today,
            merchant,
            currency,
            excluded,
          ],
        );
        return row.id;
      };
      const allocations = (id: string, rows: [string, number][]) =>
        transaction(async (db) => {
          for (const [category, amount] of rows)
            await db.query(
              "INSERT INTO allocations VALUES($1,$2,$3,'manual')",
              [id, category, amount],
            );
        });
      const base = {
        ...emptyPlan(),
        spendingLimit: 20000,
        cashBalance: 20000,
        budgets: [{ categoryId: "housing", amount: 10000, flexible: true }],
      };
      const bill = {
        id: randomUUID(),
        name: "Synthetic provider",
        amount: 4000,
        dueDay: Number(today.slice(8, 10)),
        status: "paid" as const,
        categoryId: "housing",
        matchMerchant: "Synthetic provider",
      };
      const second = { ...bill, id: randomUUID(), status: "unpaid" as const };
      try {
        const oneOff = await add("Synthetic one-off", -5000, "BOOK", true);
        await allocations(oneOff, [["transport", 5000]]);
        const paid = await add(bill.name, -4000);
        await allocations(paid, [
          ["transport", 3000],
          ["groceries", 1000],
        ]);
        const everyday = await add("Synthetic everyday", -4000);
        await allocations(everyday, [["transport", 4000]]);
        const refund = await add(
          "Synthetic one-off refund",
          1000,
          "BOOK",
          true,
        );
        await allocations(refund, [["transport", -1000]]);
        await saveSpendingPlan(
          month,
          currency,
          {
            ...base,
            bills: [bill, second],
          },
          (await loadSpendingPlan(month, currency)).revisions,
        );
        const overview = () => financialOverview(month, currency);
        const manual = await overview();
        assert.equal(manual.spending, 12000);
        assert.equal(manual.outlook.variableSpent, 8000);
        assert.equal(manual.outlook.unpaidTotal, 4000);
        assert.equal(manual.outlook.allowance, 4000);
        assert.equal(manual.outlook.cashBeforePayday, 16000);
        assert.equal(manual.billMatches[1].review, "ambiguous");
        assert.deepEqual(manual.billMatches[1].candidateIds, [paid]);

        await saveSpendingPlan(
          month,
          currency,
          {
            ...base,
            bills: [{ ...bill, paymentId: paid }, second],
          },
          (await loadSpendingPlan(month, currency)).revisions,
        );
        const distinct = await overview();
        assert.equal(distinct.spending, 12000);
        assert.equal(distinct.outlook.variableSpent, 4000);
        assert.deepEqual(
          distinct.categories
            .filter((category) =>
              ["transport", "groceries", "housing"].includes(category.id),
            )
            .map(({ id, amount, excludedPaceAmount }) => [
              id,
              amount,
              excludedPaceAmount,
            ])
            .sort(),
          [
            ["groceries", 1000, 1000],
            ["housing", 0, 0],
            ["transport", 11000, 7000],
          ],
        );
        await query(
          "UPDATE transactions SET forecast_excluded=true WHERE id=$1",
          [paid],
        );
        const overlap = await overview();
        assert.equal(
          overlap.outlook.variableSpent,
          distinct.outlook.variableSpent,
        );
        assert.equal(
          overlap.outlook.forecastSpending,
          distinct.outlook.forecastSpending,
        );
        assert.deepEqual(
          overlap.outlook.categories.map(({ projected }) => projected),
          distinct.outlook.categories.map(({ projected }) => projected),
        );

        const pending = await add(bill.name, -4000, "PDNG");
        await saveSpendingPlan(
          month,
          currency,
          {
            ...base,
            bills: [
              { ...bill, paymentId: paid },
              { ...second, paymentId: pending, status: "pending" },
            ],
          },
          (await loadSpendingPlan(month, currency)).revisions,
        );
        const waiting = await overview();
        assert.equal(waiting.pending.spending, 4000);
        assert.equal(waiting.outlook.unpaidTotal, 0);
        assert.equal(waiting.outlook.allowance, manual.outlook.allowance);
        assert.equal(
          waiting.outlook.cashBeforePayday,
          manual.outlook.cashBeforePayday,
        );
        const booked = await add(bill.name, -4000);
        await allocations(booked, [["transport", 4000]]);
        await query(
          "UPDATE transactions SET status='SUPERSEDED',settled_by=$2 WHERE id=$1",
          [pending, booked],
        );
        const settled = await overview();
        assert.equal(settled.billMatches[1].transactionId, booked);
        assert.equal(settled.billMatches[1].effectiveStatus, "paid");
        assert.equal(settled.pending.spending, 0);
        assert.equal(settled.outlook.allowance, waiting.outlook.allowance);
        assert.equal(
          settled.outlook.forecastSpending,
          waiting.outlook.forecastSpending,
        );
      } finally {
        await query("DELETE FROM transactions WHERE account_id=$1", [
          account.id,
        ]);
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
        await query("DELETE FROM settings WHERE key=ANY($1::text[])", [
          [
            `spending-plan:${currency}:${month}`,
            `annual-goals:${currency}:${month.slice(0, 4)}`,
          ],
        ]);
      }
    },
  );
  await check(
    "merchant aliases group history and future imports, preserve originals, and allow reversible edits",
    async () => {
      const { merchantGroups, saveMerchantGroup, deleteMerchantGroup } =
        await import("../src/server/merchants");
      const { transactionList } = await import("../src/server/reporting");
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('merchant-alias-test','Merchant alias test','EUR') RETURNING id",
      );
      let groupId: string | undefined;
      try {
        const [defaults] = await query(
          "SELECT merchant_name(' WOLT ') AS wolt,merchant_name('Wolt Eesti Oue') AS legal,merchant_name('Balti Jaama Selver') AS selver",
        );
        assert.deepEqual(defaults, {
          wolt: "Wolt",
          legal: "Wolt",
          selver: "Selver",
        });
        const add = async (key: string, merchant: string, amount: number) => {
          const [entry] = await query(
            "INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency) VALUES($1,$2,$3,$4,'BOOK','2038-01-15',$5,'EUR') RETURNING id",
            [
              account.id,
              key,
              amount,
              amount > 0 ? "refund" : "expense",
              merchant,
            ],
          );
          await query(
            "INSERT INTO allocations VALUES($1,'groceries',$2,'manual')",
            [entry.id, -amount],
          );
        };
        await add("alias-first", "Test Branch One", -1000);
        await transaction(async (db) => {
          await db.query(
            `UPDATE allocations SET amount=700 WHERE transaction_id=(SELECT id FROM transactions WHERE account_id=$1 AND source_key='alias-first')`,
            [account.id],
          );
          await db.query(
            `INSERT INTO allocations SELECT id,'gifts',300,'manual' FROM transactions WHERE account_id=$1 AND source_key='alias-first'`,
            [account.id],
          );
        });
        await add("alias-second", "Test Branch Two", -2000);
        const group = await saveMerchantGroup({
          name: "Test Company",
          aliases: [
            "Test Branch One",
            "Test Branch Two",
            " TEST   BRANCH ONE ",
          ],
        });
        groupId = group.id;
        await add("alias-future", "TEST  BRANCH TWO", -500);
        await add("alias-refund", "Test Branch One", 200);
        await add("alias-unrelated", "Test Branch Three", -100);
        const report = await overview("2038-01", "EUR");
        assert.deepEqual(
          report.merchants.find((row) => row.merchant === "Test Company"),
          { merchant: "Test Company", amount: 3300, count: 4 },
        );
        await add("alias-similar", "Test Company Mart", -120);
        await query(
          `UPDATE transactions SET note='Test Company' WHERE account_id=$1 AND source_key='alias-unrelated'`,
          [account.id],
        );
        await query(
          `INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency)
          VALUES ($1,'alias-income',400,'income','BOOK','2038-01-15','Test Company','EUR'),
                 ($1,'alias-pending',-320,'expense','PDNG','2038-01-15','Test Company','EUR')`,
          [account.id],
        );
        const analysis = await spendingAnalysis("2038-01", "EUR", 1);
        const { merchantProfile, transactionsDrillThroughUrl } =
          await import("../src/lib/spending-analysis");
        const merchant = "Test Company";
        const profile = merchantProfile(analysis, merchant);
        assert.equal(profile.totalSpend, 3300);
        assert.equal(profile.transactionCount, 4);
        assert.equal(profile.averagePurchase, 825);
        assert.deepEqual(profile.monthly, [
          { month: "2038-01", amount: 3300, count: 4 },
        ]);
        const drill = (category?: string, exact = true) =>
          new URL(
            transactionsDrillThroughUrl({
              from: analysis.from,
              to: analysis.to,
              currency: analysis.currency,
              selectedMonth: "2038-01",
              merchant: exact ? merchant : undefined,
              category,
            }),
            "http://localhost",
          ).searchParams;
        const filtered = await transactionList(drill());
        assert.equal(filtered.count, profile.transactionCount);
        assert.equal(-filtered.bookedTotal, profile.totalSpend);
        assert.ok(
          filtered.rows.every(
            (row) =>
              row.merchant_group === merchant && row.merchant !== merchant,
          ),
        );
        const grocery = merchantProfile(
          analysis,
          merchant,
          "2038-01",
          "groceries",
        );
        const groceryList = await transactionList(drill("groceries"));
        assert.equal(groceryList.count, grocery.transactionCount);
        assert.equal(groceryList.categoryTotal, grocery.totalSpend);
        assert.equal(grocery.totalSpend, 3000);
        await query(
          `INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency)
          VALUES ($1,'alias-remainder',-400,'expense','BOOK','2038-01-15','Test Branch One','EUR')`,
          [account.id],
        );
        const withRemainder = await spendingAnalysis("2038-01", "EUR", 1);
        const uncategorized = merchantProfile(
          withRemainder,
          merchant,
          "2038-01",
          "uncategorized",
        );
        const uncategorizedList = await transactionList(drill("uncategorized"));
        assert.equal(uncategorized.transactionCount, 1);
        assert.equal(uncategorizedList.count, uncategorized.transactionCount);
        assert.equal(uncategorizedList.categoryTotal, uncategorized.totalSpend);
        await query(
          "DELETE FROM transactions WHERE account_id=$1 AND source_key='alias-remainder'",
          [account.id],
        );
        const periodList = await transactionList(drill(undefined, false));
        assert.equal(periodList.count, 6);
        const freeText = await transactionList(
          new URLSearchParams({ search: merchant, account: account.id }),
        );
        assert.equal(freeText.count, 8);
        const originalSearch = await transactionList(
          new URLSearchParams({ search: "Branch One", account: account.id }),
        );
        assert.equal(originalSearch.count, 2);
        await assert.rejects(
          saveMerchantGroup({
            name: "Other Company",
            aliases: [" test branch one "],
          }),
          /already belongs/,
        );
        await assert.rejects(
          saveMerchantGroup({ name: "TEST COMPANY", aliases: [] }),
          /already belongs/,
        );
        await assert.rejects(
          saveMerchantGroup({
            id: "00000000-0000-0000-0000-000000000000",
            name: "Missing",
            aliases: [],
          }),
          /not found/,
        );
        await saveMerchantGroup({
          id: group.id,
          name: "Renamed Company",
          aliases: ["Test Branch One"],
        });
        const renamed = await transactionList(
          new URLSearchParams({
            search: "Renamed Company",
            account: account.id,
          }),
        );
        assert.equal(renamed.count, 2);
        const [removedAlias] = await query(
          "SELECT merchant_name('Test Branch Two') AS name",
        );
        assert.equal(removedAlias.name, "Test Branch Two");
        const groups = await merchantGroups();
        assert.ok(groups.names.some((row) => row.name === "TEST  BRANCH TWO"));
        await deleteMerchantGroup(group.id);
        groupId = undefined;
        const [original] = await query(
          "SELECT merchant_name('Test Branch One') AS name",
        );
        assert.equal(original.name, "Test Branch One");
        const [normalization] = await query(
          "SELECT merchant_key(' ＷＯＬＴ  ') AS name",
        );
        assert.equal(normalization.name, "wolt");
      } finally {
        if (groupId) await deleteMerchantGroup(groupId);
        await query("DELETE FROM transactions WHERE account_id=$1", [
          account.id,
        ]);
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
      }
    },
  );
  await check(
    "year-over-year history coverage distinguishes a zero month from a gap before import",
    async () => {
      const [account] = await query(
        `INSERT INTO accounts(identification_hash,name,currency,history_from,history_to)
      VALUES('coverage-test','Coverage test','SEK','2023-02-01','2024-03-31') RETURNING id`,
      );
      try {
        const feb = await spendingAnalysis("2024-02", "SEK", 1);
        assert.equal(feb.months[0].spending, 0);
        assert.equal(feb.previousYear?.activeMonths, 0);
        assert.equal(feb.previousYear?.comparable, true);
        assert.equal(feb.coverage[0].coveredDays, 29);
        assert.equal(feb.previousYear?.coverage[0].coveredDays, 28);
        const quarter = await spendingAnalysis("2024-03", "SEK", 3);
        assert.equal(quarter.previousYear?.comparable, false);
        assert.deepEqual(
          quarter.previousYear?.coverage.map((month) => month.coveredDays),
          [0, 28, 31],
        );
      } finally {
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
      }
    },
  );
  await check(
    "six-month reports reconcile split allocations, refunds and contributions across year boundaries",
    async () => {
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('analysis-test','Analysis test','KWD') RETURNING id",
      );
      try {
        const entries = [
          [-1000, "expense", "BOOK", "2035-11-01", "Market", "KWD"],
          [200, "refund", "BOOK", "2035-12-15", "Market", "KWD"],
          [900, "refund", "BOOK", "2036-04-30", "Shop", "KWD"],
          [10000, "income", "BOOK", "2036-01-01", "Salary", "KWD"],
          [-3000, "investment", "BOOK", "2036-01-01", "Investments", "KWD"],
          [-1000, "pension", "BOOK", "2036-01-01", "Pension", "KWD"],
          [-500, "transfer", "BOOK", "2036-01-01", "Transfer", "KWD"],
          [
            -500,
            "cash_movement",
            "BOOK",
            "2036-01-01",
            "Cash withdrawal",
            "KWD",
          ],
          [-500, "expense", "PDNG", "2036-01-01", "Pending", "KWD"],
          [-500, "expense", "SUPERSEDED", "2036-01-01", "Superseded", "KWD"],
          [-500, "expense", "BOOK", "2036-01-01", "Other currency", "EUR"],
          [-500, "expense", "BOOK", "2035-10-31", "Before window", "KWD"],
          [-500, "expense", "BOOK", "2036-05-01", "After window", "KWD"],
        ];
        for (const [index, entry] of entries.entries()) {
          const [row] = await query(
            "INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
            [account.id, `analysis-${index}`, ...entry],
          );
          if (index === 0) {
            await query(
              "INSERT INTO allocations VALUES($1,'groceries',600,'manual'),($1,'gifts',400,'manual')",
              [row.id],
            );
          } else {
            await query("INSERT INTO allocations VALUES($1,$2,$3,'manual')", [
              row.id,
              index === 2 ? "gifts" : "groceries",
              -Number(entry[0]),
            ]);
          }
        }
        const report = await spendingAnalysis("2036-04", "KWD");
        assert.equal(report.from, "2035-11-01");
        assert.equal(report.to, "2036-05-01");
        assert.deepEqual(
          report.months.map((point) => point.month),
          ["2035-11", "2035-12", "2036-01", "2036-02", "2036-03", "2036-04"],
        );
        assert.deepEqual(
          report.months.map((point) => point.spending),
          [1000, -200, 0, 0, 0, -900],
        );
        assert.equal(report.months[2].income, 10000);
        assert.equal(report.months[2].investment, 3000);
        assert.equal(report.months[2].pension, 1000);
        for (const point of report.months) {
          assert.equal(
            report.categories
              .filter((row) => row.month === point.month)
              .reduce((sum, row) => sum + row.amount, 0),
            point.spending,
          );
          assert.equal(
            report.merchants
              .filter((row) => row.month === point.month)
              .reduce((sum, row) => sum + row.amount, 0),
            point.spending,
          );
        }
        assert.deepEqual(
          [...new Set(report.merchants.map((row) => row.merchant))].sort(),
          ["Market", "Shop"],
        );
        assert.equal(
          report.categories.find(
            (row) => row.month === "2035-11" && row.id === "groceries",
          )?.amount,
          600,
        );
        assert.equal(
          report.categories.find(
            (row) => row.month === "2035-11" && row.id === "gifts",
          )?.amount,
          400,
        );
      } finally {
        await query("DELETE FROM transactions WHERE account_id=$1", [
          account.id,
        ]);
        await query("DELETE FROM accounts WHERE id=$1", [account.id]);
      }
    },
  );
  await check(
    "account nicknames are used in transactions and receipt payment links and candidates",
    async () => {
      const { transactionList } = await import("../src/server/reporting");
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,nickname,currency) VALUES('nickname-test','Bank name','Everyday spending','EUR') RETURNING id",
      );
      const [entry] = await query(
        "INSERT INTO transactions(account_id,source_key,amount,currency,kind,booked_at,merchant) VALUES($1,'nickname-test',-750,'EUR','expense','2028-01-05','Nickname purchase') RETURNING id",
        [account.id],
      );
      const [receipt] = await query(
        "INSERT INTO receipts(file_hash,filename,content_type,storage_path,purchased_at,total,currency) VALUES('nickname-test','nickname.txt','text/plain','nickname-test','2028-01-05',750,'EUR') RETURNING id",
      );
      const filters = new URLSearchParams({
        account: account.id,
        from: "2028-01-01",
        to: "2028-01-31",
      });
      assert.equal(
        (await transactionList(filters)).rows[0].account_name,
        "Everyday spending",
      );
      assert.equal(
        (await receiptDetail(receipt.id)).candidates.find(
          (c) => c.id === entry.id,
        )?.account_name,
        "Everyday spending",
      );
      await query(
        "INSERT INTO receipt_payments(receipt_id,transaction_id,amount) VALUES($1,$2,750)",
        [receipt.id, entry.id],
      );
      assert.equal(
        (await receiptDetail(receipt.id)).links[0].account_name,
        "Everyday spending",
      );
      // Bank metadata refreshes must leave the owner nickname intact.
      await query(
        "UPDATE accounts SET name='Refreshed bank name',provider_uid='refreshed' WHERE id=$1",
        [account.id],
      );
      assert.equal(
        (await transactionList(filters)).rows[0].account_name,
        "Everyday spending",
      );
      await query("UPDATE accounts SET nickname=NULL WHERE id=$1", [
        account.id,
      ]);
      assert.equal(
        (await transactionList(filters)).rows[0].account_name,
        "Refreshed bank name",
      );
      assert.equal(
        (await receiptDetail(receipt.id)).links[0].account_name,
        "Refreshed bank name",
      );
      await query("DELETE FROM receipts WHERE id=$1", [receipt.id]);
      await query("DELETE FROM transactions WHERE id=$1", [entry.id]);
      await query("DELETE FROM accounts WHERE id=$1", [account.id]);
    },
  );
  await check(
    "bulk receipt requirements audit each change, preserve ledger fields, and roll back missing IDs",
    async () => {
      const { setReceiptRequirements } =
        await import("../src/server/receipt-requirements");
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency,source) VALUES('bulk-receipt-test','Receipt bulk test','EUR','cash') RETURNING id",
      );
      const entries = await query(
        "INSERT INTO transactions(account_id,source_key,amount,currency,kind,booked_at,merchant,manual,note) VALUES($1,'bulk-a',-300,'EUR','expense','2027-03-01','Receipt test',true,'Keep this'),($1,'bulk-b',-450,'EUR','expense','2026-01-01','Receipt test',false,'Keep that') RETURNING *",
        [account.id],
      );
      const ids = entries.map((row) => row.id);
      assert.equal(
        await transaction((db) =>
          setReceiptRequirements([...ids, ids[0]], true, db, { bulk: true }),
        ),
        2,
      );
      assert.equal(
        await transaction((db) => setReceiptRequirements(ids, true, db)),
        0,
      );
      const changes = await query(
        "SELECT entity_id,change FROM corrections WHERE entity='transaction' AND entity_id=ANY($1::text[])",
        [ids],
      );
      assert.equal(changes.length, 2);
      for (const row of changes)
        assert.deepEqual(row.change, {
          bulk: true,
          receiptNotRequired: true,
          previousReceiptNotRequired: false,
        });
      await assert.rejects(
        transaction((db) =>
          setReceiptRequirements(
            [ids[0], "00000000-0000-4000-8000-000000000000"],
            false,
            db,
          ),
        ),
      );
      for (const before of entries) {
        const [after] = await query("SELECT * FROM transactions WHERE id=$1", [
          before.id,
        ]);
        assert.equal(after.receipt_not_required, true);
        const {
          updated_at: previousUpdated,
          receipt_not_required: previousFlag,
          ...previousFields
        } = before;
        const {
          updated_at: nextUpdated,
          receipt_not_required: nextFlag,
          ...nextFields
        } = after;
        assert.deepEqual(nextFields, previousFields);
      }
      assert.equal(
        await transaction((db) => setReceiptRequirements(ids, false, db)),
        2,
      );
      assert.equal(
        (
          await query(
            "SELECT 1 FROM corrections WHERE entity='transaction' AND entity_id=ANY($1::text[])",
            [ids],
          )
        ).length,
        4,
      );
      await query(
        "DELETE FROM corrections WHERE entity='transaction' AND entity_id=ANY($1::text[])",
        [ids],
      );
      await query("DELETE FROM transactions WHERE id=ANY($1::uuid[])", [ids]);
      await query("DELETE FROM accounts WHERE id=$1", [account.id]);
    },
  );
  await check(
    "removing IMAP clears credentials and polling jobs while retaining inbound email",
    async () => {
      const { PgBoss } = await import("pg-boss");
      const legacy = new PgBoss({ connectionString: config.databaseUrl });
      await legacy.start();
      let emailJob: string | null;
      try {
        await legacy.createQueue("imap-sync");
        await legacy.createQueue("email-parse", { policy: "singleton" });
        await legacy.send("imap-sync", {});
        emailJob = await legacy.send("email-parse", { upgradeProbe: true });
      } finally {
        await legacy.stop();
      }
      const boss = await getQueue();
      assert.equal(await boss.getQueue("imap-sync"), null);
      assert.ok(emailJob);
      assert.deepEqual((await boss.getJobById("email-parse", emailJob))?.data, {
        upgradeProbe: true,
      });
      await boss.deleteJob("email-parse", emailJob);

      const email = await receiveEmail(
        Buffer.from(
          "From: forwarding-noreply@google.com\r\nSubject: Gmail Forwarding Confirmation\r\nContent-Type: text/plain\r\n\r\nConfirmation code: 987654321",
        ),
      );
      await query("INSERT INTO settings(key,value) VALUES('imap',$1)", [
        JSON.stringify({ cipher: encrypt({ password: "retired-password" }) }),
      ]);
      await query(await readFile("migrations/001-initial.sql", "utf8"));
      assert.equal(
        (await query("SELECT key FROM settings WHERE key='imap'")).length,
        0,
      );
      await processEmail(email.id);
      assert.equal(
        (
          await query("SELECT status FROM inbound_emails WHERE id=$1", [
            email.id,
          ])
        )[0].status,
        "verification",
      );
      assert.match((await readEmailMessage(email.id)).text, /987654321/);
    },
  );
  await check(
    "ignored accounts skip bank requests and retain history until included again",
    async () => {
      const [connection] = await query(
        "INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until) VALUES('Ignored account test','EE',$1,now()+interval '30 days') RETURNING id",
        [encrypt({ id: "ignored-account-session" })],
      );
      const [account] = await query(
        "INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency) VALUES($1,'ignore-test:EUR','test-wallet','Included wallet','EUR') RETURNING id",
        [connection.id],
      );
      const [usd] = await query(
        "INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency,ignored) VALUES($1,'ignore-test:USD','ignored-wallet','Ignored wallet','USD',true) RETURNING id",
        [connection.id],
      );
      await importBankTransactions(usd.id, [
        {
          entry_reference: "ignored-history",
          transaction_amount: { amount: "2.00", currency: "USD" },
          credit_debit_indicator: "DBIT",
          status: "BOOK",
          booking_date: "2026-01-05",
          remittance_information: ["Existing history"],
        },
      ]);
      const [before] = await query(
        "SELECT last_sync_at,balance,(SELECT count(*)::int FROM transactions WHERE account_id=accounts.id) AS transactions FROM accounts WHERE id=$1",
        [usd.id],
      );
      const originalFetch = globalThis.fetch;
      const calls: string[] = [];
      try {
        globalThis.fetch = async (input) => {
          calls.push(new URL(String(input)).pathname);
          return Response.json({ transactions: [], balances: [] });
        };
        await syncBank(connection.id);
        assert.ok(calls.some((url) => url.includes("/test-wallet/")));
        assert.ok(!calls.some((url) => url.includes("/ignored-wallet/")));
        const [after] = await query(
          "SELECT last_sync_at,balance,(SELECT count(*)::int FROM transactions WHERE account_id=accounts.id) AS transactions FROM accounts WHERE id=$1",
          [usd.id],
        );
        assert.deepEqual(after, before);
        await query("UPDATE accounts SET ignored=false WHERE id=$1", [usd.id]);
        calls.length = 0;
        await syncBank(connection.id);
        assert.ok(calls.includes("/accounts/ignored-wallet/transactions"));
        assert.ok(calls.includes("/accounts/ignored-wallet/balances"));
        await query("UPDATE accounts SET ignored=true WHERE id=$1", [usd.id]);
        const state = "ignored-account-state",
          ownerSession = "ignored-account-owner";
        await query(
          "INSERT INTO bank_states(state_hash,session_hash,bank,valid_until,expires_at) VALUES($1,$2,$3,now()+interval '30 days',now()+interval '20 minutes')",
          [
            digest(state),
            ownerSession,
            JSON.stringify({ name: "Ignored account test", country: "EE" }),
          ],
        );
        globalThis.fetch = async () =>
          Response.json({
            session_id: "renewed-ignored-account-session",
            access: {
              valid_until: new Date(Date.now() + 30 * 86400000).toISOString(),
            },
            accounts: [
              {
                uid: "renewed-ignored-wallet",
                identification_hash: "ignore-test",
                currency: "USD",
              },
            ],
          });
        await completeBankAuthorization(
          state,
          "authorization-code",
          ownerSession,
        );
        const [renewed] = await query(
          "SELECT ignored,provider_uid FROM accounts WHERE id=$1",
          [usd.id],
        );
        assert.equal(renewed.ignored, true);
        assert.equal(renewed.provider_uid, "renewed-ignored-wallet");
        calls.length = 0;
        globalThis.fetch = async (input) => {
          calls.push(String(input));
          return Response.json({ transactions: [], balances: [] });
        };
        await syncBank(connection.id);
        assert.deepEqual(calls, []);
      } finally {
        globalThis.fetch = originalFetch;
        await query(
          "DELETE FROM transactions WHERE account_id=ANY($1::uuid[])",
          [[account.id, usd.id]],
        );
        await query("DELETE FROM accounts WHERE id=ANY($1::uuid[])", [
          [account.id, usd.id],
        ]);
        await query("DELETE FROM bank_connections WHERE id=$1", [
          connection.id,
        ]);
      }
    },
  );
  await check(
    "Lidl credentials and sessions stay encrypted; account changes reset authentication",
    async () => {
      const { saveLidl, lidlStatus } = await import("../src/server/lidl");
      const { decrypt } = await import("../src/server/crypto");
      await saveLidl({
        user: "test@example.com",
        password: "test-password",
        enabled: false,
      });
      let [setting] = await query(
        "SELECT value FROM settings WHERE key='lidl'",
      );
      assert.ok(!JSON.stringify(setting.value).includes("test-password"));
      assert.equal(
        decrypt<{ password: string }>(setting.value.cipher).password,
        "test-password",
      );
      assert.equal((await lidlStatus())?.hasPassword, true);
      assert.ok(!JSON.stringify(await lidlStatus()).includes("test-password"));
      await saveLidl({ user: "test@example.com", enabled: true });
      [setting] = await query("SELECT value FROM settings WHERE key='lidl'");
      assert.equal(
        decrypt<{ password: string }>(setting.value.cipher).password,
        "test-password",
      );
      await assert.rejects(
        saveLidl({ user: "other@example.com", enabled: true }),
        /password/,
      );
      await saveLidl({
        user: "other@example.com",
        password: "replacement",
        enabled: false,
      });
      [setting] = await query("SELECT value FROM settings WHERE key='lidl'");
      assert.equal(
        decrypt<{ password: string }>(setting.value.cipher).password,
        "replacement",
      );
      await query("DELETE FROM settings WHERE key='lidl'");
    },
  );
  const [account] = await query(
    "INSERT INTO accounts(identification_hash,iban,name,currency) VALUES('wallet:EUR','EEOWNER','Revolut EUR','EUR') RETURNING id",
  );
  const [usd] = await query(
    "INSERT INTO accounts(identification_hash,iban,name,currency) VALUES('wallet:USD','EEOWNER','Revolut USD','USD') RETURNING id",
  );
  const bank = (
    reference: string | undefined,
    amount = "5.10",
    merchant = "Rimi",
    currency = "EUR",
    direction: "DBIT" | "CRDT" = "DBIT",
  ): BankTransaction => ({
    entry_reference: reference,
    transaction_id: "unstable",
    transaction_amount: { amount, currency },
    credit_debit_indicator: direction,
    booking_date: "2026-10-02",
    status: "BOOK",
    creditor: { name: merchant },
    debtor: { name: merchant },
    remittance_information: [],
  });
  await check(
    "repeated bank imports and unstable transaction IDs do not duplicate",
    async () => {
      assert.equal(
        await transaction((db) =>
          importBankTransactions(account.id, [bank("rimi1")], db),
        ),
        1,
      );
      assert.equal(
        await transaction((db) =>
          importBankTransactions(
            account.id,
            [{ ...bank("rimi1"), transaction_id: "different" }],
            db,
          ),
        ),
        0,
      );
      assert.equal(
        (await query("SELECT count(*)::int AS n FROM transactions"))[0].n,
        1,
      );
    },
  );
  await check(
    "receipt exemptions adjust coverage and missing filters without changing spending, and survive bank settlement",
    async () => {
      const { transactionList } = await import("../src/server/reporting");
      const pending = {
        ...bank("receipt-exempt-pending", "6.00", "Coverage Merchant"),
        status: "PDNG",
        booking_date: "2027-01-03",
      };
      await transaction((db) =>
        importBankTransactions(account.id, [pending], db),
      );
      const [row] = await query(
        "SELECT id FROM transactions WHERE source_reference=$1",
        ["receipt-exempt-pending"],
      );
      await query(
        "UPDATE transactions SET receipt_not_required=true WHERE id=$1",
        [row.id],
      );
      const booked = {
        ...bank("receipt-exempt-booked", "6.00", "Coverage Merchant"),
        booking_date: "2027-01-04",
      };
      await transaction((db) =>
        importBankTransactions(account.id, [booked], db),
      );
      await transaction((db) =>
        importBankTransactions(account.id, [booked], db),
      );
      const [settled] = await query(
        "SELECT id,receipt_not_required,manual FROM transactions WHERE source_reference=$1",
        ["receipt-exempt-booked"],
      );
      assert.equal(settled.receipt_not_required, true);
      assert.equal(settled.manual, false);
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("coverage-linked", "5.10", "Rimi"),
              booking_date: "2027-01-03",
            },
          ],
          db,
        ),
      );
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Rimi", "COVERAGE-1", "03.01.2027")),
        "coverage.txt",
      );
      await processReceipt(receipt.id);
      const [link] = await query(
        "SELECT transaction_id FROM receipt_payments WHERE receipt_id=$1",
        [receipt.id],
      );
      assert.ok(link);
      const summary = await overview("2027-01", "EUR");
      assert.equal(summary.expense_count, 2);
      assert.equal(summary.receipt_required_count, 1);
      assert.equal(summary.receipt_excluded_count, 1);
      assert.equal(summary.receipt_count, 1);
      assert.equal(summary.spending, 1110);
      const filters = (receipt: string) =>
        new URLSearchParams({ month: "2027-01", currency: "EUR", receipt });
      assert.equal((await transactionList(filters("missing"))).count, 0);
      assert.deepEqual(
        (await transactionList(filters("not_required"))).rows.map(
          (row) => row.id,
        ),
        [settled.id],
      );
      // Excluded payments never inflate the numerator, even if linked later.
      await query(
        "UPDATE transactions SET receipt_not_required=true WHERE id=$1",
        [link.transaction_id],
      );
      const allExcluded = await overview("2027-01", "EUR");
      assert.equal(allExcluded.receipt_required_count, 0);
      assert.equal(allExcluded.receipt_count, 0);
      assert.equal(allExcluded.spending, summary.spending);
      await query(
        "UPDATE transactions SET receipt_not_required=false WHERE id=ANY($1::uuid[])",
        [[settled.id, link.transaction_id]],
      );
      const restored = await overview("2027-01", "EUR");
      assert.equal(restored.receipt_required_count, 2);
      assert.equal(restored.receipt_count, 1);
      assert.equal((await transactionList(filters("missing"))).count, 1);
    },
  );
  await check(
    "identical purchases without references survive as a multiset",
    async () => {
      const record = bank(undefined, "1.00", "Coop");
      assert.equal(
        await transaction((db) =>
          importBankTransactions(account.id, [record, record], db),
        ),
        2,
      );
      assert.equal(
        await transaction((db) =>
          importBankTransactions(account.id, [record, record], db),
        ),
        0,
      );
      assert.equal(
        bankFingerprint(record),
        bankFingerprint({
          ...record,
          transaction_amount: { currency: "EUR", amount: "1.000" },
        }),
      );
    },
  );
  await check(
    "pending payments are superseded only when the predecessor is unique",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [{ ...bank("pending", "2.00", "Lidl"), status: "PDNG" }],
          db,
        ),
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("booked", "2.00", "Lidl")],
          db,
        ),
      );
      assert.equal(
        (
          await query(
            "SELECT status FROM transactions WHERE source_key='ref:pending'",
          )
        )[0].status,
        "SUPERSEDED",
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("undated-pending", "0.50", "Coop"),
              booking_date: undefined,
              status: "PDNG",
            },
          ],
          db,
        ),
      );
      assert.equal(
        (
          await query(
            "SELECT booked_at FROM transactions WHERE source_key='ref:undated-pending'",
          )
        )[0].booked_at,
        null,
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("undated-booked", "0.50", "Coop")],
          db,
        ),
      );
      assert.equal(
        (
          await query(
            "SELECT status FROM transactions WHERE source_key='ref:undated-pending'",
          )
        )[0].status,
        "SUPERSEDED",
      );
      // Remove this auxiliary booked fixture to preserve subsequent expected totals.
      await query(
        "DELETE FROM transactions WHERE source_key='ref:undated-booked'",
      );
    },
  );
  await check(
    "multi-currency wallets, refunds, transfers and ATM cash stay separate",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          usd.id,
          [bank("usd", "100.00", "Lidl", "USD")],
          db,
        ),
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            bank("salary", "1000.00", "Salary", "EUR", "CRDT"),
            bank("refund", "1.00", "Rimi refund", "EUR", "CRDT"),
            {
              ...bank("transfer", "50.00", "Savings"),
              creditor_account: { iban: "EEOWNER" },
            },
            bank("atm", "20.00", "ATM withdrawal"),
          ],
          db,
        ),
      );
      const eur = await overview("2026-10", "EUR"),
        dollars = await overview("2026-10", "USD");
      assert.equal(eur.spending, 810);
      assert.equal(eur.income, 100000);
      assert.equal(dollars.spending, 10000);
      assert.equal(eur.cash.amount, 2000);
    },
  );
  await check(
    "card top-ups and currency exchanges remain transfers on import, replay and reclassification",
    async () => {
      const before = await overview("2026-10", "EUR");
      const topup: BankTransaction = {
        ...bank("movement-topup", "10.00", "Bank transaction", "EUR", "CRDT"),
        remittance_information: ["Apple Pay Top-Up by *3305"],
        bank_transaction_code: { code: "TOPUP" },
      };
      const exchange: BankTransaction = {
        ...bank(
          "movement-exchange",
          "20.00",
          "Bank transaction",
          "EUR",
          "CRDT",
        ),
        remittance_information: ["Exchanged to EUR"],
        bank_transaction_code: { code: "EXCHANGE" },
      };
      const payout: BankTransaction = {
        ...bank("movement-payout", "30.00", "Reverb B.v.", "EUR", "CRDT"),
        remittance_information: ["Reverb Payments Disbursement"],
        bank_transaction_code: { code: "TOPUP" },
      };
      try {
        await transaction((db) =>
          importBankTransactions(account.id, [topup, exchange, payout], db),
        );
        assert.deepEqual(
          (
            await query(
              "SELECT kind FROM transactions WHERE source_key IN ('ref:movement-topup','ref:movement-exchange') ORDER BY source_key",
            )
          ).map((r) => r.kind),
          ["transfer", "transfer"],
        );
        // Repairing old records must use the same metadata as fresh imports.
        await query(
          "UPDATE transactions SET kind='income' WHERE source_key='ref:movement-topup'",
        );
        await transaction((db) => reclassify(db));
        assert.equal(
          (
            await query(
              "SELECT kind FROM transactions WHERE source_key='ref:movement-topup'",
            )
          )[0].kind,
          "transfer",
        );
        assert.equal(
          await transaction((db) =>
            importBankTransactions(account.id, [topup, exchange, payout], db),
          ),
          0,
        );
        const after = await overview("2026-10", "EUR");
        assert.equal(after.income, before.income + 3000);
        assert.equal(after.spending, before.spending);
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM allocations a JOIN transactions t ON t.id=a.transaction_id WHERE t.source_key IN ('ref:movement-topup','ref:movement-exchange')",
            )
          )[0].n,
          0,
        );
        // Preserve owner corrections even if bank metadata suggests transfer.
        await query(
          "UPDATE transactions SET kind='income',manual=true WHERE source_key='ref:movement-topup'",
        );
        await transaction((db) =>
          importBankTransactions(account.id, [topup], db),
        );
        await transaction((db) => reclassify(db));
        assert.equal(
          (
            await query(
              "SELECT kind FROM transactions WHERE source_key='ref:movement-topup'",
            )
          )[0].kind,
          "income",
        );
      } finally {
        await query(
          "DELETE FROM transactions WHERE source_key IN ('ref:movement-topup','ref:movement-exchange','ref:movement-payout')",
        );
      }
    },
  );
  await check(
    "replayed bank transactions refresh the counterparty IBAN used to detect own transfers",
    async () => {
      const incoming = bank("movement-iban", "40.00", "Savings", "EUR", "CRDT");
      try {
        await transaction((db) =>
          importBankTransactions(account.id, [incoming], db),
        );
        assert.equal(
          (
            await query(
              "SELECT kind FROM transactions WHERE source_key='ref:movement-iban'",
            )
          )[0].kind,
          "income",
        );
        await transaction((db) =>
          importBankTransactions(
            account.id,
            [{ ...incoming, debtor_account: { iban: "EEOWNER" } }],
            db,
          ),
        );
        assert.deepEqual(
          (
            await query(
              "SELECT kind,counterparty_iban FROM transactions WHERE source_key='ref:movement-iban'",
            )
          )[0],
          { kind: "transfer", counterparty_iban: "EEOWNER" },
        );
      } finally {
        await query(
          "DELETE FROM transactions WHERE source_key='ref:movement-iban'",
        );
      }
    },
  );
  await check(
    "missing bank dates roll back the import rather than inventing dates",
    async () => {
      await assert.rejects(
        transaction((db) =>
          importBankTransactions(
            account.id,
            [{ ...bank("bad-date"), booking_date: undefined }],
            db,
          ),
        ),
      );
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM transactions WHERE source_key='ref:bad-date'",
          )
        )[0].n,
        0,
      );
    },
  );
  let receiptId = "";
  await check(
    "validated receipt auto-matches once and enriches categories without changing totals",
    async () => {
      const before = await overview("2026-10", "EUR");
      const receipt = await storeReceipt(
        Buffer.from(receiptText()),
        "receipt.txt",
      );
      receiptId = receipt.id;
      await processReceipt(receiptId);
      assert.equal(
        (await query("SELECT status FROM receipts WHERE id=$1", [receiptId]))[0]
          .status,
        "matched",
      );
      const after = await overview("2026-10", "EUR");
      assert.equal(after.spending, before.spending);
      assert.equal(
        after.categories.find((c) => c.id === "household")?.amount,
        300,
      );
    },
  );
  await check(
    "duplicate documents and reprocessing preserve one receipt/payment",
    async () => {
      assert.equal(
        (await storeReceipt(Buffer.from(receiptText()), "again.txt")).duplicate,
        true,
      );
      const second = await storeReceipt(
        Buffer.from(receiptText() + "\nThank you"),
        "other-export.txt",
      );
      await processReceipt(second.id);
      assert.equal(
        (
          await query("SELECT duplicate_of FROM receipts WHERE id=$1", [
            second.id,
          ])
        )[0].duplicate_of,
        receiptId,
      );
      await processReceipt(receiptId);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=$1",
            [receiptId],
          )
        )[0].n,
        1,
      );
    },
  );
  await check(
    "conflicting receipt totals require review instead of silent deduplication",
    async () => {
      const changed = await storeReceipt(
        Buffer.from(
          receiptText()
            .replace(/5,10/g, "6,10")
            .replace("Piim 2,00", "Piim 3,00"),
        ),
        "corrected.txt",
      );
      await processReceipt(changed.id);
      assert.equal(
        (
          await query("SELECT status FROM receipts WHERE id=$1", [changed.id])
        )[0].status,
        "review",
      );
    },
  );
  await check("ambiguous identical payments remain unmatched", async () => {
    const receipt = await storeReceipt(
      Buffer.from("Coop\nReceipt nr 777\n02.10.2026\nPiim 1,00\nKokku 1,00"),
      "ambiguous.txt",
    );
    await processReceipt(receipt.id);
    assert.equal(
      (await query("SELECT status FROM receipts WHERE id=$1", [receipt.id]))[0]
        .status,
      "ready",
    );
  });
  await check(
    "manual categories survive reimport and automatic rules",
    async () => {
      const [entry] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:rimi1'",
      );
      await query("UPDATE transactions SET manual=true WHERE id=$1", [
        entry.id,
      ]);
      await query("DELETE FROM allocations WHERE transaction_id=$1", [
        entry.id,
      ]);
      await query("INSERT INTO allocations VALUES($1,'gifts',510,'manual')", [
        entry.id,
      ]);
      await transaction((db) =>
        importBankTransactions(account.id, [bank("rimi1")], db),
      );
      await applyAllocations(entry.id);
      assert.equal(
        (
          await query(
            "SELECT category_id FROM allocations WHERE transaction_id=$1",
            [entry.id],
          )
        )[0].category_id,
        "gifts",
      );
    },
  );
  await check(
    "investment and pension contributions are separate from spending with exact cash flow and currencies",
    async () => {
      const before = await overview("2026-10", "EUR");
      const records = [
        bank("capital-invest", "100.00", "Lightyear EU Client Money"),
        bank("capital-pension", "50.00", "AS PENSIONIKESKUS"),
        bank(
          "capital-salary",
          "20.00",
          "Lightyear Financial Ltd Salary",
          "EUR",
          "CRDT",
        ),
      ];
      await transaction((db) =>
        importBankTransactions(account.id, records, db),
      );
      await transaction((db) =>
        importBankTransactions(
          usd.id,
          [bank("capital-usd", "30.00", "Lightyear", "USD")],
          db,
        ),
      );
      const after = await overview("2026-10", "EUR");
      assert.equal(after.spending, before.spending);
      assert.equal(after.expense_count, before.expense_count);
      assert.equal(after.income, before.income + 2000);
      assert.equal(after.net_cash_flow, before.net_cash_flow - 13000);
      assert.equal(after.investment.contributed, 10000);
      assert.equal(after.pension.contributed, 5000);
      assert.equal(after.trend.at(-1)!.investment, 10000);
      assert.equal(after.trend.at(-1)!.pension, 5000);
      assert.equal(
        (await overview("2026-10", "USD")).investment.contributed,
        3000,
      );
      assert.equal(
        after.categories.some((c) => ["investments", "pension"].includes(c.id)),
        false,
      );
      await transaction((db) =>
        importBankTransactions(account.id, records, db),
      );
      assert.equal(
        (await overview("2026-10", "EUR")).investment.contributed,
        10000,
      );
      const [entry] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:capital-invest'",
      );
      await query(
        "UPDATE transactions SET manual=true,kind='pension' WHERE id=$1",
        [entry.id],
      );
      await query(
        "UPDATE allocations SET category_id='pension' WHERE transaction_id=$1",
        [entry.id],
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("capital-invest", "101.00", "Lightyear")],
          db,
        ),
      );
      await transaction((db) => reclassify(db));
      assert.equal(
        (
          await query("SELECT kind FROM transactions WHERE id=$1", [entry.id])
        )[0].kind,
        "pension",
      );
      assert.equal(
        (
          await query(
            "SELECT amount FROM allocations WHERE transaction_id=$1",
            [entry.id],
          )
        )[0].amount,
        10100,
      );
    },
  );
  await check(
    "contribution history stops at the selected month and excludes pending payments",
    async () => {
      const before = await overview("2026-10", "EUR");
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("capital-history", "40.00", "Lightyear"),
              booking_date: "2026-09-01",
            },
            {
              ...bank("capital-future", "60.00", "Lightyear"),
              booking_date: "2026-11-01",
            },
            {
              ...bank("capital-pending", "80.00", "Lightyear"),
              status: "PDNG",
            },
            bank("capital-return", "25.00", "Broker withdrawal", "EUR", "CRDT"),
          ],
          db,
        ),
      );
      const [returned] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:capital-return'",
      );
      await query(
        "UPDATE transactions SET kind='investment',manual=true WHERE id=$1",
        [returned.id],
      );
      await query(
        "INSERT INTO allocations VALUES($1,'investments',-2500,'manual')",
        [returned.id],
      );
      const after = await overview("2026-10", "EUR");
      assert.equal(after.investment.contributed, before.investment.contributed);
      assert.equal(
        after.investment.withdrawn,
        before.investment.withdrawn + 2500,
      );
      assert.equal(after.investment.net, before.investment.net - 2500);
      assert.equal(
        after.investment.history_contributed,
        before.investment.history_contributed + 4000,
      );
      assert.equal(
        after.investment.history_withdrawn,
        before.investment.history_withdrawn + 2500,
      );
      assert.equal(after.net_cash_flow, before.net_cash_flow + 2500);
      assert.equal(after.income, before.income);
      assert.equal(after.spending, before.spending);
      const empty = await overview("2027-01", "EUR");
      assert.equal(empty.investment.contributed, 0);
      assert.equal(
        empty.investment.history_contributed,
        after.investment.history_contributed + 6000,
      );
    },
  );
  await check(
    "contribution rules classify outgoing own-account transfers and disabling them restores transfers",
    async () => {
      const raw = {
        ...bank("capital-rule", "8.00", "My broker account"),
        creditor_account: { iban: "EEOWNER" },
      };
      await transaction((db) => importBankTransactions(account.id, [raw], db));
      const [entry] = await query(
        "SELECT id,kind FROM transactions WHERE source_key='ref:capital-rule'",
      );
      assert.equal(entry.kind, "transfer");
      const [rule] = await query(
        "INSERT INTO rules(field,pattern,category_id) VALUES('merchant','My broker account','investments') RETURNING id",
      );
      await transaction((db) => reclassify(db));
      assert.equal(
        (
          await query("SELECT kind FROM transactions WHERE id=$1", [entry.id])
        )[0].kind,
        "investment",
      );
      await query("UPDATE rules SET enabled=false WHERE id=$1", [rule.id]);
      await transaction((db) => reclassify(db));
      assert.equal(
        (
          await query("SELECT kind FROM transactions WHERE id=$1", [entry.id])
        )[0].kind,
        "transfer",
      );
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM allocations WHERE transaction_id=$1",
            [entry.id],
          )
        )[0].n,
        0,
      );
    },
  );
  await check(
    "split payments enforce both receipt and transaction limits",
    async () => {
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Selver", "split")),
        "split.txt",
      );
      await processReceipt(receipt.id);
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("split1", "2.00", "Selver"), bank("split2", "3.10", "Selver")],
          db,
        ),
      );
      const entries = await query(
        "SELECT id,amount FROM transactions WHERE source_key IN ('ref:split1','ref:split2') ORDER BY amount DESC",
      );
      await transaction(async (db) => {
        for (const entry of entries)
          await linkReceipt(receipt.id, entry.id, -entry.amount, false, db);
      });
      await assert.rejects(
        transaction((db) =>
          linkReceipt(receipt.id, entries[0].id, 500, false, db),
        ),
      );
      assert.equal(
        (
          await query(
            "SELECT sum(amount)::bigint AS amount FROM receipt_payments WHERE receipt_id=$1",
            [receipt.id],
          )
        )[0].amount,
        510,
      );
    },
  );
  await check("real PDF extraction reaches the receipt parser", async () => {
    const pdf = textPdf(receiptText("Lidl", "pdf"));
    const text = await extractDocument(pdf, "application/pdf");
    assert.match(text, /Lidl/);
    const receipt = await storeReceipt(pdf, "lidl.pdf");
    await processReceipt(receipt.id);
    assert.equal(
      (await query("SELECT total FROM receipts WHERE id=$1", [receipt.id]))[0]
        .total,
      510,
    );
  });
  await check(
    "forwarding verification preserves the message without importing receipts",
    async () => {
      const raw = Buffer.from(
        "From: forwarding-noreply@google.com\r\nSubject: Gmail Forwarding Confirmation\r\nContent-Type: text/plain\r\n\r\nConfirmation code: 012345678\nhttps://mail.google.com/mail/vf-test-token",
      );
      const before = (
        await query("SELECT count(*)::int AS count FROM receipts")
      )[0].count;
      const email = await receiveEmail(raw);
      await processEmail(email.id);
      await processEmail(email.id);
      assert.deepEqual(
        (
          await query(
            "SELECT status,error,receipt_ids FROM inbound_emails WHERE id=$1",
            [email.id],
          )
        )[0],
        {
          status: "verification",
          error: null,
          receipt_ids: [],
        },
      );
      assert.equal(
        (await query("SELECT count(*)::int AS count FROM receipts"))[0].count,
        before,
      );
      assert.deepEqual(await receiveEmail(raw), {
        id: email.id,
        status: "verification",
      });
      assert.deepEqual((await readEmailMessage(email.id)).verification, {
        code: "012345678",
        url: "https://mail.google.com/mail/vf-test-token",
      });
    },
  );
  await check("forwarded MIME bodies import idempotently", async () => {
    const raw = Buffer.from(
      `From: receipts@example.com\r\nTo: me@example.com\r\nSubject: Rimi receipt\r\nMessage-ID: <fixture@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${receiptText("Rimi", "email")}`,
    );
    const email = await receiveEmail(raw);
    await processEmail(email.id);
    assert.equal((await receiveEmail(raw)).id, email.id);
    assert.equal(
      (
        await query("SELECT status FROM inbound_emails WHERE id=$1", [email.id])
      )[0].status,
      "complete",
    );
  });
  await check(
    "email review paginates, resolves, reopens and retries without duplicating a manual upload",
    async () => {
      const { applicationState } = await import("../src/server/reporting");
      const { getActiveAlerts } = await import("../src/server/alerts");
      await query(
        "INSERT INTO owner(id,name,password_hash) VALUES(1,'Email review test','unused')",
      );
      const [nonReceipt, attachment] = await Promise.all([
        receiveEmail(
          Buffer.from(
            "From: sender@example.test\r\nSubject: Just checking in\r\n\r\nHello!",
          ),
        ),
        receiveEmail(
          Buffer.from(
            [
              "From: sender@example.test",
              "Subject: Attachment for review",
              'Content-Type: multipart/mixed; boundary="fixture"',
              "",
              "--fixture",
              'Content-Type: text/plain; name="manual-review.txt"',
              'Content-Disposition: attachment; filename="manual-review.txt"',
              "Content-Transfer-Encoding: base64",
              "",
              Buffer.from(receiptText("Rimi", "manual-email-review")).toString(
                "base64",
              ),
              "--fixture--",
              "",
            ].join("\r\n"),
          ),
        ),
      ]);
      try {
        await processEmail(nonReceipt.id);
        const { storage_path } = (
          await query("SELECT storage_path FROM inbound_emails WHERE id=$1", [
            attachment.id,
          ])
        )[0];
        const original = await readFile(storageFile(storage_path));
        await rm(storageFile(storage_path));
        await assert.rejects(
          processEmail(attachment.id),
          /could not be processed/,
        );
        const alertId = "sync:emails:error";
        const hasAlert = async () =>
          (await getActiveAlerts()).some((alert) => alert.id === alertId);
        assert.equal(await hasAlert(), true);
        assert.equal((await applicationState()).review.emails, 2);
        await writeFile(storageFile(storage_path), original);

        const manual = await storeReceipt(
          Buffer.from(receiptText("Rimi", "manual-email-review")),
          "manual-review.txt",
        );
        await setEmailResolved(attachment.id, true);
        await processEmail(attachment.id); // A pending background retry respects the acknowledgement.
        assert.equal(await hasAlert(), false);
        assert.equal((await applicationState()).review.emails, 1);
        const resolved = await emailReviewPage(
          new URLSearchParams({ status: "resolved" }),
        );
        assert.equal(resolved.rows[0].id, attachment.id);
        assert.equal(
          (await readEmailMessage(attachment.id)).subject,
          "Attachment for review",
        );
        await setEmailResolved(attachment.id, false);
        assert.equal(await hasAlert(), true);

        await query(`INSERT INTO inbound_emails(source_key,storage_path,status,received_at)
        SELECT 'email-review-fixture-' || i,'unused','review',now()+interval '1 minute'
        FROM generate_series(1,50) i`);
        const first = await emailReviewPage(new URLSearchParams());
        const second = await emailReviewPage(
          new URLSearchParams({ page: "2" }),
        );
        assert.equal(first.count, 52);
        assert.equal(first.rows.length, 50);
        assert.deepEqual(
          new Set(second.rows.map((row) => row.id)),
          new Set([nonReceipt.id, attachment.id]),
        );
        assert.equal(
          new Set([...first.rows, ...second.rows].map((row) => row.id)).size,
          52,
        );

        await retryEmail(nonReceipt.id);
        await processEmail(nonReceipt.id);
        assert.equal(
          (await emailReviewPage(new URLSearchParams({ page: "2" }))).rows.find(
            (row) => row.id === nonReceipt.id,
          )?.status,
          "review",
        );
        await setEmailResolved(nonReceipt.id, true);
        await retryEmail(attachment.id);
        await processEmail(attachment.id);
        await processEmail(attachment.id);
        assert.deepEqual(
          (
            await query(
              "SELECT status,receipt_ids,retry_requested FROM inbound_emails WHERE id=$1",
              [attachment.id],
            )
          )[0],
          {
            status: "complete",
            receipt_ids: [manual.id],
            retry_requested: false,
          },
        );
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS count FROM receipts WHERE file_hash=$1",
              [digest(receiptText("Rimi", "manual-email-review"))],
            )
          )[0].count,
          1,
        );
        assert.equal(await hasAlert(), false);
        const last = await emailReviewPage(new URLSearchParams({ page: "2" }));
        assert.equal(last.page, 1);
        assert.equal(last.count, 50);
        assert.equal((await applicationState()).review.emails, 50);
      } finally {
        await query(
          "DELETE FROM inbound_emails WHERE id=ANY($1::uuid[]) OR source_key LIKE 'email-review-fixture-%'",
          [[nonReceipt.id, attachment.id]],
        );
        await query("DELETE FROM owner WHERE id=1");
      }
    },
  );
  await check(
    "Rimi review receipts reprocess, match once and preserve product corrections without changing spending",
    async () => {
      await transaction((db) =>
        importBankTransactions(account.id, [bank("rimi-recovery", "6.00")], db),
      );
      const text = `Rimi
Digitaalne tiekk
KLIENT: TEST
Test protein bar
2,000 tk. X 3,19 5,38 A
Allah. -1,60 Üus hind 4,78
Test banana
0,300kg X 1,29EUR/kg 0,39 A
Test lemonade 0,51
pdl 1,23 A
Metallist ühekorrapakend 0,10 E
SINU SOODUSTUSED:
Kampaania -1,60
Kasutatud Sinu RIMI raha -0,50
KAARDIMAKSE
SUMMA: 6,00 EUR
KOKKU 56, 00 EUR
KAARDIMAKSE 6,00 EUR
ARVE NR: RECOVERY-1001
KUUPÄEV: 02.10.2026`;
      const receipt = await storeReceipt(
        Buffer.from(text),
        "rimi-recovery.txt",
      );
      await query(
        "UPDATE receipts SET status='review',issues='[\"Previous parser could not reconcile\"]' WHERE id=$1",
        [receipt.id],
      );
      const before = await overview("2026-10", "EUR");
      await processReceipt(receipt.id);
      let detail = await receiptDetail(receipt.id);
      const [parsedReceipt] = await query(
        "SELECT status,total,issues FROM receipts WHERE id=$1",
        [receipt.id],
      );
      assert.equal(parsedReceipt.status, "matched");
      assert.equal(parsedReceipt.total, 600);
      assert.deepEqual(parsedReceipt.issues, []);
      assert.equal(detail.items.length, 4);
      assert.equal(
        detail.items.reduce((sum, item) => sum + item.amount, 0),
        600,
      );
      assert.equal(detail.items[3].amount, 10);
      await query(
        "UPDATE receipt_items SET category_id='household',manual=true WHERE id=$1",
        [detail.items[0].id],
      );
      await processReceipt(receipt.id);
      detail = await receiptDetail(receipt.id);
      assert.equal(detail.links.length, 1);
      assert.equal(detail.items[0].category_id, "household");
      assert.equal(detail.items[0].manual, true);
      assert.equal(
        (await storeReceipt(Buffer.from(text), "rimi-recovery-again.txt")).id,
        receipt.id,
      );
      assert.equal(
        (await overview("2026-10", "EUR")).spending,
        before.spending,
      );
      // A forwarded Rimi logo can have attachment disposition despite its
      // "inline" name. Preserve the actual PDF and omit that branding image.
      const pdf = textPdf(text.replace("RECOVERY-1001", "RECOVERY-LOGO-1001"));
      const mime = Buffer.from(
        [
          "From: receipts@example.com",
          "To: me@example.com",
          "Subject: Rimi logo regression",
          'Content-Type: multipart/mixed; boundary="rimi-logo"',
          "",
          "--rimi-logo",
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Your Rimi receipt is attached.",
          "--rimi-logo",
          'Content-Type: image/jpeg; name="inline"',
          'Content-Disposition: attachment; filename="inline"',
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from([255, 216, 255, 217]).toString("base64"),
          "--rimi-logo",
          'Content-Type: application/pdf; name="rimi.pdf"',
          'Content-Disposition: attachment; filename="rimi.pdf"',
          "Content-Transfer-Encoding: base64",
          "",
          pdf.toString("base64"),
          "--rimi-logo--",
          "",
        ].join("\r\n"),
      );
      const email = await receiveEmail(mime);
      await processEmail(email.id);
      const [inbound] = await query(
        "SELECT status,receipt_ids FROM inbound_emails WHERE id=$1",
        [email.id],
      );
      assert.equal(inbound.status, "complete");
      assert.equal(inbound.receipt_ids.length, 1);
      const [attachment] = await query(
        "SELECT filename FROM receipts WHERE id=$1",
        [inbound.receipt_ids[0]],
      );
      assert.equal(attachment.filename, "rimi.pdf");
    },
  );
  await check(
    "Coop PDFs preserve product quantities and repeated deposits, match Konsum payments, and deduplicate",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("coop-pdf", "5.67", "TEST KONSUM"),
              booking_date: "2026-10-03",
            },
          ],
          db,
        ),
      );
      const buffer = textPdf(coopReceiptText);
      const receipt = await storeReceipt(buffer, "coop.pdf");
      await processReceipt(receipt.id);
      const [parsed] = await query(
        "SELECT retailer,status,total,card_amount,receipt_number,purchased_at FROM receipts WHERE id=$1",
        [receipt.id],
      );
      assert.deepEqual(parsed, {
        retailer: "coop",
        status: "matched",
        total: 567,
        card_amount: 567,
        receipt_number: "COOP-TEST-1001",
        purchased_at: "2026-10-03",
      });
      const items = await query(
        "SELECT amount,quantity,category_id FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
        [receipt.id],
      );
      assert.deepEqual(
        items.map((item) => item.amount),
        [279, 149, 10, 119, 10],
      );
      assert.equal(
        items.every((item) => item.quantity === "1"),
        true,
      );
      const allocations = await query(
        "SELECT a.category_id,a.amount FROM allocations a JOIN receipt_payments p ON p.transaction_id=a.transaction_id WHERE p.receipt_id=$1 ORDER BY a.category_id",
        [receipt.id],
      );
      assert.deepEqual(allocations, [
        { category_id: "deposits", amount: 20 },
        { category_id: "groceries", amount: 547 },
      ]);
      assert.equal(
        (await storeReceipt(buffer, "same-coop.pdf")).id,
        receipt.id,
      );
      await processReceipt(receipt.id);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=$1",
            [receipt.id],
          )
        )[0].n,
        1,
      );
    },
  );
  await check(
    "Selver bonus money matches the net bank payment and preserves deposits on reprocessing",
    async () => {
      const csv = Buffer.from(
        selverCsv
          .replace("CSV-1001", "CSV-BONUS-1001")
          .replace("KOKKU;9,63", "Pant;999055;1;0,10;0,10\nKOKKU;9,73")
          .replace("PARTNERAPP;9,63", "BOONUSRAHA;0,47\nPARTNERAPP;9,26"),
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("selver-bonus", "9.26", "Selver")],
          db,
        ),
      );
      const uploaded = await storeReceipt(csv, "selver-bonus.csv");
      for (let attempt = 0; attempt < 2; attempt++) {
        await processReceipt(uploaded.id);
        const [receipt] = await query(
          "SELECT status,total,card_amount,issues FROM receipts WHERE id=$1",
          [uploaded.id],
        );
        assert.deepEqual(receipt, {
          status: "matched",
          total: 926,
          card_amount: 926,
          issues: [],
        });
        const links = await query(
          "SELECT p.amount,t.source_key FROM receipt_payments p JOIN transactions t ON t.id=p.transaction_id WHERE p.receipt_id=$1",
          [uploaded.id],
        );
        assert.deepEqual(links, [
          { amount: 926, source_key: "ref:selver-bonus" },
        ]);
        const items = await query(
          "SELECT category_id,amount FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
          [uploaded.id],
        );
        assert.equal(
          items.reduce((sum, item) => sum + item.amount, 0),
          926,
        );
        assert.deepEqual(items.at(-1), { category_id: "deposits", amount: 10 });
        const allocations = await query(
          "SELECT a.category_id,a.amount FROM allocations a JOIN receipt_payments p ON p.transaction_id=a.transaction_id WHERE p.receipt_id=$1 ORDER BY a.category_id",
          [uploaded.id],
        );
        assert.equal(
          allocations.reduce((sum, item) => sum + item.amount, 0),
          926,
        );
        assert.equal(
          allocations.find((item) => item.category_id === "deposits")?.amount,
          10,
        );
      }
      assert.equal((await storeReceipt(csv, "same-bonus.csv")).id, uploaded.id);
    },
  );
  await check(
    "Legacy Partnerkaart PDF reparsing preserves category edits and matches net payments",
    async () => {
      const pdf = textPdf(
        selverLegacyPdfText
          .replace("PDF-1001", "LEGACY-1001")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, ""),
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("legacy-selver-pdf", "9.36", "Selver"),
              booking_date: "2026-09-28",
            },
          ],
          db,
        ),
      );
      const uploaded = await storeReceipt(pdf, "legacy-selver.pdf");
      // Simulate the generic parser's stored product name and a user's category edit.
      await query(
        "INSERT INTO receipt_items(receipt_id,position,description,amount,category_id,manual) VALUES($1,0,$2,375,'health',true)",
        [uploaded.id, "Hambavahepuhasti 4740000000001 4,45 1"],
      );
      await processReceipt(uploaded.id);
      const [receipt] = await query(
        "SELECT total,card_amount,status FROM receipts WHERE id=$1",
        [uploaded.id],
      );
      assert.deepEqual(receipt, {
        total: 936,
        card_amount: 936,
        status: "matched",
      });
      const [item] = await query(
        "SELECT amount,category_id,manual FROM receipt_items WHERE receipt_id=$1 AND description='Hambavahepuhasti'",
        [uploaded.id],
      );
      assert.deepEqual(item, {
        amount: 357,
        category_id: "health",
        manual: true,
      });
      await processReceipt(uploaded.id);
      assert.equal(
        (
          await query("SELECT total FROM receipts WHERE id=$1", [uploaded.id])
        )[0].total,
        936,
      );
      assert.equal(
        (
          await query(
            "SELECT amount FROM receipt_payments WHERE receipt_id=$1",
            [uploaded.id],
          )
        )[0].amount,
        936,
      );
    },
  );
  await check(
    "Selver PDFs extract, match net payments, preserve deposits, and deduplicate CSV exports",
    async () => {
      const pdfText = selverPdfText
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
      const pdf = textPdf(pdfText);
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("selver-pdf", "9.36", "Selver"),
              booking_date: "2026-09-28",
            },
          ],
          db,
        ),
      );
      const uploaded = await storeReceipt(pdf, "selver.pdf");
      await processReceipt(uploaded.id);
      const [receipt] = await query(
        "SELECT retailer,merchant,receipt_number,purchased_at,total,card_amount,status,issues FROM receipts WHERE id=$1",
        [uploaded.id],
      );
      assert.deepEqual(receipt, {
        retailer: "partnerkaart",
        merchant: "Selver",
        receipt_number: "PDF-1001",
        purchased_at: "2026-09-28",
        total: 936,
        card_amount: 936,
        status: "matched",
        issues: [],
      });
      const [link] = await query(
        "SELECT p.amount,t.source_key FROM receipt_payments p JOIN transactions t ON t.id=p.transaction_id WHERE p.receipt_id=$1",
        [uploaded.id],
      );
      assert.deepEqual(link, { amount: 936, source_key: "ref:selver-pdf" });
      const products = await query(
        "SELECT description,quantity,category_id,amount FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
        [uploaded.id],
      );
      assert.equal(products.length, 7);
      assert.equal(products[1].quantity, "0.228");
      assert.equal(
        products.reduce((sum, row) => sum + row.amount, 0),
        936,
      );
      assert.deepEqual(
        products.slice(-2).map((row) => [row.category_id, row.amount]),
        [
          ["deposits", 10],
          ["deposits", 10],
        ],
      );
      await processReceipt(uploaded.id);
      assert.deepEqual(
        await query(
          "SELECT description,quantity,category_id,amount FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
          [uploaded.id],
        ),
        products,
      );
      const csv = selverCsv
        .replace("CSV-1001", "PDF-1001")
        .replace(
          "KOKKU;9,63",
          "Metallpakend C;TEST-DEPOSIT;1;0,10;0,10\nMetallpakend C;TEST-DEPOSIT;1;0,10;0,10\nKOKKU;9,83",
        )
        .replace("PARTNERAPP;9,63", "BOONUSRAHA;0,47\nPARTNERAPP;9,36");
      const duplicate = await storeReceipt(
        Buffer.from(csv),
        "selver-same-receipt.csv",
      );
      await processReceipt(duplicate.id);
      const [duplicateRow] = await query(
        "SELECT status,duplicate_of FROM receipts WHERE id=$1",
        [duplicate.id],
      );
      assert.deepEqual(duplicateRow, {
        status: "duplicate",
        duplicate_of: uploaded.id,
      });
      assert.equal(
        (await storeReceipt(pdf, "repeat-selver.pdf")).id,
        uploaded.id,
      );
    },
  );
  await check(
    "Selver CSV uploads and named/unnamed email attachments share one receipt",
    async () => {
      const csv = Buffer.from(selverCsv);
      const uploaded = await storeReceipt(csv, "receipt-different-number.csv");
      await processReceipt(uploaded.id);
      const [receipt] = await query(
        "SELECT status,total,card_amount,receipt_number,purchased_at,content_type FROM receipts WHERE id=$1",
        [uploaded.id],
      );
      assert.equal(receipt.status, "ready");
      assert.equal(receipt.total, 963);
      assert.equal(receipt.card_amount, 963);
      assert.equal(receipt.receipt_number, "CSV-1001");
      assert.equal(receipt.purchased_at, "2026-09-28");
      assert.equal(receipt.content_type, "text/csv");
      const products = await query(
        "SELECT description,quantity,unit,amount FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
        [uploaded.id],
      );
      assert.equal(products.length, 5);
      assert.equal(products[1].quantity, "0.228");
      assert.equal(products[1].unit, null);
      assert.equal(products[2].description, products[3].description);
      const mime = Buffer.from(
        `From: receipts@example.com\r\nTo: me@example.com\r\nSubject: Selver CSV\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=csv-fixture\r\n\r\n--csv-fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="selver.csv"\r\nContent-Transfer-Encoding: base64\r\n\r\n${csv.toString("base64")}\r\n--csv-fixture\r\nContent-Type: text/csv\r\nContent-Disposition: attachment\r\nContent-Transfer-Encoding: base64\r\n\r\n${csv.toString("base64")}\r\n--csv-fixture--\r\n`,
      );
      const email = await receiveEmail(mime);
      await processEmail(email.id);
      const [message] = await query(
        "SELECT status,receipt_ids FROM inbound_emails WHERE id=$1",
        [email.id],
      );
      assert.equal(message.status, "complete");
      assert.deepEqual(message.receipt_ids, [uploaded.id]);
      assert.equal((await storeReceipt(csv, "repeat.csv")).id, uploaded.id);
    },
  );
  await check(
    "Amazon packs match all invoices to a combined charge across delivery dates and preserve manual categories",
    async () => {
      const { importAmazonPack } = await import("../src/server/amazon");
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("amazon-combined", "7.40", "AMZN Mktp DE"),
              booking_date: "2027-01-02",
            },
          ],
          db,
        ),
      );
      const [payment] = await query(
        "SELECT id FROM transactions WHERE source_reference='amazon-combined'",
      );
      await query("UPDATE transactions SET manual=true WHERE id=$1", [
        payment.id,
      ]);
      await query(
        "UPDATE allocations SET category_id='gifts',source='manual' WHERE transaction_id=$1",
        [payment.id],
      );
      const invoices = ["5.10", "2.30"].map((amount, index) => ({
        orderId: amazonOrderId,
        filename: `amazon-${amazonOrderId}-${index + 1}.pdf`,
        pdf: textPdf(
          amazonReceiptText(
            `AMAZON-COMB-${index}`,
            amount,
            amazonOrderId,
            `0${index + 2} January 2027`,
          ),
        ).toString("base64"),
      }));
      const pack = {
        format: "expenses-amazon-invoices",
        version: 1,
        from: "2027-01-01",
        to: "2027-01-31",
        invoices,
        missing: [],
      };
      const imported = await importAmazonPack(
        Buffer.from(JSON.stringify(pack)),
      );
      assert.equal(imported.results.length, 2);
      await processReceipt(imported.results[0].id);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE transaction_id=$1",
            [payment.id],
          )
        )[0].n,
        0,
      );
      await processReceipt(imported.results[1].id);
      assert.deepEqual(
        (
          await query(
            "SELECT amount FROM receipt_payments WHERE transaction_id=$1 ORDER BY amount",
            [payment.id],
          )
        ).map((r) => r.amount),
        [230, 510],
      );
      assert.deepEqual(
        await query(
          "SELECT category_id,amount,source FROM allocations WHERE transaction_id=$1",
          [payment.id],
        ),
        [{ category_id: "gifts", amount: 740, source: "manual" }],
      );
      assert.ok(
        (
          await importAmazonPack(Buffer.from(JSON.stringify(pack)))
        ).results.every((r) => r.duplicate),
      );
      await importAmazonPack(
        Buffer.from(JSON.stringify({ ...pack, invoices: [invoices[0]] })),
      );
      assert.equal(
        (
          await query("SELECT order_document_count FROM receipts WHERE id=$1", [
            imported.results[0].id,
          ])
        )[0].order_document_count,
        2,
      );
      for (const receipt of imported.results) await processReceipt(receipt.id);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE transaction_id=$1",
            [payment.id],
          )
        )[0].n,
        2,
      );
    },
  );
  await check(
    "Amazon invoices match separate charges and refunds while ambiguous charges stay in review",
    async () => {
      const { importAmazonPack } = await import("../src/server/amazon");
      const order = "305-2222222-2222222";
      const amounts = ["11.11", "22.22", "3.33", "4.44"];
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            ...amounts.map((amount, index) => ({
              ...bank(
                `amazon-separate-${index}`,
                amount,
                index === 3 ? "Amazon.de refund" : "Amazon.de",
                "EUR",
                index === 3 ? "CRDT" : "DBIT",
              ),
              booking_date: "2027-02-02",
            })),
            {
              ...bank("amazon-ambiguous", "3.33", "Amazon.de"),
              booking_date: "2027-02-02",
            },
          ],
          db,
        ),
      );
      const pack = {
        format: "expenses-amazon-invoices",
        version: 1,
        from: "2027-02-01",
        to: "2027-02-28",
        missing: [],
        invoices: amounts.map((amount, index) => ({
          orderId: order,
          filename: `amazon-${order}-${index + 1}.pdf`,
          pdf: textPdf(
            amazonReceiptText(
              `AMAZON-SEP-${index}`,
              amount,
              order,
              "02 February 2027",
            ).replace(
              /^Invoice\n/,
              index === 3 ? "Credit note\n" : "Invoice\n",
            ),
          ).toString("base64"),
        })),
      };
      const imported = await importAmazonPack(
        Buffer.from(JSON.stringify(pack)),
      );
      for (const receipt of imported.results) await processReceipt(receipt.id);
      const links = await query(
        "SELECT p.amount,t.kind FROM receipt_payments p JOIN transactions t ON t.id=p.transaction_id WHERE receipt_id=ANY($1::uuid[]) ORDER BY p.amount",
        [imported.results.map((r) => r.id)],
      );
      assert.deepEqual(links, [
        { amount: 444, kind: "refund" },
        { amount: 1111, kind: "expense" },
        { amount: 2222, kind: "expense" },
      ]);
      assert.equal(
        (
          await query("SELECT status FROM receipts WHERE id=$1", [
            imported.results[2].id,
          ])
        )[0].status,
        "ready",
      );
    },
  );
  await check(
    "Amazon import rejects invalid packs before storing PDFs and verifies invoice order identities",
    async () => {
      const { importAmazonPack } = await import("../src/server/amazon");
      const order = "305-3333333-3333333";
      const invoice = {
        orderId: order,
        filename: `amazon-${order}-1.pdf`,
        pdf: textPdf(amazonReceiptText("AMAZON-MISMATCH")).toString("base64"),
      };
      const pack = {
        format: "expenses-amazon-invoices",
        version: 1,
        from: "2027-03-01",
        to: "2027-03-31",
        invoices: [invoice],
        missing: [],
      };
      const [before] = await query("SELECT count(*)::int AS n FROM receipts");
      await assert.rejects(
        importAmazonPack(
          Buffer.from(
            JSON.stringify({
              ...pack,
              invoices: [
                invoice,
                {
                  ...invoice,
                  pdf: Buffer.from("not a PDF").toString("base64"),
                },
              ],
            }),
          ),
        ),
        /invalid PDF/,
      );
      await assert.rejects(
        importAmazonPack(
          Buffer.from(JSON.stringify({ ...pack, from: "2027-02-30" })),
        ),
        /invalid order dates/,
      );
      await assert.rejects(
        importAmazonPack(
          Buffer.from(
            JSON.stringify({
              ...pack,
              invoices: [invoice, { ...invoice, orderId: amazonOrderId }],
            }),
          ),
        ),
        /two Amazon orders/,
      );
      assert.equal(
        (await query("SELECT count(*)::int AS n FROM receipts"))[0].n,
        before.n,
      );
      const imported = await importAmazonPack(
        Buffer.from(JSON.stringify(pack)),
      );
      await processReceipt(imported.results[0].id);
      assert.equal(
        (
          await query("SELECT status FROM receipts WHERE id=$1", [
            imported.results[0].id,
          ])
        )[0].status,
        "review",
      );
    },
  );
  await check(
    "Wolt email documents reconcile to one bank payment without duplicate spending",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("wolt-order", "7.40", "Wolt")],
          db,
        ),
      );
      const food = textPdf(woltReceiptText());
      const uploaded = await storeReceipt(food, "wolt-food.pdf");
      await processReceipt(uploaded.id);
      const mime = Buffer.from(
        [
          "From: info@wolt.com",
          "To: me@example.com",
          "Subject: Wolt receipt",
          "MIME-Version: 1.0",
          "Content-Type: multipart/mixed; boundary=wolt-test",
          "",
          "--wolt-test",
          "Content-Type: text/plain",
          "",
          `Wolt\nOrder ID: ${woltOrderId}\nTotal EUR 7.40`,
          ...[food, textPdf(woltReceiptText(true))].flatMap((pdf, index) => [
            "--wolt-test",
            "Content-Type: application/pdf",
            `Content-Disposition: attachment; filename="wolt-${index}.pdf"`,
            "Content-Transfer-Encoding: base64",
            "",
            pdf.toString("base64"),
          ]),
          "--wolt-test--",
          "",
        ].join("\r\n"),
      );
      const email = await receiveEmail(mime);
      await processEmail(email.id);
      const [message] = await query(
        "SELECT status,receipt_ids FROM inbound_emails WHERE id=$1",
        [email.id],
      );
      assert.equal(message.status, "complete");
      assert.equal(message.receipt_ids.length, 2);
      assert.equal(message.receipt_ids[0], uploaded.id);
      await processReceipt(message.receipt_ids[0]);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=ANY($1::uuid[])",
            [message.receipt_ids],
          )
        )[0].n,
        0,
      );
      await processReceipt(message.receipt_ids[1]);
      const links = await query(
        "SELECT transaction_id,amount FROM receipt_payments WHERE receipt_id=ANY($1::uuid[]) ORDER BY amount",
        [message.receipt_ids],
      );
      assert.deepEqual(
        links.map((link) => link.amount),
        [140, 600],
      );
      assert.equal(links[0].transaction_id, links[1].transaction_id);
      const allocations = await query(
        "SELECT category_id,amount FROM allocations WHERE transaction_id=$1 ORDER BY category_id",
        [links[0].transaction_id],
      );
      assert.deepEqual(allocations, [
        { category_id: "fees_taxes", amount: 90 },
        { category_id: "restaurants", amount: 600 },
        { category_id: "shipping", amount: 50 },
      ]);
      assert.equal((await receiveEmail(mime)).id, email.id);
      for (const id of message.receipt_ids) await processReceipt(id);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=ANY($1::uuid[])",
            [message.receipt_ids],
          )
        )[0].n,
        2,
      );
    },
  );
  await check(
    "uploaded Wolt food and delivery PDFs match their combined next-day payment without email metadata",
    async () => {
      const orderId = "223456789abcdef012345678";
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("wolt-july-combined", "68.92", "Wolt"),
              booking_date: "2026-07-02",
            },
            {
              ...bank("wolt-july-subtotal", "65.83", "Wolt"),
              booking_date: "2026-07-02",
            },
          ],
          db,
        ),
      );
      const makeText = (delivery: boolean) =>
        woltReceiptText(delivery, orderId)
          .replace("02.10.2026", "01.07.2026")
          .replace(
            `Apple Pay ${delivery ? "1.40" : "6.00"}`,
            `Apple Pay ${delivery ? "3.09" : "65.83"}`,
          )
          .replace(
            /Item VAT %[\s\S]*?Total in EUR \(incl\. VAT\) [\d.]+/,
            `Item VAT % Quantity Gross unit price Price\n${delivery ? "Service fee 24% 1 3.09 3.09" : "Food 24% 1 65.83 65.83"}\nTotal in EUR (incl. VAT) ${delivery ? "3.09" : "65.83"}`,
          );
      const food = await storeReceipt(
        textPdf(makeText(false)),
        "july-wolt-food.pdf",
      );
      await processReceipt(food.id);
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=$1",
            [food.id],
          )
        )[0].n,
        0,
      );
      const delivery = await storeReceipt(
        textPdf(makeText(true)),
        "july-wolt-delivery.pdf",
      );
      await processReceipt(delivery.id);
      const links = await query(
        "SELECT p.transaction_id,p.amount,t.booked_at,t.amount AS payment_amount FROM receipt_payments p JOIN transactions t ON t.id=p.transaction_id WHERE receipt_id=ANY($1::uuid[]) ORDER BY p.amount",
        [[food.id, delivery.id]],
      );
      assert.deepEqual(
        links.map((link) => link.amount),
        [309, 6583],
      );
      assert.equal(links[0].transaction_id, links[1].transaction_id);
      assert.equal(links[0].booked_at, "2026-07-02");
      assert.equal(links[0].payment_amount, -6892);
      assert.equal(
        (
          await query(
            "SELECT sum(amount)::bigint AS amount FROM allocations WHERE transaction_id=$1",
            [links[0].transaction_id],
          )
        )[0].amount,
        6892,
      );
      await transaction(async (db) => {
        await autoMatchReceipt(food.id, db);
        await autoMatchReceipt(delivery.id, db);
      });
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=ANY($1::uuid[])",
            [[food.id, delivery.id]],
          )
        )[0].n,
        2,
      );
    },
  );
  await check(
    "Wolt PDF groups stay unlinked when the combined payment is ambiguous or known totals conflict",
    async () => {
      const orderId = "323456789abcdef012345678";
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("wolt-ambiguous-1", "7.40", "Wolt"),
              booking_date: "2026-05-02",
            },
            {
              ...bank("wolt-ambiguous-2", "7.40", "Wolt"),
              booking_date: "2026-05-02",
            },
          ],
          db,
        ),
      );
      const ids: string[] = [];
      for (const delivery of [false, true]) {
        const receipt = await storeReceipt(
          textPdf(
            woltReceiptText(delivery, orderId).replace(
              "02.10.2026",
              "01.05.2026",
            ),
          ),
          `ambiguous-${delivery}.pdf`,
        );
        ids.push(receipt.id);
        await processReceipt(receipt.id);
      }
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=ANY($1::uuid[])",
            [ids],
          )
        )[0].n,
        0,
      );
      // Resolve payment ambiguity, but introduce a known email total that does
      // not equal the PDFs. It must still refuse to match the inferred sum.
      const removed = await query(
        "DELETE FROM transactions WHERE source_reference=$1 RETURNING id",
        ["wolt-ambiguous-2"],
      );
      assert.equal(removed.length, 1);
      await query(
        "UPDATE receipts SET order_total=800,order_currency='EUR' WHERE id=$1",
        [ids[0]],
      );
      await transaction((db) => autoMatchReceipt(ids[0], db));
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=ANY($1::uuid[])",
            [ids],
          )
        )[0].n,
        0,
      );
    },
  );
  await check(
    "incomplete Wolt orders cannot match a subtotal payment",
    async () => {
      const id = "123456789abcdef012345678";
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("wolt-subtotal", "6.00", "Wolt")],
          db,
        ),
      );
      const receipt = await storeReceipt(
        textPdf(woltReceiptText(false, id)),
        "incomplete-wolt.pdf",
        "wolt",
        "email",
        { orderId: id, total: 740, currency: "EUR" },
      );
      await processReceipt(receipt.id);
      assert.equal(
        (
          await query("SELECT status FROM receipts WHERE id=$1", [receipt.id])
        )[0].status,
        "ready",
      );
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=$1",
            [receipt.id],
          )
        )[0].n,
        0,
      );
    },
  );
  await check(
    "Lidl PNGs use local OCR and preserve products and discounts",
    async () => {
      const { createCanvas } = await import("@napi-rs/canvas");
      const lines = lidlReceiptText
        .replace("x | tk", "x 1 tk")
        .replace("Tšeki", "Tseki")
        .split("\n");
      const canvas = createCanvas(1100, lines.length * 55 + 60),
        context = canvas.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#000";
      context.font = "30px monospace";
      lines.forEach((line, index) =>
        context.fillText(line, 30, 50 + index * 55),
      );
      const receipt = await storeReceipt(
        canvas.toBuffer("image/png"),
        "lidl.png",
      );
      await processReceipt(receipt.id);
      const [parsed] = await query(
        "SELECT status,total,card_amount,receipt_number FROM receipts WHERE id=$1",
        [receipt.id],
      );
      assert.deepEqual(parsed, {
        status: "ready",
        total: 293,
        card_amount: 293,
        receipt_number: "TEST-LIDL-1001",
      });
      const items = await query(
        "SELECT amount FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
        [receipt.id],
      );
      assert.deepEqual(
        items.map((item) => item.amount),
        [29, 89, -24, 93, -29, 135],
      );
    },
  );
  await check(
    "emailed image-only PDFs render, reconcile, and deduplicate",
    async () => {
      const { createCanvas } = await import("@napi-rs/canvas");
      const lines = [
        "Rimi",
        "Digitaalne tsekk",
        "KLIENT: TEST",
        "Milk",
        "2,000 tk. X 1,00 2,00 A",
        "Allah. -0,20 Uus hind 1,80",
        "SINU SOODUSTUSED:",
        "Kampaania -0,20",
        "Oled saastnud 0,20",
        "KOKKU 1,80 EUR",
        "KAARDIMAKSE 1,80 EUR",
        "KASSA: 0001 ARVE NR: SCAN-1001",
        "KUUPAEV: 02.10.2026",
      ];
      const canvas = createCanvas(900, 1100);
      const context = canvas.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#000";
      context.font = "30px monospace";
      lines.forEach((line, index) =>
        context.fillText(line, 30, 65 + index * 65),
      );
      const pdf = scannedPdf(
        canvas.width,
        canvas.height,
        context.getImageData(0, 0, canvas.width, canvas.height).data,
      );
      const mime = Buffer.from(
        `From: receipts@example.com\r\nTo: me@example.com\r\nSubject: Rimi PDF\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=scan-fixture\r\n\r\n--scan-fixture\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="scan.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n${pdf
          .toString("base64")
          .match(/.{1,76}/g)!
          .join("\r\n")}\r\n--scan-fixture--\r\n`,
      );
      const email = await receiveEmail(mime);
      await processEmail(email.id);
      const [message] = await query(
        "SELECT status,receipt_ids FROM inbound_emails WHERE id=$1",
        [email.id],
      );
      assert.equal(message.status, "complete");
      assert.equal(message.receipt_ids.length, 1);
      const id = message.receipt_ids[0];
      await processReceipt(id);
      const [parsed] = await query(
        "SELECT status,total,card_amount,receipt_number FROM receipts WHERE id=$1",
        [id],
      );
      assert.equal(parsed.status, "ready");
      assert.equal(parsed.total, 180);
      assert.equal(parsed.card_amount, 180);
      assert.equal(parsed.receipt_number, "SCAN-1001");
      const [item] = await query(
        "SELECT description,quantity,unit,amount FROM receipt_items WHERE receipt_id=$1",
        [id],
      );
      assert.equal(item.description, "Milk");
      assert.equal(item.quantity, "2.000");
      assert.equal(item.unit, "tk");
      assert.equal(item.amount, 180);
      assert.equal((await receiveEmail(mime)).id, email.id);
      assert.equal((await storeReceipt(pdf, "same-scan.pdf")).id, id);
    },
  );
  await check(
    "image OCR recognizes and validates a synthetic receipt locally",
    async () => {
      const { createCanvas } = await import("@napi-rs/canvas");
      const canvas = createCanvas(850, 800),
        context = canvas.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, 850, 800);
      context.fillStyle = "#000";
      context.font = "30px monospace";
      receiptText("Rimi", "OCR-001")
        .split("\n")
        .slice(0, 8)
        .forEach((line, index) => context.fillText(line, 40, 60 + index * 60));
      const receipt = await storeReceipt(
        canvas.toBuffer("image/png"),
        "ocr.png",
      );
      await processReceipt(receipt.id);
      const [parsed] = await query(
        "SELECT total,status FROM receipts WHERE id=$1",
        [receipt.id],
      );
      assert.equal(parsed.total, 510);
      assert.equal(parsed.status, "ready");
    },
  );
  await check(
    "pending payments are selectable and explicit receipt links move to a uniquely booked payment",
    async () => {
      const raw = {
        ...bank("receipt-pending", "5.10"),
        status: "PDNG",
        creditor: {},
        debtor: {},
        remittance_information: ["TEST KONSUM"],
      };
      await transaction((db) => importBankTransactions(account.id, [raw], db));
      const [pending] = await query(
        "SELECT id,merchant FROM transactions WHERE source_key='ref:receipt-pending'",
      );
      assert.equal(pending.merchant, "TEST KONSUM");
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Coop", "PENDING-LINK-TEST")),
        "pending-coop.txt",
      );
      await processReceipt(receipt.id);
      const before = await overview("2026-10", "EUR");
      const detail = await receiptDetail(receipt.id);
      assert.equal(
        detail.candidates.find((c) => c.id === pending.id)?.status,
        "PDNG",
      );
      await assert.rejects(
        transaction((db) => linkReceipt(receipt.id, pending.id, 510, true, db)),
      );
      await transaction((db) =>
        linkReceipt(receipt.id, pending.id, 510, false, db),
      );
      assert.equal((await receiptDetail(receipt.id)).links[0].status, "PDNG");
      assert.equal(
        (await overview("2026-10", "EUR")).spending,
        before.spending,
      );
      const booked = {
        ...bank("receipt-booked", "5.10", "TEST KONSUM"),
        booking_date: "2026-10-03",
      };
      await transaction((db) =>
        importBankTransactions(account.id, [booked], db),
      );
      const linked = await receiptDetail(receipt.id);
      assert.equal(linked.links.length, 1);
      assert.equal(linked.links[0].status, "BOOK");
      assert.notEqual(linked.links[0].transaction_id, pending.id);
      assert.equal(
        (
          await query("SELECT status FROM transactions WHERE id=$1", [
            pending.id,
          ])
        )[0].status,
        "SUPERSEDED",
      );
      assert.equal(
        (await overview("2026-10", "EUR")).spending,
        before.spending + 510,
      );
      await transaction((db) =>
        importBankTransactions(account.id, [booked], db),
      );
      assert.equal((await receiptDetail(receipt.id)).links.length, 1);
    },
  );
  await check(
    "two identical booked payments do not claim one pending receipt",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("ambiguous-pending", "5.10", "TEST AMBIGUOUS SHOP"),
              status: "PDNG",
            },
          ],
          db,
        ),
      );
      const [pending] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:ambiguous-pending'",
      );
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Coop", "AMBIGUOUS-PENDING-LINK")),
        "ambiguous-pending.txt",
      );
      await processReceipt(receipt.id);
      await transaction((db) =>
        linkReceipt(receipt.id, pending.id, 510, false, db),
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            bank("ambiguous-booked-1", "5.10", "TEST AMBIGUOUS SHOP"),
            bank("ambiguous-booked-2", "5.10", "TEST AMBIGUOUS SHOP"),
          ],
          db,
        ),
      );
      const detail = await receiptDetail(receipt.id);
      assert.equal(detail.links[0].transaction_id, pending.id);
      assert.equal(detail.links[0].status, "PDNG");
      assert.equal(
        (
          await query("SELECT status FROM transactions WHERE id=$1", [
            pending.id,
          ])
        )[0].status,
        "PDNG",
      );
    },
  );
  await check(
    "settling a pending payment preserves manual categories and notes",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("manual-pending", "3.00", "TEST OWNER SHOP"),
              status: "PDNG",
            },
          ],
          db,
        ),
      );
      const [pending] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:manual-pending'",
      );
      await query(
        "UPDATE transactions SET manual=true,forecast_excluded=true,note='Owner correction' WHERE id=$1",
        [pending.id],
      );
      await query(
        "UPDATE allocations SET category_id='gifts',source='manual' WHERE transaction_id=$1",
        [pending.id],
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("manual-settled", "3.00", "TEST OWNER SHOP")],
          db,
        ),
      );
      const [booked] = await query(
        "SELECT id,manual,note,forecast_excluded FROM transactions WHERE source_key='ref:manual-settled'",
      );
      assert.equal(booked.manual, true);
      assert.equal(booked.note, "Owner correction");
      assert.equal(booked.forecast_excluded, true);
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [bank("manual-settled", "3.00", "TEST OWNER SHOP")],
          db,
        ),
      );
      assert.equal(
        (
          await query(
            "SELECT forecast_excluded FROM transactions WHERE id=$1",
            [booked.id],
          )
        )[0].forecast_excluded,
        true,
      );
      assert.deepEqual(
        await query(
          "SELECT category_id,amount FROM allocations WHERE transaction_id=$1",
          [booked.id],
        ),
        [{ category_id: "gifts", amount: 300 }],
      );
    },
  );
  await check(
    "bank pages repeat pending lists without multiplying identical purchases",
    async () => {
      const [connection] = await query(
        "INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until) VALUES('SEB','EE',$1,now()+interval '30 days') RETURNING id",
        [encrypt({ id: "pending-test" })],
      );
      const [wallet] = await query(
        "INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency) VALUES($1,'pending-pages','pending-pages','Pending test wallet','EUR') RETURNING id",
        [connection.id],
      );
      const pending = {
        ...bank(undefined, "6.12", "TEST PENDING SHOP"),
        transaction_id: undefined,
        status: "PDNG",
      };
      // Simulate a prior importer that multiplied one page's two genuine purchases by two pages.
      await transaction((db) =>
        importBankTransactions(
          wallet.id,
          [pending, pending, pending, pending],
          db,
        ),
      );
      const original = globalThis.fetch;
      try {
        globalThis.fetch = async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/balances"))
            return Response.json({ balances: [] });
          return Response.json({
            transactions: [pending, pending],
            ...(url.searchParams.has("continuation_key")
              ? {}
              : { continuation_key: "second" }),
          });
        };
        await syncBank(connection.id);
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='PDNG'",
              [wallet.id],
            )
          )[0].n,
          2,
        );
        await syncBank(connection.id);
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='PDNG'",
              [wallet.id],
            )
          )[0].n,
          2,
        );
        await query(
          "UPDATE bank_connections SET bank_name='Other bank' WHERE id=$1",
          [connection.id],
        );
        await syncBank(connection.id);
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='PDNG'",
              [wallet.id],
            )
          )[0].n,
          4,
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  );
  await check(
    "SEB snapshots retire vanished pending copies only after complete pagination and protect owner data",
    async () => {
      const [connection] = await query(
        "INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until) VALUES('SEB','LT',$1,now()+interval '30 days') RETURNING id",
        [encrypt({ id: "stale-pending-test" })],
      );
      const [wallet] = await query(
        "INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency,last_sync_at) VALUES($1,'stale-pending','stale-pending','Stale pending wallet','EUR','2026-10-03') RETURNING id",
        [connection.id],
      );
      const pending = (merchant: string, amount = "10.00") => ({
        ...bank(undefined, amount, merchant),
        status: "PDNG",
        transaction_id: undefined,
        creditor: {},
        debtor: {},
        remittance_information: [merchant],
      });
      const stale = pending("Revolut**6902*"),
        current = pending("TEST CURRENT PENDING", "6.12"),
        manual = pending("TEST MANUAL PENDING", "4.10"),
        linked = pending("TEST LINKED PENDING", "5.10"),
        historical = {
          ...pending("TEST OLDER PENDING", "1.23"),
          booking_date: "2026-09-01",
        },
        abandoned = {
          ...pending("TEST ABANDONED PENDING", "2.34"),
          booking_date: "2026-01-02",
        },
        booked = {
          ...bank("snapshot-revolut-booked", "10.00", "Revolut**6902*"),
          booking_date: "2026-10-03",
        };
      await transaction((db) =>
        importBankTransactions(
          wallet.id,
          [
            ...Array(5).fill(stale),
            ...Array(3).fill(current),
            manual,
            linked,
            historical,
            abandoned,
          ],
          db,
        ),
      );
      await query(
        "UPDATE transactions SET manual=true,note='Keep owner correction' WHERE account_id=$1 AND fingerprint=$2",
        [wallet.id, bankFingerprint(manual)],
      );
      const [predecessor] = await query(
        "SELECT id FROM transactions WHERE account_id=$1 AND fingerprint=$2",
        [wallet.id, bankFingerprint(linked)],
      );
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Rimi", "SNAPSHOT-PROTECTED-LINK")),
        "snapshot-protected.txt",
      );
      await processReceipt(receipt.id);
      await transaction((db) =>
        linkReceipt(receipt.id, predecessor.id, 510, false, db),
      );
      const original = globalThis.fetch;
      try {
        // An incomplete fetch must leave the entire prior snapshot untouched.
        globalThis.fetch = async (input) => {
          const url = new URL(String(input));
          return url.searchParams.has("continuation_key")
            ? Response.json({ error: "TEMPORARY_ERROR" }, { status: 500 })
            : Response.json({
                transactions: [current, booked],
                continuation_key: "failed-page",
              });
        };
        await assert.rejects(syncBank(connection.id));
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='PDNG'",
              [wallet.id],
            )
          )[0].n,
          12,
        );
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='BOOK'",
              [wallet.id],
            )
          )[0].n,
          0,
        );
        // A single successful page is sufficient; stale copies need not appear
        // again on multiple pages for the cleanup to apply.
        globalThis.fetch = async (input) =>
          Response.json(
            new URL(String(input)).pathname.endsWith("/balances")
              ? { balances: [] }
              : { transactions: [current, booked] },
          );
        await syncBank(connection.id);
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND fingerprint=$2 AND status='SUPERSEDED'",
              [wallet.id, bankFingerprint(stale)],
            )
          )[0].n,
          5,
        );
        // Pending payments well before the sync window that the bank no
        // longer lists are abandoned authorizations.
        assert.equal(
          (
            await query(
              "SELECT status FROM transactions WHERE account_id=$1 AND fingerprint=$2",
              [wallet.id, bankFingerprint(abandoned)],
            )
          )[0].status,
          "SUPERSEDED",
        );
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='PDNG'",
              [wallet.id],
            )
          )[0].n,
          4,
        );
        const [correction] = await query(
          "SELECT status,note FROM transactions WHERE account_id=$1 AND fingerprint=$2",
          [wallet.id, bankFingerprint(manual)],
        );
        assert.deepEqual(correction, {
          status: "PDNG",
          note: "Keep owner correction",
        });
        assert.equal(
          (await receiptDetail(receipt.id)).links[0].transaction_id,
          predecessor.id,
        );
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transaction_revisions r JOIN transactions t ON t.id=r.transaction_id WHERE t.account_id=$1 AND t.fingerprint=$2",
              [wallet.id, bankFingerprint(stale)],
            )
          )[0].n,
          5,
        );
        // An empty completed snapshot clears only the remaining unprotected
        // pending row inside the sync window.
        await query(
          "UPDATE accounts SET last_sync_at='2026-10-03' WHERE id=$1",
          [wallet.id],
        );
        globalThis.fetch = async () =>
          Response.json({ transactions: [], balances: [] });
        await syncBank(connection.id);
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE account_id=$1 AND status='PDNG'",
              [wallet.id],
            )
          )[0].n,
          3,
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  );
  await check(
    "bank pagination follows empty pages and commits only complete history",
    async () => {
      const [connection] = await query(
        "INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until) VALUES('Test bank','EE',$1,now()+interval '30 days') RETURNING id",
        [encrypt({ id: "test-session" })],
      );
      await query(
        "UPDATE accounts SET connection_id=$1,provider_uid='test-wallet' WHERE id=$2",
        [connection.id, account.id],
      );
      const originalFetch = globalThis.fetch;
      const calls: URL[] = [];
      try {
        globalThis.fetch = async (input) => {
          const url = new URL(String(input));
          assert.equal(url.hostname, "api.enablebanking.com");
          calls.push(url);
          if (url.pathname.endsWith("/balances"))
            return Response.json({ balances: [] });
          if (!url.searchParams.has("continuation_key"))
            return Response.json({
              transactions: [],
              continuation_key: "next-page",
            });
          return Response.json({
            transactions: [bank("paged", "0.01", "Coop")],
          });
        };
        await syncBank(connection.id);
        assert.equal(
          calls.filter((url) => url.pathname.endsWith("/transactions")).length,
          2,
        );
        const first = calls[0].searchParams,
          second = calls[1].searchParams;
        assert.equal(first.get("strategy"), "default");
        assert.equal(first.get("date_from"), "2026-01-01");
        assert.equal(second.get("strategy"), "default");
        assert.equal(second.get("date_from"), "2026-01-01");
        const [checkpoint] = await query(
          "SELECT last_sync_at FROM accounts WHERE id=$1",
          [account.id],
        );
        globalThis.fetch = async (input) => {
          const url = new URL(String(input));
          return url.searchParams.has("continuation_key")
            ? Response.json({ error: "TEMPORARY_ERROR" }, { status: 500 })
            : Response.json({
                transactions: [bank("incomplete", "0.01", "Coop")],
                continuation_key: "failure",
              });
        };
        await assert.rejects(syncBank(connection.id));
        assert.equal(
          (
            await query(
              "SELECT count(*)::int AS n FROM transactions WHERE source_key='ref:incomplete'",
            )
          )[0].n,
          0,
        );
        assert.equal(
          new Date(
            (
              await query("SELECT last_sync_at FROM accounts WHERE id=$1", [
                account.id,
              ])
            )[0].last_sync_at,
          ).valueOf(),
          new Date(checkpoint.last_sync_at).valueOf(),
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
  await check(
    "renewed bank consent retains stable currency wallets and rejects state replay",
    async () => {
      const originalFetch = globalThis.fetch;
      const state = "test-bank-state",
        ownerSession = "test-owner-session";
      await query("UPDATE accounts SET nickname='Main spending' WHERE id=$1", [
        account.id,
      ]);
      await query("UPDATE accounts SET nickname='Dollar savings' WHERE id=$1", [
        usd.id,
      ]);
      await query(
        "INSERT INTO bank_states(state_hash,session_hash,bank,valid_until,expires_at) VALUES($1,$2,$3,now()+interval '30 days',now()+interval '20 minutes')",
        [
          digest(state),
          ownerSession,
          JSON.stringify({ name: "Test bank", country: "EE" }),
        ],
      );
      try {
        globalThis.fetch = async (input) => {
          assert.equal(new URL(String(input)).pathname, "/sessions");
          return Response.json({
            session_id: "renewed-session",
            access: {
              valid_until: new Date(Date.now() + 86400000 * 30).toISOString(),
            },
            accounts: [
              {
                uid: "renewed-eur",
                identification_hash: "wallet",
                currency: "EUR",
                account_id: { iban: "EEOWNER" },
              },
              {
                uid: "renewed-usd",
                identification_hash: "wallet",
                currency: "USD",
                account_id: { iban: "EEOWNER" },
              },
            ],
          });
        };
        await completeBankAuthorization(
          state,
          "authorization-code",
          ownerSession,
        );
        const wallets = await query(
          "SELECT id,provider_uid,nickname FROM accounts WHERE identification_hash LIKE 'wallet:%' ORDER BY currency",
        );
        assert.equal(wallets.length, 2);
        assert.equal(wallets[0].id, account.id);
        assert.equal(wallets[1].id, usd.id);
        assert.equal(wallets[0].provider_uid, "renewed-eur");
        assert.equal(wallets[0].nickname, "Main spending");
        assert.equal(wallets[1].nickname, "Dollar savings");
        await assert.rejects(
          completeBankAuthorization(state, "authorization-code", ownerSession),
        );
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
  await check(
    "period review includes all unresolved payments, including partial receipts, beyond 100 rows",
    async () => {
      const { transactionReviewQueue } =
        await import("../src/server/transaction-review");
      const entries = await query(
        "INSERT INTO transactions(account_id,source_key,amount,currency,kind,booked_at,merchant) SELECT $1,'period-review-'||n,-510,'EUR','expense','2028-01-15','Review queue' FROM generate_series(1,110) n RETURNING id",
        [account.id],
      );
      const ids = entries.map((entry) => entry.id);
      await query(
        "INSERT INTO allocations(transaction_id,category_id,amount,source) SELECT unnest($1::uuid[]),'uncategorized',510,'merchant'",
        [ids],
      );
      await query(
        "UPDATE allocations SET category_id='groceries' WHERE transaction_id=ANY($1::uuid[])",
        [[ids[0], ids[2], ids[6], ids[8]]],
      );
      await query(
        "UPDATE transactions SET receipt_not_required=true WHERE id=ANY($1::uuid[])",
        [[ids[0], ids[1]]],
      );
      await query("DELETE FROM allocations WHERE transaction_id=$1", [ids[1]]);
      await query(
        "UPDATE transactions SET booked_at='2028-01-01' WHERE id=$1",
        [ids[1]],
      );
      await query(
        "UPDATE transactions SET booked_at='2028-01-31' WHERE id=$1",
        [ids[2]],
      );
      await query("UPDATE transactions SET kind='transfer' WHERE id=$1", [
        ids[3],
      ]);
      await query("UPDATE transactions SET status='PDNG' WHERE id=$1", [
        ids[4],
      ]);
      await query("UPDATE transactions SET currency='USD' WHERE id=$1", [
        ids[5],
      ]);
      await query(
        "UPDATE transactions SET booked_at='2027-12-31' WHERE id=$1",
        [ids[7]],
      );
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Rimi", "PERIOD-REVIEW-FULL", "15.01.2028")),
        "period-full.txt",
      );
      await processReceipt(receipt.id);
      await transaction((db) =>
        linkReceipt(receipt.id, ids[6], 510, false, db),
      );
      const partial = await storeReceipt(
        Buffer.from(receiptText("Rimi", "PERIOD-REVIEW-PARTIAL", "15.01.2028")),
        "period-partial.txt",
      );
      await processReceipt(partial.id);
      await query("UPDATE transactions SET manual=true WHERE id=$1", [ids[8]]);
      await transaction((db) =>
        linkReceipt(partial.id, ids[8], 100, false, db),
      );
      const params = new URLSearchParams({
        from: "2028-01-01",
        to: "2028-01-31",
        currency: "EUR",
      });
      const queue = await transactionReviewQueue(params);
      assert.equal(queue.ids.length, 104);
      assert.equal(queue.ids[0], ids[1]);
      assert.ok(queue.ids.includes(ids[2]));
      assert.ok(queue.ids.includes(ids[8]));
      for (const id of [ids[0], ids[3], ids[4], ids[5], ids[6], ids[7]])
        assert.ok(!queue.ids.includes(id));
      params.delete("currency");
      assert.equal((await transactionReviewQueue(params)).ids.length, 105);
      await assert.rejects(
        () =>
          transactionReviewQueue(
            new URLSearchParams({ from: "2028-02-01", to: "2028-01-01" }),
          ),
        /start date/,
      );
      await assert.rejects(
        () =>
          transactionReviewQueue(
            new URLSearchParams({ from: "2028-99-01", to: "2028-01-31" }),
          ),
        /valid start and end/,
      );
      // A linked receipt that later needs validation returns to the queue.
      await query("UPDATE receipts SET status='review' WHERE id=$1", [
        receipt.id,
      ]);
      assert.ok((await transactionReviewQueue(params)).ids.includes(ids[6]));
    },
  );
  await check(
    "receipt pagination reaches older imports and filters the full collection",
    async () => {
      await query(`INSERT INTO receipts(file_hash,filename,content_type,storage_path,retailer,merchant,status,created_at)
      SELECT 'pagination-regression-'||n,'receipt-'||n||'.txt','text/plain','test-only',
        CASE WHEN n=205 THEN 'pagination-retailer' ELSE 'pagination-other' END,'Pagination receipt','ready',now()-n*interval '1 minute'
      FROM generate_series(1,205) n`);
      try {
        const params = new URLSearchParams({ retailer: "pagination-other" });
        const first = await receiptPage(params);
        assert.equal(first.count, 204);
        assert.equal(first.rows.length, 50);
        params.set("page", "5");
        const last = await receiptPage(params);
        assert.equal(last.rows.length, 4);
        assert.equal(last.page, 5);
        const oldest = await receiptPage(
          new URLSearchParams({ retailer: "pagination-retailer" }),
        );
        assert.equal(oldest.count, 1);
        assert.equal(oldest.rows[0].filename, "receipt-205.txt");
        assert.ok((await receiptList(true)).length >= 205);
        const clamped = await receiptPage(
          new URLSearchParams({ retailer: "pagination-other", page: "999" }),
        );
        assert.equal(clamped.page, 5);
      } finally {
        await query(
          "DELETE FROM receipts WHERE file_hash LIKE 'pagination-regression-%'",
        );
      }
    },
  );
  await check(
    "import start date prunes old records, includes the boundary and can be moved earlier",
    async () => {
      assert.equal(await importStartDate(), "2026-01-01");
      await saveImportStartDate("2025-01-01");
      const [account] = await query(
        "INSERT INTO accounts(identification_hash,name,currency,source) VALUES('cutoff-test','Cutoff test','EUR','bank') RETURNING id",
      );
      const record = (
        id: string,
        date?: string,
        status = "BOOK",
      ): BankTransaction => ({
        entry_reference: id,
        status,
        booking_date: date,
        transaction_amount: { amount: "5.10", currency: "EUR" },
        credit_debit_indicator: "DBIT",
        creditor: { name: "Cutoff test" },
      });
      const records = [
        record("older", "2025-12-31"),
        record("boundary", "2026-01-01"),
        record("undated", undefined, "PDNG"),
      ];
      assert.equal(await importBankTransactions(account.id, records), 3);
      const older = await storeReceipt(
        Buffer.from(receiptText("Rimi", "CUTOFF-OLD", "31.12.2025")),
        "cutoff-old.txt",
      );
      const boundary = await storeReceipt(
        Buffer.from(receiptText("Rimi", "CUTOFF-NEW", "01.01.2026")),
        "cutoff-new.txt",
      );
      const unknown = await storeReceipt(
        Buffer.from("Unknown receipt without a date"),
        "cutoff-unknown.txt",
      );
      for (const item of [older, boundary, unknown])
        await processReceipt(item.id);
      const [oldPayment] = await query(
        "SELECT id FROM transactions WHERE account_id=$1 AND source_key='ref:older'",
        [account.id],
      );
      const [newPayment] = await query(
        "SELECT id FROM transactions WHERE account_id=$1 AND source_key='ref:boundary'",
        [account.id],
      );
      await transaction(async (db) => {
        await linkReceipt(older.id, newPayment.id, 510, false, db);
        await linkReceipt(boundary.id, oldPayment.id, 510, false, db);
      });
      const [duplicate] = await query(
        "INSERT INTO receipts(file_hash,filename,content_type,storage_path,status,duplicate_of) VALUES('cutoff-duplicate','duplicate.txt','text/plain','unused','duplicate',$1) RETURNING id",
        [older.id],
      );
      await query(
        "INSERT INTO retailer_receipts VALUES('lidl','cutoff-account','cutoff-old',$1,now())",
        [older.id],
      );
      const [email] = await query(
        "INSERT INTO inbound_emails(source_key,storage_path,status,receipt_ids) VALUES('cutoff-email','unused','complete',$1) RETURNING id",
        [JSON.stringify([older.id, boundary.id])],
      );
      await query(
        "INSERT INTO corrections(entity,entity_id,change) VALUES('receipt',$1,'{}'),('transaction',$2,'{}')",
        [older.id, oldPayment.id],
      );
      const cleanup = await saveImportStartDate("2026-01-01");
      assert.equal(cleanup.removedTransactions, 1);
      assert.equal(cleanup.removedReceipts, 2);
      assert.equal(
        (
          await query("SELECT id FROM receipts WHERE id=ANY($1::uuid[])", [
            [older.id, duplicate.id],
          ])
        ).length,
        0,
      );
      assert.equal(
        (
          await query(
            "SELECT * FROM retailer_receipts WHERE account_key='cutoff-account'",
          )
        ).length,
        0,
      );
      assert.equal(
        (
          await query(
            "SELECT * FROM transaction_revisions WHERE transaction_id=$1",
            [oldPayment.id],
          )
        ).length,
        0,
      );
      assert.equal(
        (
          await query(
            "SELECT * FROM corrections WHERE entity_id=ANY($1::text[])",
            [[older.id, oldPayment.id]],
          )
        ).length,
        0,
      );
      assert.deepEqual(
        (
          await query("SELECT receipt_ids FROM inbound_emails WHERE id=$1", [
            email.id,
          ])
        )[0].receipt_ids,
        [boundary.id],
      );
      assert.equal(
        (
          await query("SELECT status FROM receipts WHERE id=$1", [boundary.id])
        )[0].status,
        "ready",
      );
      assert.equal(
        (
          await query("SELECT id FROM transactions WHERE id=$1", [
            newPayment.id,
          ])
        ).length,
        1,
      );
      assert.equal(
        (await query("SELECT id FROM receipts WHERE id=$1", [unknown.id]))
          .length,
        1,
      );
      assert.equal(await importBankTransactions(account.id, records), 0);
      const skipped = await storeReceipt(
        Buffer.from(receiptText("Rimi", "CUTOFF-OLD", "31.12.2025")),
        "cutoff-repeat.txt",
      );
      await processReceipt(skipped.id);
      assert.equal(
        (await query("SELECT id FROM receipts WHERE id=$1", [skipped.id]))
          .length,
        0,
      );
      await assert.rejects(saveImportStartDate("2026-02-30"));
      assert.equal(await importStartDate(), "2026-01-01");
      await query("UPDATE accounts SET last_sync_at=now() WHERE id=$1", [
        account.id,
      ]);
      await saveImportStartDate("2025-01-01");
      assert.equal(
        (
          await query("SELECT last_sync_at FROM accounts WHERE id=$1", [
            account.id,
          ])
        )[0].last_sync_at,
        null,
      );
      assert.equal(await importBankTransactions(account.id, records), 1);
      const restored = await storeReceipt(
        Buffer.from(receiptText("Rimi", "CUTOFF-OLD", "31.12.2025")),
        "cutoff-restored.txt",
      );
      await processReceipt(restored.id);
      assert.equal(
        (await query("SELECT id FROM receipts WHERE id=$1", [restored.id]))
          .length,
        1,
      );
      await saveImportStartDate("2026-01-01");
      await transaction((db) => removeReceipts([boundary.id, unknown.id], db));
      await query("DELETE FROM inbound_emails WHERE id=$1", [email.id]);
      await query("DELETE FROM transactions WHERE account_id=$1", [account.id]);
      await query("DELETE FROM accounts WHERE id=$1", [account.id]);
    },
  );
  await check(
    "encrypted backup restores the database and original documents",
    async () => {
      const backup = path.join(temporary, "backup.enc");
      await writeBackup(
        database.url,
        config.dataDir,
        config.encryptionKey,
        backup,
      );
      const destination = path.join(temporary, "restored");
      await restoreBackup(
        restored.url,
        destination,
        config.encryptionKey,
        backup,
      );
      const client = new pg.Client({ connectionString: restored.url });
      await client.connect();
      try {
        assert.equal(
          (await client.query("SELECT count(*)::int AS n FROM transactions"))
            .rows[0].n,
          (await query("SELECT count(*)::int AS n FROM transactions"))[0].n,
        );
        const [original] = await query(
          "SELECT storage_path FROM receipts WHERE id=$1",
          [receiptId],
        );
        assert.deepEqual(
          await readFile(path.join(destination, original.storage_path)),
          Buffer.from(receiptText()),
        );
      } finally {
        await client.end();
      }
      const corrupted = Buffer.from(await readFile(backup));
      corrupted[30] ^= 1;
      const broken = path.join(temporary, "broken.enc");
      await writeFile(broken, corrupted);
      await assert.rejects(
        restoreBackup(restored.url, destination, config.encryptionKey, broken),
      );
    },
  );
  // Regression checks for review fixes.
  await check(
    "product rule changes keep parser categories and can be undone",
    async () => {
      const { applyRulesToHistory } = await import("../src/server/receipts");
      const id = "0f1e2d3c4b5a69788796a5b4";
      const receipt = await storeReceipt(
        textPdf(woltReceiptText(false, id)),
        "rule-history-wolt.pdf",
        "wolt",
        "email",
        { orderId: id, total: 600, currency: "EUR" },
      );
      await processReceipt(receipt.id);
      const categories = async () =>
        Object.fromEntries(
          (
            await query(
              "SELECT description,category_id FROM receipt_items WHERE receipt_id=$1 ORDER BY position",
              [receipt.id],
            )
          ).map((row) => [row.description, row.category_id]),
        );
      const parsed = await categories();
      assert.equal(parsed["Burger with fries"], "restaurants");
      assert.equal(parsed.Lemonade, "restaurants");
      const [rule] = await query(
        "INSERT INTO rules(field,pattern,category_id) VALUES('product','Lemonade','groceries') RETURNING id",
      );
      await applyRulesToHistory();
      assert.deepEqual(await categories(), {
        ...parsed,
        Lemonade: "groceries",
      });
      await query("DELETE FROM rules WHERE id=$1", [rule.id]);
      await applyRulesToHistory();
      assert.deepEqual(await categories(), parsed);
    },
  );
  await check(
    "corrupt images and repeatedly interrupted documents land in Review",
    async () => {
      const { imageDimensions } = await import("../src/server/receipts");
      const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const corrupt = await storeReceipt(
        Buffer.concat([signature, Buffer.from("not really an image")]),
        "corrupt.png",
      );
      await assert.rejects(processReceipt(corrupt.id));
      assert.equal(
        (
          await query("SELECT status FROM receipts WHERE id=$1", [corrupt.id])
        )[0].status,
        "review",
      );
      // A PNG header claiming 100k x 100k pixels is rejected before decoding.
      const header = Buffer.alloc(33);
      signature.copy(header);
      header.writeUInt32BE(13, 8);
      header.write("IHDR", 12);
      header.writeUInt32BE(100000, 16);
      header.writeUInt32BE(100000, 20);
      assert.deepEqual(imageDimensions(header), {
        width: 100000,
        height: 100000,
      });
      const huge = await storeReceipt(header, "huge.png");
      await assert.rejects(processReceipt(huge.id), /too large/);
      const stuck = await storeReceipt(
        Buffer.from(receiptText("Rimi", "STUCK-1")),
        "stuck.txt",
      );
      for (let i = 0; i < 3; i++)
        await query(
          "INSERT INTO import_runs(type,source_id) VALUES('receipt',$1)",
          [stuck.id],
        );
      // Each restart closes the run that never finished.
      await query(
        "UPDATE import_runs SET status='error',error='Processing was interrupted.',finished_at=now() WHERE source_id=$1 AND status='running'",
        [stuck.id],
      );
      await query(
        "INSERT INTO import_runs(type,source_id) VALUES('receipt',$1)",
        [stuck.id],
      );
      await processReceipt(stuck.id);
      const [row] = await query(
        "SELECT status,error FROM receipts WHERE id=$1",
        [stuck.id],
      );
      assert.equal(row.status, "review");
      assert.match(row.error, /stopped repeatedly/);
    },
  );
  const pendingBank = (merchant: string, amount: string, date: string) => ({
    ...bank(undefined, amount, merchant),
    status: "PDNG",
    booking_date: date,
    creditor: {},
    debtor: {},
    remittance_information: [merchant],
  });
  await check(
    "any bank's snapshot retires vanished pending payments and one failing account does not stop the others",
    async () => {
      const [connection] = await query(
        "INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until) VALUES('LHV','EE',$1,now()+interval '30 days') RETURNING id",
        [encrypt({ id: "isolation-test" })],
      );
      const [first, second] = await query(
        "INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency,last_sync_at) VALUES($1,'iso-a','iso-a','Isolation A','EUR','2026-10-03'),($1,'iso-b','iso-b','Isolation B','EUR','2026-10-03') RETURNING id",
        [connection.id],
      );
      const fuel = pendingBank("TEST FUEL HOLD", "50.00", "2026-10-01");
      await transaction((db) => importBankTransactions(first.id, [fuel], db));
      const original = globalThis.fetch;
      try {
        globalThis.fetch = async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/balances"))
            return Response.json({ balances: [] });
          if (url.pathname.includes("/iso-b/"))
            return Response.json({
              transactions: [],
              continuation_key: "same-page",
            });
          return Response.json({
            transactions: [
              {
                ...bank("fuel-booked", "42.10", "TEST FUEL HOLD"),
                booking_date: "2026-10-04",
              },
              { ...bank("hotel-hold", "100.00", "TEST HOTEL"), status: "HOLD" },
              {
                ...bank("cancelled", "9.99", "TEST CANCELLED"),
                status: "CNCL",
              },
            ],
          });
        };
        await assert.rejects(syncBank(connection.id), /Isolation B/);
      } finally {
        globalThis.fetch = original;
      }
      const rows = await query(
        "SELECT source_key,status FROM transactions WHERE account_id=$1 ORDER BY source_key",
        [first.id],
      );
      assert.deepEqual(
        rows.map((row) => [row.source_key.split(":")[0], row.status]),
        [
          ["fp", "SUPERSEDED"],
          ["ref", "BOOK"],
          ["ref", "PDNG"],
        ],
      );
      const [a, b] = await query(
        "SELECT last_sync_at FROM accounts WHERE id=ANY($1::uuid[]) ORDER BY name",
        [[first.id, second.id]],
      );
      assert.ok(new Date(a.last_sync_at) > new Date("2026-10-04"));
      assert.equal(
        new Date(b.last_sync_at).toISOString().slice(0, 10),
        "2026-10-03",
      );
      const [status] = await query(
        "SELECT last_error FROM bank_connections WHERE id=$1",
        [connection.id],
      );
      assert.match(status.last_error, /repeated a history page/);
      // The connection's lock is released after a failure.
      const [lock] = await query(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
        [`bank:${connection.id}`],
      );
      assert.equal(lock.locked, true);
      await query("SELECT pg_advisory_unlock(hashtext($1))", [
        `bank:${connection.id}`,
      ]);
    },
  );
  await check(
    "a booked payment settles a pending payment only once",
    async () => {
      const [wallet] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('settle-once','Settle once','EUR') RETURNING id",
      );
      const monday = pendingBank("TEST CAFE", "3.50", "2026-10-05"),
        tuesday = pendingBank("TEST CAFE", "3.50", "2026-10-06"),
        booked = {
          ...bank("cafe-monday", "3.50", "TEST CAFE"),
          booking_date: "2026-10-05",
        };
      await transaction((db) =>
        importBankTransactions(wallet.id, [monday], db),
      );
      await transaction((db) =>
        importBankTransactions(wallet.id, [booked], db),
      );
      await transaction((db) =>
        importBankTransactions(wallet.id, [tuesday], db),
      );
      await query(
        "UPDATE transactions SET note='Tuesday coffee' WHERE account_id=$1 AND fingerprint=$2",
        [wallet.id, bankFingerprint(tuesday)],
      );
      // The overlapping sync returns Monday's booking again, and the bank
      // still lists Monday's settled pending copy.
      await transaction((db) =>
        importBankTransactions(wallet.id, [booked, monday, tuesday], db),
      );
      const statuses = await query(
        "SELECT fingerprint,status,note FROM transactions WHERE account_id=$1 AND status<>'BOOK'",
        [wallet.id],
      );
      assert.deepEqual(
        statuses.map((row) => [row.fingerprint, row.status]).sort(),
        [
          [bankFingerprint(monday), "SUPERSEDED"],
          [bankFingerprint(tuesday), "PDNG"],
        ].sort(),
      );
    },
  );
  await check(
    "an explicit receipt choice on a pending payment survives settlement over merchant history",
    async () => {
      const { setReceiptRequirements } =
        await import("../src/server/receipt-requirements");
      const [wallet] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('taxi-wallet','Taxi wallet','EUR') RETURNING id",
      );
      await transaction((db) =>
        importBankTransactions(
          wallet.id,
          [
            {
              ...bank("taxi-history", "8.00", "TEST TAXI"),
              booking_date: "2026-09-20",
            },
          ],
          db,
        ),
      );
      const [history] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:taxi-history'",
      );
      await transaction((db) => setReceiptRequirements([history.id], true, db));
      const pending = pendingBank("TEST TAXI", "7.00", "2026-10-10");
      await transaction((db) =>
        importBankTransactions(wallet.id, [pending], db),
      );
      const [row] = await query(
        "SELECT id,receipt_not_required FROM transactions WHERE account_id=$1 AND fingerprint=$2",
        [wallet.id, bankFingerprint(pending)],
      );
      assert.equal(row.receipt_not_required, true);
      await transaction((db) => setReceiptRequirements([row.id], false, db));
      await transaction((db) =>
        importBankTransactions(
          wallet.id,
          [
            {
              ...bank("taxi-booked", "7.00", "TEST TAXI"),
              booking_date: "2026-10-11",
            },
          ],
          db,
        ),
      );
      const [booked] = await query(
        "SELECT receipt_not_required FROM transactions WHERE source_key='ref:taxi-booked'",
      );
      assert.equal(booked.receipt_not_required, false);
    },
  );
  await check(
    "recording cash again tops up the receipt's cash payment, which is removed with its link",
    async () => {
      const { recordCashPayment, unlinkReceipt, deleteReceipt } =
        await import("../src/server/receipts");
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Rimi", "CASH-TOPUP-1", "05.10.2026")),
        "cash-topup.txt",
      );
      await processReceipt(receipt.id);
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("cash-split-card", "2.00", "Card only shop"),
              booking_date: "2026-10-05",
            },
          ],
          db,
        ),
      );
      const [card] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:cash-split-card'",
      );
      await transaction((db) =>
        linkReceipt(receipt.id, card.id, 200, false, db),
      );
      await transaction((db) => recordCashPayment(receipt.id, db));
      const cash = async () =>
        (
          await query(
            "SELECT t.id,t.amount,p.amount AS linked FROM transactions t LEFT JOIN receipt_payments p ON p.transaction_id=t.id WHERE t.source_key=$1",
            [`receipt:${receipt.id}`],
          )
        )[0];
      assert.deepEqual(
        { amount: (await cash()).amount, linked: (await cash()).linked },
        { amount: -310, linked: 310 },
      );
      await transaction((db) => unlinkReceipt(receipt.id, card.id, db));
      await transaction((db) => recordCashPayment(receipt.id, db));
      assert.deepEqual(
        { amount: (await cash()).amount, linked: (await cash()).linked },
        { amount: -510, linked: 510 },
      );
      const cashId = (await cash()).id;
      await transaction((db) => unlinkReceipt(receipt.id, cashId, db));
      assert.equal(await cash(), undefined);
      // Deleting the receipt keeps a recorded cash payment as spending.
      await transaction((db) => recordCashPayment(receipt.id, db));
      const kept = (await cash()).id;
      await deleteReceipt(receipt.id);
      assert.equal(
        (await query("SELECT amount FROM transactions WHERE id=$1", [kept]))[0]
          .amount,
        -510,
      );
    },
  );
  await check(
    "the most recent of a rule and a remembered similar category wins, and remembered ones can be deleted",
    async () => {
      const {
        saveSimilarCategoryRule,
        similarCategoryRules,
        deleteSimilarCategoryRule,
      } = await import("../src/server/similar-transactions");
      const entry = {
        merchant: "TEST STREAMING",
        kind: "expense",
        currency: "EUR",
      };
      await transaction((db) =>
        saveSimilarCategoryRule(entry, "", "household", db),
      );
      await query(
        "UPDATE similar_category_rules SET updated_at=now()-interval '1 day' WHERE merchant=$1",
        ["test streaming"],
      );
      const [rule] = await query(
        "INSERT INTO rules(field,pattern,category_id) VALUES('description','TEST PRIME VIDEO','subscriptions') RETURNING id",
      );
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("streaming-1", "8.99", "TEST STREAMING"),
              remittance_information: ["TEST PRIME VIDEO monthly"],
            },
          ],
          db,
        ),
      );
      const category = async () =>
        (
          await query(
            "SELECT a.category_id FROM allocations a JOIN transactions t ON t.id=a.transaction_id WHERE t.source_key='ref:streaming-1'",
          )
        ).map((row) => row.category_id);
      assert.deepEqual(await category(), ["subscriptions"]);
      // Remembering the category again makes it the most recent instruction.
      await transaction(async (db) => {
        await saveSimilarCategoryRule(entry, "", "household", db);
        await reclassify(db);
      });
      assert.deepEqual(await category(), ["household"]);
      const remembered = (await similarCategoryRules()).find(
        (row) => row.merchant === "test streaming",
      );
      assert.equal(remembered?.category_name, "Household supplies");
      await transaction(async (db) => {
        assert.equal(
          await deleteSimilarCategoryRule(
            {
              merchant: "test streaming",
              pattern: "",
              kind: "expense",
              currency: "EUR",
            },
            db,
          ),
          1,
        );
        await reclassify(db);
      });
      assert.deepEqual(await category(), ["subscriptions"]);
      await query("DELETE FROM rules WHERE id=$1", [rule.id]);
      await reclassify();
    },
  );
  await check(
    "retailer receipts that disagree with the purchase history wait in Review, and skipped ones are retried after an earlier start date",
    async () => {
      const receipt = await storeReceipt(
        Buffer.from(receiptText("Rimi", "HISTORY-TOTAL-1")),
        "history-total.txt",
        "rimi",
        "lidl",
        undefined,
        999,
      );
      await processReceipt(receipt.id);
      const [row] = await query(
        "SELECT status,issues FROM receipts WHERE id=$1",
        [receipt.id],
      );
      assert.equal(row.status, "review");
      assert.ok(
        row.issues.some((issue: string) => issue.includes("purchase history")),
      );
      const start = await importStartDate();
      await query(
        "INSERT INTO retailer_receipts(retailer,account_key,external_id,receipt_id) VALUES('lidl','test-account','skipped-old',NULL)",
      );
      await saveImportStartDate("2025-12-01");
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM retailer_receipts WHERE external_id='skipped-old'",
          )
        )[0].n,
        0,
      );
      await saveImportStartDate(start);
    },
  );
  await check(
    "filtered transaction totals count booked payments and a category's share of splits",
    async () => {
      const { transactionList } = await import("../src/server/reporting");
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("split-total", "5.10", "TEST SPLIT SHOP"),
              booking_date: "2026-10-07",
            },
            pendingBank("TEST SPLIT SHOP", "9.00", "2026-10-08"),
          ],
          db,
        ),
      );
      const [split] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:split-total'",
      );
      await transaction(async (db) => {
        await db.query("UPDATE transactions SET manual=true WHERE id=$1", [
          split.id,
        ]);
        await db.query("DELETE FROM allocations WHERE transaction_id=$1", [
          split.id,
        ]);
        await db.query(
          "INSERT INTO allocations(transaction_id,category_id,amount,source) VALUES($1,'groceries',300,'manual'),($1,'household',210,'manual')",
          [split.id],
        );
      });
      const list = await transactionList(
        new URLSearchParams({
          currency: "EUR",
          from: "2026-10-01",
          to: "2026-10-31",
          search: "TEST SPLIT SHOP",
        }),
      );
      assert.equal(list.count, 2);
      assert.equal(list.bookedTotal, -510);
      assert.equal(list.categoryTotal, null);
      const groceries = await transactionList(
        new URLSearchParams({
          currency: "EUR",
          from: "2026-10-01",
          to: "2026-10-31",
          search: "TEST SPLIT SHOP",
          category: "groceries",
        }),
      );
      assert.equal(groceries.categoryTotal, 300);
    },
  );
  await check(
    "receipts paid in cash do not auto-match a card payment",
    async () => {
      await transaction((db) =>
        importBankTransactions(
          account.id,
          [
            {
              ...bank("cash-tender-card", "5.10", "Rimi"),
              booking_date: "2026-10-12",
            },
          ],
          db,
        ),
      );
      const receipt = await storeReceipt(
        Buffer.from(
          receiptText("Rimi", "CASH-TENDER-1", "12.10.2026").replace(
            "Pangakaart 5,10",
            "Sularaha 5,10",
          ),
        ),
        "cash-tender.txt",
      );
      await processReceipt(receipt.id);
      assert.deepEqual(
        (
          await query(
            "SELECT status,cash_amount,card_amount FROM receipts WHERE id=$1",
            [receipt.id],
          )
        )[0],
        { status: "ready", cash_amount: 510, card_amount: null },
      );
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=$1",
            [receipt.id],
          )
        )[0].n,
        0,
      );
      await query(
        "UPDATE receipts SET cash_amount=NULL,card_amount=510 WHERE id=$1",
        [receipt.id],
      );
      await transaction((db) => autoMatchReceipt(receipt.id, db));
      assert.equal(
        (
          await query(
            "SELECT count(*)::int AS n FROM receipt_payments WHERE receipt_id=$1",
            [receipt.id],
          )
        )[0].n,
        1,
      );
    },
  );
  await check(
    "MCP requires its own bearer token and returns read-only financial reports",
    async () => {
      const { NextRequest } = await import("next/server");
      const { POST, GET } = await import("../src/app/api/mcp/route");
      const endpoint = new URL("http://127.0.0.1:4317/api/mcp");
      const previousToken = config.mcpToken;
      const previousWriteToken = config.mcpWriteToken;
      const token = randomBytes(32).toString("hex");
      const authorization = `Bearer ${token}`;
      const client = new Client({ name: "expenses-integration", version: "1" });
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization } },
        fetch: (url, init) => POST(new NextRequest(new Request(url, init))),
      });
      const call = async (name: string, args: Record<string, unknown>) =>
        CallToolResultSchema.parse(
          await client.callTool({ name, arguments: args }),
        );
      try {
        config.mcpToken = "";
        config.mcpWriteToken = "";
        assert.equal((await GET(new NextRequest(endpoint))).status, 404);
        config.mcpWriteToken = randomBytes(32).toString("hex");
        config.mcpToken = token;
        const denied = await GET(new NextRequest(endpoint));
        assert.equal(denied.status, 401);
        assert.match(denied.headers.get("www-authenticate") || "", /^Bearer /);
        assert.equal(
          (
            await GET(
              new NextRequest(endpoint, {
                headers: { authorization: `Bearer ${config.inboundToken}` },
              }),
            )
          ).status,
          401,
        );
        assert.equal(
          (
            await GET(
              new NextRequest(endpoint, {
                headers: { authorization, origin: "https://untrusted.example" },
              }),
            )
          ).status,
          403,
        );
        const stream = await GET(
          new NextRequest(endpoint, { headers: { authorization } }),
        );
        assert.equal(stream.status, 405);
        assert.equal(stream.headers.get("allow"), "POST");
        const tooLarge = await POST(
          new NextRequest(endpoint, {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify("x".repeat(64 * 1024)),
          }),
        );
        assert.equal(tooLarge.status, 413);

        await client.connect(transport);
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((tool) => tool.name).sort(), [
          "get_receipt",
          "get_spending_overview",
          "list_receipts",
          "list_transactions",
        ]);
        assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint));
        assert.equal((await call("create_cash_transaction", {})).isError, true);

        const payments = await call("list_transactions", {
          search: "TEST SPLIT SHOP",
          category: "groceries",
          status: "BOOK",
          from: "2026-10-07",
          to: "2026-10-08",
        });
        assert.equal(payments.structuredContent?.count, 1);
        assert.equal(payments.structuredContent?.bookedTotal, -510);
        assert.equal(payments.structuredContent?.categoryTotal, 300);

        const report = await call("get_spending_overview", {
          month: "2026-10",
        });
        const webReport = await overview("2026-10", "EUR");
        assert.equal(report.structuredContent?.spending, webReport.spending);
        assert.equal(report.structuredContent?.toExclusive, "2026-11-01");

        const receipts = await call("list_receipts", {
          search: "CASH-TENDER-1",
        });
        assert.ok(Array.isArray(receipts.structuredContent?.rows));
        assert.equal(receipts.structuredContent.rows.length, 1);
        const [summary] = receipts.structuredContent.rows;
        const receipt = await call("get_receipt", { id: summary.id });
        assert.ok(receipt.structuredContent);
        assert.equal(receipt.structuredContent?.total, 510);
        assert.ok(
          Array.isArray(receipt.structuredContent?.items) &&
            receipt.structuredContent.items.length > 0,
        );
        assert.ok(
          !("storage_path" in summary) &&
            !("text" in receipt.structuredContent),
        );

        const invalid = await call("list_transactions", {
          from: "2026-11-01",
          to: "2026-10-01",
        });
        assert.equal(invalid.isError, true);
      } finally {
        await client.close();
        config.mcpToken = previousToken;
        config.mcpWriteToken = previousWriteToken;
      }
    },
  );
  await check(
    "owner MCP shares UI validation, processes uploads, and preserves edits when cash creation is retried",
    async () => {
      const { NextRequest } = await import("next/server");
      const { POST } = await import("../src/app/api/mcp/route");
      const { handleApi, handleMcpApi } = await import("../src/server/api");
      const base = "http://127.0.0.1:4317";
      const previousWriteToken = config.mcpWriteToken;
      config.mcpWriteToken = randomBytes(32).toString("hex");
      const authorization = `Bearer ${config.mcpWriteToken}`;
      const client = new Client({
        name: "expenses-owner-integration",
        version: "1",
      });
      const transport = new StreamableHTTPClientTransport(
        new URL("/api/mcp", base),
        {
          requestInit: { headers: { authorization } },
          fetch: (url, init) => POST(new NextRequest(new Request(url, init))),
        },
      );
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        CallToolResultSchema.parse(
          await client.callTool({ name, arguments: args }),
        );
      const successful = async (
        name: string,
        args?: Record<string, unknown>,
      ) => {
        const result = await call(name, args);
        assert.ok(!result.isError, JSON.stringify(result.content));
        assert.ok(result.structuredContent);
        return result.structuredContent;
      };
      let ownerSeeded = false;
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const create = tools.find(
          (tool) => tool.name === "create_cash_transaction",
        );
        assert.equal(create?.annotations?.readOnlyHint, false);
        assert.ok(create?.inputSchema.properties?.body);
        assert.equal(
          tools.find((tool) => tool.name === "delete_cash_transaction")
            ?.annotations?.destructiveHint,
          true,
        );
        assert.ok(
          !tools.some((tool) => /^(auth|inbound\/email)/.test(tool.name)),
        );
        assert.equal(
          (await call("get_app_state")).structuredContent?.status,
          403,
        );
        await query(
          "INSERT INTO owner(id,name,password_hash) VALUES(1,'MCP test','unused')",
        );
        ownerSeeded = true;

        const { emptyPlan } = await import("../src/lib/spending-plan");
        const annualBill = {
          id: randomUUID(),
          name: "Synthetic annual bill",
          cadence: "yearly",
          dueMonth: "2028-02",
          dueDay: 31,
          amount: 12000,
          status: "unpaid",
          categoryId: null,
          rejectedPaymentIds: [],
        };
        const planningPeriod = { month: "2028-01", currency: "NZD" };
        const plan = { ...emptyPlan(), bills: [annualBill] };
        const beforeSave = await successful(
          "get_spending_plan",
          planningPeriod,
        );
        await successful("save_spending_plan", {
          body: { ...planningPeriod, plan, revisions: beforeSave.revisions },
        });
        const planRead = await successful("get_spending_plan", planningPeriod);
        assert.deepEqual(planRead.plan, plan);
        const inherited = await successful("get_spending_plan", {
          ...planningPeriod,
          month: "2028-02",
        });
        assert.deepEqual(inherited.plan, {
          ...plan,
          bills: [{ ...annualBill, paymentId: null }],
        });
        const invalidBill = { ...annualBill, dueMonth: null };
        assert.ok(
          (
            await call("save_spending_plan", {
              body: {
                ...planningPeriod,
                revisions: planRead.revisions,
                plan: { ...plan, bills: [invalidBill] },
              },
            })
          ).isError,
        );

        const transportReply = await handleApi(
          new NextRequest(new URL("/api/categories", base), {
            method: "POST",
            headers: { authorization, origin: "https://untrusted.example" },
          }),
          ["categories"],
        );
        assert.equal(transportReply.status, 403);
        const apiCall = async (path: string) => {
          const url = new URL(`/api/${path}`, base);
          const response = await handleMcpApi(
            new NextRequest(url),
            url.pathname.slice(5).split("/"),
            "integration-test",
          );
          assert.equal(response.status, 200);
          return response.json();
        };
        const review = async (month: string) =>
          (
            await apiCall(
              `review/transactions?from=${month}-01&to=${month}-31&currency=EUR`,
            )
          ).ids;
        const byReference = async (ref: string) =>
          (
            await query(
              "SELECT id FROM transactions WHERE source_reference=$1",
              [ref],
            )
          )[0].id as string;
        const receiptFixture = async (
          key: string,
          amount: number,
          status: string,
        ) =>
          (
            await query(
              `INSERT INTO receipts(file_hash,filename,content_type,storage_path,merchant,total,currency,status)
             VALUES($1,$1,'text/plain','synthetic','Synthetic receipt',$2,'EUR',$3) RETURNING id`,
              [key, amount, status],
            )
          )[0].id as string;

        await check(
          "coverage, outstanding filters and Review agree on receipt completeness",
          async () => {
            const prefix = "coverage-api-";
            const names = [
              "partial",
              "multiple",
              "invalid",
              "exempt",
              "pending",
            ];
            await importBankTransactions(
              account.id,
              names.map((name) => ({
                ...bank(prefix + name, "10.00", `Synthetic coverage ${name}`),
                booking_date: "2032-01-15",
                status: name === "pending" ? "PDNG" : "BOOK",
              })),
            );
            const [partial, multiple, invalid, exempt, pending] =
              await Promise.all(
                names.map((name) => byReference(prefix + name)),
              );
            await query(
              "UPDATE transactions SET receipt_not_required=true WHERE id=$1",
              [exempt],
            );
            await query(
              "UPDATE allocations SET category_id='groceries' WHERE transaction_id=ANY($1::uuid[])",
              [[partial, multiple, invalid, exempt, pending]],
            );
            for (const [id, label, amount, status] of [
              [partial, "partial", 300, "matched"],
              [multiple, "multiple-first", 300, "matched"],
              [multiple, "multiple-second", 700, "matched"],
              [invalid, "invalid-first", 800, "matched"],
              [invalid, "invalid-second", 200, "review"],
              [exempt, "exempt", 300, "matched"],
              [pending, "pending", 300, "matched"],
            ] as const) {
              const receipt = await receiptFixture(
                prefix + label,
                amount,
                status,
              );
              await query(
                "INSERT INTO receipt_payments(receipt_id,transaction_id,amount) VALUES($1,$2,$3)",
                [receipt, id, amount],
              );
            }
            const summary = await successful("get_overview", {
              month: "2032-01",
              currency: "EUR",
            });
            assert.equal(summary.receipt_required_count, 3);
            assert.equal(summary.receipt_count, 1);
            assert.equal(summary.receipt_partial_count, 1);
            assert.equal(summary.receipt_invalid_count, 1);
            assert.equal(summary.receipt_excluded_count, 1);
            assert.equal(summary.receipt_pending_count, 1);
            for (const [id, state] of [
              [partial, "partial"],
              [multiple, "complete"],
              [invalid, "invalid"],
              [exempt, "exempt"],
              [pending, "pending"],
            ]) {
              assert.equal(
                (await successful("get_transaction", { id }))
                  .receipt_completeness,
                state,
              );
            }
            const outstanding = () =>
              apiCall(
                "transactions?month=2032-01&currency=EUR&receipt=missing",
              );
            assert.deepEqual(
              new Set(
                (await outstanding()).rows.map((row: { id: string }) => row.id),
              ),
              new Set([partial, invalid]),
            );
            assert.deepEqual(
              new Set(await review("2032-01")),
              new Set([partial, invalid]),
            );
            await successful("set_review_settings", {
              body: { receiptReviewRequired: false },
            });
            try {
              assert.deepEqual(await review("2032-01"), []);
              assert.equal((await outstanding()).count, 2);
            } finally {
              await successful("set_review_settings", {
                body: { receiptReviewRequired: true },
              });
            }
          },
        );

        await check(
          "income review requires confirmation and only groups reliable sender matches",
          async () => {
            const reviewCount = async () =>
              (await apiCall("state")).review.transactions;
            const baseline = await reviewCount();
            const [hidden] = await query(
              "INSERT INTO accounts(identification_hash,name,currency) VALUES('income-review-hidden','Synthetic second account','EUR') RETURNING id",
            );
            const [group] = await query(
              "INSERT INTO merchants(name) VALUES('Synthetic alias group') RETURNING id",
            );
            await query(
              "INSERT INTO merchant_aliases(alias_key,alias,merchant_id) SELECT merchant_key(alias),alias,$1 FROM unnest(ARRAY['Synthetic Sender','Synthetic Sender Alias','Synthetic Namesake']) alias",
              [group.id],
            );
            const senderIban = "EE001234567890123456";
            const credit = (
              ref: string,
              merchant: string,
              iban?: string,
              date = "2032-03-15",
            ) => ({
              ...bank(`income-review-${ref}`, "80.00", merchant, "EUR", "CRDT"),
              booking_date: date,
              ...(iban ? { debtor_account: { iban } } : {}),
            });
            const first = credit("first", "Synthetic Sender", senderIban);
            const second = credit(
              "second",
              "Synthetic Sender Alias",
              senderIban.toLowerCase(),
              "2032-03-16",
            );
            const namesake = credit(
              "namesake",
              "Synthetic Namesake",
              "EE004444444444444444",
            );
            const generic = {
              ...credit("generic", ""),
              debtor: undefined,
              creditor: undefined,
            };
            await importBankTransactions(account.id, [
              first,
              second,
              namesake,
              generic,
              { ...generic, entry_reference: "income-review-generic-peer" },
            ]);
            await importBankTransactions(account.id, [first, second]);
            await importBankTransactions(hidden.id, [
              credit("hidden", "Synthetic Sender", senderIban),
            ]);
            const ids = await Promise.all(
              [
                "first",
                "second",
                "namesake",
                "generic",
                "generic-peer",
                "hidden",
              ].map((ref) => byReference(`income-review-${ref}`)),
            );
            const [
              firstId,
              secondId,
              namesakeId,
              genericId,
              genericPeerId,
              hiddenId,
            ] = ids;
            assert.deepEqual(new Set(await review("2032-03")), new Set(ids));
            assert.equal(await reviewCount(), baseline + 6);
            await successful("confirm_income", { id: hiddenId });
            assert.deepEqual(
              new Set(await review("2032-03")),
              new Set([namesakeId, genericId, genericPeerId]),
            );
            await query("UPDATE accounts SET ignored=true WHERE id=$1", [
              hidden.id,
            ]);
            assert.deepEqual(
              new Set(await review("2032-03")),
              new Set(ids.slice(0, -1)),
            );
            assert.equal(await reviewCount(), baseline + 5);
            await successful("update_transaction", {
              id: namesakeId,
              body: { kind: "income" },
            });
            assert.ok((await review("2032-03")).includes(namesakeId));
            assert.equal(
              (await call("confirm_income", { id: hiddenId })).isError,
              true,
            );
            assert.equal(
              (await successful("get_transaction", { id: firstId }))
                .income_review_group_size,
              2,
            );
            await successful("confirm_income", { id: genericId });
            await successful("confirm_income", { id: firstId });
            assert.deepEqual(
              new Set(await review("2032-03")),
              new Set([namesakeId, genericPeerId]),
            );
            assert.equal(await reviewCount(), baseline + 2);
            await importBankTransactions(account.id, [
              credit("later", "Synthetic Sender Alias", senderIban),
            ]);
            assert.deepEqual(
              new Set(await review("2032-03")),
              new Set([namesakeId, genericPeerId]),
            );
            await successful("update_transaction", {
              id: firstId,
              body: { kind: "transfer" },
            });
            assert.deepEqual(
              new Set(await review("2032-03")),
              new Set([
                secondId,
                namesakeId,
                genericPeerId,
                await byReference("income-review-later"),
              ]),
            );
          },
        );

        await check(
          "note-only MCP updates preserve automatic provenance and manual splits",
          async () => {
            const original = {
              ...bank(
                "note-only-auto",
                "10.00",
                "Rimi Synthetic note merchant",
              ),
              booking_date: "2032-04-15",
            };
            await importBankTransactions(account.id, [original]);
            const id = await byReference("note-only-auto");
            const before = await successful("get_transaction", { id });
            assert.ok(Array.isArray(before.allocations));
            assert.equal(before.allocations[0].category_id, "groceries");
            assert.equal(before.allocations[0].source, "merchant");
            await successful("set_transaction_note", {
              id,
              body: { note: "Keep on reimport" },
            });
            const noted = await successful("get_transaction", { id });
            assert.equal(noted.kind, before.kind);
            assert.equal(noted.manual, false);
            assert.deepEqual(noted.allocations, before.allocations);
            const { historicalMerchantCategory } =
              await import("../src/server/merchant-history");
            assert.equal(
              await historicalMerchantCategory(
                {
                  id: randomUUID(),
                  merchant: "Rimi Synthetic note merchant",
                  kind: "expense",
                  currency: "EUR",
                },
                pool,
              ),
              undefined,
            );
            const receipt = await receiptFixture(
              "note-only-receipt",
              1000,
              "ready",
            );
            await query(
              "INSERT INTO receipt_items(receipt_id,position,description,amount,category_id) VALUES($1,1,'Synthetic item',1000,'groceries')",
              [receipt],
            );
            await successful("link_receipt", {
              id: receipt,
              body: { transactionId: id, amount: "10.00" },
            });
            await importBankTransactions(account.id, [original]);
            const linked = await successful("get_transaction", { id });
            assert.equal(linked.note, "Keep on reimport");
            assert.equal(linked.manual, false);
            assert.ok(Array.isArray(linked.allocations));
            assert.equal(linked.allocations[0].source, "receipt");
            await successful("update_transaction", {
              id,
              body: {
                kind: "expense",
                allocations: [
                  { category_id: "groceries", amount: "6.00" },
                  { category_id: "household", amount: "4.00" },
                ],
              },
            });
            const split = await successful("get_transaction", { id });
            assert.equal(split.note, "Keep on reimport");
            assert.equal(split.manual, true);
            await successful("set_transaction_note", {
              id,
              body: { note: "" },
            });
            await importBankTransactions(account.id, [original]);
            const manual = await successful("get_transaction", { id });
            assert.equal(manual.note, "");
            assert.equal(manual.kind, "expense");
            assert.equal(manual.manual, true);
            assert.deepEqual(manual.allocations, split.allocations);

            const pending = {
              ...original,
              entry_reference: "note-only-pending",
              booking_date: "2032-04-20",
              status: "PDNG",
            };
            await importBankTransactions(account.id, [pending]);
            await successful("set_transaction_note", {
              id: await byReference("note-only-pending"),
              body: { note: "Keep on settlement" },
            });
            await importBankTransactions(account.id, [
              {
                ...pending,
                entry_reference: "note-only-settled",
                booking_date: "2032-04-21",
                status: "BOOK",
              },
            ]);
            const settled = await successful("get_transaction", {
              id: await byReference("note-only-settled"),
            });
            assert.equal(settled.note, "Keep on settlement");
            assert.equal(settled.manual, false);
          },
        );

        const period = { month: "2031-02", currency: "JPY" };
        const planning = await successful("get_spending_plan", period);
        assert.ok(planning.plan && typeof planning.plan === "object");
        const planDraft = {
          ...period,
          plan: { ...planning.plan, income: 10000 },
          revisions: planning.revisions,
        };
        await successful("save_spending_plan", { body: planDraft });
        const stalePlan = await call("save_spending_plan", {
          body: { ...planDraft, plan: { ...planDraft.plan, income: 12000 } },
        });
        assert.equal(stalePlan.isError, true);
        assert.equal(stalePlan.structuredContent?.status, 409);
        const latestPlan = await successful("get_spending_plan", period);
        assert.deepEqual(latestPlan.plan, planDraft.plan);
        await query("DELETE FROM settings WHERE key=$1", [
          "spending-plan:JPY:2031-02",
        ]);

        const body = {
          merchant: "MCP test cash shop",
          date: "2026-10-10",
          amount: "5.10",
          currency: "EUR",
          category: "groceries",
          idempotencyKey: randomUUID(),
        };
        const added = await successful("create_cash_transaction", { body });
        const id = added.id;
        assert.equal(typeof id, "string");
        const invalid = await call("update_transaction", {
          id,
          body: {
            kind: "expense",
            allocations: [{ category_id: "household", amount: "5.00" }],
          },
        });
        assert.equal(invalid.isError, true);
        await successful("update_transaction", {
          id,
          body: {
            kind: "expense",
            note: "MCP correction",
            allocations: [{ category_id: "household", amount: "5.10" }],
          },
        });
        assert.equal(
          (await successful("create_cash_transaction", { body })).id,
          id,
        );
        const entry = await successful("get_transaction", { id });
        assert.equal(entry.amount, -510);
        assert.equal(entry.note, "MCP correction");
        assert.ok(Array.isArray(entry.allocations));
        assert.equal(entry.allocations[0].category_id, "household");
        assert.equal(
          (await successful("get_transaction_journal", { id })).status,
          undefined,
        );

        const file = Buffer.from(
          receiptText("Rimi", "MCP-UPLOAD-TEST", "10.10.2026"),
        );
        const upload = await successful("upload_receipts", {
          retailer: "rimi",
          files: [
            { filename: "mcp-test.txt", base64: file.toString("base64") },
          ],
        });
        assert.ok(Array.isArray(upload.results));
        const receiptId = upload.results[0].id;
        assert.equal(typeof receiptId, "string");
        const downloaded = await call("download_receipt", { id: receiptId });
        const [attachment] = downloaded.content;
        assert.ok(
          attachment.type === "resource" && "blob" in attachment.resource,
        );
        assert.equal(attachment.resource.blob, file.toString("base64"));
        await successful("delete_receipt", { id: receiptId });
        await successful("delete_cash_transaction", { id });
        assert.equal(
          (await call("get_transaction", { id })).structuredContent?.status,
          404,
        );
        const exported = await call("export_csv", {
          type: "expenses",
          search: "MCP test cash shop",
        });
        assert.equal(exported.structuredContent?.mimeType, "text/csv");
        assert.ok(exported.content[0].type === "resource");
        const exportSchema = tools.find((tool) => tool.name === "export_csv")
          ?.inputSchema.properties;
        assert.ok(exportSchema?.retailer);
        assert.equal(exportSchema?.page, undefined);
        assert.equal(exportSchema?.limit, undefined);

        const csv = async (args: Record<string, unknown>) => {
          const result = await call("export_csv", args);
          assert.equal(
            result.isError,
            undefined,
            JSON.stringify(result.content),
          );
          const [content] = result.content;
          assert.equal(content.type, "resource");
          assert.ok(content.type === "resource" && "text" in content.resource);
          return content.resource.text.split("\r\n").slice(1);
        };
        const itemsArgs = {
          from: "2026-05-01",
          to: "2026-05-31",
          currency: "NOK",
          category: "groceries",
          search: "Boundary Tea",
        };
        const receipts = await query(
          `INSERT INTO receipts(file_hash,filename,content_type,storage_path,merchant,purchased_at,currency,total,status)
          SELECT 'export-test-'||d,d||'.txt','text/plain','synthetic','Market',d::date,'NOK',total,status
          FROM (VALUES ('2026-04-30',100,'ready'),('2026-05-01',300,'ready'),
            ('2026-05-31',900,'ready'),('2026-06-01',100,'ready')) x(d,total,status)
          RETURNING id,purchased_at`,
        );
        for (const receipt of receipts) {
          await query(
            `INSERT INTO receipt_items(receipt_id,position,description,quantity,unit,amount,category_id)
            VALUES($1,1,'Boundary Tea','1','pcs',100,'groceries'),($1,2,'Boundary Tea box','1','pcs',200,'household')`,
            [receipt.id],
          );
        }
        const { productAnalytics } =
          await import("../src/server/product-analytics");
        const product = await productAnalytics(
          new URLSearchParams({ ...itemsArgs, product: "Boundary Tea" }),
        );
        assert.equal(product.totalItems, 2);
        assert.equal(product.totalSpend, 200);
        assert.deepEqual(
          product.detail?.history.map((row) => [
            row.purchased_at,
            row.priceStatus,
          ]),
          [
            ["2026-05-01", "observed"],
            ["2026-05-31", "unvalidated"],
          ],
        );
        assert.equal(product.detail?.summary.priceObservations, 1);
        const itemRows = await csv({ type: "items", ...itemsArgs });
        assert.deepEqual(
          itemRows.map((row) => row.split(",")[0]),
          ['"2026-05-01"', '"2026-05-31"'],
        );
        assert.deepEqual(
          itemRows.map((row) => row.split(",")[3]),
          ['"Boundary Tea"', '"Boundary Tea"'],
        );
        for (const args of [
          { type: "items", review: true },
          { type: "items", page: 1 },
          { type: "allocations", status: "PDNG" },
        ])
          assert.equal((await call("export_csv", args)).isError, true);

        const { receiptReviewRequired, saveReceiptReviewRequired } =
          await import("../src/server/transaction-review");
        const previousReview = await receiptReviewRequired();
        const [exportAccount] = await query(
          `INSERT INTO accounts(identification_hash,name,currency) VALUES('export-fixture','Export fixture','NOK') RETURNING id`,
        );
        try {
          const records = await query(
            `INSERT INTO transactions(account_id,source_key,amount,kind,status,booked_at,merchant,currency)
            VALUES($1,'export-split',-1000,'expense','BOOK','2026-05-01','Export split','NOK'),
                  ($1,'export-uncategorized',-600,'expense','BOOK','2026-05-31','Needs category','NOK'),
                  ($1,'export-outside',-200,'expense','BOOK','2026-06-01','Outside range','NOK')
            RETURNING id,source_key`,
            [exportAccount.id],
          );
          const split = records.find(
            (row) => row.source_key === "export-split",
          );
          await query(
            `INSERT INTO allocations VALUES($1,'groceries',700,'manual'),($1,'gifts',300,'manual')`,
            [split?.id],
          );
          await saveReceiptReviewRequired(false);
          const range = {
            account: exportAccount.id,
            currency: "NOK",
            from: "2026-05-01",
            to: "2026-05-31",
          };
          const expected = await successful("list_transactions", {
            ...range,
            review: true,
          });
          const reviewRows = await csv({ ...range, review: true });
          assert.equal(expected.count, 1);
          assert.deepEqual(
            reviewRows.map((row) => row.split(",")[1]),
            ['"Needs category"'],
          );
          const category = await successful("list_transactions", {
            ...range,
            kind: "spending",
            category: "groceries",
          });
          const allocationRows = await csv({
            type: "allocations",
            ...range,
            kind: "spending",
            category: "groceries",
          });
          assert.equal(category.categoryTotal, 700);
          assert.equal(allocationRows.length, 1);
          assert.match(allocationRows[0], /"7.00","Groceries"/);
          const remainder = await csv({
            type: "allocations",
            ...range,
            category: "uncategorized",
          });
          assert.equal(remainder.length, 1);
          assert.match(remainder[0], /"6.00","Uncategorized"/);
        } finally {
          await saveReceiptReviewRequired(previousReview);
          await query(
            "DELETE FROM receipts WHERE file_hash LIKE 'export-test-%'",
          );
          await query("DELETE FROM transactions WHERE account_id=$1", [
            exportAccount.id,
          ]);
          await query("DELETE FROM accounts WHERE id=$1", [exportAccount.id]);
        }
      } finally {
        if (ownerSeeded) await query("DELETE FROM owner WHERE id=1");
        await query(
          "DELETE FROM settings WHERE key IN ('spending-plan:NZD:2028-01','annual-goals:NZD:2028')",
        );
        await client.close();
        config.mcpWriteToken = previousWriteToken;
      }
    },
  );
  await check(
    "sign-in limits cap forged client addresses, reset on success, and upgrade old password hashes",
    async () => {
      const { NextRequest } = await import("next/server");
      const { withLoginLimit, login } = await import("../src/server/auth");
      const { scryptSync } = await import("node:crypto");
      const request = (address: string) =>
        new NextRequest("http://127.0.0.1:4317/api/auth/login", {
          headers: { "X-Forwarded-For": address },
        });
      const attempt = (address: string, password: string) =>
        withLoginLimit(request(address), () => login(password));
      const salt = "00112233445566778899aabbccddeeff";
      await query(
        "INSERT INTO owner(id,name,password_hash) VALUES(1,'Hash test',$1)",
        [`${salt}:${scryptSync("legacy password", salt, 64).toString("hex")}`],
      );
      const trust = config.trustProxy;
      config.trustProxy = true;
      try {
        await query("DELETE FROM auth_attempts");
        for (let i = 0; i < 10; i++)
          await assert.rejects(attempt("192.0.2.1", "wrong"), /Incorrect/);
        // Rejected requests from a limited client do not fill the shared total.
        for (let i = 0; i < 60; i++)
          await assert.rejects(attempt("192.0.2.1", "wrong"), /Too many/);
        // Forged addresses still run into the shared ceiling of failed guesses.
        for (let i = 0; i < 40; i++)
          await assert.rejects(
            attempt(`198.51.100.${i}`, "wrong"),
            /Incorrect/,
          );
        await assert.rejects(
          attempt("198.51.100.250", "legacy password"),
          /Too many/,
        );
        await query("DELETE FROM auth_attempts WHERE key=$1", [
          digest("login:failed"),
        ]);
        await assert.rejects(attempt("203.0.113.5", "wrong"), /Incorrect/);
        await attempt("203.0.113.5", "legacy password");
        assert.equal(
          (
            await query("SELECT 1 FROM auth_attempts WHERE key=$1", [
              digest("login:203.0.113.5"),
            ])
          ).length,
          0,
        );
        const [owner] = await query("SELECT password_hash FROM owner");
        assert.match(owner.password_hash, /^scrypt\$131072\$8\$1\$/);
        await login("legacy password");
      } finally {
        config.trustProxy = trust;
        await query("DELETE FROM auth_attempts");
        await query("DELETE FROM owner WHERE id=1");
      }
    },
  );
  await check(
    "an explicit receipt choice survives a sync where the bank stops listing the pending payment",
    async () => {
      const { setReceiptRequirements } =
        await import("../src/server/receipt-requirements");
      const [connection] = await query(
        "INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until) VALUES('Swedbank','EE',$1,now()+interval '30 days') RETURNING id",
        [encrypt({ id: "receipt-choice-sync" })],
      );
      const [wallet] = await query(
        "INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency,last_sync_at) VALUES($1,'ride-wallet','ride-wallet','Ride wallet','EUR','2026-10-12') RETURNING id",
        [connection.id],
      );
      await transaction((db) =>
        importBankTransactions(
          wallet.id,
          [
            {
              ...bank("ride-history", "6.00", "TEST RIDES"),
              booking_date: "2026-09-25",
            },
          ],
          db,
        ),
      );
      const [history] = await query(
        "SELECT id FROM transactions WHERE source_key='ref:ride-history'",
      );
      await transaction((db) => setReceiptRequirements([history.id], true, db));
      const pending = pendingBank("TEST RIDES", "4.50", "2026-10-13");
      await transaction((db) =>
        importBankTransactions(wallet.id, [pending], db),
      );
      const [row] = await query(
        "SELECT id FROM transactions WHERE account_id=$1 AND fingerprint=$2",
        [wallet.id, bankFingerprint(pending)],
      );
      await transaction((db) => setReceiptRequirements([row.id], false, db));
      const original = globalThis.fetch;
      try {
        globalThis.fetch = async (input) =>
          Response.json(
            new URL(String(input)).pathname.endsWith("/balances")
              ? { balances: [] }
              : {
                  transactions: [
                    {
                      ...bank("ride-booked", "4.50", "TEST RIDES"),
                      booking_date: "2026-10-14",
                    },
                  ],
                },
          );
        await syncBank(connection.id);
      } finally {
        globalThis.fetch = original;
      }
      const [booked] = await query(
        "SELECT receipt_not_required FROM transactions WHERE source_key='ref:ride-booked'",
      );
      assert.equal(booked.receipt_not_required, false);
      assert.equal(
        (
          await query("SELECT status FROM transactions WHERE id=$1", [row.id])
        )[0].status,
        "SUPERSEDED",
      );
    },
  );
  await check(
    "overlapping bank revisions preserve bookings, receipt links, manual splits and journals",
    async () => {
      const [wallet] = await query(
        "INSERT INTO accounts(identification_hash,name,currency) VALUES('revision-fixture','Revision fixture','CHF') RETURNING id",
      );
      const booked = {
        ...bank("overlap-a", "10.00", "Revision shop", "CHF"),
        booking_date: "2028-08-03",
      };
      const hold = {
        ...booked,
        status: "HOLD",
        transaction_amount: { amount: "12.00", currency: "CHF" },
      };
      const second = (row: BankTransaction) => ({
        ...row,
        entry_reference: "overlap-b",
      });
      const third = (row: BankTransaction) => ({
        ...row,
        entry_reference: "overlap-c",
      });
      const load = async (id: string) => {
        const [row] = await query(
          "SELECT * FROM transactions WHERE account_id=$1 AND source_key=$2",
          [wallet.id, `ref:${id}`],
        );
        return row;
      };
      await importBankTransactions(wallet.id, [
        hold,
        booked,
        second(booked),
        second(hold),
        third(hold),
      ]);
      assert.equal((await load("overlap-c")).status, "PDNG");
      await importBankTransactions(wallet.id, [
        third(booked),
        hold,
        second(hold),
      ]);
      for (const id of ["overlap-a", "overlap-b", "overlap-c"]) {
        const transaction = await load(id);
        assert.equal(transaction.status, "BOOK");
        assert.equal(transaction.amount, -1000);
      }

      // Older versions could leave an audited booking downgraded to pending.
      await query("UPDATE transactions SET status='PDNG' WHERE id=$1", [
        (await load("overlap-c")).id,
      ]);
      await importBankTransactions(wallet.id, [third(booked)]);
      assert.equal((await load("overlap-c")).status, "BOOK");

      const entry = await load("overlap-a");
      const receipts = await query(
        `INSERT INTO receipts(file_hash,filename,content_type,storage_path,currency,total,status)
         VALUES('revision-one','revision.txt','text/plain','revision-one','CHF',200,'ready'),
         ('revision-two','revision.txt','text/plain','revision-two','CHF',300,'ready') RETURNING id`,
      );
      await transaction(async (db) => {
        await linkReceipt(receipts[0].id, entry.id, 200, false, db);
        await linkReceipt(receipts[1].id, entry.id, 300, false, db);
        await db.query(
          "UPDATE transactions SET manual=true,note='Owner split' WHERE id=$1",
          [entry.id],
        );
        await db.query("DELETE FROM allocations WHERE transaction_id=$1", [
          entry.id,
        ]);
        await db.query(
          "INSERT INTO allocations VALUES($1,'groceries',700,'manual'),($1,'household',300,'manual')",
          [entry.id],
        );
      });
      const corrected = {
        ...booked,
        transaction_amount: { amount: "8.00", currency: "CHF" },
      };
      await importBankTransactions(wallet.id, [corrected]);
      for (const bad of [
        { ...booked, transaction_amount: { amount: "4.00", currency: "CHF" } },
        { ...booked, transaction_amount: { amount: "8.00", currency: "USD" } },
        { ...corrected, credit_debit_indicator: "CRDT" as const },
      ]) {
        for (const records of [
          [bad, booked, hold],
          [hold, booked, bad],
        ]) {
          await importBankTransactions(wallet.id, records);
          const retained = await load("overlap-a");
          assert.equal(retained.amount, -800);
          assert.equal(retained.currency, "CHF");
          assert.equal(retained.note, "Owner split");
          assert.ok(retained.bank_revision_conflict);
        }
      }
      await importBankTransactions(wallet.id, [
        { ...booked, transaction_id: "changed-on-overlap" },
      ]);
      assert.equal((await load("overlap-a")).amount, -800);
      assert.ok((await load("overlap-a")).bank_revision_conflict);
      const { transactionReviewQueue } =
        await import("../src/server/transaction-review");
      const review = await transactionReviewQueue(
        new URLSearchParams({
          from: "2028-08-01",
          to: "2028-08-31",
          currency: "CHF",
        }),
      );
      assert.ok(review.ids.includes(entry.id));
      assert.deepEqual(
        (
          await query(
            "SELECT amount FROM receipt_payments WHERE transaction_id=$1 ORDER BY amount",
            [entry.id],
          )
        ).map((row) => row.amount),
        [200, 300],
      );
      assert.deepEqual(
        (
          await query(
            "SELECT amount FROM allocations WHERE transaction_id=$1 ORDER BY category_id",
            [entry.id],
          )
        ).map((row) => row.amount),
        [560, 240],
      );
      const report = await overview("2028-08", "CHF");
      assert.equal(report.spending, 2800);
      const journals = await query(
        `SELECT j.transaction_id, sum(p.amount)::bigint AS balance, sum(p.debit)::bigint AS debits
         FROM journal_entries j JOIN transactions t ON t.id=j.transaction_id
         JOIN journal_postings p ON p.entry_id=j.id WHERE t.account_id=$1 GROUP BY j.transaction_id`,
        [wallet.id],
      );
      assert.equal(journals.length, 3);
      assert.ok(journals.every((row) => row.balance === 0));
      assert.equal(
        journals.reduce((sum, row) => sum + row.debits, 0),
        report.spending,
      );

      const resolved = {
        ...corrected,
        transaction_amount: { amount: "6.00", currency: "CHF" },
      };
      await importBankTransactions(wallet.id, [resolved, hold]);
      assert.equal((await load("overlap-a")).amount, -600);
      assert.equal((await load("overlap-a")).bank_revision_conflict, null);
    },
  );
  await check(
    "zero, partial and complete bank renewal disclose wallet coverage and preserve sync history",
    async () => {
      const originalFetch = globalThis.fetch;
      const { financialOverview, saveSpendingPlan } =
        await import("../src/server/spending-plan");
      const { emptyPlan } = await import("../src/lib/spending-plan");
      const [connection] = await query(
        `INSERT INTO bank_connections(bank_name,country,session_cipher,valid_until,last_sync_at)
         VALUES('Renewal fixture','DK','old',now()+interval '30 days','2026-03-16') RETURNING id,last_sync_at`,
      );
      const wallets = await query(
        `INSERT INTO accounts(connection_id,identification_hash,provider_uid,name,currency,ignored,last_sync_at)
         VALUES($1,'renewal-a:DKK','old-a','Wallet A','DKK',false,'2026-03-15'),
         ($1,'renewal-b:DKK','old-b','Wallet B','DKK',false,'2026-03-15'),
         ($1,'renewal-c:DKK','old-c','Wallet C','DKK',true,'2026-03-15') RETURNING id,last_sync_at`,
        [connection.id],
      );
      const today = new Intl.DateTimeFormat("sv-SE", {
        timeZone: config.timeZone,
      }).format(new Date());
      const month = today.slice(0, 7);
      const booked = {
        balance_type: "CLBD",
        balance_amount: { amount: "100.00", currency: "DKK" },
      };
      const available = {
        balance_type: "ITAV",
        balance_amount: { amount: "80.00", currency: "DKK" },
      };
      let returned: string[] = [];
      let balanceMode: "booked" | "available" | "failure" = "booked";
      const paths: string[] = [];
      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, "api.enablebanking.com");
        paths.push(url.pathname);
        if (url.pathname === "/sessions")
          return Response.json({
            session_id: "renewal-fixture-session",
            accounts: returned.map((wallet) => ({
              uid: `fresh-${wallet}`,
              identification_hash: `renewal-${wallet}`,
              currency: "DKK",
              name: `Wallet ${wallet.toUpperCase()}`,
            })),
          });
        if (url.pathname.endsWith("/transactions")) {
          if (!url.pathname.includes("fresh-a"))
            return Response.json({ transactions: [] });
          const booking = {
            ...bank("renewal-booked", "1.00", "Booked shop", "DKK"),
            booking_date: today,
          };
          const duplicateHold = {
            ...booking,
            status: "HOLD",
            transaction_amount: { amount: "2.00", currency: "DKK" },
          };
          const secondPage = url.searchParams.has("continuation_key");
          const holdsFirst = balanceMode === "booked";
          return secondPage
            ? Response.json({
                transactions: [holdsFirst ? booking : duplicateHold],
              })
            : Response.json({
                transactions: [
                  {
                    ...bank("renewal-hold", "20.00", "Pending shop", "DKK"),
                    status: "HOLD",
                    booking_date: today,
                  },
                  holdsFirst ? duplicateHold : booking,
                ],
                continuation_key: "overlap-fixture",
              });
        }
        assert.ok(url.pathname.endsWith("/balances"));
        if (url.pathname.includes("fresh-b"))
          return Response.json({
            balances: [
              {
                balance_type: "CLBD",
                balance_amount: { amount: "50.00", currency: "DKK" },
              },
            ],
          });
        if (balanceMode === "failure")
          return Response.json({ error: "TEMPORARY" }, { status: 502 });
        return Response.json({
          balances:
            balanceMode === "booked" ? [available, booked] : [available],
        });
      };
      const renew = async (accounts: string[]) => {
        returned = accounts;
        const state = randomUUID();
        await query(
          `INSERT INTO bank_states(state_hash,session_hash,bank,valid_until,expires_at)
           VALUES($1,'renewal-owner',$2,now()+interval '30 days',now()+interval '20 minutes')`,
          [
            digest(state),
            JSON.stringify({ name: "Renewal fixture", country: "DK" }),
          ],
        );
        assert.equal(
          await completeBankAuthorization(
            state,
            "fixture-code",
            "renewal-owner",
          ),
          connection.id,
        );
      };
      const connectionState = async () =>
        (
          await query(
            "SELECT last_sync_at,last_error FROM bank_connections WHERE id=$1",
            [connection.id],
          )
        )[0];
      const accountState = async (id: string) =>
        (
          await query(
            "SELECT provider_uid,last_sync_at,balance_refreshed_at,balance_error FROM accounts WHERE id=$1",
            [id],
          )
        )[0];
      try {
        await renew([]);
        await syncBank(connection.id);
        assert.match(
          (await connectionState()).last_error,
          /No linked accounts/,
        );
        assert.deepEqual(
          (await connectionState()).last_sync_at,
          connection.last_sync_at,
        );
        assert.deepEqual(paths, ["/sessions"]);

        await renew(["a"]);
        await syncBank(connection.id);
        assert.match(
          (await connectionState()).last_error,
          /1 previously linked wallet is missing/,
        );
        assert.deepEqual(
          (await connectionState()).last_sync_at,
          connection.last_sync_at,
        );
        assert.equal((await accountState(wallets[1].id)).provider_uid, null);
        assert.deepEqual(
          (await accountState(wallets[1].id)).last_sync_at,
          wallets[1].last_sync_at,
        );
        const partial = await financialOverview(month, "DKK");
        assert.equal(partial.bankCash?.inactive, 1);
        assert.equal(partial.outlook.cashBeforePayday, 8000);
        const successfulBalance = await accountState(wallets[0].id);
        assert.ok(successfulBalance.balance_refreshed_at);

        balanceMode = "failure";
        await query(
          "DELETE FROM transactions WHERE account_id=$1 AND source_key='ref:renewal-booked'",
          [wallets[0].id],
        );
        await syncBank(connection.id);
        const failed = await accountState(wallets[0].id);
        assert.ok(failed.last_sync_at > successfulBalance.last_sync_at);
        assert.deepEqual(
          failed.balance_refreshed_at,
          successfulBalance.balance_refreshed_at,
        );
        assert.match(failed.balance_error, /temporarily unavailable/);
        assert.equal((await overview(month, "DKK")).spending, 100);
        const missing = await financialOverview(month, "DKK");
        assert.equal(missing.bankCash?.missing, 1);
        assert.equal(missing.outlook.cashBeforePayday, null);

        balanceMode = "available";
        await renew(["a", "b", "c"]);
        await syncBank(connection.id);
        assert.equal((await connectionState()).last_error, null);
        assert.ok(
          (await connectionState()).last_sync_at > connection.last_sync_at,
        );
        assert.ok(
          (await accountState(wallets[1].id)).last_sync_at >
            wallets[1].last_sync_at,
        );
        assert.ok(paths.every((path) => !path.includes("fresh-c")));
        const complete = await financialOverview(month, "DKK");
        assert.equal(complete.bankCash?.available, 1);
        assert.equal(complete.outlook.cashBeforePayday, 13000);
        await renew(["a", "c"]);
        await syncBank(connection.id);
        const removed = await financialOverview(month, "DKK");
        assert.equal(removed.bankCash?.inactive, 1);
        assert.equal(removed.outlook.cashBeforePayday, 8000);
        await query(
          "UPDATE bank_connections SET status='disconnected' WHERE id=$1",
          [connection.id],
        );
        const disconnected = await financialOverview(month, "DKK");
        assert.equal(disconnected.bankCash?.inactive, 2);
        assert.equal(disconnected.outlook.cashBeforePayday, null);
        await saveSpendingPlan(
          month,
          "DKK",
          {
            ...emptyPlan(),
            cashBalance: 12000,
          },
          disconnected.revisions,
        );
        const manual = await financialOverview(month, "DKK");
        assert.equal(manual.cashBalanceSource, "manual");
        assert.equal(manual.outlook.cashBeforePayday, 10000);
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
  );
  console.log(`${checks} integration checks passed in isolated databases.`);
} finally {
  await (await getQueue()).stop({ graceful: true });
  await pool.end();
  await database.dispose();
  await restored.dispose();
  await rm(temporary, { recursive: true, force: true });
}
