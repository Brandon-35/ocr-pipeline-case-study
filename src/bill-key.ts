import { createHash } from "node:crypto";
import { BILL_TYPE_A } from "./bill-math";

export type BillIdentity = {
  merchant: string;
  zone: string | null;
  table: string | null;
  checkInAt: string | null;
  /** POS receipt number — unique per printed bill within its POS. */
  billNo?: string | null;
  /** Which branch POS printed it — namespaces `billNo`. See below. */
  billType?: string | null;
};

/**
 * Anti-fraud layer 1 — the idempotency key for a physical bill.
 *
 * One physical bill = one claim system-wide (first claimer wins), enforced by
 * a unique index on `receipts.idempotency_key`. The key derivation:
 *
 *   - If `billNo` is present (POS receipt number), use `merchant | bill_no`.
 *     Globally unique per printed bill, so accepting bills of any age is safe —
 *     the same paper can't be double-claimed even weeks apart.
 *   - Else fall back to `merchant | zone | table | check_in_at` for bills where
 *     OCR missed the number. Still de-dupes reprints ("print #2/#3") but is
 *     weaker; in practice `check_in_at` includes the date, so no real collision.
 *
 * The two branches run independent POS vendors that number bills independently,
 * so a non-template-A `billNo` is namespaced by `billType` — otherwise POS-B
 * bill 197555 could collide with POS-A bill 197555. Template A (the original,
 * and the only POS with receipts already in the DB when template B shipped)
 * keeps the un-prefixed basis so existing stored keys stay valid — a live
 * migration avoided by construction.
 *
 * Deliberately EXCLUDES total and print_count so a reprint or corrected total
 * maps to the SAME key. Fields are normalized (trim + lowercase + collapse
 * spaces) so trivial OCR noise doesn't fork the key.
 */
export function billIdempotencyKey(input: BillIdentity): string {
  const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const merchant = norm(input.merchant);
  const bn = norm(input.billNo);
  const pos = norm(input.billType);
  const qualifiedNo = pos && pos !== BILL_TYPE_A ? `${pos}:${bn}` : bn;
  const basis = bn
    ? `${merchant}|no:${qualifiedNo}`
    : [merchant, norm(input.zone), norm(input.table), norm(input.checkInAt)].join("|");
  return createHash("sha256").update(basis).digest("hex");
}
