// Developer verification for the personal-billing-audit skill.
// Run outside the agent:  node skills/personal-billing-audit/verify.mjs
// It recomputes the fake example data with the exact rules in SKILL.md
// (separate buckets, never netted; overdue = due_date strictly before as_of;
// duplicate = same order_id + merchant + amount + currency settled charges)
// and asserts the expected totals for both the JSON and CSV copies.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const AS_OF = "2026-12-22";

// Minimal CSV parser handling quoted fields (commas/quotes inside quotes).
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return body.map((cells) =>
    Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])),
  );
}

function audit(asOf, records) {
  const open = (kind, status) =>
    records.filter((r) => r.kind === kind && r.status === status);
  const bucket = (items) => ({
    count: items.length,
    total: items.reduce((s, r) => s + r.amount, 0),
    overdueCount: items.filter((r) => r.due_date < asOf).length,
    overdueTotal: items
      .filter((r) => r.due_date < asOf)
      .reduce((s, r) => s + r.amount, 0),
    ids: items.map((r) => r.id),
  });

  // Duplicate charges: group settled charges by order+merchant+amount+currency.
  const groups = new Map();
  for (const r of open("charge", "settled")) {
    const key = [r.order_id, r.merchant, r.amount, r.currency].join("|");
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const duplicates = [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({
      order_id: g[0].order_id,
      merchant: g[0].merchant,
      amount: g[0].amount,
      charges: g.length,
      overcharged: g.reduce((s, r) => s + r.amount, 0) - g[0].amount,
      ids: g.map((r) => r.id),
    }));

  const paid = records.filter((r) => r.status === "paid");
  return {
    as_of: asOf,
    receivable: bucket(open("receivable", "unpaid")),
    payable: bucket(open("payable", "unpaid")),
    refundPending: bucket(open("refund_pending", "pending")),
    duplicates,
    duplicateGroups: duplicates.length,
    duplicateOvercharged: duplicates.reduce((s, d) => s + d.overcharged, 0),
    paidExcluded: {
      count: paid.length,
      total: paid.reduce((s, r) => s + r.amount, 0),
      ids: paid.map((r) => r.id),
    },
  };
}

function check(label, result) {
  // Expected values for the fake example data at as_of 2026-12-22.
  assert.equal(result.as_of, "2026-12-22", `${label}: as_of`);
  assert.equal(result.receivable.total, 42000, `${label}: receivable unpaid total`);
  assert.equal(result.receivable.overdueTotal, 30000, `${label}: receivable overdue total`);
  assert.equal(result.payable.total, 6500, `${label}: payable unpaid total`);
  assert.equal(result.payable.overdueTotal, 4500, `${label}: payable overdue total`);
  assert.equal(result.refundPending.total, 2100, `${label}: pending refund total`);
  assert.equal(result.refundPending.overdueTotal, 1500, `${label}: overdue refund total`);
  assert.equal(result.duplicateGroups, 1, `${label}: duplicate groups`);
  assert.equal(result.duplicateOvercharged, 999, `${label}: duplicate overcharged`);
  assert.equal(result.duplicates[0].order_id, "ORD-9001", `${label}: duplicate order`);
  // Paid NT$8,000 is excluded from every open bucket.
  assert.equal(result.paidExcluded.total, 8000, `${label}: paid total`);
  for (const b of [result.receivable, result.payable, result.refundPending]) {
    assert.ok(!b.ids.includes("INV-2026-004"), `${label}: paid item leaked into open list`);
  }
  // Control pair: same amount (1200), different order ids -> not a duplicate.
  assert.ok(
    !result.duplicates.some((d) => d.order_id === "ORD-9002" || d.order_id === "ORD-9003"),
    `${label}: same-amount/different-order control pair wrongly flagged`,
  );
  // Charge records must not be folded into the payable bucket.
  assert.ok(!result.payable.ids.some((id) => id.startsWith("CHG-")), `${label}: charge in payable`);
}

const sample = JSON.parse(
  readFileSync(join(here, "examples/sample-billing.json"), "utf8"),
);
assert.equal(sample.as_of, AS_OF, "sample JSON as_of");
const fromJson = audit(sample.as_of, sample.records);
check("json", fromJson);

const csvRecords = parseCsv(
  readFileSync(join(here, "examples/sample-billing.csv"), "utf8"),
).map((r) => ({ ...r, amount: Number(r.amount) }));
const fromCsv = audit(AS_OF, csvRecords);
check("csv", fromCsv);
assert.deepEqual(fromCsv, fromJson, "CSV and JSON examples disagree");

console.log(JSON.stringify(fromJson, null, 2));
console.log(
  "PASS personal-billing-audit: receivable unpaid NT$42,000 (overdue NT$30,000); " +
    "payable unpaid NT$6,500 (overdue NT$4,500); pending refunds NT$2,100 (overdue NT$1,500); " +
    "duplicate charges 1 group, overcharged NT$999; paid NT$8,000 excluded; " +
    "same-amount/different-order control pair not flagged. JSON and CSV agree.",
);
