import { describe, expect, it } from "vitest";
import { normalizePhone } from "../src/phone";
import { evaluateBillPhone } from "../src/phone-gate";
import { deriveSubtotals, validateBillMath } from "../src/bill-math";
import { billIdempotencyKey } from "../src/bill-key";
import { evaluateEligibility, parseBillTime, type AntiFraudThresholds } from "../src/eligibility";
import { parseOcrJson } from "../src/prompt";

const SHOP_PHONES = ["0900000001", "0900000002"];

describe("normalizePhone", () => {
  it("canonicalizes every paper variant to 0xxxxxxxxx", () => {
    expect(normalizePhone("0903 123 456")).toBe("0903123456");
    expect(normalizePhone("+84 903 123 456")).toBe("0903123456");
    expect(normalizePhone("84903123456")).toBe("0903123456");
    expect(normalizePhone("903123456")).toBe("0903123456");
  });
  it("rejects non-phone card codes instead of guessing", () => {
    expect(normalizePhone("KL")).toBeNull();
    expect(normalizePhone("8386")).toBeNull();
    expect(normalizePhone("")).toBeNull();
  });
});

describe("evaluateBillPhone", () => {
  it("accepts a matching phone in any format", () => {
    const r = evaluateBillPhone({
      billPhoneRaw: "+84 903 123 456",
      customerPhone: "0903123456",
      shopPhones: SHOP_PHONES,
    });
    expect(r).toEqual({ ok: true, phone: "0903123456" });
  });
  it("rejects someone else's bill as MISMATCH, not NO_PHONE", () => {
    const r = evaluateBillPhone({
      billPhoneRaw: "0912345678",
      customerPhone: "0903123456",
      shopPhones: SHOP_PHONES,
    });
    expect(r).toEqual({ ok: false, code: "BILL_PHONE_MISMATCH" });
  });
  it("treats the shop's own header phone as no phone at all", () => {
    const r = evaluateBillPhone({
      billPhoneRaw: "0900000001",
      customerPhone: "0900000001",
      shopPhones: SHOP_PHONES,
    });
    expect(r).toEqual({ ok: false, code: "BILL_NO_PHONE" });
  });
});

describe("deriveSubtotals", () => {
  const lines = {
    goods_lines: [{ line_total: 30000 }, { line_total: 30000 }, { line_total: 0 }],
    hour_lines: [{ line_total: 113000 }],
  };
  it("always recomputes for template B (no printed subtotals to trust)", () => {
    const out = deriveSubtotals({ bill_type: "template_b", ...lines, subtotal_goods: 51000, subtotal_hours: 122000 });
    expect(out.subtotal_goods).toBe(60000);
    expect(out.subtotal_hours).toBe(113000);
  });
  it("keeps printed subtotals for template A, fills only missing ones", () => {
    const out = deriveSubtotals({ bill_type: "template_a", ...lines, subtotal_goods: 61000, subtotal_hours: 0 });
    expect(out.subtotal_goods).toBe(61000); // printed value is authoritative
    expect(out.subtotal_hours).toBe(113000); // missing → filled from lines
  });
});

describe("validateBillMath", () => {
  const base = {
    merchant: "x", bill_type: "template_a", bill_no: null, customer_phone: null,
    print_count: 1, zone: null, table: null, check_in_at: null, printed_at: null,
    goods_lines: [], hour_lines: [],
  };
  it("passes a consistent bill and a discounted one", () => {
    expect(validateBillMath({ ...base, subtotal_goods: 75000, subtotal_hours: 132000, total: 207000 }).ok).toBe(true);
    // total below subtotals = a discount, normal
    expect(validateBillMath({ ...base, subtotal_goods: 75000, subtotal_hours: 132000, total: 180000 }).ok).toBe(true);
  });
  it("flags a total ABOVE the subtotals (always suspicious)", () => {
    const r = validateBillMath({ ...base, subtotal_goods: 75000, subtotal_hours: 132000, total: 2070000 });
    expect(r.flags).toContain("TOTAL_MISMATCH");
  });
});

