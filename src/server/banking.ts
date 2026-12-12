import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { config } from "./config";
import { pool, query, transaction, type DB } from "./db";
import { decrypt, digest, encrypt, secretToken } from "./crypto";
import { AppError, publicError } from "./errors";
import type { Bank, BankTransaction } from "../lib/types";
import { dateInTimeZone } from "../lib/dates";
import { parseMoney, prorate, validDate } from "../lib/money";
import {
  allocationAmount,
  transactionKind,
  normalize,
} from "../lib/classification";
import {
  applyAllocations,
  autoMatchReceipt,
  linkReceipt,
  lockReceiptAllocations,
  refreshReceiptAllocations,
  type AllocationBatch,
} from "./ledger";
import {
  explicitReceiptRequirement,
  inheritReceiptRequirement,
  MerchantHistory,
} from "./merchant-history";
import { enqueue } from "./queue";
import { importStartDate, lockImportWindow } from "./import-window";

export async function bankingRequest<T = Record<string, unknown>>(
  endpoint: string,
  body?: unknown,
  headers: Record<string, string> = {},
  method?: "DELETE",
): Promise<T> {
  if (!config.bankingId || !config.bankingKeyPath)
    throw new AppError(
      "Configure the Enable Banking application ID and signing key.",
      503,
    );
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "RS256", kid: config.bankingId })}.${encode({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 300 })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const token = `${unsigned}.${signer.sign(await readFile(config.bankingKeyPath)).toString("base64url")}`;
  const response = await fetch(`https://api.enablebanking.com${endpoint}`, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
    cache: "no-store",
  });
  const data = await response.json();
  if (!response.ok) {
    const code = data.error || data.code;
    if (response.status === 429)
      throw new AppError(
        "The bank has reached its request limit. The background job will retry later.",
        429,
      );
    if (
      /SESSION|CONSENT/.test(String(code)) ||
      (response.status === 401 && /SESSION/.test(String(code)))
    )
      throw new AppError(
        "Bank consent has expired or was revoked. Reconnect this bank.",
        410,
      );
    if (response.status === 401 || response.status === 403)
      throw new AppError(
        "Enable Banking did not authorize this request. Check application access and linked accounts.",
        502,
      );
    throw new AppError(
      `The bank connection is temporarily unavailable${typeof code === "string" && /^[A-Z_]+$/.test(code) ? ` (${code})` : ""}. Please retry.`,
      502,
    );
  }
  return data as T;
}
export async function availableBanks(country = "EE"): Promise<Bank[]> {
  if (!/^[A-Z]{2}$/.test(country))
    throw new AppError("Choose a valid country.");
  const cacheKey = `banks:${country}`;
  const [cached] = await query(
    "SELECT value FROM settings WHERE key=$1 AND updated_at>now()-interval '1 hour'",
    [cacheKey],
  );
  if (cached) return cached.value;
  const { aspsps } = await bankingRequest<{ aspsps: Bank[] }>(
    `/aspsps?country=${country}`,
  );
  const banks = aspsps.filter((bank) => bank.psu_types?.includes("personal"));
  await query(
    "INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()",
    [cacheKey, JSON.stringify(banks)],
  );
  return banks;
}
export async function startBankAuthorization(
  bankName: string,
  country: string,
  ownerSession: string,
  source: "web" | "mcp" = "web",
) {
  const bank = (await availableBanks(country)).find(
    (bank) => bank.name === bankName,
  );
  if (!bank)
    throw new AppError(
      "This bank is not available for personal accounts in the selected country.",
    );
  const state = `${source === "mcp" ? "mcp_" : ""}${secretToken()}`;
  const validUntil = new Date(
    Date.now() +
      Math.min(bank.maximum_consent_validity, 180 * 24 * 3600) * 1000,
  ).toISOString();
  await query(
    "INSERT INTO bank_states(state_hash,session_hash,bank,valid_until,expires_at) VALUES($1,$2,$3,$4,now()+interval '20 minutes')",
    [digest(state), ownerSession, JSON.stringify(bank), validUntil],
  );
  const response = await bankingRequest<{ url: string }>("/auth", {
    access: { valid_until: validUntil },
    aspsp: { name: bank.name, country: bank.country },
    state,
    redirect_url: config.bankingRedirect,
    psu_type: "personal",
  });
  const target = new URL(response.url);
  if (target.protocol !== "https:")
    throw new AppError(
      "The bank returned an invalid authorization address.",
      502,
    );
  return { url: response.url };
}
type SessionResponse = {
  session_id: string;
  access: { valid_until: string };
  accounts: Array<{
    uid: string;
    identification_hash: string;
    currency?: string;
    name?: string;
    account_id?: { iban?: string };
    details?: string;
  }>;
};
const noLinkedAccounts =
  "No linked accounts were returned. Link each intended account in Enable Banking, then reconnect.";

