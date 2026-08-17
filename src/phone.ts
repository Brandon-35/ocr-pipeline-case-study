const VN_PHONE_RE = /^0[0-9]{9}$/;

/**
 * Normalize any way a Vietnamese phone number appears on paper or in input
 * (`+84 903…`, `0903…`, spaced, dotted) to the canonical `0xxxxxxxxx` form.
 * Returns null for anything that is not a valid VN mobile number — including
 * the non-phone card codes some POS templates print on the same line
 * ("KL" = walk-in, short club codes like "8386").
 */
export function normalizePhone(input: string): string | null {
  if (!input) return null;
  const digits = input.replace(/[^\d]/g, "");
  if (!digits) return null;
  let n = digits;
  if (n.startsWith("84") && n.length === 11) n = "0" + n.slice(2);
  if (n.startsWith("840") && n.length === 12) n = n.slice(2);
  if (!n.startsWith("0") && n.length === 9) n = "0" + n;
  if (n.length !== 10) return null;
  if (!VN_PHONE_RE.test(n)) return null;
  return n;
}
