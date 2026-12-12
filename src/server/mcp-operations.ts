import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NextRequest } from "next/server";
import { z } from "zod";
import { handleMcpApi, MAX_RECEIPT_UPLOAD_SIZE } from "./api";
import {
  apiInputs,
  currencyInput,
  dateInput,
  identifier,
  moneyInput,
} from "./api-inputs";
import { MAX_AMAZON_PACK_SIZE } from "./amazon";
import { spendingPlanSchema } from "./spending-plan";

const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;
export const MAX_OWNER_MCP_BODY =
  base64Size(MAX_RECEIPT_UPLOAD_SIZE) + 128 * 1024;

const id = z.uuid();
const currency = currencyInput.optional();
const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .optional();
const months = z.number().int().min(1).max(24).optional();
const page = z.number().int().min(1).optional();
const search = z.string().max(200).optional();
const dateRange = { from: dateInput.optional(), to: dateInput.optional() };
const period = { currency, month, months };
const planPeriod = { currency, month };
const reportFilters = { currency, ...dateRange, search, page };
const retailer = z.enum([
  "unknown",
  "rimi",
  "partnerkaart",
  "coop",
  "maxima",
  "lidl",
  "wolt",
  "amazon",
]);
const transactionKind = z.enum([
  "expense",
  "income",
  "refund",
  "transfer",
  "cash_movement",
  "investment",
  "pension",
]);

const transactionExportQuery = {
  currency,
  ...dateRange,
  search,
  month,
  account: id.optional().describe("Account ID from get_app_state."),
  category: identifier.optional(),
  kind: z
    .union([transactionKind, z.literal("spending")])
    .optional()
    .describe("Spending matches expenses and refunds."),
  merchantGroup: z
    .string()
    .optional()
    .describe("Exact displayed merchant group, including aliases."),
  status: z
    .enum(["BOOK", "PDNG"])
    .optional()
    .describe("BOOK for booked, PDNG for pending."),
  minimum: moneyInput
    .optional()
    .describe("Minimum absolute amount in major units."),
  maximum: moneyInput
    .optional()
    .describe("Maximum absolute amount in major units."),
  receipt: z
    .enum(["missing", "not_required", "linked"])
    .optional()
    .describe(
      "Missing includes booked payments with absent, partial, or invalid required receipts.",
    ),
  review: z.boolean().optional(),
};

export const transactionQuery = {
  ...transactionExportQuery,
  page,
  limit: z.number().int().min(1).max(100).optional(),
};

type Operation = {
  name: string;
  method: "GET" | "POST" | "DELETE";
  route: string;
  description: string;
  query?: z.ZodRawShape;
  body?: z.ZodObject;
  readOnly?: boolean;
  destructive?: boolean;
  external?: boolean;
};

function read(
  name: string,
  route: string,
  description: string,
  query?: z.ZodRawShape,
): Operation {
  return { name, method: "GET", route, description, query, readOnly: true };
}

function write(
  name: string,
  route: string,
  description: string,
  body?: z.ZodObject,
  options?: Pick<Operation, "readOnly" | "destructive" | "external">,
): Operation {
  return { name, method: "POST", route, description, body, ...options };
}

function remove(
  name: string,
  route: string,
  description: string,
  body?: z.ZodObject,
  external = false,
): Operation {
  return {
    name,
    method: "DELETE",
    route,
    description,
    body,
    destructive: true,
    external,
  };
}

