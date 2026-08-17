import { z } from "zod";

// ── Bill line schemas ────────────────────────────────────────────────────────
// Two line tables: goods (food/drinks/rentals) and hours (billed table time).
// A bill can have either or both. We only extract — the loyalty engine splits
// points downstream (hours and goods earn at different rates).

// Gemini (Flash, thinkingBudget:0) frequently emits `null` for a numeric it
// can't read instead of omitting the key, and zod `.default()` only fills
// `undefined` — not `null`. So every OPTIONAL numeric uses `.nullish()` +
// transform to coerce both null AND undefined → its fallback. Without this a
// single null field (e.g. a bill with no reprint counter → print_count:null)
// fails the whole parse and the customer sees "could not read your bill".
export const goodsLineSchema = z.object({
  name: z.string(),
  qty: z.number().nonnegative().nullish().transform((v) => v ?? 1),
  unit_price: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
  line_total: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
  discount_pct: z.number().min(0).max(100).nullish().transform((v) => v ?? 0),
  note: z.string().nullable().default(null),
});

export const hourLineSchema = z.object({
  label: z.string(),
  from: z.string().nullable().default(null),
  to: z.string().nullable().default(null),
  minutes: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
  rate_per_min: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
  line_total: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
});

// Naive local datetime "YYYY-MM-DDTHH:mm" — thermal bills carry no timezone.
const naiveDatetime = z.string().nullable();

export const ocrFieldsSchema = z.object({
  merchant: z.string(),
  // One per branch POS. The venue runs two branches on two different POS
  // vendors, so a customer photo arrives in one of two layouts:
  //   'template_a' — itemized receipt, separate hours/goods tables, printed
  //                  subtotals, bill number + reprint counter.
  //   'template_b' — single service table, no printed subtotals, member phone
  //                  shares a line with non-phone card codes.
  // 'other' → rejected by the processor.
  bill_type: z.string().default("template_a"),
  // POS receipt number — globally unique per physical bill within its POS.
  // The primary idempotency key. Nullable when OCR misses it — falls back to
  // (merchant + zone + table + check_in_at).
  bill_no: z.string().nullable().default(null),
  // Member phone printed on the bill. The loyalty engine requires it to match
  // the logged-in account. Null on anonymous / walk-in bills. NOT the shop's
  // own header phone (that gets filtered downstream).
  customer_phone: z.string().nullable().default(null),
  print_count: z.number().int().nonnegative().nullish().transform((v) => v ?? 1),
  zone: z.string().nullable().default(null),
  table: z.string().nullable().default(null),
  check_in_at: naiveDatetime.default(null),
  printed_at: naiveDatetime.default(null),
  goods_lines: z.array(goodsLineSchema).default([]),
  hour_lines: z.array(hourLineSchema).default([]),
  subtotal_goods: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
  subtotal_hours: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
  total: z.number().int().nonnegative(),
});

export const ocrParseRequestSchema = z.object({
  image_base64: z.string().min(1),
  mime: z.string().default("image/jpeg"),
});

export type GoodsLine = z.infer<typeof goodsLineSchema>;
export type HourLine = z.infer<typeof hourLineSchema>;
export type OcrFields = z.infer<typeof ocrFieldsSchema>;

export type ProviderResult = {
  fields: OcrFields;
  confidence: number;
  raw_text?: string;
};
