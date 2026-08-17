// Anti-fraud layers 2–5 — freshness, de-dup, range, confidence — plus the
// soft flags that route a receipt to human review instead of auto-crediting.
//
// Thresholds come from an admin settings table in production — never hardcoded
// — so policy changes (e.g. switching the age gate on) need no deploy.
// The OCR confidence threshold is the one deliberate exception: it is a
// deploy-time env var, so loosening it requires an ops change, not a settings
// save by a non-technical admin.

export type AntiFraudThresholds = {
  /** 0 = age gate off (de-dup already makes old bills single-claim). */
  billMaxAgeHours: number;
  lowConfidenceAction: "flag" | "reject";
  minTotalVnd: number;
  maxTotalVnd: number;
  ocrConfidenceThreshold: number;
};

export type EligibilityInput = {
  total: number;
  printedAt: string | null; // bill-issue time, freshness anchor
  checkInAt?: string | null;
  confidence: number;
  mathOk: boolean; // result of validateBillMath
  merchant: string;
  /** Every branch header we accept (each POS prints the shop name differently). */
  expectedMerchants: readonly string[];
  imageHashAlreadyUsed: boolean;
  billKeyAlreadyClaimed: boolean; // by ANY account (first claimer wins)
  now?: Date;
};

export type EligibilityResult =
  | { ok: true; status: "approved" | "flagged"; flags: string[] }
  | { ok: false; code: string; flags: string[] };

/**
 * Parse a naive local datetime ("YYYY-MM-DDTHH:mm") as UTC+7 (bills print
 * local time with no offset), or pass through a string that already carries
 * an offset.
 */
export function parseBillTime(s: string | null): Date | null {
  if (!s) return null;
  const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s);
  const iso = hasTz ? s : `${s.length === 16 ? `${s}:00` : s}+07:00`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normMerchant(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

export function evaluateEligibility(
  input: EligibilityInput,
  thresholds: AntiFraudThresholds,
): EligibilityResult {
  const now = input.now ?? new Date();
  const flags: string[] = [];

  // ── Hard rejects ──────────────────────────────────────────────────────────
  // Freshness anchor = print time, fallback to check-in time. Missing both is
  // OK — bill_no + image_hash still catch duplicates.
  const printed = parseBillTime(input.printedAt) ?? parseBillTime(input.checkInAt ?? null);

  // A bill "printed in the future" is an OCR mis-read or clock skew, never a
  // legitimate scan.
  if (printed && printed.getTime() > now.getTime() + 60_000) {
    return { ok: false, code: "BILL_FUTURE", flags };
  }

  if (thresholds.billMaxAgeHours > 0 && printed) {
    const ageMs = now.getTime() - printed.getTime();
    if (ageMs > thresholds.billMaxAgeHours * 3_600_000) {
      return { ok: false, code: "BILL_TOO_OLD", flags };
    }
  }

  if (input.billKeyAlreadyClaimed || input.imageHashAlreadyUsed) {
    return { ok: false, code: "BILL_DUPLICATE", flags };
  }

  if (input.total < thresholds.minTotalVnd || input.total > thresholds.maxTotalVnd) {
    return { ok: false, code: "VALIDATION_FAILED", flags };
  }

  if (
    input.confidence < thresholds.ocrConfidenceThreshold &&
    thresholds.lowConfidenceAction === "reject"
  ) {
    return { ok: false, code: "OCR_LOW_CONFIDENCE", flags };
  }

  // ── Soft flags → accept but hold for human review (no auto-credit) ────────
  if (input.confidence < thresholds.ocrConfidenceThreshold) flags.push("LOW_CONFIDENCE");
  if (!input.mathOk) flags.push("MATH_MISMATCH");
  const merchant = normMerchant(input.merchant);
  if (!input.expectedMerchants.some((m) => normMerchant(m) === merchant)) {
    flags.push("MERCHANT_MISMATCH");
  }

  return { ok: true, status: flags.length > 0 ? "flagged" : "approved", flags };
}
