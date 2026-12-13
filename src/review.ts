import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { config } from "./config";
import { db } from "./db";
import { buildMcpServer } from "./mcp";
import { errorClass } from "./telemetry";
import { revokeEbSession } from "./tools";

/**
 * The account directory reviewers (Claude, ChatGPT) sign in to: email +
 * password (REVIEW_EMAIL / REVIEW_PASSWORD_HASH), never a code or Google,
 * because reviewers may not use email codes, magic links or MFA. It holds
 * three months of made-up spending, income, transfers, balances and two
 * budgets, written through the tools themselves so every number is what a
 * real user would get.
 *
 * ensureReviewAccount keeps it usable without anyone watching: it recreates
 * the account a reviewer erased (delete_all_data), rewrites a sample that is
 * missing, unfinished, a week old or from last month (the sample runs up to
 * the day it is written, in the account's New York calendar, so "this month"
 * always holds rows), ends every sign-in when the password changes, and takes
 * the shared password away from an account that is no longer the configured
 * one. It runs after boot, hourly, and at a password sign-in to the configured
 * address. `bun run src/review.ts --reset` rewrites the sample now.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const SEED_DAYS = 90;
const REVIEW_TIMEZONE = "America/New_York";
/** A claim older than this belonged to a process that died mid-write. */
const CLAIM_TTL_MS = 10 * 60 * 1000;
/** A sample older than this is rewritten with fresh dates. */
export const REVIEW_SAMPLE_MAX_AGE_MS = 7 * DAY_MS;

type Row = { date: string; amount: number; category: string; merchant: string; external_id: string };
type Transfer = { date: string; amount: number; to: "Savings" | "Credit card"; note: string };

/** Deterministic, so every reseed looks alike (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cents = (n: number) => Math.round(n * 100) / 100;

/** The calendar date of `d` in the review account's timezone, YYYY-MM-DD. */
const localDate = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: REVIEW_TIMEZONE });

/** The sample rows, dated over the SEED_DAYS up to `now`'s date in New York. */
export function reviewSampleData(now = new Date()): { checking: Row[]; card: Row[]; transfers: Transfer[] } {
  const rnd = random(20261213);
  const pick = <T>(items: T[]): T => items[Math.floor(rnd() * items.length)]!;
  const amount = (min: number, max: number) => cents(min + rnd() * (max - min));
  const checking: Row[] = [];
  const card: Row[] = [];
  const transfers: Transfer[] = [];
  let cardOwed = 0;
  const add = (list: Row[], prefix: string, date: string, amt: number, category: string, merchant: string) => {
    list.push({ date, amount: amt, category, merchant, external_id: `review-${prefix}-${String(list.length + 1).padStart(3, "0")}` });
    if (list === card) cardOwed -= amt;
  };
  // Calendar days counted back from today in New York, on a UTC grid.
  const today = Date.parse(`${localDate(now)}T00:00:00Z`);
  const at = (back: number) => new Date(today - back * DAY_MS).toISOString().slice(0, 10);
  // One-off purchases, spread over the period.
  const oneOff = new Map<number, Array<[Row[], string, number, string, string]>>([
    [70, [[card, "card", -412.6, "travel", "Delta Air Lines"]]],
    [66, [[card, "card", -389, "travel", "Marriott"]]],
    [52, [[card, "card", -89.9, "clothing", "Uniqlo"]]],
    [41, [[checking, "chk", 650, "freelance", "Upwork"]]],
    [33, [[checking, "chk", -40, "health", "Kaiser Permanente"]]],
    [24, [[card, "card", -129.99, "electronics", "Best Buy"]]],
    [17, [[card, "card", -18.75, "pharmacy", "CVS Pharmacy"]]],
    [6, [[card, "card", -24.3, "pharmacy", "CVS Pharmacy"]]],
  ]);

  for (let back = SEED_DAYS; back >= 0; back--) {
    const day = new Date(today - back * DAY_MS);
    const date = day.toISOString().slice(0, 10);
    const dom = day.getUTCDate();
    const dow = day.getUTCDay();

    // Checking: pay, rent, bills, savings, the card bill.
    if (dom === 1 || dom === 15) add(checking, "chk", date, 2850, "salary", "Northwind Labs payroll");
    if (dom === 1) add(checking, "chk", date, -1850, "housing", "Oakwood Apartments");
    if (dom === 8) add(checking, "chk", date, -amount(86, 121), "utilities", "Con Edison");
    if (dom === 2) transfers.push({ date, amount: 500, to: "Savings", note: "Monthly savings" });
    if (dom === 25 && cardOwed > 0) {
      transfers.push({ date, amount: cents(cardOwed), to: "Credit card", note: "Card payment" });
      cardOwed = 0;
    }

    // Card: everyday spending and subscriptions.
    if (dom === 5) add(card, "card", date, -15.49, "subscriptions", "Netflix");
    if (dom === 12) add(card, "card", date, -11.99, "subscriptions", "Spotify");
    if (dom === 20) add(card, "card", date, -2.99, "subscriptions", "iCloud+");
    if (dom === 18) add(card, "card", date, -85, "utilities", "Verizon Wireless");
    if (dom === 23) add(card, "card", date, -32, "personal_care", "Great Clips");
    if (dow === 0 || dow === 3 || (dow === 5 && rnd() < 0.5))
      add(card, "card", date, -amount(28, 145), "groceries", pick(["Trader Joe's", "Whole Foods Market", "Safeway"]));
    if (rnd() < 0.45)
      add(card, "card", date, -amount(9, 68), "restaurants", pick(["Chipotle", "Sweetgreen", "Shake Shack", "Joe's Pizza", "Blue Bottle Coffee"]));
    if (rnd() < 0.3) add(card, "card", date, -amount(12, 34), "transport", "Uber");
    if (dom % 9 === 0) add(card, "card", date, -amount(38, 62), "fuel", "Shell");
    if (dom === 27 && rnd() < 0.7) add(card, "card", date, -31.5, "entertainment", "AMC Theatres");
    for (const [list, prefix, amt, category, merchant] of oneOff.get(back) ?? []) add(list, prefix, at(back), amt, category, merchant);
  }
  return { checking, card, transfers };
}

