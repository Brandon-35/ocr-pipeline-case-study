import type { OcrFields } from "./schemas";

export const BILL_TYPE_A = "template_a";
export const BILL_TYPE_B = "template_b";
export const ACCEPTED_BILL_TYPES = [BILL_TYPE_A, BILL_TYPE_B] as const;

// Admin-configurable in production (settings table); defaults here.
export const BILL_MIN_TOTAL_VND = 10_000;
export const BILL_MAX_TOTAL_VND = 50_000_000;

export type BillMathResult = {
  ok: boolean;
  flags: string[];
};

type SubtotalDerivable = {
  bill_type: string;
  goods_lines: { line_total: number }[];
  hour_lines: { line_total: number }[];
  subtotal_goods: number;
  subtotal_hours: number;
};

/**
 * Compute `subtotal_goods` / `subtotal_hours` from the line totals.
 *
 * Two different jobs depending on which POS printed the bill:
 *
 *  - `template_b` — ALWAYS recompute. That template lists services and food in
 *    ONE table and prints no per-category subtotal, so whatever the model
 *    returns is its own arithmetic over the lines — and LLMs get sums wrong on
 *    long bills (observed: 10 goods lines summed to 383,000 instead of
 *    433,000). Summing in code is deterministic, and the split drives the
 *    loyalty earn rate.
 *  - `template_a` — safety net only. The subtotals ARE printed and
 *    authoritative (the POS applies its own rounding, which can differ from
 *    Σ lines), so a present value is kept; only a missing one (0) is filled —
 *    strictly better than leaving 0 and flagging a legitimate bill for review.
 */
export function deriveSubtotals<T extends SubtotalDerivable>(fields: T): T {
  const sum = (lines: { line_total: number }[]) => lines.reduce((a, l) => a + l.line_total, 0);
  const printsNoSubtotals = fields.bill_type === BILL_TYPE_B;
  return {
    ...fields,
    subtotal_goods: printsNoSubtotals
      ? sum(fields.goods_lines)
      : fields.subtotal_goods || sum(fields.goods_lines),
    subtotal_hours: printsNoSubtotals
      ? sum(fields.hour_lines)
      : fields.subtotal_hours || sum(fields.hour_lines),
  };
}

export type BillMathOpts = {
  minTotalVnd?: number;
  maxTotalVnd?: number;
};

/**
 * Arithmetic validation.
 *
 * Only two hard checks:
 *  - `subtotal_goods + subtotal_hours == total` (± discount) — catches the
 *    OCR mis-reading the total line.
 *  - `total` inside an admin-configured min/max window.
 *
 * Line-level math (minutes × rate = line_total, Σ lines = subtotal) is
 * intentionally NOT validated — real POS bills apply hidden rounding /
 * minimum-charge rules (e.g. 41 min × 1,500 → 63,000, not 61,500), and
 * flagging every such bill would falsely block auto-approve for legit bills.
 *
 * Discount lines (line_total=0 via discount_pct=100) don't trip TOTAL_MISMATCH
 * because we only compare subtotals, never re-derive from qty × unit_price.
 */
export function validateBillMath(fields: OcrFields, opts: BillMathOpts = {}): BillMathResult {
  const flags: string[] = [];
  const min = opts.minTotalVnd ?? BILL_MIN_TOTAL_VND;
  const max = opts.maxTotalVnd ?? BILL_MAX_TOTAL_VND;

  // Tolerate a small delta (rounding to the nearest thousand + POS
  // discount-attribution artefacts) so we don't chase every 100đ mismatch.
  const TOTAL_TOLERANCE = 100;
  const subtotalSum = fields.subtotal_goods + fields.subtotal_hours;
  if (Math.abs(subtotalSum - fields.total) > TOTAL_TOLERANCE) {
    // Discounts / promo rows reduce total below sum-of-subtotals — normal.
    // Only a total ABOVE the subtotals is always suspicious.
    if (fields.total > subtotalSum + TOTAL_TOLERANCE) {
      flags.push("TOTAL_MISMATCH");
    }
  }

  if (fields.total < min || fields.total > max) flags.push("TOTAL_OUT_OF_RANGE");

  return { ok: flags.length === 0, flags };
}
