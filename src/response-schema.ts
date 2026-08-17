import { ACCEPTED_BILL_TYPES } from "./bill-math";

/**
 * Gemini structured-output schema — constrains DECODING, so the model can only
 * emit syntactically valid JSON in this exact shape.
 *
 * Why this exists: with `responseMimeType: application/json` alone, Flash
 * still free-forms the text and drops tokens on long arrays. On a real
 * 10-item bill it omitted the closing `}` of a goods line (`"note": null`
 * then `,` instead of `},`) in 5 of 6 runs → unparseable JSON → the customer
 * sees "could not read your bill". Constrained decoding removes that whole
 * failure class — not "fewer parse errors", zero, because invalid JSON is no
 * longer in the model's output space.
 *
 * Mirrors `ocrFieldsSchema` (schemas.ts) but in Gemini's OpenAPI subset: only
 * `type` / `properties` / `items` / `required` / `enum` / `nullable`. Numeric
 * fields stay non-required so the model may omit rather than hallucinate one —
 * the zod layer fills defaults, and `deriveSubtotals` recomputes the split.
 */
export const OCR_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    merchant: { type: "string" },
    bill_type: { type: "string", enum: [...ACCEPTED_BILL_TYPES, "other"] },
    bill_no: { type: "string", nullable: true },
    customer_phone: { type: "string", nullable: true },
    print_count: { type: "integer", nullable: true },
    zone: { type: "string", nullable: true },
    table: { type: "string", nullable: true },
    check_in_at: { type: "string", nullable: true },
    printed_at: { type: "string", nullable: true },
    goods_lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          qty: { type: "number", nullable: true },
          unit_price: { type: "integer", nullable: true },
          line_total: { type: "integer", nullable: true },
          discount_pct: { type: "number", nullable: true },
          note: { type: "string", nullable: true },
        },
        required: ["name", "line_total"],
      },
    },
    hour_lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          from: { type: "string", nullable: true },
          to: { type: "string", nullable: true },
          minutes: { type: "integer", nullable: true },
          rate_per_min: { type: "integer", nullable: true },
          line_total: { type: "integer", nullable: true },
        },
        required: ["label", "line_total"],
      },
    },
    subtotal_goods: { type: "integer", nullable: true },
    subtotal_hours: { type: "integer", nullable: true },
    total: { type: "integer" },
    confidence: { type: "number" },
  },
  required: ["merchant", "bill_type", "goods_lines", "hour_lines", "total", "confidence"],
} as const;
