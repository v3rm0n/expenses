import { NextResponse } from "next/server";
import { query } from "./db";
import { AppError } from "./errors";
import { currencyInput, dateInput } from "./api-inputs";
import { decimalMoney } from "../lib/money";
import {
  dateWindow,
  receiptItemFilters,
  reportAllocations,
  transactionReportFilters,
} from "./reporting";

const types = ["expenses", "allocations", "items"];
const commonFilters = [
  "type",
  "currency",
  "month",
  "from",
  "to",
  "category",
  "search",
];
const itemFilters = new Set([...commonFilters, "retailer"]);
const transactionFilters = new Set([
  ...commonFilters,
  "account",
  "kind",
  "status",
  "minimum",
  "maximum",
  "receipt",
  "review",
  "merchantGroup",
]);

export async function exportCsv(params: URLSearchParams) {
  const type = params.get("type") || "expenses";
  if (!types.includes(type)) throw new AppError("Choose an export type.");
  const allowed = type === "items" ? itemFilters : transactionFilters;
  for (const key of params.keys()) {
    if (!allowed.has(key))
      throw new AppError(
        `Filter "${key}" is unsupported for ${type} CSV exports.`,
      );
    if (params.getAll(key).length > 1)
      throw new AppError(`Supply "${key}" once.`);
  }
  if (params.get("currency")) currencyInput.parse(params.get("currency"));
  const from = params.get("from");
  const to = params.get("to");
  if (from) dateInput.parse(from);
  if (to) dateInput.parse(to);
  if (from && to && from > to)
    throw new AppError("The end date must be on or after the start date.");
  const status = params.get("status");
  if (
    status &&
    (type === "allocations"
      ? status !== "BOOK"
      : !["BOOK", "PDNG"].includes(status))
  )
    throw new AppError(
      type === "allocations"
        ? "Allocation exports support only booked transactions."
        : "Choose a valid transaction status.",
    );
  const receipt = params.get("receipt");
  if (receipt && !["missing", "not_required", "linked"].includes(receipt))
    throw new AppError("Choose a valid receipt filter.");
  const review = params.get("review");
  if (review && !["true", "false"].includes(review))
    throw new AppError("Choose true or false for the Review filter.");

  let rows;
  if (type === "items") {
    const month = params.get("month");
    const { where, values } = receiptItemFilters(
      params,
      month ? dateWindow(month) : null,
    );
    rows = await query(
      `SELECT r.purchased_at AS date,r.merchant,r.currency,ri.description,ri.quantity,ri.unit,ri.amount,c.name AS category
      FROM receipt_items ri JOIN receipts r ON r.id=ri.receipt_id JOIN categories c ON c.id=ri.category_id
      WHERE ${where} ORDER BY date,r.id,ri.position`,
      values,
    );
  } else {
    const { where, values } = await transactionReportFilters(params);
    if (type === "allocations") {
      const category = params.get("category");
      const categoryFilter = category
        ? `AND a.category_id=$${values.push(category)}`
        : "";
      rows = await query(
        `SELECT t.booked_at AS date,t.merchant,t.currency,t.kind,a.amount,c.name AS category,a.source
        FROM transactions t CROSS JOIN LATERAL ${reportAllocations} a JOIN categories c ON c.id=a.category_id
        WHERE t.status='BOOK' AND ${where} ${categoryFilter} ORDER BY date,t.created_at,t.id,a.category_id`,
        values,
      );
    } else {
      rows = await query(
        `SELECT t.booked_at AS date,t.merchant,t.description,t.currency,t.amount,t.kind,t.status,t.note
        FROM transactions t WHERE ${where} ORDER BY date,t.created_at,t.id`,
        values,
      );
    }
  }
  const columns =
    type === "items"
      ? [
          "date",
          "merchant",
          "currency",
          "description",
          "quantity",
          "unit",
          "amount",
          "category",
        ]
      : type === "allocations"
        ? [
            "date",
            "merchant",
            "currency",
            "kind",
            "amount",
            "category",
            "source",
          ]
        : [
            "date",
            "merchant",
            "description",
            "currency",
            "amount",
            "kind",
            "status",
            "note",
          ];
  const escape = (value: unknown, numeric = false) => {
    let text = String(value ?? "");
    if (!numeric && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const csv = [
    columns.join(","),
    ...rows.map((row) =>
      columns
        .map((column) =>
          escape(
            column === "amount"
              ? decimalMoney(row.amount, row.currency)
              : row[column],
            column === "amount",
          ),
        )
        .join(","),
    ),
  ].join("\r\n");
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="expenses-${type}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