function renewalWarning(
  accounts: { provider_uid: string | null; ignored: boolean }[],
) {
  if (!accounts.some((account) => account.provider_uid))
    return noLinkedAccounts;
  const missing = accounts.filter(
    (account) => !account.provider_uid && !account.ignored,
  ).length;
  if (missing)
    return `${missing} previously linked ${missing === 1 ? "wallet is" : "wallets are"} missing from this consent. Reconnect and link each intended account.`;
  return null;
}

export async function completeBankAuthorization(
  state: string,
  code: string,
  ownerSession: string,
  error?: string,
) {
  const pending = await transaction(async (db) => {
    const [value] = await query(
      "UPDATE bank_states SET used_at=now() WHERE state_hash=$1 AND session_hash=$2 AND used_at IS NULL AND expires_at>now() RETURNING *",
      [digest(state), ownerSession],
      db,
    );
    if (!value)
      throw new AppError(
        "This bank authorization has expired or was already used. Start a new connection.",
      );
    return value;
  });
  if (error)
    throw new AppError(
      "Bank authorization was cancelled or declined. You can connect again.",
    );
  if (!code)
    throw new AppError("The bank did not return an authorization code.");
  const response = await bankingRequest<SessionResponse>("/sessions", { code });
  const id = await transaction(async (db) => {
    const [existing] = await query(
      "SELECT id FROM bank_connections WHERE bank_name=$1 AND country=$2",
      [pending.bank.name, pending.bank.country],
      db,
    );
    if (existing)
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `bank:${existing.id}`,
      ]);
    const [connection] = await query(
      `INSERT INTO bank_connections(bank_name,country,bank_metadata,session_cipher,valid_until)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(bank_name,country) DO UPDATE SET bank_metadata=excluded.bank_metadata,
      session_cipher=excluded.session_cipher,valid_until=excluded.valid_until,status='active',last_error=NULL RETURNING id`,
      [
        pending.bank.name,
        pending.bank.country,
        JSON.stringify(pending.bank),
        encrypt({ id: response.session_id }),
        response.access?.valid_until || pending.valid_until,
      ],
      db,
    );
    await db.query(
      `UPDATE accounts SET provider_uid=NULL, balance_error='Refresh balances after reconnecting.'
       WHERE connection_id=$1`,
      [connection.id],
    );
    for (const account of response.accounts) {
      if (!account.uid || !account.identification_hash) continue;
      // A shared IBAN can represent different currency wallets.
      const identity = `${account.identification_hash}:${account.currency || "MULTI"}`;
      await db.query(
        `INSERT INTO accounts(connection_id,identification_hash,provider_uid,iban,name,currency)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(identification_hash) DO UPDATE SET connection_id=excluded.connection_id,
        provider_uid=excluded.provider_uid,iban=excluded.iban,name=excluded.name,currency=excluded.currency`,
        [
          connection.id,
          identity,
          account.uid,
          account.account_id?.iban || null,
          account.name || account.details || pending.bank.name,
          account.currency || null,
        ],
      );
    }
    const wallets = await query<{
      provider_uid: string | null;
      ignored: boolean;
    }>(
      "SELECT provider_uid,ignored FROM accounts WHERE connection_id=$1",
      [connection.id],
      db,
    );
    await db.query("UPDATE bank_connections SET last_error=$1 WHERE id=$2", [
      renewalWarning(wallets),
      connection.id,
    ]);
    return connection.id as string;
  });
  await enqueue("bank-sync", { connectionId: id }, id);
  return id;
}
// Enable Banking also reports held, cancelled, rejected, and scheduled
// entries. Holds are pending card authorizations; the others never moved money.
// Other statuses, such as OTHR, are stored as reported and never counted.
export function bankStatus(raw: BankTransaction): string | null {
  const status = raw.status || "BOOK";
  if (status === "PDNG" || status === "HOLD") return "PDNG";
  if (["CNCL", "RJCT", "SCHD"].includes(status)) return null;
  return status;
}
// The stable identity of each record, numbering identical reference-less
// records in the order the bank returned them.
export function bankSourceKeys(records: BankTransaction[]): string[] {
  const occurrences = new Map<string, number>();
  return records.map((raw) => {
    if (raw.entry_reference) return `ref:${raw.entry_reference}`;
    const fingerprint = bankFingerprint(raw);
    const ordinal = (occurrences.get(fingerprint) || 0) + 1;
    occurrences.set(fingerprint, ordinal);
    return `fp:${fingerprint}:${ordinal}`;
  });
}
export function bankFingerprint(raw: BankTransaction): string {
  return digest(
    JSON.stringify([
      [
        raw.transaction_amount.currency.toUpperCase(),
        parseMoney(
          raw.transaction_amount.amount,
          raw.transaction_amount.currency.toUpperCase(),
        ),
      ],
      raw.credit_debit_indicator,
      raw.booking_date || raw.transaction_date || raw.value_date,
      raw.creditor?.name || raw.debtor?.name || "",
      raw.remittance_information || [],
      raw.reference_number || "",
      raw.end_to_end_id || "",
      raw.status || "BOOK",
    ]),
  );
}
function bankRevisionKey(raw: BankTransaction) {
  // The provider may change transaction_id between requests for the same entry.
  const { transaction_id: _id, ...entry } = raw;
  return JSON.stringify(entry, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

async function lockBankAccount(db: DB, accountId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `bank-account:${accountId}`,
  ]);
}