describe("billIdempotencyKey", () => {
  it("same bill number → same key, regardless of reprint or OCR spacing noise", () => {
    const a = billIdempotencyKey({ merchant: "Rack & Cue", zone: null, table: "A-17", checkInAt: null, billNo: "500900123", billType: "template_a" });
    const b = billIdempotencyKey({ merchant: "  rack  &  cue ", zone: "ZONE A", table: "A-21", checkInAt: "x", billNo: "500900123", billType: "template_a" });
    expect(a).toBe(b);
  });
  it("namespaces template-B bill numbers so cross-POS collisions are impossible", () => {
    const a = billIdempotencyKey({ merchant: "m", zone: null, table: null, checkInAt: null, billNo: "197092", billType: "template_a" });
    const b = billIdempotencyKey({ merchant: "m", zone: null, table: null, checkInAt: null, billNo: "197092", billType: "template_b" });
    expect(a).not.toBe(b);
  });
  it("falls back to merchant|zone|table|check_in when OCR missed the number", () => {
    const a = billIdempotencyKey({ merchant: "m", zone: "z", table: "t", checkInAt: "2026-08-18T15:34", billNo: null });
    const b = billIdempotencyKey({ merchant: "m", zone: "z", table: "t", checkInAt: "2026-08-18T15:34", billNo: null });
    expect(a).toBe(b);
  });
});

describe("evaluateEligibility", () => {
  const thresholds: AntiFraudThresholds = {
    billMaxAgeHours: 0, lowConfidenceAction: "flag",
    minTotalVnd: 10_000, maxTotalVnd: 50_000_000, ocrConfidenceThreshold: 0.8,
  };
  const base = {
    total: 207000, printedAt: "2026-08-18T17:10", confidence: 0.97, mathOk: true,
    merchant: "Rack & Cue Billiards", expectedMerchants: ["Rack & Cue Billiards"],
    imageHashAlreadyUsed: false, billKeyAlreadyClaimed: false,
    now: new Date("2026-08-18T18:00:00+07:00"),
  };
  it("auto-approves a clean bill", () => {
    expect(evaluateEligibility(base, thresholds)).toEqual({ ok: true, status: "approved", flags: [] });
  });
  it("hard-rejects duplicates and future bills", () => {
    expect(evaluateEligibility({ ...base, billKeyAlreadyClaimed: true }, thresholds)).toMatchObject({ ok: false, code: "BILL_DUPLICATE" });
    expect(evaluateEligibility({ ...base, printedAt: "2026-08-19T17:10" }, thresholds)).toMatchObject({ ok: false, code: "BILL_FUTURE" });
  });
  it("soft-flags low confidence / math mismatch to review instead of crediting", () => {
    const r = evaluateEligibility({ ...base, confidence: 0.5, mathOk: false }, thresholds);
    expect(r).toMatchObject({ ok: true, status: "flagged" });
    if (r.ok) expect(r.flags).toEqual(["LOW_CONFIDENCE", "MATH_MISMATCH"]);
  });
});

describe("parseOcrJson", () => {
  it("coerces Gemini's null-not-omitted numerics instead of failing the parse", () => {
    const r = parseOcrJson(JSON.stringify({
      merchant: "m", bill_type: "template_a", total: 100000, confidence: 0.9,
      print_count: null, subtotal_goods: null, subtotal_hours: null,
      goods_lines: [{ name: "tea", qty: null, unit_price: null, line_total: 100000, discount_pct: null, note: null }],
      hour_lines: [],
    }));
    expect(r.fields.print_count).toBe(1);
    expect(r.fields.goods_lines[0].qty).toBe(1);
    expect(r.fields.subtotal_goods).toBe(100000); // derived from lines
  });
  it("throws ocr_no_json on non-JSON output", () => {
    expect(() => parseOcrJson("sorry, I cannot read this bill")).toThrow("ocr_no_json");
  });
});

describe("parseBillTime", () => {
  it("treats naive bill times as UTC+7 and passes through offsets", () => {
    expect(parseBillTime("2026-08-18T17:10")?.toISOString()).toBe("2026-08-18T10:10:00.000Z");
    expect(parseBillTime("2026-08-18T17:10:00+07:00")?.toISOString()).toBe("2026-08-18T10:10:00.000Z");
    expect(parseBillTime(null)).toBeNull();
  });
});
