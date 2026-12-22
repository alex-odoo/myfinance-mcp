/**
 * MCC -> MyFinance category, for bank connectors whose rows carry a merchant
 * category code (Enable Banking). The LLM client reviews whatever lands in other.
 */

// Major ranges only: a row the table misses stays in other.
const MCC_MAP: Array<[test: (mcc: number) => boolean, category: string]> = [
  [(m) => m === 5411 || m === 5422 || m === 5451 || m === 5462 || m === 5499, "groceries"],
  [(m) => (m >= 5812 && m <= 5814) || m === 5811, "restaurants"],
  [(m) => m === 5541 || m === 5542 || m === 5983, "fuel"],
  [(m) => (m >= 4111 && m <= 4131) || m === 4121 || m === 4789 || m === 7523, "transport"],
  [(m) => m === 4511 || m === 4722 || (m >= 3000 && m <= 3999) || m === 7011, "travel"],
  [(m) => m === 5912 || m === 5122, "pharmacy"],
  [(m) => (m >= 8011 && m <= 8099), "health"],
  [(m) => (m >= 5611 && m <= 5699) || m === 5651, "clothing"],
  [(m) => m === 5732 || m === 5045 || m === 5734, "electronics"],
  [(m) => m === 7832 || m === 7922 || m === 7994 || m === 7996 || m === 7999, "entertainment"],
  [(m) => m === 8211 || m === 8220 || m === 8299 || m === 5942, "education"],
  [(m) => m === 7230 || m === 7298 || m === 7997, "personal_care"],
  [(m) => m === 4814 || m === 4899 || m === 4900, "utilities"],
];

// Money movement, not spending: wires/money orders, cash disbursement, ATM,
// card-to-card and loan repayments (6012), quasi-cash such as crypto or
// e-wallet top-ups (6051), stored-value loads. No category guess ("other"):
// a 2,000 EUR top-up must not inflate "fees".
const MONEY_MOVEMENT_MCC = new Set([4829, 6010, 6011, 6012, 6051, 6540]);

/** MCC -> category lookup, shared by all bank connectors. */
export function mccCategory(mcc: number): string | undefined {
  if (MONEY_MOVEMENT_MCC.has(mcc)) return undefined;
  for (const [test, category] of MCC_MAP) if (test(mcc)) return category;
  return undefined;
}