export async function importBankTransactions(
  accountId: string,
  records: BankTransaction[],
  db: DB = pool,
): Promise<number> {
  if (db === pool)
    return transaction((tx) => importBankTransactions(accountId, records, tx));
  const startDate = await lockImportWindow(db);
  await lockReceiptAllocations(db);
  await lockBankAccount(db, accountId);
  const ownIbans = new Set(
    (
      await query(
        "SELECT DISTINCT iban FROM accounts WHERE iban IS NOT NULL",
        [],
        db,
      )
    ).map((a) => a.iban.replace(/\s/g, "").toUpperCase()),
  );
  records = records.filter((raw) => bankStatus(raw));
  const keys = bankSourceKeys(records);
  const candidates = new Map<string, BankTransaction[]>();
  for (const [index, raw] of records.entries()) {
    const key = keys[index];
    const group = candidates.get(key);
    if (group) group.push(raw);
    else candidates.set(key, [raw]);
  }
  const statusPriority = (status: string) =>
    status === "BOOK" ? 2 : status === "PDNG" ? 1 : 0;
  const bookedIds = new Set<string>();
  const batch: AllocationBatch = { history: new MerchantHistory() };
  let count = 0;
  const previousRows = await query(
    `SELECT t.*,EXISTS(SELECT 1 FROM corrections c WHERE c.entity_id=t.id::text AND ${explicitReceiptRequirement}) AS explicit_receipt_requirement
     FROM transactions t WHERE account_id=$1 AND source_key=ANY($2::text[]) ORDER BY id FOR UPDATE OF t`,
    [accountId, [...candidates.keys()]],
    db,
  );
  const previousByKey = new Map(
    previousRows.map((row) => [row.source_key, row]),
  );
  const auditRows: { id: string; raw: BankTransaction; hash: string }[] = [];
  for (const [key, group] of candidates) {
    const previous = previousByKey.get(key);
    const previousKey = previous ? bankRevisionKey(previous.raw) : null;
    const revisions = group.map((raw) => {
      const payload = JSON.stringify(raw);
      const revisionKey = bankRevisionKey(raw);
      return {
        raw,
        payload,
        revisionKey,
        hash: digest(payload),
        current: revisionKey === previousKey,
        status: bankStatus(raw)!,
      };
    });
    const audited =
      previous && key.startsWith("ref:")
        ? await query<{ raw: BankTransaction }>(
            `SELECT DISTINCT raw - 'transaction_id' AS raw FROM transaction_revisions
             WHERE transaction_id=$1 AND raw - 'transaction_id'=ANY($2::jsonb[])`,
            [previous.id, revisions.map(({ revisionKey }) => revisionKey)],
            db,
          )
        : [];
    const seen = new Set(audited.map(({ raw }) => bankRevisionKey(raw)));
    // A booking takes precedence over a hold, even when the hold arrives
    // later. Among new revisions without provider ordering, use a stable
    // payload key. The audit history prevents older variants being replayed.
    const applicable = revisions
      .filter(
        ({ status, revisionKey, current }) =>
          (!previous ||
            (!previous.settled_by &&
              statusPriority(status) >= statusPriority(previous.status))) &&
          (!seen.has(revisionKey) ||
            statusPriority(status) > statusPriority(previous?.status) ||
            digest(revisionKey) === previous?.bank_revision_conflict?.hash ||
            current),
      )
      .sort(
        (a, b) =>
          statusPriority(b.status) - statusPriority(a.status) ||
          Number(a.current) - Number(b.current) ||
          a.revisionKey.localeCompare(b.revisionKey) ||
          a.hash.localeCompare(b.hash),
      );
    const selected = applicable[0];
    const audit = (id: string) => {
      for (const { raw, hash } of revisions) auditRows.push({ id, raw, hash });
    };
    if (previous) audit(previous.id);
    if (!selected) continue;
    const { raw, status, payload } = selected;
    const revisionHash = digest(selected.revisionKey);
    const currency = raw.transaction_amount.currency.toUpperCase();
    const magnitude = Math.abs(
      parseMoney(raw.transaction_amount.amount, currency),
    );
    if (!magnitude && !previous) continue;
    const amount =
      raw.credit_debit_indicator === "DBIT" ? -magnitude : magnitude;
    const description = (raw.remittance_information || []).join(" · ").trim();
    const merchant =
      (raw.credit_debit_indicator === "DBIT"
        ? raw.creditor?.name
        : raw.debtor?.name) ||
      raw.creditor?.name ||
      raw.debtor?.name ||
      (status === "PDNG" ? description : "") ||
      "Bank transaction";
    const sourceDate =
      raw.booking_date || raw.transaction_date || raw.value_date;
    if (!sourceDate && status !== "PDNG")
      throw new AppError(
        "The bank returned a transaction without a date. The import was not committed; retry or contact the bank.",
        502,
      );
    const bookedAt = sourceDate ? validDate(sourceDate.slice(0, 10)) : null;
    if (bookedAt && bookedAt < startDate) continue;
    const counterparty =
      (raw.credit_debit_indicator === "DBIT"
        ? raw.creditor_account?.iban
        : raw.debtor_account?.iban) || null;
    const kind = transactionKind(
      raw.credit_debit_indicator,
      `${merchant} ${description}`,
      Boolean(
        counterparty &&
        ownIbans.has(counterparty.replace(/\s/g, "").toUpperCase()),
      ),
      raw.bank_transaction_code?.code,
    );
    const actualKind = previous?.manual ? previous.kind : kind;
    if (previous) {
      const links = await query<{
        amount: number;
        currency: string;
        total: number;
      }>(
        `SELECT p.amount,r.currency,r.total FROM receipt_payments p
         JOIN receipts r ON r.id=p.receipt_id WHERE p.transaction_id=$1`,
        [previous.id],
        db,
      );
      const linkedAmount = links.reduce((sum, link) => sum + link.amount, 0);
      const directionChanged = Math.sign(previous.amount) !== Math.sign(amount);
      const currencyChanged = previous.currency !== currency;
      const linkConflict =
        linkedAmount > Math.abs(amount) ||
        (links.length > 0 &&
          (directionChanged ||
            currencyChanged ||
            links.some(
              (link) =>
                link.currency !== currency ||
                Math.sign(link.total) !== -Math.sign(amount),
            )));
      const correctionConflict =
        previous.manual && (directionChanged || currencyChanged);
      if (linkConflict || correctionConflict) {
        const message = linkConflict
          ? "The bank revised the amount, currency or direction of this payment. Review its receipt links before refreshing the bank."
          : "The bank revised the currency or direction of this payment. Review its manual classification before refreshing the bank.";
        await db.query(
          "UPDATE transactions SET bank_revision_conflict=$2 WHERE id=$1",
          [
            previous.id,
            JSON.stringify({
              hash: revisionHash,
              message,
              amount,
              currency,
            }),
          ],
        );
        continue;
      }
    }
    if (!magnitude) continue;
    const [entry] = await query(
      `INSERT INTO transactions(account_id,source_key,source_reference,fingerprint,amount,currency,kind,status,booked_at,value_at,merchant,description,counterparty_iban,mcc,raw)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT(account_id,source_key) DO UPDATE SET amount=excluded.amount,currency=excluded.currency,
      fingerprint=excluded.fingerprint,kind=excluded.kind,status=excluded.status,
      booked_at=excluded.booked_at,value_at=excluded.value_at,merchant=excluded.merchant,description=excluded.description,
      counterparty_iban=excluded.counterparty_iban,mcc=excluded.mcc,raw=excluded.raw,
      bank_revision_conflict=CASE WHEN $16 THEN transactions.bank_revision_conflict END,
      updated_at=now()
      RETURNING id,manual`,
      [
        accountId,
        key,
        raw.entry_reference || null,
        bankFingerprint(raw),
        amount,
        currency,
        actualKind,
        status,
        bookedAt,
        raw.value_date?.slice(0, 10) || null,
        merchant,
        description,
        counterparty,
        raw.merchant_category_code || null,
        payload,
        selected.current &&
          revisionHash !== previous?.bank_revision_conflict?.hash,
      ],
      db,
    );
    if (!previous) audit(entry.id);
    // Only a new booking can settle a pending payment. Replaying a booking
    // could otherwise claim a newer, identical pending payment.
    if (status === "BOOK" && previous?.status !== "BOOK")
      bookedIds.add(entry.id);
    if (entry.manual) {
      // A reimport can move or resize a payment that teaches later rows.
      if (
        previous &&
        (previous.amount !== amount ||
          previous.currency !== currency ||
          previous.kind !== actualKind ||
          previous.status !== status ||
          previous.merchant !== merchant)
      )
        batch.history.categories.clear();
      const existing = await query(
        "SELECT * FROM allocations WHERE transaction_id=$1 ORDER BY category_id",
        [entry.id],
        db,
      );
      const target = allocationAmount(actualKind, amount);
      const existingTotal = existing.reduce((sum, a) => sum + a.amount, 0);
      if (
        existing.length &&
        target &&
        existingTotal !== target &&
        existingTotal !== 0
      ) {
        const shares = prorate(
          existing.map((a) => a.amount),
          target,
        );
        for (let i = 0; i < existing.length; i++)
          await db.query(
            "UPDATE allocations SET amount=$1 WHERE transaction_id=$2 AND category_id=$3",
            [shares[i], entry.id, existing[i].category_id],
          );
      }
    } else await applyAllocations(entry.id, db, false, batch);
    // Reimports can move explicit receipt decisions between history partitions.
    if (previous?.explicit_receipt_requirement)
      batch.history.receiptRequirements.clear();
    if (!previous) {
      await inheritReceiptRequirement(
        { id: entry.id, merchant, kind, currency },
        db,
        batch.history,
      );
      count++;
    }
  }
  for (let i = 0; i < auditRows.length; i += 500) {
    await db.query(
      `INSERT INTO transaction_revisions(transaction_id,payload_hash,raw)
       SELECT r.id,r.hash,r.raw FROM jsonb_to_recordset($1::jsonb) AS r(id uuid,hash text,raw jsonb)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(auditRows.slice(i, i + 500))],
    );
  }
  for (const id of bookedIds) await settlePendingPayment(id, db);
  return count;
}
async function settlePendingPayment(entryId: string, db: DB) {
  const [entry] = await query(
    "SELECT * FROM transactions WHERE id=$1 AND status='BOOK' FOR UPDATE",
    [entryId],
    db,
  );
  if (!entry) return;
  const accountId = entry.account_id,
    amount = entry.amount,
    currency = entry.currency,
    merchant = entry.merchant,
    description = entry.description,
    bookedAt = entry.booked_at;
  // Pending rows are never counted. Supersede only an unambiguous predecessor.
  const pending = await query(
    `SELECT * FROM transactions WHERE account_id=$1 AND status='PDNG' AND amount=$2 AND currency=$3 AND (booked_at IS NULL OR booked_at BETWEEN $4::date-7 AND $4::date+1) FOR UPDATE`,
    [accountId, amount, currency, bookedAt],
    db,
  );
  const merchantText = (value: string) =>
    normalize(value)
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const bookedMerchant = merchantText(`${merchant} ${description}`);
  const candidates = pending.filter((row) => {
    const pendingMerchant = merchantText(
      row.merchant === "Bank transaction" ? row.description : row.merchant,
    );
    return (
      pendingMerchant.length >= 3 &&
      ` ${bookedMerchant} `.includes(` ${pendingMerchant} `)
    );
  });
  if (candidates.length === 1) {
    const predecessor = candidates[0];
    // Check both directions after the full import: two equal booked charges
    // must not claim the same pending receipt merely because one arrived first.
    const booked = await query(
      `SELECT id,merchant,description FROM transactions WHERE account_id=$1 AND status='BOOK' AND amount=$2 AND currency=$3
          AND booked_at BETWEEN $4::date-1 AND $4::date+7`,
      [
        accountId,
        amount,
        currency,
        predecessor.booked_at || predecessor.value_at || bookedAt,
      ],
      db,
    );
    const pendingMerchant = merchantText(
      predecessor.merchant === "Bank transaction"
        ? predecessor.description
        : predecessor.merchant,
    );
    if (
      booked.filter((row) =>
        ` ${merchantText(`${row.merchant} ${row.description}`)} `.includes(
          ` ${pendingMerchant} `,
        ),
      ).length !== 1
    )
      return;
    const links = await query(
      `SELECT p.*,r.total,r.currency,r.status,
         (SELECT sum(other.amount) FROM receipt_payments other WHERE other.receipt_id=r.id) <= abs(r.total) AS fits_receipt
       FROM receipt_payments p
       JOIN receipts r ON r.id=p.receipt_id WHERE p.transaction_id=$1`,
      [predecessor.id],
      db,
    );
    const existingLinks = await query(
      "SELECT * FROM receipt_payments WHERE transaction_id=$1",
      [entry.id],
      db,
    );
    const linkedAmount = [...links, ...existingLinks].reduce(
      (sum, link) => sum + link.amount,
      0,
    );
    const settledKind = entry.manual
      ? entry.kind
      : predecessor.manual
        ? predecessor.kind
        : null;
    if (
      linkedAmount <= Math.abs(amount) &&
      links.every(
        (link) =>
          ["ready", "matched"].includes(link.status) &&
          link.fits_receipt &&
          link.currency === currency &&
          Math.sign(link.total) === -Math.sign(amount) &&
          (!settledKind || settledKind === (amount < 0 ? "expense" : "refund")),
      )
    ) {
      // An explicit choice on the pending payment wins over a value the
      // booked payment inherited from its merchant's history.
      const [explicit] = await query(
        `SELECT (change->>'receiptNotRequired')::boolean AS value FROM corrections
        WHERE entity='transaction' AND entity_id=$1 AND jsonb_typeof(change->'receiptNotRequired')='boolean'
          AND NOT (change ? 'inheritedFromMerchant')
        ORDER BY created_at DESC LIMIT 1`,
        [predecessor.id],
        db,
      );
      if (explicit) {
        await db.query(
          "UPDATE transactions SET receipt_not_required=$2 WHERE id=$1",
          [entry.id, explicit.value],
        );
        await db.query(
          "INSERT INTO corrections(entity,entity_id,change) VALUES('transaction',$1,$2)",
          [
            entry.id,
            JSON.stringify({
              receiptNotRequired: explicit.value,
              previousReceiptNotRequired: entry.receipt_not_required,
              settledFrom: predecessor.id,
            }),
          ],
        );
      } else if (predecessor.receipt_not_required)
        await db.query(
          "UPDATE transactions SET receipt_not_required=true WHERE id=$1",
          [entry.id],
        );
      if (predecessor.forecast_excluded)
        await db.query(
          "UPDATE transactions SET forecast_excluded=true WHERE id=$1",
          [entry.id],
        );
      if (predecessor.manual && !entry.manual) {
        await db.query(
          "UPDATE transactions SET kind=$2,manual=true,note=$3 WHERE id=$1",
          [entry.id, predecessor.kind, predecessor.note],
        );
        const allocations = await query(
          "SELECT * FROM allocations WHERE transaction_id=$1",
          [predecessor.id],
          db,
        );
        await db.query("DELETE FROM allocations WHERE transaction_id=$1", [
          entry.id,
        ]);
        for (const allocation of allocations)
          await db.query(
            "INSERT INTO allocations(transaction_id,category_id,amount,source) VALUES($1,$2,$3,$4)",
            [
              entry.id,
              allocation.category_id,
              allocation.amount,
              allocation.source,
            ],
          );
        entry.manual = true;
      } else if (predecessor.note && !entry.note)
        await db.query("UPDATE transactions SET note=$2 WHERE id=$1", [
          entry.id,
          predecessor.note,
        ]);
      await db.query("DELETE FROM receipt_payments WHERE transaction_id=$1", [
        predecessor.id,
      ]);
      for (const link of links) {
        const existingLink = existingLinks.find(
          (existing) => existing.receipt_id === link.receipt_id,
        );
        await linkReceipt(
          link.receipt_id,
          entry.id,
          link.amount + (existingLink?.amount || 0),
          link.automatic && (existingLink?.automatic ?? true),
          db,
          true,
        );
      }
      await db.query(
        "UPDATE transactions SET status='SUPERSEDED',settled_by=$2 WHERE id=$1",
        [predecessor.id, entry.id],
      );
    }
  }
}
export async function syncBank(
  connectionId: string,
  psuHeaders: Record<string, string> = {},
) {
  const db = await pool.connect();
  let locked = false;
  try {
    const [lock] = await query(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [`bank:${connectionId}`],
      db,
    );
    locked = lock.locked;
    if (!locked) return;
    await syncLockedBank(db, connectionId, psuHeaders);
  } finally {
    try {
      if (locked)
        await db.query("SELECT pg_advisory_unlock(hashtext($1))", [
          `bank:${connectionId}`,
        ]);
    } finally {
      db.release();
    }
  }
}
async function syncLockedBank(
  db: DB,
  connectionId: string,
  psuHeaders: Record<string, string>,
) {
  const [run] = await query(
    "INSERT INTO import_runs(type,source_id) VALUES('bank',$1) RETURNING id",
    [connectionId],
    db,
  );
  try {
    await db.query(
      "UPDATE bank_connections SET last_attempt_at=now() WHERE id=$1",
      [connectionId],
    );
    const [connection] = await query<{
      bank_name: string;
      status: string;
      valid_until: string;
    }>("SELECT * FROM bank_connections WHERE id=$1", [connectionId], db);
    if (!connection || connection.status === "disconnected") {
      await db.query(
        "UPDATE import_runs SET status='complete',finished_at=now() WHERE id=$1",
        [run.id],
      );
      return;
    }
    if (new Date(connection.valid_until).valueOf() <= Date.now())
      throw new AppError("Bank consent has expired. Reconnect this bank.", 410);
    const wallets = await query<{
      id: string;
      name: string;
      ignored: boolean;
      provider_uid: string | null;
      last_sync_at: string | null;
    }>(
      "SELECT * FROM accounts WHERE connection_id=$1 ORDER BY name,id",
      [connectionId],
      db,
    );
    const warning = renewalWarning(wallets);
    const accounts = wallets.filter(
      (account): account is typeof account & { provider_uid: string } =>
        Boolean(account.provider_uid) && !account.ignored,
    );
    let count = 0;
    const failures: string[] = [];
    for (const account of accounts) {
      // One failing account must not stop the connection's other accounts.
      try {
        count += await syncAccount(db, connection, account, psuHeaders);
      } catch (error) {
        if (error instanceof AppError && error.status === 410) throw error;
        failures.push(`${account.name}: ${publicError(error)}`);
      }
    }
    if (accounts.length)
      await transaction(async (tx) => {
        for (const receipt of await query(
          "SELECT id FROM receipts WHERE status='ready'",
          [],
          tx,
        ))
          await autoMatchReceipt(receipt.id, tx);
      });
    if (failures.length)
      throw new AppError(
        [
          warning,
          `${failures.length} of ${accounts.length} accounts could not be imported. ${failures.join(" ")}`,
        ]
          .filter(Boolean)
          .join(" "),
        502,
      );
    await db.query(
      `UPDATE bank_connections SET last_sync_at=CASE WHEN $2::text IS NULL AND $3 THEN now() ELSE last_sync_at END,
       last_error=$2,status='active' WHERE id=$1 AND status='active'`,
      [connectionId, warning, accounts.length > 0],
    );
    await db.query(
      "UPDATE import_runs SET status=$2,count=$3,error=$4,finished_at=now() WHERE id=$1",
      [run.id, warning ? "error" : "complete", count, warning],
    );
  } catch (error) {
    const message = publicError(error);
    await db.query(
      "UPDATE bank_connections SET last_error=$2,status=CASE WHEN $3 THEN 'expired' ELSE status END WHERE id=$1 AND status<>'disconnected'",
      [
        connectionId,
        message,
        error instanceof AppError && error.status === 410,
      ],
    );
    await db.query(
      "UPDATE import_runs SET status='error',error=$2,finished_at=now() WHERE id=$1",
      [run.id, message],
    );
    throw error;
  }
}
// Pending payments this many days before the sync window are retired when the
// bank no longer lists them. Card authorizations rarely stay open that long.
const PENDING_RETENTION_DAYS = 30;
async function syncAccount(
  db: DB,
  connection: { bank_name: string },
  account: { id: string; provider_uid: string; last_sync_at: string | null },
  psuHeaders: Record<string, string>,
) {
  const startDate = await importStartDate(db);
  const base = new URLSearchParams({ strategy: "default" });
  if (account.last_sync_at) {
    const lastSync = dateInTimeZone(
      config.timeZone,
      new Date(account.last_sync_at),
    );
    const from = new Date(`${lastSync}T12:00:00Z`);
    from.setUTCDate(from.getUTCDate() - 14);
    base.set("date_from", from.toISOString().slice(0, 10));
    base.set("date_to", dateInTimeZone(config.timeZone));
  }
  if (!base.get("date_from") || base.get("date_from")! < startDate)
    base.set("date_from", startDate);
  let cursor: string | null = null,
    pages = 0;
  const cursors = new Set<string>();
  const records: BankTransaction[] = [];
  const pendingCounts = new Map<string, number>();
  const sebPendingSnapshot = /\bSEB\b/i.test(connection.bank_name);
  do {
    const params = new URLSearchParams(base);
    if (cursor) params.set("continuation_key", cursor);
    const data = await bankingRequest<{
      transactions: BankTransaction[];
      continuation_key?: string;
    }>(
      `/accounts/${encodeURIComponent(account.provider_uid)}/transactions?${params}`,
      undefined,
      psuHeaders,
    );
    // SEB repeats its complete pending list on every history page.
    // Keep the largest per-page multiplicity, preserving distinct identical
    // purchases returned together on one page.
    const pagePendingCounts = new Map<string, number>();
    for (const record of data.transactions) {
      if (bankStatus(record) === "PDNG" && sebPendingSnapshot) {
        const key = record.entry_reference
          ? `ref:${record.entry_reference}`
          : bankFingerprint(record);
        const occurrence = (pagePendingCounts.get(key) || 0) + 1;
        pagePendingCounts.set(key, occurrence);
        if (occurrence <= (pendingCounts.get(key) || 0)) {
          continue;
        }
        pendingCounts.set(key, occurrence);
      }
      records.push(record);
    }
    cursor = data.continuation_key || null;
    if (cursor && cursors.has(cursor))
      throw new AppError(
        "The bank repeated a history page. The import was not committed; retry later.",
        502,
      );
    if (cursor) cursors.add(cursor);
    if (++pages > 1000 || records.length > 100000)
      throw new AppError(
        "The bank history import reached its safety limit. Retry with a shorter date range.",
        502,
      );
    if (!data.transactions.length && cursor)
      await new Promise((resolve) => setTimeout(resolve, 300));
  } while (cursor);
  let count = 0;
  await transaction(async (tx) => {
    const currentStart = await lockImportWindow(tx);
    await lockReceiptAllocations(tx);
    await lockBankAccount(tx, account.id);
    // The complete history is the bank's current pending snapshot. Pending
    // payments it no longer lists have booked under another identity or were
    // released. Retire these before settlement so obsolete copies cannot make
    // a protected pending receipt or manual correction appear ambiguous.
    // Pending payments with owner input wait for settlement instead, until
    // they are older than the retention period.
    const listed = bankSourceKeys(records.filter((raw) => bankStatus(raw)));
    await tx.query(
      `UPDATE transactions t SET status='SUPERSEDED',updated_at=now() WHERE account_id=$1 AND status='PDNG'
        AND NOT (source_key=ANY($2::text[])) AND NOT manual AND note='' AND NOT receipt_not_required AND NOT forecast_excluded
        AND bank_revision_conflict IS NULL
        AND (booked_at IS NULL OR $3::date IS NULL OR booked_at >= $3::date)
        AND NOT EXISTS(SELECT 1 FROM receipt_payments p WHERE p.transaction_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM corrections c WHERE c.entity='transaction' AND c.entity_id=t.id::text
          AND jsonb_typeof(c.change->'receiptNotRequired')='boolean' AND NOT (c.change ? 'inheritedFromMerchant'))`,
      [account.id, listed, base.get("date_from")],
    );
    // Abandoned authorizations: pending payments the bank no longer lists,
    // well before the sync window. Their receipts become free to match again.
    const abandoned = await query<{ id: string }>(
      `UPDATE transactions SET status='SUPERSEDED',updated_at=now() WHERE account_id=$1 AND status='PDNG'
        AND NOT (source_key=ANY($2::text[])) AND bank_revision_conflict IS NULL
        AND booked_at < $3::date-$4::int RETURNING id`,
      [account.id, listed, base.get("date_from"), PENDING_RETENTION_DAYS],
      tx,
    );
    if (abandoned.length) {
      const freed = await query<{ receipt_id: string }>(
        "DELETE FROM receipt_payments WHERE transaction_id=ANY($1::uuid[]) RETURNING receipt_id",
        [abandoned.map((row) => row.id)],
        tx,
      );
      await tx.query(
        `UPDATE receipts r SET status='ready' WHERE r.id=ANY($1::uuid[]) AND r.status='matched'
          AND NOT EXISTS(SELECT 1 FROM receipt_payments p WHERE p.receipt_id=r.id)`,
        [freed.map((row) => row.receipt_id)],
      );
      await refreshReceiptAllocations(
        freed.map((row) => row.receipt_id),
        tx,
      );
    }
    count = await importBankTransactions(account.id, records, tx);
    const dates = records
      .map((t) => t.booking_date || t.transaction_date || t.value_date)
      .filter((date): date is string =>
        Boolean(date && date.slice(0, 10) >= currentStart),
      )
      .sort();
    await tx.query(
      `UPDATE accounts SET last_sync_at=now(),history_from=LEAST(history_from,$2::date),history_to=GREATEST(history_to,$3::date) WHERE id=$1`,
      [
        account.id,
        dates[0]?.slice(0, 10) || null,
        dates.at(-1)?.slice(0, 10) || null,
      ],
    );
  });
  try {
    const balances = await bankingRequest<{ balances?: unknown[] }>(
      `/accounts/${encodeURIComponent(account.provider_uid)}/balances`,
      undefined,
      psuHeaders,
    );
    if (!Array.isArray(balances?.balances))
      throw new AppError(
        "The bank returned an unreadable balance response.",
        502,
      );
    await db.query(
      "UPDATE accounts SET balance=$2,balance_refreshed_at=now(),balance_error=NULL WHERE id=$1",
      [account.id, JSON.stringify(balances)],
    );
  } catch (error) {
    await db.query("UPDATE accounts SET balance_error=$2 WHERE id=$1", [
      account.id,
      publicError(error),
    ]);
    if (error instanceof AppError && error.status === 410) throw error;
  }
  return count;
}