/** Writes the sample data into an empty account, through the tools. */
export async function seedReviewAccount(userId: string, now = new Date()): Promise<{ records: number }> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(userId, { bankSync: false });
  await server.connect(serverSide);
  const client = new Client({ name: "review-seed", version: "1.0.0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) {
      // The class only: tool errors can quote names and amounts (blind-logs rule).
      const text = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
      throw new Error(`review seed: ${name} failed (${errorClass(text)})`);
    }
  };
  try {
    const data = reviewSampleData(now);
    const start = data.checking[0]!.date < data.card[0]!.date ? data.checking[0]!.date : data.card[0]!.date;
    const dayBefore = new Date(Date.parse(`${start}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
    for (const [name, type, balance] of [["Checking", "bank", 3200], ["Credit card", "card", 0], ["Savings", "bank", 8000]] as const) {
      await call("manage_account", { action: "create", name, type, currency: "USD" });
      await call("manage_account", { action: "set_balance", account: name, amount: balance, date: dayBefore });
    }
    await call("import_transactions", { account: "Checking", transactions: data.checking });
    await call("import_transactions", { account: "Credit card", transactions: data.card });
    for (const t of data.transfers) {
      await call("log_transfer", { amount: t.amount, from_account: "Checking", to_account: t.to, date: t.date, note: t.note });
    }
    await call("set_budget", { amount: 650, category: "groceries" });
    await call("set_budget", { amount: 400, category: "restaurants" });
    return { records: await db.transaction.count({ where: { userId } }) };
  } finally {
    await client.close();
    await server.close();
  }
}

/** The settings a reviewer finds, put back at every rewrite. */
const REVIEW_SETTINGS = () => ({
  baseCurrency: "USD",
  timezone: REVIEW_TIMEZONE,
  currencySetAt: new Date(),
  // The email summary offer counts as made, so test answers stay on the question asked.
  digestOfferedAt: new Date(),
  digest: null,
  digestSentFor: null,
});

/** Ends every sign-in of an account: codes, access and refresh tokens. */
function revokeSignIns(userId: string) {
  return [
    db.oauthCode.deleteMany({ where: { userId } }),
    db.oauthAccessToken.deleteMany({ where: { userId } }),
    db.oauthRefreshToken.deleteMany({ where: { userId } }),
  ];
}

/** Erases a review account's data and usage events (and its sign-ins unless kept), keeping the row. */
async function wipe(userId: string, keepSignIns: boolean): Promise<void> {
  // A bank consent outlives our row: revoked at the bank first, as delete_all_data does.
  const eb = await db.bankConnection.findUnique({ where: { userId_provider: { userId, provider: "enablebanking" } } });
  if (eb?.tokenEnc) await revokeEbSession(eb.tokenEnc);
  await db.$transaction([
    db.transaction.deleteMany({ where: { userId } }),
    db.recurringPayment.deleteMany({ where: { userId } }),
    db.budget.deleteMany({ where: { userId } }),
    db.merchantCategory.deleteMany({ where: { userId } }),
    db.bankConnection.deleteMany({ where: { userId } }),
    db.account.deleteMany({ where: { userId } }), // balance snapshots go with their account
    db.event.deleteMany({ where: { userId } }), // the sample's import counters stay out of the public stats
    ...(keepSignIns ? [] : revokeSignIns(userId)),
  ]);
}

/**
 * Review accounts other than the configured one lose everything: they only
 * ever held the sample, and their password was shared with third parties.
 */
async function retireOtherReviewAccounts(): Promise<void> {
  const stale = await db.user.findMany({
    where: { reviewAccount: true, ...(config.reviewEmail ? { email: { not: config.reviewEmail } } : {}) },
    select: { id: true, email: true },
  });
  for (const u of stale) {
    await wipe(u.id, false);
    await db.user.delete({ where: { id: u.id } });
    console.log(`[review] retired a review account that is no longer configured`);
  }
}

let running: Promise<void> | null = null;

/**
 * Brings the review account to a usable state (see the file header). One run
 * at a time in this process (the hourly tick and a sign-in may ask together),
 * and one writer across processes (the claim below). `force` rewrites the
 * sample even when it is fresh; it waits for a run in progress, never joins it.
 */
export async function ensureReviewAccount(options: { force?: boolean; now?: Date } = {}): Promise<void> {
  if (options.force && running) await running.catch(() => {});
  running ??= ensure(options).finally(() => {
    running = null;
  });
  return running;
}

async function ensure({ force = false, now = new Date() }: { force?: boolean; now?: Date }): Promise<void> {
  await retireOtherReviewAccounts();
  if (!config.reviewEmail || !config.reviewPasswordHash) return;
  const existing = await db.user.findUnique({ where: { email: config.reviewEmail } });
  if (existing && !existing.reviewAccount) {
    // A real account with this address: never put the shared password on it.
    console.error("[review] REVIEW_EMAIL belongs to an existing account that is not a review account: left alone");
    return;
  }
  const user =
    existing ??
    (await db.user.create({
      data: { email: config.reviewEmail, passwordHash: config.reviewPasswordHash, reviewAccount: true, ...REVIEW_SETTINGS() },
    }));
  if (user.passwordHash !== config.reviewPasswordHash) {
    // A new password ends every session the old one opened.
    await db.$transaction([
      db.user.update({ where: { id: user.id }, data: { passwordHash: config.reviewPasswordHash } }),
      ...revokeSignIns(user.id),
    ]);
  }
  const hasRecords = !!(await db.transaction.findFirst({ where: { userId: user.id }, select: { id: true } }));
  const seeded = user.reviewSeededAt;
  const fresh =
    !!seeded && now.getTime() - seeded.getTime() < REVIEW_SAMPLE_MAX_AGE_MS && localDate(seeded).slice(0, 7) === localDate(now).slice(0, 7);
  if (!force && fresh && hasRecords) return;

  // One writer: another process holding a live claim is writing it now.
  const claimed = await db.user.updateMany({
    where: { id: user.id, OR: [{ reviewClaimedAt: null }, { reviewClaimedAt: { lt: new Date(Date.now() - CLAIM_TTL_MS) } }] },
    data: { reviewClaimedAt: new Date() },
  });
  if (claimed.count !== 1) return;
  try {
    await wipe(user.id, true);
    await db.user.update({ where: { id: user.id }, data: { ...REVIEW_SETTINGS(), reviewSeededAt: null } });
    const { records } = await seedReviewAccount(user.id, now);
    await db.user.update({ where: { id: user.id }, data: { reviewSeededAt: now } });
    console.log(`[review] sample written: ${records} records`);
  } finally {
    await db.user.updateMany({ where: { id: user.id }, data: { reviewClaimedAt: null } });
  }
}

if (import.meta.main && process.argv.includes("--reset")) {
  await ensureReviewAccount({ force: true });
  await db.$disconnect();
}
