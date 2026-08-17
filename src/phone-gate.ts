import { normalizePhone } from "./phone";

export type BillPhoneResult =
  | { ok: true; phone: string }
  | { ok: false; code: "BILL_NO_PHONE" | "BILL_PHONE_MISMATCH" };

/**
 * Anti-fraud layer 0 — the bill-phone gate (MANDATORY).
 *
 * The member phone printed on the bill must be present AND equal the logged-in
 * customer's phone, or the bill is rejected. This single rule kills the
 * biggest abuse vector: claiming a stranger's discarded receipt.
 *
 * - Any branch's own header phone (`shopPhones`) is filtered out — if OCR
 *   returns one, nothing, or an unreadable value, we treat it as "no customer
 *   phone" → BILL_NO_PHONE (the app guides the customer to register at the
 *   counter). Non-phone card codes ("KL" = walk-in, short club codes) land
 *   here too — they normalize to null.
 * - A valid but different phone → BILL_PHONE_MISMATCH (the bill belongs to
 *   another account — you cannot claim someone else's bill).
 *
 * Pure function — normalizes both sides via `normalizePhone` so `+84 903…`,
 * `0903…`, and spaced variants all compare equal. Being pure made it trivial
 * to unit-test every observed OCR artefact.
 */
export function evaluateBillPhone(input: {
  billPhoneRaw: string | null;
  customerPhone: string;
  shopPhones: readonly string[];
}): BillPhoneResult {
  const shops = input.shopPhones.map(normalizePhone).filter(Boolean);
  const bill = normalizePhone(input.billPhoneRaw ?? "");
  // No readable customer phone, or it's just a shop's own header number.
  if (!bill || shops.includes(bill)) return { ok: false, code: "BILL_NO_PHONE" };

  const customer = normalizePhone(input.customerPhone) ?? input.customerPhone;
  if (bill !== customer) return { ok: false, code: "BILL_PHONE_MISMATCH" };
  return { ok: true, phone: bill };
}