const operations = [
  read(
    "get_app_state",
    "state",
    "List bank and cash accounts, category IDs, currencies, and review counts.",
  ),
  read(
    "get_overview",
    "overview",
    "Get the full Overview report, including cash, pending activity, and recent transactions.",
    period,
  ),
  read(
    "get_spending_analysis",
    "spending-analysis",
    "Get spending trends, year-over-year comparisons, and budget history. Supply from and to together as YYYY-MM, or provide month and months.",
    { ...period, from: month, to: month },
  ),
  read(
    "get_financial_overview",
    "financial-overview",
    "Get the spending forecast, budgets, bills, cash position, and contribution goals.",
    planPeriod,
  ),
  read(
    "get_spending_plan",
    "spending-plan",
    "Get the editable spending plan and both revisions for a month and currency.",
    planPeriod,
  ),
  write(
    "save_spending_plan",
    "spending-plan",
    "Save the full plan for a month and currency using both revisions from get_spending_plan. If the save returns status 409, keep your draft, fetch the current plan, and reconcile before retrying. Plan amounts use integer minor units. Set dueMonth (YYYY-MM) for quarterly and yearly bills. Use get_financial_overview to find bill payment IDs to confirm or reject.",
    apiInputs.spendingPlan.extend({ plan: spendingPlanSchema }),
  ),
  read(
    "get_recurring_charges",
    "recurring",
    "List detected bills, subscriptions, and dismissed recurring charges.",
    planPeriod,
  ),
  write(
    "set_recurring_dismissed",
    "recurring/dismiss",
    "Dismiss or restore a recurring charge using its key from get_recurring_charges.",
    apiInputs.recurringDismiss,
  ),
  read(
    "get_alerts",
    "alerts",
    "Get current alerts and alert delivery settings.",
  ),

  read(
    "get_transaction",
    "transactions/:id",
    "Inspect a transaction, its category splits, and linked receipts.",
  ),
  read(
    "preview_similar_transactions",
    "transactions/:id/similar",
    "Preview payments that would match a similar-transaction classification or receipt policy.",
    {
      pattern: search,
      purpose: z.enum(["receipt", "classification"]).optional(),
      includeManual: z.boolean().optional(),
      receiptNotRequired: z.boolean().optional(),
    },
  ),
  write(
    "create_cash_transaction",
    "transactions",
    "Record a cash expense, income, or refund. Supply a UUID idempotencyKey and reuse it for retries of the same payment.",
    apiInputs.transactionCreate,
  ),
  write(
    "update_transaction",
    "transactions/:id",
    "Replace a transaction's classification or category split, or apply a classification to similar transactions. Omit note to preserve it. For a note-only edit use set_transaction_note.",
    apiInputs.transactionUpdate,
  ),
  write(
    "set_transaction_note",
    "transactions/:id/note",
    "Save or clear a personal note while preserving the payment type and category allocations.",
    apiInputs.transactionNote,
  ),
  write(
    "confirm_income",
    "transactions/:id/confirm-income",
    "Confirm a booked bank payment as income, including other income payments from the same bank-supplied sender when identifiable.",
  ),
  remove(
    "delete_cash_transaction",
    "transactions/:id",
    "Delete a manually recorded cash transaction.",
  ),
  write(
    "set_forecast_exclusion",
    "transactions/:id/forecast-exclusion",
    "Mark a payment as a one-off or restore it to the spending forecast.",
    apiInputs.forecastExclusion,
  ),
  write(
    "set_receipt_requirement",
    "transactions/:id/receipt-requirement",
    "Update the receipt requirement for one payment and optionally similar payments.",
    apiInputs.transactionReceiptRequirement,
  ),
  write(
    "bulk_set_receipt_requirement",
    "transactions/receipt-requirement",
    "Update the receipt requirement for selected payment IDs.",
    apiInputs.transactionsReceiptRequirement,
  ),
  read(
    "get_review_queue",
    "review",
    "Get receipts, payments, and inbound emails that need review.",
  ),
  read(
    "list_transactions_for_review",
    "review/transactions",
    "Get all payments needing review during the inclusive date range.",
    { from: dateInput, to: dateInput, currency },
  ),

  read(
    "get_receipt_for_review",
    "receipts/:id",
    "Inspect a receipt, including item IDs, parser issues, linked payments, and payment candidates.",
    { transaction: id.optional() },
  ),
  read(
    "download_receipt",
    "receipts/:id/file",
    "Return the original receipt as an embedded file.",
  ),
  read(
    "get_product_analytics",
    "product-analytics",
    "Get receipt product prices, purchase history, and spending changes by product.",
    {
      ...period,
      ...dateRange,
      retailer: retailer.optional(),
      category: identifier.optional(),
      search,
      product: search,
      sort: z.enum(["spend", "count", "change"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
  ),
  write(
    "update_receipt",
    "receipts/:id",
    "Correct a receipt and its line items. The item amounts must add up to the total.",
    apiInputs.receiptUpdate,
  ),
  write(
    "categorize_receipt_item",
    "receipts/:id/item-category",
    "Change one receipt item's category using its ID from get_receipt_for_review.",
    apiInputs.receiptItemCategory,
  ),
  write(
    "retry_receipt",
    "receipts/:id/retry",
    "Queue a receipt for reprocessing.",
  ),
  write(
    "link_receipt",
    "receipts/:id/link",
    "Match all or part of a receipt to a transaction. The amount uses major currency units.",
    apiInputs.receiptLink,
  ),
  write(
    "unlink_receipt",
    "receipts/:id/unlink",
    "Remove the receipt's link to a transaction.",
    apiInputs.receiptUnlink,
  ),
  write(
    "record_receipt_cash_payment",
    "receipts/:id/cash",
    "Record the unpaid portion of the receipt as cash.",
  ),
  remove(
    "delete_receipt",
    "receipts/:id",
    "Delete a receipt and its original file.",
  ),
  read(
    "list_inbound_emails",
    "emails",
    "List recent forwarded receipt emails and their processing status.",
  ),
  read(
    "get_inbound_email",
    "emails/:id",
    "Read the forwarded email and see its attachments.",
  ),
  read(
    "download_inbound_email",
    "emails/:id/file",
    "Return the original inbound email as an embedded .eml file.",
  ),
  write(
    "retry_inbound_email",
    "emails/:id/retry",
    "Queue a forwarded email for reprocessing.",
  ),
  read(
    "list_import_runs",
    "imports",
    "List recent imports and their processing status.",
  ),

  read(
    "list_journals",
    "accounting/journals",
    "List bookkeeping journals across a date range.",
    {
      ...reportFilters,
      origin: z.enum(["all", "manual", "transaction", "opening"]).optional(),
    },
  ),
  read(
    "get_journal",
    "accounting/journals/:id",
    "Get a journal, its version, and its postings.",
  ),
  write(
    "create_manual_journal",
    "accounting/journals",
    "Create a balanced manual journal. Supply a UUID idempotencyKey and reuse it for retries.",
    apiInputs.journalCreate,
  ),
  write(
    "update_manual_journal",
    "accounting/journals/:id",
    "Update a manual journal using its current version from get_journal.",
    apiInputs.journalUpdate,
  ),
  remove(
    "delete_manual_journal",
    "accounting/journals/:id",
    "Delete a manual journal using its current version.",
    apiInputs.journalDelete,
  ),
  write(
    "create_accounting_account",
    "accounting/accounts",
    "Add an account to the chart of accounts.",
    apiInputs.accountingAccount,
  ),
  write(
    "set_opening_balance",
    "accounting/opening-balance",
    "Set an accounting account's opening balance and date.",
    apiInputs.openingBalance,
  ),
  read(
    "get_general_ledger",
    "accounting/general-ledger",
    "Get the general ledger for an accounting account.",
    { account: id, ...dateRange, page },
  ),
  read(
    "get_financial_statements",
    "accounting/statements",
    "Get the income statement and balance sheet.",
    { currency, from: dateInput, to: dateInput },
  ),
  read(
    "get_trial_balance",
    "accounting/trial-balance",
    "Get the trial balance for one currency, optionally through a date.",
    { currency, through: dateInput.optional() },
  ),
  read(
    "get_transaction_journal",
    "accounting/transactions/:id",
    "Get the journal posted for a transaction.",
  ),
  read(
    "export_csv",
    "export",
    "Download all matching rows as CSV, without pagination. Expenses use transaction filters. Allocations use booked transactions and export only the requested category share of a split. Items accept only currency, month, inclusive from/to by purchase date, category, retailer and search across item descriptions or receipt merchants.",
    {
      ...transactionExportQuery,
      retailer: retailer.optional().describe("Item exports only."),
      type: z.enum(["expenses", "allocations", "items"]).optional(),
    },
  ),

  read("list_merchants", "merchants", "List merchant aliases and groups."),
  write(
    "save_merchant_group",
    "merchants",
    "Create a merchant group or update an existing group by ID.",
    apiInputs.merchantSave,
  ),
  remove(
    "delete_merchant_group",
    "merchants/:id",
    "Delete a merchant grouping and its aliases.",
  ),
  read("list_rules", "rules", "List classification rules."),
  read(
    "list_similar_rules",
    "rules/similar",
    "List remembered categories for similar transactions.",
  ),
  write(
    "create_rule",
    "rules",
    "Create a merchant, description, or product rule. Set applyExisting to apply it to historical records.",
    apiInputs.ruleCreate,
    { destructive: true },
  ),
  write(
    "preview_rule",
    "rules/preview",
    "Preview historical matches for a classification rule.",
    apiInputs.rulePreview,
    { readOnly: true },
  ),
  write(
    "update_rule",
    "rules/:id",
    "Update a rule's enabled state and priority, then reapply the automatic rules.",
    apiInputs.ruleUpdate,
    { destructive: true },
  ),
  remove(
    "delete_rule",
    "rules/:id",
    "Delete a classification rule and reapply the remaining rules.",
  ),
  remove(
    "delete_similar_rule",
    "rules/similar",
    "Forget a remembered category and reclassify matching transactions.",
    apiInputs.similarRuleDelete,
  ),
  write(
    "apply_rules",
    "rules/apply",
    "Reapply automatic rules to historical records.",
    undefined,
    { destructive: true },
  ),
  write(
    "save_category",
    "categories",
    "Create or edit an expense category. Use the existing ID to edit.",
    apiInputs.categorySave,
  ),

  read("list_banks", "banks", "List supported banks in a country.", {
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
  }),
  read(
    "list_bank_connections",
    "connections",
    "List bank connections and their import and consent status.",
  ),
  write(
    "connect_bank",
    "connections/start",
    "Start or renew bank consent. Open the returned address in a browser signed in to Expenses and complete consent with the bank.",
    apiInputs.bankStart,
    { external: true },
  ),
  write(
    "sync_bank",
    "connections/:id/sync",
    "Queue a bank synchronization.",
    undefined,
    { external: true },
  ),
  remove(
    "disconnect_bank",
    "connections/:id",
    "Revoke a bank connection and retain the transactions already imported.",
    undefined,
    true,
  ),
  write(
    "rename_account",
    "accounts/:id",
    "Set or clear an account nickname.",
    apiInputs.accountNickname,
  ),
  write(
    "set_account_ignored",
    "accounts/:id/ignore",
    "Hide an account from reports and imports or include it again.",
    apiInputs.accountIgnore,
  ),

  read(
    "get_settings",
    "settings",
    "Get import window, review requirements, integrations, and worker status.",
  ),
  write(
    "set_review_settings",
    "settings/review",
    "Set whether payments still needing receipts appear in Review.",
    apiInputs.receiptReview,
  ),
  write(
    "set_import_window",
    "settings/import-window",
    "Change the earliest import date. Moving it forward permanently removes older imported data.",
    apiInputs.importWindow,
    { destructive: true },
  ),
  write(
    "save_alert_settings",
    "settings/alerts",
    "Configure webhook delivery and the alert categories to send.",
    apiInputs.alertSave,
    { external: true },
  ),
  write(
    "send_test_alert",
    "settings/alerts/test",
    "Send a test alert to the configured webhook.",
    undefined,
    { external: true },
  ),
  read(
    "get_backup_settings",
    "settings/backup",
    "Get the encrypted backup schedule and latest backup status.",
  ),
  write(
    "save_backup_settings",
    "settings/backup",
    "Set the encrypted backup schedule and retention count.",
    apiInputs.backupSave,
  ),
  write(
    "run_backup",
    "settings/backup/run",
    "Create an encrypted backup using the configured settings.",
  ),
  write(
    "save_lidl_connection",
    "settings/lidl",
    "Configure Lidl Plus credentials and import state.",
    apiInputs.lidlSave,
    { external: true },
  ),
  write(
    "sync_lidl",
    "settings/lidl/sync",
    "Queue a Lidl Plus receipt import.",
    undefined,
    { external: true },
  ),
  remove(
    "remove_lidl_connection",
    "settings/lidl",
    "Remove stored Lidl Plus credentials and disable imports.",
  ),
  write(
    "get_inbound_email_token",
    "settings/inbound-token",
    "Reveal the secret used to authenticate the email receiver. Use only when setting up the forwarding integration.",
    undefined,
    { readOnly: true },
  ),
  write(
    "check_banking_configuration",
    "settings/banking-check",
    "Check the configured Enable Banking application.",
    undefined,
    { readOnly: true, external: true },
  ),
  write(
    "change_owner_password",
    "settings/password",
    "Change the Expenses password using the current password and revoke web sessions.",
    apiInputs.passwordChange,
    { destructive: true },
  ),
];

function toolError(status: number, message: string): CallToolResult {
  return {
    isError: true,
    structuredContent: { status, error: message },
    content: [{ type: "text", text: message }],
  };
}

async function toolResult(
  response: Response,
  route: string,
): Promise<CallToolResult> {
  const mimeType =
    response.headers.get("content-type")?.split(";")[0] ||
    "application/octet-stream";
  if (mimeType === "application/json") {
    const result = await response.json();
    if (!response.ok) return toolError(response.status, result.error);
    return {
      structuredContent: Array.isArray(result) ? { rows: result } : result,
      content: [{ type: "text", text: JSON.stringify(result) }],
    };
  }
  const disposition = response.headers.get("content-disposition") || "";
  const encodedName = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
  const name = encodedName
    ? decodeURIComponent(encodedName)
    : /filename="([^"]+)"/.exec(disposition)?.[1] || "expenses-download";
  const uri = `expenses://download/${route}`;
  return {
    structuredContent: { name, mimeType, uri },
    content: [
      {
        type: "resource",
        resource: {
          uri,
          mimeType,
          ...(mimeType === "text/csv"
            ? { text: await response.text() }
            : {
                blob: Buffer.from(await response.arrayBuffer()).toString(
                  "base64",
                ),
              }),
        },
      },
    ],
  };
}

export function registerOwnerMcpTools(
  server: McpServer,
  request: NextRequest,
  sessionHash: string,
) {
  function run(
    method: Operation["method"],
    route: string,
    query: Record<string, unknown>,
    body?: unknown,
  ) {
    const url = new URL(`/api/${route}`, request.url);
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(key, String(value));
    const headers = new Headers();
    for (const key of [
      "user-agent",
      "accept",
      "accept-language",
      "accept-encoding",
      "referer",
      "x-forwarded-for",
    ]) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
    const form = body instanceof FormData;
    if (body !== undefined && !form)
      headers.set("Content-Type", "application/json");
    return handleMcpApi(
      new NextRequest(url, {
        method,
        headers,
        body: body === undefined || form ? body : JSON.stringify(body),
      }),
      route.split("/"),
      sessionHash,
    ).then((response) => toolResult(response, route));
  }

  for (const operation of operations) {
    const hasId = operation.route.includes(":id");
    server.registerTool(
      operation.name,
      {
        description: operation.description,
        inputSchema: z.strictObject({
          ...operation.query,
          ...(hasId ? { id: id.describe("Record ID.") } : {}),
          ...(operation.body ? { body: operation.body } : {}),
        }),
        annotations: {
          readOnlyHint: operation.readOnly ?? false,
          destructiveHint: operation.destructive ?? false,
          openWorldHint: operation.external ?? false,
        },
      },
      ({ id, body, ...query }) => {
        const route = hasId
          ? operation.route.replace(":id", String(id))
          : operation.route;
        return run(operation.method, route, query, body);
      },
    );
  }

  server.registerTool(
    "upload_receipts",
    {
      description:
        "Import original receipts, forwarded .eml files, or Amazon invoice packs ending in .amazon.json. Send 1–20 files as base64 with their original filenames.",
      inputSchema: z.strictObject({
        retailer: retailer.optional(),
        files: z
          .array(
            z.strictObject({
              filename: z
                .string()
                .min(1)
                .max(255)
                .regex(/^[^/\\\u0000-\u001f]+$/),
              base64: z.base64().min(4).max(base64Size(MAX_AMAZON_PACK_SIZE)),
            }),
          )
          .min(1)
          .max(20),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ files, retailer }) => {
      const size = files.reduce(
        (sum, { base64 }) =>
          sum +
          (base64.length / 4) * 3 -
          (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0),
        0,
      );
      if (size > MAX_RECEIPT_UPLOAD_SIZE)
        return toolError(413, "Upload at most 100 MB per batch.");
      const form = new FormData();
      if (retailer) form.set("retailer", retailer);
      for (const file of files)
        form.append(
          "files",
          new Blob([new Uint8Array(Buffer.from(file.base64, "base64"))]),
          file.filename,
        );
      return run("POST", "receipts/upload", {}, form);
    },
  );
}
