import { z } from "zod";
import { ACCOUNT_TYPES } from "../lib/accounting";
import { currencyScale, validDate } from "../lib/money";

export const identifier = z.string().regex(/^[\w-]{1,100}$/);
export const moneyInput = z.union([z.string().max(40), z.number()]);
export const currencyInput = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .refine((value) => {
    try {
      currencyScale(value);
      return true;
    } catch {
      return false;
    }
  }, "Enter a currency code such as EUR.");
export const dateInput = z.string().refine((value) => {
  try {
    validDate(value);
    return true;
  } catch {
    return false;
  }
}, "Enter a valid date.");
const receiptItemInput = z.object({
  description: z.string().trim().min(1).max(300),
  amount: moneyInput,
  category_id: identifier,
  quantity: z.string().max(40).nullable().optional(),
  unit: z.string().max(30).nullable().optional(),
});
const manualJournalInput = z.object({
  currency: currencyInput,
  date: dateInput,
  description: z.string().trim().min(1).max(300),
  reference: z.string().trim().max(100).default(""),
  notes: z.string().trim().max(4000).default(""),
  postings: z
    .array(
      z
        .object({
          accountId: z.uuid(),
          debit: moneyInput.default("0"),
          credit: moneyInput.default("0"),
          memo: z.string().trim().max(500).default(""),
        })
        .strict(),
    )
    .min(2)
    .max(100),
});

export const apiInputs = {
  spendingPlan: z
    .object({
      month: z.string(),
      currency: currencyInput,
      plan: z.unknown(),
      revisions: z.strictObject({
        monthly: z
          .hash("sha256")
          .describe("Monthly revision from the plan read."),
        annual: z
          .hash("sha256")
          .describe("Annual revision from the plan read."),
      }),
    })
    .strict(),
  recurringDismiss: z
    .object({
      key: z.string().trim().min(1).max(200),
      dismissed: z.boolean(),
    })
    .strict(),
  accountingAccount: z
    .object({
      code: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9._-]{1,40}$/),
      name: z.string().trim().min(1).max(200),
      type: z.enum(ACCOUNT_TYPES),
      currency: currencyInput,
    })
    .strict(),
  journalCreate: manualJournalInput
    .extend({ idempotencyKey: z.uuid() })
    .strict(),
  journalUpdate: manualJournalInput
    .extend({ version: z.number().int().positive() })
    .strict(),
  journalDelete: z.object({ version: z.number().int().positive() }).strict(),
  openingBalance: z
    .object({ accountId: z.uuid(), amount: moneyInput, date: dateInput })
    .strict(),
  accountIgnore: z.object({ ignored: z.boolean() }),
  accountNickname: z.object({
    nickname: z.string().trim().max(100).nullable(),
  }),
  transactionCreate: z.object({
    merchant: z.string().trim().min(1).max(200),
    description: z.string().max(1000).default(""),
    date: dateInput,
    amount: moneyInput,
    currency: currencyInput,
    category: identifier,
    kind: z.enum(["expense", "income", "refund"]).default("expense"),
    idempotencyKey: z.uuid(),
  }),
  transactionsReceiptRequirement: z
    .object({
      ids: z.array(z.uuid()).min(1).max(500),
      receiptNotRequired: z.boolean(),
    })
    .strict(),
  forecastExclusion: z.object({ forecastExcluded: z.boolean() }).strict(),
  transactionReceiptRequirement: z
    .object({
      receiptNotRequired: z.boolean(),
      similarPattern: z.string().trim().max(200).optional(),
    })
    .strict(),
  transactionNote: z.object({ note: z.string().max(2000) }).strict(),
  transactionUpdate: z.object({
    kind: z.enum([
      "expense",
      "income",
      "refund",
      "transfer",
      "cash_movement",
      "investment",
      "pension",
    ]),
    note: z.string().max(2000).optional(),
    automatic: z.boolean().default(false),
    similarPattern: z.string().trim().max(200).optional(),
    similarIncludeManual: z.boolean().default(false),
    forecastExcluded: z.boolean().optional(),
    allocations: z
      .array(z.object({ category_id: identifier, amount: moneyInput }))
      .max(100)
      .default([]),
  }),
  receiptItemCategory: z
    .object({ itemId: z.uuid(), categoryId: identifier })
    .strict(),
  receiptUpdate: z.object({
    merchant: z.string().trim().min(1).max(200),
    retailer: z.enum([
      "unknown",
      "rimi",
      "partnerkaart",
      "coop",
      "maxima",
      "lidl",
      "wolt",
      "amazon",
    ]),
    purchased_at: dateInput,
    receipt_number: z.string().max(100).nullable().optional(),
    currency: currencyInput,
    total: moneyInput,
    items: z.array(receiptItemInput).min(1).max(500),
    remember: z.boolean().default(false),
  }),
  receiptLink: z.object({ transactionId: z.uuid(), amount: moneyInput }),
  receiptUnlink: z.object({ transactionId: z.uuid() }),
  bankStart: z.object({
    bank: z.string().max(200),
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
  merchantSave: z.object({
    id: z.uuid().optional(),
    name: z.string().trim().min(1).max(200),
    aliases: z.array(z.string().trim().min(1).max(200)).max(500),
  }),
  ruleCreate: z.object({
    field: z.enum(["merchant", "description", "product"]),
    pattern: z.string().trim().min(1).max(200),
    category_id: identifier,
    priority: z.number().int().min(0).max(10000).default(100),
    applyExisting: z.boolean().default(false),
  }),
  rulePreview: z.object({
    field: z.enum(["merchant", "description", "product"]),
    pattern: z.string().trim().min(1).max(200),
  }),
  similarRuleDelete: z
    .object({
      merchant: z.string().min(1).max(500),
      pattern: z.string().max(500),
      kind: z.enum(["expense", "refund"]),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .strict(),
  ruleUpdate: z.object({
    enabled: z.boolean(),
    priority: z.number().int().min(0).max(10000),
  }),
  categorySave: z.object({
    id: identifier.optional(),
    name: z.string().trim().min(1).max(80),
    color: z.string().regex(/^#[a-f\d]{6}$/i),
  }),
  receiptReview: z.object({ receiptReviewRequired: z.boolean() }).strict(),
  importWindow: z.object({ startDate: dateInput }).strict(),
  alertSave: z
    .object({
      enabled: z.boolean(),
      format: z.enum(["generic", "ntfy"]),
      webhookUrl: z.string().max(2048).optional(),
      token: z.string().max(1000).optional(),
      clearToken: z.boolean().optional(),
      clearWebhook: z.boolean().optional(),
      categories: z
        .object({
          consent: z.boolean(),
          sync: z.boolean(),
          worker: z.boolean(),
          backup: z.boolean().optional(),
          budget: z.boolean(),
        })
        .strict(),
      budgetThresholdPercent: z.number().int().min(50).max(100),
    })
    .strict(),
  backupSave: z
    .object({
      frequency: z.enum(["off", "daily", "weekly"]),
      retentionCount: z.number().int().min(1).max(90),
    })
    .strict(),
  lidlSave: z.object({
    user: z
      .email()
      .max(254)
      .transform((value) => value.toLowerCase()),
    password: z.string().max(1000).optional(),
    enabled: z.boolean(),
  }),
  passwordChange: z.object({
    currentPassword: z.string(),
    password: z.string().min(12).max(256),
  }),
};
