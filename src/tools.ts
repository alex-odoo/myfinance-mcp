import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { db, logEvent } from "./db";
import { assertConvertible, convert, prefetchRates, round2, UnknownCurrencyError } from "./fx";
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES } from "./categories";
import { resolveAccount, computeBalance, connectionAccounts, setAccountSync, ACCOUNT_TYPES } from "./accounts";
import { SERVER_VERSION } from "./version";
import { DIGEST_CHOICES, digestAvailable, sendWelcome, startingPoint } from "./digest";
import { DASHBOARD_TOOL_META } from "./ui";
import { approvalInProgress, bankNoticeField, consentPhase } from "./bankNotice";
import { asBaseSwitch, asBaseWriter } from "./baseGate";
import { detectZenHost } from "./zenmoney/client";
import { encryptToken, decryptToken } from "./zenmoney/crypto";
import { syncZenMoney } from "./zenmoney/sync";
import { ebConfigured, ebAspsps, ebStartAuth, ebDeleteSession } from "./enablebanking/client";
import { syncEnableBanking } from "./enablebanking/sync";
import { merchantCategoryMap, normMerchant, rememberMerchantCategory } from "./merchantMemory";
import { stripAttempt, type EbConnectionMeta } from "./enablebanking/sync";
import { CADENCES, foundAfterImport, localToday, recurringOverview, rollForward, type Cadence } from "./recurring";
import type { TxType } from "./generated/prisma/enums";
import { Prisma } from "./generated/prisma/client";
import { accountKind } from "./users";

const ALL_CATEGORIES = new Set<string>([...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES]);

/** A learned merchant category is used only on rows of a type it belongs to. */
function fitsType(category: string | undefined, type: TxType): category is string {
  if (!category) return false;
  if (type === "expense") return (EXPENSE_CATEGORIES as readonly string[]).includes(category);
  if (type === "income") return (INCOME_CATEGORIES as readonly string[]).includes(category);
  return false;
}

/** What a model offers when direct bank sync cannot help: it works for every bank. */
const STATEMENT_PATH =
  "Any bank works without a connection: ask the user to export a statement (CSV or PDF from the bank's app or website, or screenshots of the transaction list), send it in this chat, and import every row with ONE import_transactions call. ZenMoney users can sync with the zenmoney tool.";

// Bank directory searches per user per hour: one script searched 146 times in a day.
const BANK_SEARCHES_PER_HOUR = 20;
const bankSearches = new Map<string, number[]>();
function bankSearchAllowed(userId: string): boolean {
  const now = Date.now();
  const recent = (bankSearches.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= BANK_SEARCHES_PER_HOUR) {
    bankSearches.set(userId, recent);
    return false;
  }
  recent.push(now);
  bankSearches.set(userId, recent);
  if (bankSearches.size > 10_000) bankSearches.clear();
  return true;
}

/**
 * The currency an entry is in, before it is written: its own, else the named
 * account's. Undefined when the entry would take the base currency.
 */
async function entryCurrency(userId: string, currencies: Array<string | undefined>, account?: string): Promise<string | undefined> {
  const given = new Set(currencies.filter((c): c is string => !!c).map((c) => c.toUpperCase()));
  if (given.size > 1) return undefined;
  if (given.size === 1 && currencies.every(Boolean)) return [...given][0];
  if (!account || account.toLowerCase() === "manual") return given.size === 1 ? [...given][0] : undefined;
  const acc = await db.account.findFirst({
    where: { userId, name: { equals: account, mode: "insensitive" } },
    select: { currency: true },
  });
  const all = new Set([...given, ...(acc?.currency ? [acc.currency] : [])]);
  return all.size === 1 ? [...all][0] : undefined;
}

/**
 * A new account starts on EUR/UTC. While no base currency was chosen
 * (currencySetAt null) and nothing is stored yet, the first entry's currency
 * becomes the base: there is no history to reprice, and new users logged
 * pesos, lei and baht that were totalled in euros. Runs as a base switch, so
 * no writer prices against the old base meanwhile. Returns the adopted code.
 */
interface Adoption {
  code: string;
  previous: string;
}

async function adoptFirstCurrency(userId: string, currency: string | undefined): Promise<Adoption | null> {
  if (!currency) return null;
  const user = await getUser(userId);
  if (user.currencySetAt || user.baseCurrency === currency) return null;
  try {
    await assertConvertible(currency);
  } catch {
    return null; // the write itself reports the currency
  }
  return asBaseSwitch(userId, async () => {
    const current = await getUser(userId); // an explicit choice may have run first
    const { count } = await db.user.updateMany({
      where: { id: userId, currencySetAt: null, transactions: { none: {} }, budgets: { none: {} } },
      data: { baseCurrency: currency, currencySetAt: new Date() },
    });
    return count === 1 ? { code: currency, previous: current.baseCurrency } : null;
  });
}

/**
 * Puts the default back when the write that adopted a currency failed: the
 * user's real currency must still be adoptable by the next entry.
 */
async function undoAdoption(userId: string, adopted: Adoption | null): Promise<void> {
  if (!adopted) return;
  await asBaseSwitch(userId, () =>
    db.user.updateMany({
      where: { id: userId, baseCurrency: adopted.code, transactions: { none: {} }, budgets: { none: {} } },
      data: { baseCurrency: adopted.previous, currencySetAt: null },
    })
  ).catch(() => {});
}

/** Runs a write that may have adopted a currency; a failed write undoes the adoption. */
async function adoptingWrite<T>(userId: string, adopted: Adoption | null, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (e) {
    await undoAdoption(userId, adopted);
    throw e;
  }
}

/** What a write tells the model about unsettled settings, until they are settled. */
function setupNote(
  user: { baseCurrency: string; timezone: string; currencySetAt: Date | null },
  adopted: Adoption | null
): { setup?: string } {
  const notes = [
    ...(adopted
      ? [`Base currency set to ${adopted.code} from this first entry, so totals read in ${adopted.code}. If the user thinks in another currency, call update_settings.`]
      : !user.currencySetAt
        ? [`Base currency is still the default ${user.baseCurrency}. Ask the user which currency they think in and call update_settings.`]
        : []),
    ...(user.timezone === "UTC"
      ? ["Timezone is UTC, so 'today' and month boundaries follow UTC. Unless the user lives on UTC, ask where they live and call update_settings with timezone."]
      : []),
  ];
  return notes.length ? { setup: notes.join(" ") } : {};
}

/**
 * What the browsing tools say while nothing is stored. Of 18 sign-ups by
 * 2026-11-11, 8 never saved a record (6 of 7 on ChatGPT): the client set the
 * currency, opened empty lists and described features instead of asking for
 * a first record. The record names its currency: without one it is stored in
 * the base currency.
 */
const FIRST_RECORD_NEXT =
  "No transactions are stored yet. Do not list features: ask the user for one recent purchase (what, how much, in which currency, when) and save it with log_expense including its currency, or ask them to export a statement from their bank's app (CSV, PDF or screenshots) and import every row with ONE import_transactions call.";

/**
 * Users known to hold records: the check below never runs for them again in
 * this process, so an active user pays one query per process for it. Only
 * records are remembered: a budget or a bank link can go away with nothing
 * stored, and one who deletes every record gets no next until a restart.
 */
const hasRecords = new Set<string>();
/** Users seen holding something other than records (a budget, a bank link): rechecked after HOLDS_TTL_MS. */
const holdsSeen = new Map<string, number>();
const HOLDS_TTL_MS = 5 * 60_000;

/**
 * `{ next }` while the account holds nothing a read could show: no record, no
 * balance, no budget, no saved payment, no active bank link, and no bank
 * approval in progress (approvalInProgress, shared with bankNotice; an
 * abandoned one does not count). Never rejects: a
 * read tool must not fail over a hint.
 *
 * Each browsing handler spreads it itself (get_accounts, get_summary,
 * get_transactions, get_trends, get_recurring, get_budget_progress,
 * get_settings, update_settings). Decided on review 2026-11-11, after a pass
 * for a define() wrapper and a pass against it: the handlers that say
 * something else on an empty account (budget, recurring, settings hints) have
 * to read it anyway, and a wrapper re-parsed every result to merge one field.
 * A new browsing tool adds the same spread.
 */
async function firstRecordNext(userId: string): Promise<{ next?: string }> {
  if (hasRecords.has(userId)) return {};
  const seen = holdsSeen.get(userId);
  if (seen && Date.now() - seen < HOLDS_TTL_MS) return {};
  try {
    if (await db.transaction.findFirst({ where: { userId }, select: { id: true } })) {
      if (hasRecords.size >= 100_000) hasRecords.clear();
      hasRecords.add(userId);
      return {};
    }
    const holds = await db.user.findFirst({
      where: {
        id: userId,
        OR: [
          { budgets: { some: {} } },
          { recurringPayments: { some: {} } },
          { accounts: { some: { snapshots: { some: {} } } } },
          { bankConnections: { some: { status: "active" } } },
        ],
      },
      select: { id: true },
    });
    if (holds) {
      if (holdsSeen.size >= 100_000) holdsSeen.clear();
      holdsSeen.set(userId, Date.now());
      return {};
    }
    const pending = await db.bankConnection.findMany({ where: { userId, status: "pending" }, select: { meta: true } });
    return pending.some((c) => approvalInProgress(c.meta)) ? {} : { next: FIRST_RECORD_NEXT };
  } catch {
    return {};
  }
}

/** Records after which a manual logger is offered the email summary. */
const DIGEST_OFFER_AFTER = 10;
const DIGEST_OFFER =
  "After answering, offer once, in one short sentence: a weekly or monthly email with their spending summary (update_settings email_digest=weekly or monthly). Turn it on only after a clear yes.";

/**
 * Claims the account's one offer of the email summary: on the write (or
 * get_summary, for records that came by sync) that finds DIGEST_OFFER_AFTER
 * records, or on any import that wrote rows while the offer is unclaimed. A line in the server instructions was never acted
 * on (0 of 18 users chose by 2026-11-11), and an option inside an import's
 * next step repeated on every import and lost to the budget; the write that
 * crosses the line carries it once, as its own `offer` field. Claimed before
 * the answer leaves: a lost response loses the offer, which beats repeating
 * it. Accounts from before 0.20 get it once as well: the old option inside an
 * import's next step was never taken. `user` is the row the caller already
 * holds. Never rejects.
 */
async function claimDigestOffer(
  user: { id: string; digest: string | null; digestOfferedAt: Date | null },
  imported = false
): Promise<boolean> {
  if (!digestAvailable() || user.digest !== null || user.digestOfferedAt) return false;
  try {
    if (!imported && (await db.transaction.count({ where: { userId: user.id }, take: DIGEST_OFFER_AFTER })) < DIGEST_OFFER_AFTER) {
      return false;
    }
    const { count } = await db.user.updateMany({
      where: { id: user.id, digest: null, digestOfferedAt: null },
      data: { digestOfferedAt: new Date() },
    });
    return count === 1;
  } catch {
    return false;
  }
}

/** `{ offer }` for a write's payload when it claims the email-summary offer. */
async function digestOfferField(
  user: Parameters<typeof claimDigestOffer>[0],
  imported = false
): Promise<{ offer?: string }> {
  return (await claimDigestOffer(user, imported)) ? { offer: DIGEST_OFFER } : {};
}

/**
 * After an import: the biggest categories of what it wrote, and one next
 * step. A user who imported a statement and saw only row counts never came
 * back. On the import that claimed the account's one offer of the email
 * summary (claimDigestOffer), that offer is the step: one step per answer.
 */
function whereItWent(
  user: { baseCurrency: string },
  spent: Map<string, number>,
  recurring: Awaited<ReturnType<typeof foundAfterImport>> = null,
  offerDigest = false
) {
  const total = [...spent.values()].reduce((a, b) => a + b, 0);
  const top = [...spent.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([category, sum]) => ({ category, total: round2(sum), share_pct: total > 0 ? round2((sum / total) * 100) : 0 }));
  return {
    where_it_went: { base_currency: user.baseCurrency, imported_spending: round2(total), top_categories: top },
    ...(recurring ? { recurring_found: recurring } : {}),
    next:
      "Tell the user where the money went (top categories)" +
      (recurring
        ? ` and the recurring payments found in their records (recurring_found${recurring.count ? `: ${recurring.count} repeating, about ${recurring.monthly_total} ${recurring.base_currency} a month` : ""}${recurring.seen_once ? `; subscriptions charged once in these rows: ask how often` : ""}; get_recurring lists them)`
        : "") +
      (offerDigest
        ? ", then make the offer in offer (the email summary) as the one next step; a budget can wait for a later answer."
        : ", then offer ONE next step: a monthly budget for the biggest category (set_budget)" +
          (recurring ? ", saving the recurring payments they confirm (set_recurring)" : "") +
          "."),
  };
}

/**
 * Tools merged into others in 0.18.0. They stay registered and callable (a
 * client keeps the tool list of its last connection, and a call to a name
 * that is gone fails), but tools/list leaves them out (hideTools, mcp.ts).
 */
export const LEGACY_TOOLS: ReadonlySet<string> = new Set([
  "ping", // get_settings
  "get_trends", // get_summary trend_months
  "delete_transaction", // delete_transactions
  "create_account", // manage_account
  "update_account",
  "delete_account",
  "merge_accounts",
  "log_balance",
  "export_profile", // export_data
  "export_transactions",
  "connect_zenmoney", // zenmoney
  "sync_zenmoney",
  "connect_bank", // bank
  "sync_bank",
]);

export interface FinanceToolOptions {
  /** Offer connect_bank and sync_bank (see bankSyncOffered). */
  bankSync: boolean;
}

/** One export call stays a readable tool result (~100 bytes per row). */
const EXPORT_PAGE_ROWS = 2000;
/** get_transactions rows per call. */
const TX_PAGE_MAX = 100;
/** categorize: rows per database transaction, and how many remaining merchants an answer lists. */
const CATEGORIZE_ROWS_PER_TX = 200;
const CATEGORIZE_LIST_NEXT = 30;
/** What categorize may set: an expense category, never other (leave a merchant out instead). */
const SORT_TARGETS: ReadonlySet<string> = new Set(EXPENSE_CATEGORIES.filter((c) => c !== "other"));
/** get_summary says sort_other when this share of a period's spending, and at least this many records, sit in other with a merchant. */
const SORT_OTHER_SHARE = 0.3;
const SORT_OTHER_MIN_RECORDS = 5;
/** get_summary trend_months (get_trends months): the longest trend. */
const TREND_MONTHS_MAX = 24;
/** Saved recurring payments per user. */
const MAX_RECURRING = 100;
/** get_summary by merchant: bank strings carry store numbers, so a year can hold thousands. */
const SUMMARY_MAX_GROUPS = 30;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const currencySchema = z
  .string()
  .length(3)
  .describe("3-letter ISO currency code (EUR, USD, UAH, AED, ...). Omit to use the user's base currency.");

/** JS rolls impossible days forward (2026-09-31 -> Oct 1), so a regex alone stores the wrong day. */
function isCalendarDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const dateSchema = z
  .string()
  .regex(DATE_RE)
  .refine(isCalendarDate, "Not a real calendar date")
  .describe("Date as YYYY-MM-DD. Omit for today.");

const entitySchema = z.enum(["personal", "business"]);

const categoryFilterSchema = z.enum([...ALL_CATEGORIES] as [string, ...string[]]);

const itemsSchema = z
  .array(
    z.object({
      name: z.string(),
      qty: z.number().optional(),
      price: z.number().optional().describe("Line price in the receipt's currency"),
    })
  )
  .describe("Receipt line items, when logging from a receipt photo.");

/** For bank action=status: how to renew a consent that is ending or has ended. */
function renewHint(c: Parameters<typeof consentPhase>[0]): { renew?: string } {
  const phase = consentPhase(c);
  if (!phase) return {};
  const until = ((c.meta ?? {}) as EbConnectionMeta).validUntil?.slice(0, 10);
  return {
    renew: `The consent ${phase === "ended" ? "has ended" : `ends on ${until}`}. Renew with action=start and the same bank_name and country; do NOT disconnect (that drops the link and its per-account settings).`,
  };
}

function text(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

async function getUser(userId: string) {
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) throw new Error("Account not found. Reconnect the MyFinance MCP connector.");
  return user;
}

function todayIn(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
}

function parseDate(s: string): Date {
  return new Date(`${s}T00:00:00.000Z`);
}

/**
 * Direction of a stored row as a statement of `accountId` sees it. Stored
 * amounts are money leaving the row's account for expense and transfer rows
 * (negative = refund / incoming one-legged transfer) and money arriving for
 * income rows; a transfer INTO the account is a credit there.
 */
function directionOf(
  t: { type: TxType; amount: unknown; accountId: string; counterAccountId: string | null },
  accountId: string
): "in" | "out" {
  if (t.type === "transfer" && t.counterAccountId === accountId && t.accountId !== accountId) return "in";
  const amount = Number(t.amount);
  if (t.type === "income") return amount < 0 ? "out" : "in";
  return amount < 0 ? "in" : "out";
}

/**
 * Best-effort Enable Banking session revocation: a rotated TOKEN_ENC_KEY or a
 * damaged token must never keep the user from removing the link or the account.
 */
export async function revokeEbSession(tokenEnc: string): Promise<void> {
  try {
    await ebDeleteSession(decryptToken(tokenEnc));
  } catch (e) {
    console.error("[enablebanking] session revoke failed:", e instanceof Error ? e.message : String(e));
  }
}

/**
 * Budgets that new personal expenses of the CURRENT month just pushed over
 * their cap. Silence over noise: a budget already over before this write stays
 * quiet. `added` = base-currency sums just written, by category.
 */
async function crossedBudgets(user: { id: string; timezone: string }, added: Map<string, number>) {
  if (added.size === 0) return [];
  const budgets = await db.budget.findMany({ where: { userId: user.id } });
  if (budgets.length === 0) return [];
  const range = periodRange(user.timezone);
  const rows = await db.transaction.groupBy({
    by: ["categoryKey"],
    where: { userId: user.id, type: "expense", entity: "personal", occurredAt: { gte: range.start, lt: range.end } },
    _sum: { amountBase: true },
  });
  const spent = new Map(rows.map((r) => [r.categoryKey ?? "other", Number(r._sum.amountBase ?? 0)]));
  const total = [...spent.values()].reduce((a, b) => a + b, 0);
  const addedTotal = [...added.values()].reduce((a, b) => a + b, 0);
  const alerts = [];
  for (const b of budgets) {
    const cap = Number(b.amount);
    const now = b.categoryKey === "overall" ? total : (spent.get(b.categoryKey) ?? 0);
    const before = now - (b.categoryKey === "overall" ? addedTotal : (added.get(b.categoryKey) ?? 0));
    if (before <= cap && now > cap) alerts.push({ budget: b.categoryKey, cap, spent: round2(now), over_by: round2(now - cap) });
  }
  return alerts;
}

/** Base-currency sum of a personal expense dated in the user's current month, by category. */
function budgetDelta(
  user: { timezone: string },
  row: { type: TxType; entity: string; occurredAt: Date; categoryKey: string | null; amountBase: number },
  range = periodRange(user.timezone)
): Map<string, number> {
  const counts =
    row.type === "expense" && row.entity === "personal" && row.occurredAt >= range.start && row.occurredAt < range.end;
  return counts ? new Map([[row.categoryKey ?? "other", row.amountBase]]) : new Map();
}

interface LogInput {
  amount: number;
  currency?: string;
  category?: string;
  merchant?: string;
  note?: string;
  date?: string;
  items?: unknown;
  account?: string;
  entity?: "personal" | "business";
}

async function logTransaction(userId: string, type: TxType, input: LogInput) {
  const user = await getUser(userId);
  const account = await resolveAccount(userId, input.account);
  const currency = (input.currency ?? account.currency ?? user.baseCurrency).toUpperCase();
  const dateStr = input.date ?? todayIn(user.timezone);
  const occurredAt = parseDate(dateStr);

  const { converted, rate } = await convert(input.amount, currency, user.baseCurrency, occurredAt);
  // A merchant the user has categorised before keeps that category when the
  // entry comes without a real one.
  let category = input.category;
  if ((!category || category === "other") && input.merchant) {
    const known = (await merchantCategoryMap(userId, [input.merchant])).get(normMerchant(input.merchant));
    if (fitsType(known, type)) category = known;
  }

  const tx = await db.transaction.create({
    data: {
      userId,
      accountId: account.id,
      type,
      amount: input.amount,
      currency,
      amountBase: converted,
      fxRate: rate,
      categoryKey: category ?? "other",
      merchant: input.merchant,
      note: input.note,
      items: input.items ? (input.items as object) : undefined,
      occurredAt,
      source: input.items ? "receipt" : "manual",
      entity: input.entity ?? account.entity,
    },
  });
  logEvent("logged", userId, { type, source: tx.source });
  // Best-effort: the row is committed, and a failed budget lookup must never
  // report the write as failed (the client would log the expense again).
  const alerts = await crossedBudgets(
    user,
    budgetDelta(user, { type, entity: tx.entity, occurredAt, categoryKey: tx.categoryKey, amountBase: converted })
  ).catch(() => []);
  return {
    id: tx.id,
    type,
    date: dateStr,
    amount: input.amount,
    currency,
    amount_base: converted,
    base_currency: user.baseCurrency,
    category: tx.categoryKey,
    merchant: tx.merchant ?? undefined,
    entity: tx.entity,
    ...(alerts.length ? { budget_alerts: alerts } : {}),
  };
}

/**
 * Rows are dated in the user's timezone (stored as UTC midnight of the local
 * day), so "this month" and "up to today" must come from that timezone too:
 * the server's UTC clock is a day off for hours around every midnight.
 */
function periodRange(timezone: string, period?: string, from?: string, to?: string): { start: Date; end: Date; label: string } {
  const today = todayIn(timezone);
  if (from || to) {
    const start = parseDate(from ?? "1970-01-01");
    const end = new Date(parseDate(to ?? today).getTime() + 86_400_000);
    return { start, end, label: `${from ?? "..."} to ${to ?? "today"}` };
  }
  const p = period ?? today.slice(0, 7);
  if (/^\d{4}$/.test(p)) {
    return { start: parseDate(`${p}-01-01`), end: parseDate(`${Number(p) + 1}-01-01`), label: p };
  }
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(p);
  if (m) {
    const [y, mo] = [Number(m[1]), Number(m[2])];
    const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
    return { start: parseDate(`${p}-01`), end: parseDate(`${next}-01`), label: p };
  }
  throw new Error(`Invalid period "${p}". Use YYYY or YYYY-MM (month 01-12), or from/to dates.`);
}

export function registerFinanceTools(server: McpServer, userId: string, options: FinanceToolOptions): void {
  // Tools that price amounts in the base currency pass the base-switch gate:
  // a switch waits for them and holds new ones until it has committed.
  const pricing =
    <A extends unknown[], R>(handler: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      asBaseWriter(userId, () => handler(...args));

  // Every tool by name, so the merged tools at the bottom run the original
  // handlers. Tools in LEGACY_TOOLS stay registered (and callable) but are
  // not listed: see hideTools in mcp.ts.
  const defs = new Map<string, RegisteredTool>();
  const define = ((name: string, config: never, handler: never) => {
    const tool = server.registerTool(name, config, handler);
    defs.set(name, tool);
    return tool;
  }) as typeof server.registerTool;
  /** Runs a tool by name with its own input checks, as a call to it would. */
  const delegate = async (name: string, args: Record<string, unknown>, extra: unknown): Promise<CallToolResult> => {
    const tool = defs.get(name);
    if (!tool) throw new Error(`${name} is not available for this account.`);
    const parsed = await (tool.inputSchema as z.ZodTypeAny | undefined)?.safeParseAsync(args);
    if (parsed && !parsed.success) {
      throw new Error(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
    }
    const run = tool.handler as unknown as (input: unknown, extra: unknown) => Promise<CallToolResult>;
    return run(parsed ? parsed.data : {}, extra);
  };

  define(
    "ping",
    {
      title: "Ping",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Health check for the MyFinance MCP connection. Returns the signed-in account email - call this when the user asks which account is connected.",
      inputSchema: {},
    },
    async () => {
      const user = await getUser(userId);
      return text({ ok: true, server: "myfinancemcp", version: SERVER_VERSION, user: user.email, time: new Date().toISOString() });
    }
  );

  define(
    "log_expense",
    {
      title: "Log expense",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Record ONE purchase, bill, or receipt. Negative amount = refund to the same category. NEVER use this for bank-statement rows or any batch of 3+ records: use import_transactions with the whole array instead (one-by-one logging hits the per-turn tool limit).",
      inputSchema: {
        amount: z.number().describe("Amount spent in the original currency. Negative = refund."),
        currency: currencySchema.optional(),
        category: z.enum(EXPENSE_CATEGORIES).optional().describe("Omit only if nothing fits; defaults to 'other'."),
        merchant: z.string().optional().describe("Store/service name, e.g. 'Silpo', 'Netflix'."),
        note: z.string().optional(),
        date: dateSchema.optional(),
        items: itemsSchema.optional(),
        account: z.string().optional().describe("Account name (see get_accounts). Default: Manual."),
        entity: entitySchema
          .optional()
          .describe("Override the account's default scope, e.g. a personal dinner paid with the business card."),
      },
    },
    async (input) => {
      const adopted = await adoptFirstCurrency(userId, await entryCurrency(userId, [input.currency], input.account));
      const logged = await adoptingWrite(userId, adopted, pricing(() => logTransaction(userId, "expense", input as LogInput)));
      const after = await getUser(userId);
      return text({ ...logged, ...setupNote(after, adopted), ...(await digestOfferField(after)) });
    }
  );

  define(
    "log_income",
    {
      title: "Log income",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description: "Record incoming money: salary, client payment, gift.",
      inputSchema: {
        amount: z.number().positive().describe("Amount received in the original currency."),
        currency: currencySchema.optional(),
        category: z.enum(INCOME_CATEGORIES).optional().describe("Defaults to 'other'."),
        merchant: z.string().optional().describe("Payer / source, e.g. client or employer name."),
        note: z.string().optional(),
        date: dateSchema.optional(),
        account: z.string().optional().describe("Account name (see get_accounts). Default: Manual."),
        entity: entitySchema
          .optional()
          .describe("Override the account's default scope, e.g. a client payment landing on a personal card."),
      },
    },
    async (input) => {
      const adopted = await adoptFirstCurrency(userId, await entryCurrency(userId, [input.currency], input.account));
      const logged = await adoptingWrite(userId, adopted, pricing(() => logTransaction(userId, "income", input as LogInput)));
      const after = await getUser(userId);
      return text({ ...logged, ...setupNote(after, adopted), ...(await digestOfferField(after)) });
    }
  );

  define(
    "create_account",
    {
      title: "Create account",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Add a money account: bank, card, cash, or investment (brokerage). Transfers between own accounts are then tracked without counting as spending.",
      inputSchema: {
        name: z.string().min(1).max(40).describe("Short name, e.g. 'Revolut', 'Mono black', 'IBKR'."),
        type: z.enum(ACCOUNT_TYPES).describe("cash | bank | card | investment"),
        currency: currencySchema.describe("Main currency of this account."),
        entity: entitySchema
          .optional()
          .describe("Whose money: personal (default) or business. Sets the default scope for this account's transactions."),
      },
    },
    async ({ name, type, currency, entity }) => {
      const existing = await db.account.findMany({ where: { userId } });
      if (existing.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
        throw new Error(`Account "${name}" already exists.`);
      }
      await assertConvertible(currency.toUpperCase());
      const acc = await db.account.create({
        data: { userId, name, type, currency: currency.toUpperCase(), entity: entity ?? "personal" },
      });
      return text({ ok: true, account: acc.name, type: acc.type, currency: acc.currency, entity: acc.entity });
    }
  );

  define(
    "update_account",
    {
      title: "Update account",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Rename an account or change its type, entity or main currency. Transactions keep their history; an entity change only affects future transactions.",
      inputSchema: {
        account: z.string().min(1).describe("Current account name (see get_accounts)."),
        new_name: z.string().min(1).max(40).optional(),
        type: z.enum(ACCOUNT_TYPES).optional(),
        entity: entitySchema.optional(),
        currency: currencySchema.optional().describe("Main currency the balance is shown in."),
      },
    },
    async ({ account, new_name, type, entity, currency }) => {
      if (!new_name && !type && !entity && !currency) {
        throw new Error("Nothing to change. Pass new_name, type, entity or currency.");
      }
      const acc = await resolveAccount(userId, account);
      // Balance snapshots keep their own currency and are converted on read,
      // so a currency change re-expresses the balance instead of relabelling it.
      if (currency) await assertConvertible(currency.toUpperCase());
      if (new_name && new_name.toLowerCase() !== acc.name.toLowerCase()) {
        const siblings = await db.account.findMany({ where: { userId } });
        if (siblings.some((a) => a.id !== acc.id && a.name.toLowerCase() === new_name.toLowerCase())) {
          throw new Error(`Account "${new_name}" already exists.`);
        }
      }
      const updated = await db.account.update({
        where: { id: acc.id },
        data: {
          ...(new_name ? { name: new_name } : {}),
          ...(type ? { type } : {}),
          ...(entity ? { entity } : {}),
          ...(currency ? { currency: currency.toUpperCase() } : {}),
        },
      });
      return text({ ok: true, account: updated.name, type: updated.type, currency: updated.currency, entity: updated.entity });
    }
  );

  define(
    "delete_account",
    {
      title: "Delete one account",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        "Delete ONE money account (see get_accounts) together with its balance snapshots. If it still holds transactions, pass delete_transactions=true to confirm deleting them too. To erase the whole profile use delete_all_data instead.",
      inputSchema: {
        account: z.string().min(1).describe("Account name to delete."),
        delete_transactions: z
          .boolean()
          .optional()
          .describe("Must be true when the account still has transactions."),
      },
    },
    async ({ account, delete_transactions }) => {
      const acc = await resolveAccount(userId, account);
      const txCount = await db.transaction.count({ where: { accountId: acc.id } });
      if (txCount > 0 && delete_transactions !== true) {
        throw new Error(
          `Account "${acc.name}" still has ${txCount} transaction(s). Pass delete_transactions=true to delete them ` +
            `together with the account, or move them first: manage_account action=merge for all of them, update_transaction account=... for single rows.`
        );
      }
      const counterLegs = await db.transaction.count({ where: { userId, counterAccountId: acc.id } });
      // Detach any bank/ZenMoney sync mapping so connectors stop targeting a dead id.
      const connections = await db.bankConnection.findMany({ where: { userId } });
      for (const c of connections) {
        const map = (c.accountMap ?? {}) as Record<string, { accountId: string; enabled: boolean }>;
        let touched = false;
        for (const entry of Object.values(map)) {
          if (entry && entry.accountId === acc.id && entry.enabled) {
            entry.enabled = false;
            touched = true;
          }
        }
        if (touched) {
          await db.bankConnection.update({ where: { id: c.id }, data: { accountMap: map as object } });
        }
      }
      await db.account.delete({ where: { id: acc.id } }); // cascades transactions + snapshots
      logEvent("account_removed", userId, { had_transactions: txCount });
      return text({
        deleted: acc.name,
        transactions_deleted: txCount,
        ...(counterLegs > 0
          ? { note: `${counterLegs} transfer(s) on other accounts pointed to this one; they remain as outgoing transfers.` }
          : {}),
      });
    }
  );

  define(
    "merge_accounts",
    {
      title: "Merge accounts",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        "Merge one account into another: moves all transactions to the target, de-duplicates rows present on both sides (same type, currency, amount and date within dedup_window_days; the row with a bank reference wins and absorbs the other's category), rewrites transfer references, then deletes the source account. Typical use: a hand-made statement-import account and a live bank sync account tracking the same real bank. Run with dry_run=true first and show the counts to the user.",
      inputSchema: {
        source: z.string().min(1).describe("Account to merge FROM (deleted afterwards)."),
        target: z.string().min(1).describe("Account to merge INTO (kept)."),
        dry_run: z.boolean().optional().describe("Preview counts without changing anything."),
        dedup_window_days: z
          .number()
          .int()
          .min(0)
          .max(14)
          .optional()
          .describe("Fuzzy duplicate match window, default 3. 0 = drop only exact bank-reference duplicates."),
      },
    },
    async ({ source, target, dry_run, dedup_window_days }) => {
      const src = await resolveAccount(userId, source);
      const dst = await resolveAccount(userId, target);
      if (src.id === dst.id) throw new Error("source and target are the same account.");
      // Live = pulled by a connection. ZenMoney adopts hand-made accounts
      // without setting provider, so the connection maps are the truth.
      const connections = await db.bankConnection.findMany({ where: { userId } });
      type MapEntry = { accountId: string; enabled: boolean };
      const mappedIds = new Set(
        connections.flatMap((c) =>
          Object.values((c.accountMap ?? {}) as Record<string, MapEntry>)
            .filter((m) => m?.enabled)
            .map((m) => m.accountId)
        )
      );
      const isLive = (a: { id: string; provider: string | null }) => !!a.provider || mappedIds.has(a.id);
      if (isLive(src) && isLive(dst)) {
        throw new Error(
          "Both accounts are live-linked to a bank source; merging two live feeds is not allowed. Disable one side instead (zenmoney or bank action=set_account_sync)."
        );
      }
      const dryRun = dry_run === true;
      const windowMs = (dedup_window_days ?? 3) * 86_400_000;

      const srcRows = await db.transaction.findMany({ where: { accountId: src.id }, orderBy: { occurredAt: "asc" } });
      const dstRows = await db.transaction.findMany({ where: { accountId: dst.id } });
      const dstExt = new Set(dstRows.filter((r) => r.externalId).map((r) => r.externalId as string));
      // Transfers INTO the target are its credits too: a source income row can
      // be the same money arriving (paired by a bank sync, or hand-logged).
      const dstIncoming = await db.transaction.findMany({
        where: { userId, type: "transfer", counterAccountId: dst.id, counterExternalId: null, accountId: { not: src.id } },
      });

      const consumed = new Set<string>();
      const toDelete: string[] = [];
      const toMove: string[] = [];
      const absorb: Array<{ id: string; categoryKey: string }> = [];
      const legStamps: Array<{ id: string; counterExternalId: string }> = [];
      let merged = 0;
      let droppedExact = 0;
      let internalTransfersRemoved = 0;

      const sameMoney = (a: { currency: string; amount: unknown }, cur: string, amount: number) =>
        a.currency === cur && Math.abs(Number(a.amount) - amount) <= 0.011;

      const pending: typeof srcRows = [];
      for (const row of srcRows) {
        // A transfer between source and target becomes a self-transfer after the
        // merge - meaningless, drop it.
        if (row.type === "transfer" && row.counterAccountId === dst.id) {
          toDelete.push(row.id);
          internalTransfersRemoved++;
          continue;
        }
        if (row.externalId && dstExt.has(row.externalId)) {
          toDelete.push(row.id);
          droppedExact++;
          continue;
        }
        pending.push(row);
      }

      const settle = (row: (typeof srcRows)[number], match: (typeof dstRows)[number]) => {
        consumed.add(match.id);
        merged++;
        const targetWins = !!match.externalId || !row.externalId;
        const winner = targetWins ? match : row;
        const loser = targetWins ? row : match;
        toDelete.push(loser.id);
        if (!targetWins) toMove.push(row.id);
        if ((winner.categoryKey === null || winner.categoryKey === "other") && loser.categoryKey && loser.categoryKey !== "other") {
          absorb.push({ id: winner.id, categoryKey: loser.categoryKey });
        }
      };
      const candidatesFor = (row: (typeof srcRows)[number]) =>
        dstRows.filter((d) => !consumed.has(d.id) && d.type === row.type && sameMoney(d, row.currency, Number(row.amount)));

      const unmatched: typeof srcRows = [];
      // Pass 1: same day (merchant agreement preferred) for EVERY row first.
      // Matching in date order with the first row inside the window let
      // recurring same-amount rows at the edge of the target's history steal
      // their neighbours' exact twins and cascade (older rows deleted, newer
      // ones doubled).
      for (const row of pending) {
        if (windowMs === 0) {
          unmatched.push(row);
          continue;
        }
        const sameDay = candidatesFor(row).filter((d) => d.occurredAt.getTime() === row.occurredAt.getTime());
        const match = sameDay.find((d) => (d.merchant ?? "").toLowerCase() === (row.merchant ?? "").toLowerCase()) ?? sameDay[0];
        if (match) settle(row, match);
        else unmatched.push(row);
      }
      // Pass 2: nearest date within the window, then credits that are the
      // receiving leg of a transfer into the target.
      for (const row of unmatched) {
        if (windowMs > 0) {
          const near = candidatesFor(row)
            .filter((d) => Math.abs(d.occurredAt.getTime() - row.occurredAt.getTime()) <= windowMs)
            .sort(
              (a, b) =>
                Math.abs(a.occurredAt.getTime() - row.occurredAt.getTime()) -
                Math.abs(b.occurredAt.getTime() - row.occurredAt.getTime())
            )[0];
          if (near) {
            settle(row, near);
            continue;
          }
          if (row.type === "income" && Number(row.amount) > 0) {
            const leg = dstIncoming.find((t) => {
              if (consumed.has(t.id) || Math.abs(t.occurredAt.getTime() - row.occurredAt.getTime()) > windowMs) return false;
              const received = t.counterAmount !== null && t.counterCurrency;
              return received
                ? t.counterCurrency === row.currency && Math.abs(Number(t.counterAmount) - Number(row.amount)) <= 0.011
                : sameMoney(t, row.currency, Number(row.amount));
            });
            if (leg) {
              consumed.add(leg.id);
              merged++;
              toDelete.push(row.id);
              if (row.externalId) legStamps.push({ id: leg.id, counterExternalId: row.externalId });
              continue;
            }
          }
        }
        toMove.push(row.id);
      }
      for (const d of dstRows) {
        if (d.type === "transfer" && d.counterAccountId === src.id) {
          toDelete.push(d.id);
          internalTransfersRemoved++;
        }
      }

      const deleteSet = new Set(toDelete);
      const counterRefs = await db.transaction.count({
        where: { userId, counterAccountId: src.id, id: { notIn: toDelete } },
      });
      const snapshotsDropped = await db.balanceSnapshot.count({ where: { accountId: src.id } });

      if (!dryRun) {
        await db.$transaction(
          async (px) => {
            await px.transaction.deleteMany({ where: { id: { in: toDelete } } });
            await px.transaction.updateMany({
              where: { id: { in: toMove.filter((id) => !deleteSet.has(id)) } },
              data: { accountId: dst.id },
            });
            for (const a of absorb) {
              await px.transaction.update({ where: { id: a.id }, data: { categoryKey: a.categoryKey } });
            }
            for (const l of legStamps) {
              await px.transaction.update({ where: { id: l.id }, data: { counterExternalId: l.counterExternalId } });
            }
            await px.transaction.updateMany({
              where: { userId, counterAccountId: src.id },
              data: { counterAccountId: dst.id },
            });
            // If the source carried the live bank link, the target inherits it so
            // the feed keeps flowing into the merged account.
            if (src.provider) {
              await px.account.update({
                where: { id: dst.id },
                data: { provider: src.provider, externalId: src.externalId, currency: dst.currency ?? src.currency },
              });
            }
            // Every map entry that targets the source is re-pointed, whatever
            // the account's provider field says: a dangling id makes each later
            // sync of that connection fail on the foreign key.
            for (const c of connections) {
              const map = { ...((c.accountMap ?? {}) as Record<string, MapEntry>) };
              let touched = false;
              for (const entry of Object.values(map)) {
                if (entry && entry.accountId === src.id) {
                  entry.accountId = dst.id;
                  touched = true;
                }
              }
              if (touched) await px.bankConnection.update({ where: { id: c.id }, data: { accountMap: map as object } });
            }
            // Saved recurring payments follow their account into the target
            // (deleting it would set them to Manual).
            await px.recurringPayment.updateMany({ where: { accountId: src.id }, data: { accountId: dst.id } });
            await px.account.delete({ where: { id: src.id } }); // cascades remaining snapshots
          },
          { timeout: 120_000, maxWait: 15_000 }
        );
        logEvent("accounts_merged", userId, { moved: toMove.length, merged, dropped: droppedExact });
      }

      return text({
        ...(dryRun ? { dry_run: true } : {}),
        source: src.name,
        target: dst.name,
        moved: toMove.filter((id) => !deleteSet.has(id)).length,
        merged_duplicates: merged,
        dropped_exact_duplicates: droppedExact,
        internal_transfers_removed: internalTransfersRemoved,
        ...(counterRefs ? { transfer_refs_rewritten: counterRefs } : {}),
        ...(snapshotsDropped ? { snapshots_dropped: snapshotsDropped } : {}),
        ...(dryRun ? {} : { source_deleted: true }),
        note: "Target keeps its own balance snapshots; source snapshots are dropped (two accounts' absolute balances cannot be merged). Anchor with manage_account action=set_balance if the balance looks off.",
      });
    }
  );

  define(
    "get_accounts",
    {
      _meta: DASHBOARD_TOOL_META,
      title: "Accounts & net worth",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "All accounts with computed balances (latest snapshot + tracked flows) and total net worth in the base currency. Optionally filtered to personal or business scope.",
      inputSchema: {
        entity: entitySchema.optional().describe("Only accounts of this scope. Omit for all."),
      },
    },
    async ({ entity }) => {
      const notice = bankNoticeField(userId); // alongside the balances; never rejects
      const empty = firstRecordNext(userId); // likewise
      const user = await getUser(userId);
      const accounts = await db.account.findMany({
        where: { userId, ...(entity ? { entity } : {}) },
        orderBy: { name: "asc" },
      });
      const today = parseDate(todayIn(user.timezone));
      const out = [];
      let netWorth = 0;
      const byEntity: Record<string, number> = {};
      const unpriced: string[] = [];
      for (const a of accounts) {
        // One account in a currency no FX source covers must not hide every
        // other balance: it is listed without a base value and left out of
        // net worth instead of failing the whole tool.
        try {
          const b = await computeBalance(a, user);
          const { converted } = await convert(b.balance, b.currency, user.baseCurrency, today);
          netWorth += converted;
          byEntity[a.entity] = round2((byEntity[a.entity] ?? 0) + converted);
          out.push({
            name: a.name,
            type: a.type,
            entity: a.entity,
            currency: b.currency,
            balance: b.balance,
            balance_base: converted,
            anchored_at: b.anchoredAt,
          });
        } catch (e) {
          unpriced.push(a.name);
          out.push({
            name: a.name,
            type: a.type,
            entity: a.entity,
            currency: a.currency ?? user.baseCurrency,
            balance: null,
            balance_base: null,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      const hints = [
        ...(out.some((a) => a.balance !== null && !a.anchored_at)
          ? ["Accounts without a snapshot show tracked flows only. Anchor real balances with manage_account action=set_balance."]
          : []),
        ...(unpriced.length ? [`Not in net worth (no FX rate available): ${unpriced.join(", ")}.`] : []),
      ];
      return text({
        base_currency: user.baseCurrency,
        net_worth: round2(netWorth),
        ...(entity ? {} : Object.keys(byEntity).length > 1 ? { net_worth_by_entity: byEntity } : {}),
        accounts: out,
        hint: hints.length ? hints.join(" ") : undefined,
        ...(await notice),
        ...(await empty),
      });
    }
  );

  define(
    "log_transfer",
    {
      title: "Log transfer",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Move money between OWN accounts: card to brokerage, cash withdrawal, currency exchange. Never counted as spending or income.",
      inputSchema: {
        amount: z.number().positive().describe("Amount leaving the source account."),
        currency: currencySchema.optional().describe("Default: source account currency."),
        from_account: z.string(),
        to_account: z.string(),
        received_amount: z.number().positive().optional().describe("Amount arriving, for cross-currency transfers."),
        received_currency: currencySchema
          .optional()
          .describe("Currency arriving, for cross-currency transfers. Default: the destination account's currency."),
        note: z.string().optional(),
        date: dateSchema.optional(),
      },
    },
    pricing(async ({ amount, currency, from_account, to_account, received_amount, received_currency, note, date }) => {
      const user = await getUser(userId);
      const from = await resolveAccount(userId, from_account);
      const to = await resolveAccount(userId, to_account);
      if (from.id === to.id) throw new Error("from_account and to_account must differ.");
      const cur = (currency ?? from.currency ?? user.baseCurrency).toUpperCase();
      const dateStr = date ?? todayIn(user.timezone);
      const occurredAt = parseDate(dateStr);
      const fx = await convert(amount, cur, user.baseCurrency, occurredAt);
      // counterAmount and counterCurrency travel together (balances pair them):
      // a received currency without an amount is priced at the day's rate, and
      // a received amount needs a currency the destination can supply.
      let recvCurrency = received_currency?.toUpperCase() ?? (received_amount !== undefined ? (to.currency ?? undefined) : undefined);
      let recvAmount = received_amount;
      if (recvAmount !== undefined && !recvCurrency) {
        throw new Error(`received_amount needs received_currency: account "${to.name}" has no currency.`);
      }
      if (recvCurrency && recvAmount === undefined) {
        if (recvCurrency === cur) recvCurrency = undefined;
        else recvAmount = (await convert(amount, cur, recvCurrency, occurredAt)).converted;
      }
      const tx = await db.transaction.create({
        data: {
          userId,
          accountId: from.id,
          type: "transfer",
          amount,
          currency: cur,
          amountBase: fx.converted,
          fxRate: fx.rate,
          note,
          occurredAt,
          entity: from.entity,
          counterAccountId: to.id,
          counterAmount: recvAmount,
          counterCurrency: recvAmount !== undefined ? recvCurrency : undefined,
        },
      });
      logEvent("logged", userId, { type: "transfer" });
      return text({
        id: tx.id,
        transfer: `${from.name} -> ${to.name}`,
        date: dateStr,
        sent: { amount, currency: cur },
        received: recvAmount !== undefined ? { amount: recvAmount, currency: tx.counterCurrency } : undefined,
        ...(received_amount === undefined && recvAmount !== undefined ? { note: "Received amount estimated at the day's rate." } : {}),
      });
    })
  );

  define(
    "log_balance",
    {
      title: "Log balance snapshot",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Anchor an account's REAL balance at end of a date (from the bank app). Balances are then snapshot + later flows.",
      inputSchema: {
        account: z.string(),
        amount: z.number().describe("Actual balance shown by the bank/broker."),
        currency: currencySchema.optional().describe("Default: account currency."),
        date: dateSchema.optional().describe("Balance as of end of this date. Default: today."),
      },
    },
    async ({ account, amount, currency, date }) => {
      const user = await getUser(userId);
      const acc = await resolveAccount(userId, account);
      const cur = (currency ?? acc.currency ?? user.baseCurrency).toUpperCase();
      await assertConvertible(cur);
      const asOf = parseDate(date ?? todayIn(user.timezone));
      if (!acc.currency) await db.account.update({ where: { id: acc.id }, data: { currency: cur } });
      // createdAt doubles as "when the user stated this balance": a same-day
      // snapshot must count cash rows logged after it (computeBalance).
      await db.balanceSnapshot.upsert({
        where: { accountId_asOf: { accountId: acc.id, asOf } },
        update: { amount, currency: cur, createdAt: new Date() },
        create: { userId, accountId: acc.id, amount, currency: cur, asOf },
      });
      return text({ ok: true, account: acc.name, balance: amount, currency: cur, as_of: asOf.toISOString().slice(0, 10) });
    }
  );

  define(
    "import_transactions",
    {
      title: "Bulk import",
      // destructive: besides adding rows it rewrites existing ones (merges a
      // hand-logged twin onto the bank account, stamps dedup keys).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Import bank-statement / statement-screenshot rows in bulk. ALWAYS send the ENTIRE statement as ONE call with the full transactions array (up to 500 rows) - never split into chunks, never log rows one-by-one via log_expense. If one statement truly cannot fit in a single call, EVERY row of EVERY chunk must carry external_id (bank reference; or a statement-scoped row id such as '2026-09:r017' - bare row numbers repeat in every statement) - rows without external_id are keyed by amount+date+occurrence WITHIN one call, so identical rows arriving in different calls are indistinguishable from re-imports. Safe to re-run: keyed rows are skipped, a hand-logged twin is merged into the bank row instead of duplicating, and repeated purchases (same merchant and amount on different days, or twice the same day) import normally. Unknown categories become 'other'. Pass statement_total to get a reconciliation check. Sign convention: negative amount = money out, positive = money in.",
      inputSchema: {
        account: z.string().optional().describe("Target account name. Default: Manual."),
        statement_total: z
          .number()
          .optional()
          .describe("Signed sum of ALL rows in the source statement, for reconciliation."),
        dry_run: z
          .boolean()
          .optional()
          .describe("Preview only: report what would be imported/skipped/merged without writing anything."),
        transactions: z
          .array(
            z.object({
              date: dateSchema,
              amount: z.number().describe("Signed: negative = expense/out, positive = income/in."),
              currency: currencySchema.optional(),
              type: z.enum(["expense", "income", "transfer"]).optional().describe("Override sign-based detection."),
              category: z.string().optional(),
              merchant: z.string().optional(),
              note: z.string().optional(),
              external_id: z
                .string()
                .optional()
                .describe("Bank transaction reference - the strongest dedup key. Without one, a statement-scoped row id ('2026-09:r017'). If absent, the server derives a stable key from amount + date + position."),
              force: z
                .boolean()
                .optional()
                .describe("Import even if a similar row exists. Use ONLY when a previous response's hint asked to re-send this row. Exact external_id duplicates are still skipped."),
              entity: entitySchema
                .optional()
                .describe("Scope override for THIS row, e.g. a personal dinner inside a business-account statement. Default: the account's entity."),
            })
          )
          .min(1)
          .max(500),
      },
    },
    async (args) => {
      let adopted =
        args.dry_run === true
          ? null
          : await adoptFirstCurrency(userId, await entryCurrency(userId, args.transactions.map((t) => t.currency), args.account));
      const result = await adoptingWrite(userId, adopted, pricing(async () => {
        const { account, statement_total, dry_run, transactions } = args;
        const user = await getUser(userId);
        const acc = await resolveAccount(userId, account);
        const dryRun = dry_run === true;
        // The user's own category per merchant (learned from their edits), for
        // rows that arrive without a usable category.
        const learned = await merchantCategoryMap(userId, transactions.map((t) => t.merchant));
        // Base-currency spending of the rows this call wrote, for "where it went".
        const spentByCategory = new Map<string, number>();
        let imported = 0;
        let merged = 0;
        let coerced = 0;
        let rowsSum = 0;
        let noIdSkips = 0;
        let idConflicts = 0;
        const skipped: Array<{ row: number; reason: string; existing_id?: string; currency?: string }> = [];
        const budgetAdded = new Map<string, number>();

        const normalize = (s?: string | null) => (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
        const SYN_PREFIX = "fmcp:";
        const isRealId = (id?: string | null): id is string => !!id && !id.startsWith(SYN_PREFIX);
        // Filler references ('', 'N/A', '-') are no reference: the first stored
        // row would otherwise swallow every later row carrying the same filler.
        const realRef = (id?: string) => {
          const t = id?.trim();
          return t && !/^(n\/?a|none|null|-+|0+)$/i.test(t) ? t : undefined;
        };
        const DAY_MS = 86_400_000;

        // The statement itself is the source of truth: rows inserted by THIS call are
        // never dedup candidates (two identical rides on one day = two real rides),
        // and each pre-existing row can absorb at most one statement row.
        const createdIds = new Set<string>();
        const usedCandidates = new Set<string>();
        // Rows without a bank reference get a deterministic synthetic key
        // (amount + currency + date + occurrence counter, YNAB pattern), so re-importing
        // the same statement stays idempotent even when merchant wording drifts
        // between extractions. Counted per row SENT, not per row imported.
        const occurrence = new Map<string, number>();
        // A merged hand-logged row keeps an entity the user set explicitly (one
        // that differs from its own account's default), e.g. a personal dinner
        // paid with the business card.
        const accountEntity = new Map(
          (await db.account.findMany({ where: { userId }, select: { id: true, entity: true } })).map((a) => [a.id, a.entity])
        );
        // A currency no FX source publishes is skipped per row and reported
        // instead of aborting the statement half-way with the earlier rows
        // written. An outage is not "unsupported": those rows fail per row as
        // fx_unavailable and the hint says to re-run later.
        const unsupported = new Set<string>();
        for (const c of new Set(transactions.map((r) => (r.currency ?? acc.currency ?? user.baseCurrency).toUpperCase()))) {
          if (c === user.baseCurrency) continue;
          await assertConvertible(c).catch((e: unknown) => {
            if (e instanceof UnknownCurrencyError) unsupported.add(c);
            else throw e;
          });
        }

        // Dedup candidates for the whole statement in two queries (its span +-2
        // days), filtered per row in memory: one query per row each made a 500-row
        // statement cost ~2,000 round trips. Rows this call touches are excluded
        // through createdIds/usedCandidates, so the snapshot stays valid.
        const times = transactions.map((r) => parseDate(r.date).getTime());
        const span = { gte: new Date(Math.min(...times) - 2 * DAY_MS), lte: new Date(Math.max(...times) + 2 * DAY_MS) };
        const pool = await db.transaction.findMany({
          where: {
            userId,
            currency: { in: [...new Set(transactions.map((r) => (r.currency ?? acc.currency ?? user.baseCurrency).toUpperCase()))] },
            occurredAt: span,
            OR: [
              { source: { in: ["manual", "receipt"] }, externalId: null },
              { accountId: acc.id, externalId: { not: null } },
            ],
          },
        });
        const legPool = await db.transaction.findMany({
          where: { userId, type: "transfer", counterAccountId: acc.id, counterExternalId: null, accountId: { not: acc.id }, occurredAt: span },
        });
        const monthRange = periodRange(user.timezone);
        // A year of statement rows in another currency: their rates in one request per source, not one per day.
        if (!dryRun) {
          await prefetchRates(
            transactions.map((r) => ({ currency: (r.currency ?? acc.currency ?? user.baseCurrency).toUpperCase(), date: parseDate(r.date) })),
            user.baseCurrency
          );
        }

        for (const [idx, row] of transactions.entries()) {
          rowsSum += row.amount;
          const cur = (row.currency ?? acc.currency ?? user.baseCurrency).toUpperCase();
          const occurredAt = parseDate(row.date);
          const type: TxType = row.type ?? (row.amount < 0 ? "expense" : "income");
          const amountSigned = round2(row.amount);
          const amountAbs = Math.abs(amountSigned);
          const direction = amountSigned < 0 ? "out" : "in";
          // Stored amount = money LEAVING the account for expense and transfer
          // rows (a refund is a negative expense, an incoming one-legged transfer
          // a negative transfer) and money ARRIVING for income: the statement's
          // sign survives an explicit type instead of being dropped by abs().
          const stored = type === "income" ? amountSigned : -amountSigned;

          if (unsupported.has(cur)) {
            skipped.push({ row: idx + 1, reason: "unsupported_currency", currency: cur });
            continue;
          }

          const ref = realRef(row.external_id);
          const occKey = `${amountSigned}:${cur}:${row.date}`;
          const occ = (occurrence.get(occKey) ?? 0) + 1;
          occurrence.set(occKey, occ);
          let externalId = ref ?? `${SYN_PREFIX}${occKey}:${occ}`;

          let byExt = await db.transaction.findFirst({
            where: { accountId: acc.id, externalId },
          });
          // A reference that reappears on a clearly different transaction (more
          // than 3 days apart, or the opposite direction) is a reused id, e.g.
          // statement row numbers restarting every month: keep it, scoped by date.
          if (
            byExt &&
            ref &&
            (Math.abs(byExt.occurredAt.getTime() - occurredAt.getTime()) > 3 * DAY_MS ||
              directionOf(byExt, acc.id) !== direction)
          ) {
            idConflicts++;
            externalId = `${ref}@${row.date}`;
            byExt = await db.transaction.findFirst({ where: { accountId: acc.id, externalId } });
          }
          if (byExt) {
            if (!ref) noIdSkips++;
            skipped.push({
              row: idx + 1,
              reason: ref ? "external_id_exists" : "already_imported",
              existing_id: byExt.id,
            });
            continue;
          }
          // This row may live on as the absorbed leg of a merged transfer
          // (update_transaction counter_transaction_id): its external id moved to
          // counterExternalId and its account to counterAccountId.
          const asLeg = await db.transaction.findFirst({
            where: { userId, counterAccountId: acc.id, counterExternalId: externalId },
          });
          if (asLeg) {
            if (!ref) noIdSkips++;
            skipped.push({ row: idx + 1, reason: "merged_transfer_leg", existing_id: asLeg.id });
            continue;
          }

          const inWindow = (c: { occurredAt: Date }) => Math.abs(c.occurredAt.getTime() - occurredAt.getTime()) <= 2 * DAY_MS;
          const byNearest = <T extends { occurredAt: Date }>(a: T, b: T) =>
            Math.abs(a.occurredAt.getTime() - occurredAt.getTime()) - Math.abs(b.occurredAt.getTime() - occurredAt.getTime());

          // Candidates: hand-logged rows not yet confirmed by any statement or
          // feed (any account: manual entries default to the Manual account), and
          // this account's already-confirmed rows. Same currency, amount and
          // DIRECTION: a refund must never absorb the purchase it refunds.
          // force = the hint-driven recovery path: the model confirmed this row
          // is new, so only the exact-key checks above apply.
          const candidates = row.force
            ? []
            : pool.filter(
                (c) =>
                  c.currency === cur &&
                  inWindow(c) &&
                  !createdIds.has(c.id) &&
                  !usedCandidates.has(c.id) &&
                  Math.abs(Math.abs(Number(c.amount)) - amountAbs) <= 0.009 &&
                  directionOf(c, acc.id) === direction
              );
          const rm = normalize(row.merchant);

          // Already-confirmed rows of this account first (exact evidence beats
          // fuzzy, and a row already booked here wins over a transfer leg of
          // another account): same day only. Two REAL bank references that
          // differ mean distinct transactions no matter how similar the rows
          // look. Same-merchant candidates are preferred, but merchant wording
          // drifts between exports, so any remaining same-day same-amount row
          // still counts as the twin.
          const bankPool = candidates.filter(
            (c) =>
              c.externalId !== null &&
              c.occurredAt.getTime() === occurredAt.getTime() &&
              !(isRealId(ref) && isRealId(c.externalId))
          );
          const bankTwin = bankPool.find((c) => normalize(c.merchant) === rm) ?? bankPool[0];
          if (bankTwin) {
            usedCandidates.add(bankTwin.id);
            // Self-heal: stamp the dedup key on legacy/synthetic rows so the next
            // re-run matches by key directly instead of by day+amount.
            if (!dryRun && !isRealId(bankTwin.externalId)) {
              await db.transaction.update({ where: { id: bankTwin.id }, data: { externalId } });
            }
            if (!ref) noIdSkips++;
            skipped.push({ row: idx + 1, reason: "already_imported", existing_id: bankTwin.id });
            continue;
          }

          // A credit can be the RECEIVING leg of a transfer already on record
          // (hand-logged, or paired by a bank sync, in any sending currency): it
          // confirms that transfer instead of becoming a new income.
          if (direction === "in" && !row.force) {
            const leg = legPool
              .filter((c) => {
                if (!inWindow(c) || usedCandidates.has(c.id)) return false;
                const received = c.counterAmount !== null && c.counterCurrency;
                const legCur = received ? c.counterCurrency : c.currency;
                const legAmount = Number(received ? c.counterAmount : c.amount);
                return legCur === cur && Math.abs(legAmount - amountAbs) <= 0.009;
              })
              .sort(byNearest)[0];
            if (leg) {
              usedCandidates.add(leg.id);
              if (!dryRun) await db.transaction.update({ where: { id: leg.id }, data: { counterExternalId: externalId } });
              merged++;
              skipped.push({ row: idx + 1, reason: "transfer_leg_matched", existing_id: leg.id });
              continue;
            }
          }

          // Hand-logged twin (fuzzy merchant, +-2 days): merge instead of skip - the
          // bank feed confirms the entry, so it moves to the real account and gains
          // the dedup key, which also takes it out of the fuzzy pool for good.
          const manualTwin = candidates
            .filter((c) => {
              if (c.externalId !== null) return false;
              // Only a transfer leaving THIS account can be the twin of a debit:
              // a transfer between two other accounts is a different money
              // movement even at the same amount and day (Wise -> Mono EUR -> Mono
              // UAH hops), and receiving legs were matched above.
              if (c.type === "transfer" && c.accountId !== acc.id) return false;
              // A row the recurring scheduler logged carries the user's own
              // name ("Rent"), not the bank's ("LANDLORD SL"): the same amount
              // within the window is its charge.
              if (c.recurringId !== null) return true;
              const cm = normalize(c.merchant);
              if (rm && cm) return cm.includes(rm) || rm.includes(cm);
              // no merchant info to compare: only exact same day counts as duplicate (conservative)
              return c.occurredAt.getTime() === occurredAt.getTime();
            })
            .sort(byNearest)[0];
          if (manualTwin) {
            usedCandidates.add(manualTwin.id);
            if (!dryRun) {
              // User-entered category, note and date stay; so does an entity the
              // user set explicitly on the row.
              const explicitEntity = manualTwin.entity !== accountEntity.get(manualTwin.accountId);
              await db.transaction.update({
                where: { id: manualTwin.id },
                data: {
                  accountId: acc.id,
                  externalId,
                  entity: row.entity ?? (explicitEntity ? manualTwin.entity : acc.entity),
                },
              });
            }
            merged++;
            skipped.push({ row: idx + 1, reason: "manual_twin_merged", existing_id: manualTwin.id });
            continue;
          }

          let category = row.category;
          if (type !== "transfer" && (!category || category === "other" || !ALL_CATEGORIES.has(category))) {
            const known = row.merchant ? learned.get(normMerchant(row.merchant)) : undefined;
            if (fitsType(known, type)) {
              category = known;
            } else {
              if (category && !ALL_CATEGORIES.has(category)) coerced++;
              category = "other";
            }
          }

          if (!dryRun) {
            let fx;
            try {
              fx = await convert(stored, cur, user.baseCurrency, occurredAt);
            } catch {
              // Rates for this date unavailable (all sources down, nothing cached
              // within a week): report the row, keep importing the rest.
              skipped.push({ row: idx + 1, reason: "fx_unavailable", currency: cur });
              continue;
            }
            const created = await db.transaction.create({
              data: {
                userId,
                accountId: acc.id,
                type,
                amount: stored,
                currency: cur,
                amountBase: fx.converted,
                fxRate: fx.rate,
                categoryKey: type === "transfer" ? null : category,
                merchant: row.merchant,
                note: row.note,
                occurredAt,
                source: "bank",
                externalId,
                entity: row.entity ?? acc.entity,
              },
            });
            createdIds.add(created.id);
            if (type === "expense") spentByCategory.set(category ?? "other", (spentByCategory.get(category ?? "other") ?? 0) + fx.converted);
            for (const [k, v] of budgetDelta(
              user,
              { type, entity: created.entity, occurredAt, categoryKey: created.categoryKey, amountBase: fx.converted },
              monthRange
            )) {
              budgetAdded.set(k, (budgetAdded.get(k) ?? 0) + v);
            }
          }
          imported++;
        }

        rowsSum = round2(rowsSum);
        const diff = statement_total !== undefined ? round2(statement_total - rowsSum) : undefined;
        logEvent("bank_imported", userId, { imported, duplicates: skipped.length, merged, dry_run: dryRun });
        const SKIP_REPORT_CAP = 100;
        const unpriced = skipped.filter((s) => s.reason === "unsupported_currency");
        const fxDown = skipped.filter((s) => s.reason === "fx_unavailable");
        const hints = [
          ...(noIdSkips > 0
            ? [
                `${noIdSkips} row(s) without external_id matched existing records by derived key (amount+date+occurrence). If they are re-imported rows, this is correct. If they are NEW rows (e.g. this call is a continuation chunk of a statement with several identical rows), re-send ONLY those rows with an explicit external_id (bank reference or statement-scoped row id) and force=true.`,
              ]
            : []),
          ...(idConflicts > 0
            ? [
                `${idConflicts} row(s) reused an external_id that already belongs to a different transaction (e.g. statement row numbers restart every statement); they were imported under a date-scoped key. Use statement-scoped ids such as '2026-09:r017'.`,
              ]
            : []),
          ...(unpriced.length > 0
            ? [
                `${unpriced.length} row(s) were NOT imported: no exchange rate source publishes ${[...new Set(unpriced.map((s) => s.currency))].join(", ")}. Every other ISO currency (about 150) is supported; these codes have no published rate.`,
              ]
            : []),
          ...(fxDown.length > 0
            ? [
                `${fxDown.length} row(s) were NOT imported: exchange rates are temporarily unavailable. Re-run the same import later; rows already imported are skipped.`,
              ]
            : []),
        ];
        const alerts = await crossedBudgets(user, budgetAdded).catch(() => []); // best-effort, rows are written
        const offer = !dryRun && imported > 0 ? await digestOfferField(user, true) : {};
        return {
          account: acc.name,
          ...(dryRun ? { dry_run: true } : {}),
          imported,
          ...(alerts.length ? { budget_alerts: alerts } : {}),
          duplicates_skipped: skipped.length - unpriced.length - fxDown.length,
          manual_twins_merged: merged,
          unknown_categories_coerced_to_other: coerced,
          ...(unpriced.length + fxDown.length > 0 ? { not_imported_no_fx_rate: unpriced.length + fxDown.length } : {}),
          ...(idConflicts > 0 ? { external_id_conflicts: idConflicts } : {}),
          rows_sum: rowsSum,
          statement_total,
          reconciliation:
            statement_total === undefined ? "not_checked" : Math.abs(diff!) < 0.01 ? "ok" : `MISMATCH by ${diff}`,
          ...(skipped.length > 0 ? { skipped: skipped.slice(0, SKIP_REPORT_CAP) } : {}),
          ...(skipped.length > SKIP_REPORT_CAP ? { skipped_not_listed: skipped.length - SKIP_REPORT_CAP } : {}),
          ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
          ...(spentByCategory.size > 0
            ? whereItWent(user, spentByCategory, dryRun ? null : await foundAfterImport(user).catch(() => null), !!offer.offer)
            : {}),
          ...offer,
        };
      }));
      // Nothing written (every row skipped): the statement did not set the base.
      if (adopted && result.imported === 0) {
        await undoAdoption(userId, adopted);
        adopted = null;
      }
      return text({ ...result, ...setupNote(await getUser(userId), adopted) });
    }
  );

  define(
    "get_summary",
    {
      _meta: DASHBOARD_TOOL_META,
      title: "Spending summary",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Totals for a period, computed server-side in the user's base currency. Breaks down expenses (default) or income: 'how much did I spend on X in July', 'what does my June income consist of'. Supports category drill-down (category=subscriptions + group_by=merchant), exclusions (exclude_categories), week-by-week views (group_by=week), comparison with the period before (compare=previous: 'how does this week compare to last week') and totals in another currency (currency=USD).",
      inputSchema: {
        period: z.string().optional().describe("YYYY-MM or YYYY. Defaults to the current month."),
        from: dateSchema.optional(),
        to: dateSchema.optional(),
        type: z
          .enum(["expense", "income"])
          .optional()
          .describe("Which side the groups break down. Default: expense. Use income for 'where does my income come from'."),
        group_by: z.enum(["category", "merchant", "month", "week"]).optional().describe("Default: category. week = Monday-to-Sunday weeks."),
        compare: z
          .enum(["previous"])
          .optional()
          .describe(
            "previous: also return the period before (the previous month, year or same-length window; for a period still running, the same number of days of the one before) and each category's or merchant's change."
          ),
        currency: z
          .string()
          .length(3)
          .optional()
          .describe("Report in this currency instead of the base: every record is converted at its own date's rate (e.g. USD totals for peso spending)."),
        category: categoryFilterSchema.optional().describe("Only this category, e.g. subscriptions with group_by=merchant to see what the subscriptions consist of."),
        exclude_categories: z
          .array(categoryFilterSchema)
          .optional()
          .describe("Drop these categories from totals and groups, e.g. ['business'] for personal stats without business-categorized records."),
        entity: entitySchema.optional().describe("personal or business only. Omit for everything."),
        trend_months: z
          .number()
          .int()
          .min(2)
          .optional()
          .describe(`Month-by-month expense and income for the last N months (at most ${TREND_MONTHS_MAX}) instead of one period (optionally one expense category or one entity): 'how did my spending change since spring'.`),
      },
    },
    async ({ period, from, to, type, group_by, category, exclude_categories, entity, compare, currency, trend_months }, extra) => {
      if (trend_months !== undefined) {
        const unsupported = Object.entries({ period, from, to, type, group_by, exclude_categories, compare, currency })
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k);
        if (unsupported.length) throw new Error(`trend_months works with category (an expense category) and entity only; drop ${unsupported.join(", ")}.`);
        if (category && !(EXPENSE_CATEGORIES as readonly string[]).includes(category)) {
          throw new Error("trend_months follows expenses: category must be an expense category.");
        }
        return delegate("get_trends", { months: trend_months, category, entity }, extra);
      }
      const notice = bankNoticeField(userId); // alongside the period queries; never rejects
      const empty = firstRecordNext(userId); // likewise
      const user = await getUser(userId);
      const range = periodRange(user.timezone, period, from, to);
      const target = currency?.toUpperCase();
      const convertTo = target && target !== user.baseCurrency ? target : undefined;
      if (convertTo) await assertConvertible(convertTo);
      // base -> report currency at each record's own date: every distinct day
      // is priced once, a few at a time, before the rows are summed.
      const dayRates = new Map<string, number>();
      const priceDays = async (dates: Date[]) => {
        if (!convertTo) return;
        const todo = [...new Map(dates.map((d) => [d.toISOString().slice(0, 10), d])).entries()].filter(([k]) => !dayRates.has(k));
        for (let i = 0; i < todo.length; i += 8) {
          await Promise.all(
            todo.slice(i, i + 8).map(async ([k, d]) => dayRates.set(k, (await convert(1, user.baseCurrency, convertTo, d)).rate))
          );
        }
      };
      const valueOf = (r: { amountBase: unknown; occurredAt: Date }) =>
        convertTo ? Number(r.amountBase) * dayRates.get(r.occurredAt.toISOString().slice(0, 10))! : Number(r.amountBase);
      const groupedType = type ?? "expense";
      const weekOf = (d: Date) => {
        const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
        return monday.toISOString().slice(0, 10);
      };
      const key = (r: { categoryKey: string | null; merchant: string | null; occurredAt: Date }) =>
        group_by === "merchant"
          ? (r.merchant ?? "(no merchant)")
          : group_by === "month"
            ? r.occurredAt.toISOString().slice(0, 7)
            : group_by === "week"
              ? weekOf(r.occurredAt)
              : (r.categoryKey ?? "other");

      const summarize = async (start: Date, end: Date) => {
        const rows = await db.transaction.findMany({
          where: {
            userId,
            occurredAt: { gte: start, lt: end },
            type: { not: "transfer" },
            ...(entity ? { entity } : {}),
            ...(category
              ? { categoryKey: category }
              : exclude_categories?.length
                ? { categoryKey: { notIn: exclude_categories } }
                : {}),
          },
          select: { type: true, amountBase: true, categoryKey: true, merchant: true, occurredAt: true },
        });
        await priceDays(rows.map((r) => r.occurredAt));
        let expense = 0;
        let income = 0;
        // Gross spending and the part of it categorize can sort (in other, with
        // a merchant): refunds would skew a share of the net total.
        let spentGross = 0;
        let sortable = 0;
        let sortableCount = 0;
        const groups = new Map<string, number>();
        for (const r of rows) {
          const v = valueOf(r);
          if (r.type === "income") income += v;
          else expense += v;
          if (r.type === "expense" && v > 0) {
            spentGross += v;
            if ((r.categoryKey ?? "other") === "other" && r.merchant?.trim()) {
              sortable += v;
              sortableCount++;
            }
          }
          if (r.type === groupedType) groups.set(key(r), (groups.get(key(r)) ?? 0) + v);
        }
        return { count: rows.length, expense: round2(expense), income: round2(income), groups, spentGross, sortable, sortableCount };
      };

      const now = await summarize(range.start, range.end);
      const groupedTotal = groupedType === "income" ? now.income : now.expense;
      const timeline = group_by === "month" || group_by === "week";
      // months and weeks read as a timeline, categories/merchants as a ranking
      const sorted = [...now.groups.entries()].sort(timeline ? (a, b) => a[0].localeCompare(b[0]) : (a, b) => b[1] - a[1]);
      const capped: Array<[string, number]> =
        timeline || sorted.length <= SUMMARY_MAX_GROUPS
          ? sorted
          : [
              ...sorted.slice(0, SUMMARY_MAX_GROUPS),
              ["(all others)", sorted.slice(SUMMARY_MAX_GROUPS).reduce((s, [, v]) => s + v, 0)],
            ];

      // The period before: one month or year back, or the same length for
      // from/to. A period still running is compared with the same number of
      // days of the one before ("October so far" vs "September 1-14").
      let previous: Awaited<ReturnType<typeof summarize>> | undefined;
      let previousRange: { start: Date; end: Date } | undefined;
      if (compare === "previous") {
        const todayEnd = new Date(parseDate(todayIn(user.timezone)).getTime() + 86_400_000);
        const unit = from || to ? "window" : /^\d{4}$/.test(period ?? "") ? "year" : "month";
        const prevStart = new Date(range.start);
        if (unit === "year") prevStart.setUTCFullYear(prevStart.getUTCFullYear() - 1);
        else if (unit === "month") prevStart.setUTCMonth(prevStart.getUTCMonth() - 1);
        else prevStart.setTime(range.start.getTime() - (range.end.getTime() - range.start.getTime()));
        const elapsed = Math.min(range.end.getTime(), todayEnd.getTime()) - range.start.getTime();
        const running = unit !== "window" && range.end > todayEnd;
        // Clamped: on March 31 the "same days" of February would run into March.
        const prevEnd = running ? Math.min(prevStart.getTime() + elapsed, range.start.getTime()) : range.start.getTime();
        previousRange = { start: prevStart, end: new Date(prevEnd) };
        previous = await summarize(previousRange.start, previousRange.end);
      }
      const listed = new Set(capped.map(([key]) => key));
      const changePct = (nowValue: number, before: number) => (before > 0 ? round2(((nowValue - before) / before) * 100) : null);
      // Most of the spending in other makes every category answer meaningless
      // (Alex's October 2026: 90%, Revolut via Enable Banking sends no category).
      const otherShare = now.spentGross > 0 ? now.sortable / now.spentGross : 0;
      // The listing must cover the same period and scope as this summary.
      const sameScope = [period && `period=${period}`, from && `from=${from}`, to && `to=${to}`, entity && `entity=${entity}`].filter(Boolean).join(" ");
      const sortOther =
        !category && otherShare >= SORT_OTHER_SHARE && now.sortableCount >= SORT_OTHER_MIN_RECORDS
          ? {
              sort_other: `${Math.round(otherShare * 100)}% of this period's spending (${now.sortableCount} records with a merchant) is in other, so the categories say little. Offer to sort it: get_summary category=other group_by=merchant${sameScope ? ` ${sameScope}` : ""} lists the merchants, then call categorize ONCE with a category for each merchant you can tell${period ? ` (and period=${period}, so its answer lists the next ones of this period)` : " (its answer lists the next ones)"}. Future bank syncs and imports keep these categories whenever they bring none of their own.`,
            }
          : {};

      logEvent("summary_run", userId, { period: range.label });
      return text({
        period: range.label,
        entity: entity ?? "all",
        ...(category ? { category } : {}),
        ...(exclude_categories?.length && !category ? { excluded_categories: exclude_categories } : {}),
        base_currency: user.baseCurrency,
        ...(convertTo
          ? { report_currency: convertTo, conversion: "each record at its own date's rate" }
          : {}),
        total_expense: now.expense,
        total_income: now.income,
        net: round2(now.income - now.expense),
        transactions: now.count,
        grouped_type: groupedType,
        grouped_by: group_by ?? "category",
        // legacy alias kept for older dashboard payload readers
        expense_by: group_by ?? "category",
        groups: capped.map(([k, v]) => {
          // "(all others)" compares with the previous period's tail: every key not listed by name.
          const before =
            previous && !timeline
              ? k === "(all others)" && capped !== sorted
                ? [...previous.groups.entries()].filter(([key]) => !listed.has(key)).reduce((t, [, x]) => t + x, 0)
                : (previous.groups.get(k) ?? 0)
              : undefined;
          return {
            key: k,
            total: round2(v),
            share_pct: groupedTotal > 0 ? round2((v / groupedTotal) * 100) : 0,
            ...(before !== undefined ? { previous_total: round2(before), change_pct: changePct(v, before) } : {}),
          };
        }),
        ...(capped !== sorted ? { groups_total: sorted.length } : {}),
        ...(previous && previousRange
          ? {
              previous: {
                from: previousRange.start.toISOString().slice(0, 10),
                to: new Date(previousRange.end.getTime() - 86_400_000).toISOString().slice(0, 10),
                total_expense: previous.expense,
                total_income: previous.income,
                net: round2(previous.income - previous.expense),
                transactions: previous.count,
              },
              change_pct_expense: changePct(now.expense, previous.expense),
              change_pct_income: changePct(now.income, previous.income),
            }
          : {}),
        // A bank link that stopped explains a short period better than a
        // missing statement does: the client relays it.
        ...(await notice),
        ...(await empty),
        ...setupNote(user, null),
        ...sortOther,
        // Records that arrive by bank or ZenMoney sync never pass a write
        // tool: the summary is where such a user meets the offer. One offer
        // per answer: sorting other comes first, the email summary waits.
        ...(sortOther.sort_other ? {} : await digestOfferField(user)),
      });
    }
  );

  define(
    "get_transactions",
    {
      title: "List transactions",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Find records: 'what was that 40 eur charge', recent spending, by category or merchant. Newest first. total = all matches; when has_more is true, call again with offset=next_offset to page (never treat count as the total).",
      inputSchema: {
        from: dateSchema.optional(),
        to: dateSchema.optional(),
        category: categoryFilterSchema.optional(),
        merchant: z.string().optional().describe("Substring match, case-insensitive."),
        query: z.string().optional().describe("Searches note and merchant."),
        entity: entitySchema.optional().describe("personal or business only."),
        // No max in the schema: a larger ask is served as one capped page
        // (models asked for 200 and got a bare validation error).
        limit: z.number().int().min(1).optional().describe(`Default 20, at most ${TX_PAGE_MAX} per call: page on with offset=next_offset.`),
        offset: z.number().int().min(0).max(100_000).optional().describe("Skip this many matches (paging). Default 0."),
      },
    },
    async ({ from, to, category, merchant, query, entity, limit, offset }) => {
      const empty = firstRecordNext(userId); // alongside the query; never rejects
      const user = await getUser(userId);
      const where = {
        userId,
        ...(entity ? { entity } : {}),
        ...(from || to
          ? { occurredAt: { ...(from ? { gte: parseDate(from) } : {}), ...(to ? { lt: new Date(parseDate(to).getTime() + 86_400_000) } : {}) } }
          : {}),
        ...(category ? { categoryKey: category } : {}),
        ...(merchant ? { merchant: { contains: merchant, mode: "insensitive" as const } } : {}),
        ...(query
          ? {
              OR: [
                { note: { contains: query, mode: "insensitive" as const } },
                { merchant: { contains: query, mode: "insensitive" as const } },
              ],
            }
          : {}),
      };
      const skip = offset ?? 0;
      const [txs, total] = await Promise.all([
        db.transaction.findMany({
          where,
          // Dates carry no time of day: without tiebreakers same-day rows come
          // back in a different order per page and paging skips or repeats them.
          orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
          skip,
          take: Math.min(limit ?? 20, TX_PAGE_MAX),
          include: { account: { select: { name: true } } },
        }),
        db.transaction.count({ where }),
      ]);
      const hasMore = skip + txs.length < total;
      return text({
        base_currency: user.baseCurrency,
        count: txs.length,
        total,
        has_more: hasMore,
        ...(hasMore ? { next_offset: skip + txs.length } : {}),
        ...(hasMore && limit && limit > TX_PAGE_MAX
          ? { note: `At most ${TX_PAGE_MAX} rows per call: page on with offset=next_offset while has_more is true.` }
          : {}),
        ...(await empty),
        transactions: txs.map((t) => ({
          id: t.id,
          date: t.occurredAt.toISOString().slice(0, 10),
          type: t.type,
          amount: Number(t.amount),
          currency: t.currency,
          amount_base: Number(t.amountBase),
          category: t.categoryKey,
          merchant: t.merchant ?? undefined,
          note: t.note ?? undefined,
          account: t.account.name,
          source: t.source,
          entity: t.entity,
        })),
      });
    }
  );

  define(
    "update_transaction",
    {
      title: "Update transaction",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Fix a logged record: wrong category, amount, merchant, date, account, personal/business scope, or type. type=transfer + counter_account converts a mislogged row into a transfer between own accounts (e.g. a cash withdrawal into a transfer to Cash). counter_transaction_id instead GLUES TWO EXISTING rows (one expense + one income on different own accounts) into ONE transfer - use it when a currency exchange, own-account top-up, or cash withdrawal produced two separate rows. Category fixes on rows with a merchant are remembered: future bank syncs of that merchant reuse your category.",
      inputSchema: {
        id: z.string().uuid(),
        amount: z.number().optional(),
        currency: currencySchema.optional(),
        category: z.enum([...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES]).optional(),
        merchant: z.string().optional(),
        note: z.string().optional(),
        date: dateSchema.optional(),
        entity: entitySchema.optional(),
        type: z
          .enum(["expense", "income", "transfer"])
          .optional()
          .describe("Convert the record's type. transfer additionally needs counter_account."),
        counter_account: z
          .string()
          .optional()
          .describe("The OTHER own account of a transfer (for an expense row: where the money went, e.g. Cash). With type=transfer it converts the row; on an existing transfer it re-points the destination."),
        counter_transaction_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            "Merge ANOTHER existing row into this one as the second leg of a transfer between own accounts. One row must be an expense, the other an income, on different accounts (any currencies). The other row is absorbed: its account/amount/currency become the counter leg and its bank reference is preserved, so re-syncs and re-imports do not duplicate it."
          ),
        account: z.string().optional().describe("Move the row to this own account (see get_accounts)."),
      },
    },
    pricing(async ({ id, amount, currency, category, merchant, note, date, entity, type, counter_account, counter_transaction_id, account }) => {
      const user = await getUser(userId);
      const existing = await db.transaction.findFirst({ where: { id, userId } });
      if (!existing) throw new Error("Transaction not found.");

      // Glue two existing rows into one transfer. The expense row is the money
      // leaving; the income row is absorbed as the counter leg. Both bank
      // references survive on the merged row (externalId + counterExternalId),
      // so bank re-syncs and statement re-imports skip both legs.
      if (counter_transaction_id) {
        if (counter_account) {
          throw new Error(
            "Use either counter_account (attach a NEW leg) or counter_transaction_id (merge an EXISTING row), not both."
          );
        }
        if (type && type !== "transfer") {
          throw new Error("counter_transaction_id merges two rows into a transfer; omit type or pass type=transfer.");
        }
        if (amount !== undefined || currency !== undefined || category !== undefined || merchant !== undefined || account !== undefined) {
          throw new Error(
            "amount/currency/category/merchant/account do not apply when merging two rows into a transfer: both legs keep their booked amounts and accounts."
          );
        }
        if (counter_transaction_id === id) throw new Error("counter_transaction_id must be a different transaction.");
        const other = await db.transaction.findFirst({ where: { id: counter_transaction_id, userId } });
        if (!other) throw new Error("Counter transaction not found.");
        if (existing.type === "transfer" || other.type === "transfer") {
          throw new Error("Both rows must be plain expense/income rows; one of them is already a transfer.");
        }
        const out = existing.type === "expense" ? existing : other.type === "expense" ? other : null;
        const inn = existing.type === "income" ? existing : other.type === "income" ? other : null;
        if (!out || !inn) {
          throw new Error(
            `Cannot merge two ${existing.type} rows: a transfer needs one outgoing (expense) and one incoming (income) row.`
          );
        }
        if (out.accountId === inn.accountId) {
          throw new Error("Both rows are on the same account; a transfer needs two different own accounts.");
        }
        const merged = await db.$transaction(async (px) => {
          // Delete the absorbed row first: the survivor may inherit its
          // (accountId, externalId) pair, which is unique.
          await px.transaction.delete({ where: { id: other.id } });
          return px.transaction.update({
            where: { id: existing.id },
            data: {
              type: "transfer",
              accountId: out.accountId,
              amount: out.amount,
              currency: out.currency,
              amountBase: out.amountBase,
              fxRate: out.fxRate,
              occurredAt: date ? parseDate(date) : out.occurredAt,
              categoryKey: null,
              merchant: null,
              note: note ?? out.note ?? inn.note,
              entity: entity ?? out.entity,
              externalId: out.externalId,
              counterAccountId: inn.accountId,
              counterAmount: inn.amount,
              counterCurrency: inn.currency,
              counterExternalId: inn.externalId,
            },
          });
        });
        const accs = await db.account.findMany({ where: { id: { in: [out.accountId, inn.accountId] } } });
        const name = (accId: string) => accs.find((a) => a.id === accId)?.name ?? "?";
        return text({
          updated: true,
          merged_transfer: true,
          id: merged.id,
          transfer: `${name(out.accountId)} -> ${name(inn.accountId)}`,
          amount: Number(merged.amount),
          currency: merged.currency,
          received: { amount: Number(merged.counterAmount), currency: merged.counterCurrency },
        });
      }

      const newType = type ?? existing.type;
      if (category && newType !== "transfer") {
        const valid = newType === "expense" ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
        if (!(valid as readonly string[]).includes(category)) {
          throw new Error(`Category "${category}" is not a valid ${newType} category. Valid: ${valid.join(", ")}.`);
        }
      }

      // Type conversion. Transfers live on the SOURCE account with a counter
      // leg; an income row flips (money arrived here, so this account becomes
      // the counter side) and its bank reference moves to counterExternalId,
      // so re-importing that statement finds the row as its transfer leg
      // instead of importing the income again. Converting back reverses both.
      let accountId = existing.accountId;
      let fromAmount = Number(existing.amount);
      let fromCurrency = existing.currency;
      let typeData: Record<string, unknown> = {};
      if (type && type !== existing.type) {
        if (type === "transfer") {
          if (!counter_account) {
            throw new Error("Converting to a transfer needs counter_account (the other own account, e.g. Cash).");
          }
          const counter = await resolveAccount(userId, counter_account);
          if (counter.id === existing.accountId) {
            throw new Error("counter_account must be a different account than the transaction's own.");
          }
          if (existing.type === "income") {
            accountId = counter.id;
            typeData = {
              type,
              categoryKey: null,
              counterAccountId: existing.accountId,
              externalId: null,
              counterExternalId: existing.externalId,
            };
          } else {
            typeData = { type, categoryKey: null, counterAccountId: counter.id };
          }
        } else {
          // transfer -> expense/income (or expense <-> income): drop the counter leg
          const fallback = type === "expense" ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
          const keep =
            existing.categoryKey && (fallback as readonly string[]).includes(existing.categoryKey)
              ? existing.categoryKey
              : "other";
          typeData = {
            type,
            categoryKey: category ?? keep,
            counterAccountId: null,
            counterAmount: null,
            counterCurrency: null,
            counterExternalId: null,
          };
          if (existing.type === "transfer" && type === "income") {
            if (existing.counterAccountId) {
              // The money arrived on the counter side: the income lives there,
              // in what was received, under the receiving leg's bank reference.
              accountId = existing.counterAccountId;
              if (existing.counterAmount !== null && existing.counterCurrency) {
                fromAmount = Number(existing.counterAmount);
                fromCurrency = existing.counterCurrency;
              }
              typeData.externalId = existing.counterExternalId;
            } else if (fromAmount < 0) {
              fromAmount = -fromAmount; // a one-legged incoming transfer
            }
          }
        }
      } else if (counter_account) {
        if (existing.type !== "transfer") {
          throw new Error("counter_account applies to transfers: pass type=transfer to convert this row.");
        }
        // Re-point an existing transfer's destination. A received amount in
        // another currency no longer describes a different account.
        const counter = await resolveAccount(userId, counter_account);
        if (counter.id === existing.accountId) {
          throw new Error("counter_account must be a different account than the transaction's own.");
        }
        const keepReceived = !!existing.counterCurrency && counter.currency === existing.counterCurrency;
        typeData = {
          counterAccountId: counter.id,
          counterExternalId: null,
          ...(keepReceived ? {} : { counterAmount: null, counterCurrency: null }),
        };
      }

      if (account) {
        const target = await resolveAccount(userId, account);
        const counterId = "counterAccountId" in typeData ? typeData.counterAccountId : existing.counterAccountId;
        if (newType === "transfer" && counterId === target.id) {
          throw new Error("A transfer cannot leave and arrive on the same account.");
        }
        accountId = target.id;
      }
      // (accountId, externalId) is unique: a row moving onto an account that
      // already holds its bank reference would collide (typically a duplicate
      // that a re-import created before the row was converted).
      const finalExternalId = "externalId" in typeData ? (typeData.externalId as string | null) : existing.externalId;
      if (accountId !== existing.accountId && finalExternalId) {
        const clash = await db.transaction.findFirst({
          where: { accountId, externalId: finalExternalId, id: { not: existing.id } },
          select: { id: true },
        });
        if (clash) {
          throw new Error(`The target account already holds a row with this bank reference (id ${clash.id}); delete that duplicate first.`);
        }
      }

      const newAmount = amount ?? fromAmount;
      const newCurrency = (currency ?? fromCurrency).toUpperCase();
      const newDate = date ? parseDate(date) : existing.occurredAt;
      const needsFx =
        amount !== undefined ||
        currency !== undefined ||
        date !== undefined ||
        fromAmount !== Number(existing.amount) ||
        fromCurrency !== existing.currency;
      const fx = needsFx
        ? await convert(newAmount, newCurrency, user.baseCurrency, newDate)
        : { converted: Number(existing.amountBase), rate: Number(existing.fxRate) };

      const tx = await db.transaction.update({
        where: { id },
        data: {
          amount: newAmount,
          currency: newCurrency,
          occurredAt: newDate,
          amountBase: fx.converted,
          fxRate: fx.rate,
          accountId,
          ...(category && newType !== "transfer" ? { categoryKey: category } : {}),
          ...(merchant !== undefined ? { merchant } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(entity ? { entity } : {}),
          ...typeData,
        },
      });
      if (category && tx.merchant && tx.type !== "transfer") {
        await rememberMerchantCategory(userId, tx.merchant, category);
      }
      return text({
        updated: true,
        id: tx.id,
        type: tx.type,
        amount_base: Number(tx.amountBase),
        category: tx.categoryKey,
        entity: tx.entity,
        ...(tx.type === "transfer" && tx.counterAccountId ? { transfer: true } : {}),
      });
    })
  );

  define(
    "delete_transaction",
    {
      title: "Delete transaction",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Remove ONE wrongly logged record. For 3+ records use delete_transactions (bulk) with the ids array.",
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => {
      const res = await db.transaction.deleteMany({ where: { id, userId } });
      if (res.count === 0) throw new Error("Transaction not found.");
      return text({ deleted: true, id });
    }
  );

  define(
    "delete_transactions",
    {
      title: "Delete transactions",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Delete wrongly logged transactions by id (from get_transactions): one, or many in ONE call with every id in ids. Never one call per row: one-by-one deletion hits the per-turn tool limit.",
      inputSchema: {
        ids: z.array(z.string().uuid()).min(1).max(500),
      },
    },
    async ({ ids }) => {
      const res = await db.transaction.deleteMany({ where: { id: { in: ids }, userId } });
      logEvent("bulk_deleted", userId, { requested: ids.length, deleted: res.count });
      return text({ deleted: res.count, not_found: ids.length - res.count });
    }
  );

  define(
    "categorize",
    {
      title: "Categorize by merchant",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Sort spending into categories by merchant, many merchants in ONE call: each expense of a merchant still in other (scope=all: every expense of it) takes the category, and future bank syncs and imports put that merchant there whenever they bring no category of their own. Use it when spending sits in other (get_summary says sort_other): get_summary category=other group_by=merchant lists the merchants, and each answer here lists the next ones (still_in_other). Pass each name exactly as listed, with an expense category you can tell from it; leave out the ones you cannot. Income and transfers are never touched. Never one call per merchant.",
      inputSchema: {
        rules: z
          .array(
            z.object({
              merchant: z.string().max(500).describe("The merchant exactly as listed by get_summary group_by=merchant or still_in_other."),
              category: categoryFilterSchema.describe("An expense category (not other). Leave out a merchant you cannot place."),
            })
          )
          .min(1)
          .max(100),
        scope: z
          .enum(["other", "all"])
          .optional()
          .describe("other (default): only expenses still in other, so earlier choices stay. all: every expense of the merchant."),
        period: z
          .string()
          .optional()
          .describe("Only for the still_in_other listing: the period the user is looking at, YYYY-MM or YYYY. The rules apply to every expense of the merchant."),
      },
    },
    pricing(async ({ rules, scope, period }) => {
      const user = await getUser(userId);
      const listRange = period ? periodRange(user.timezone, period) : null; // a bad period fails before any write
      const inOther = { OR: [{ categoryKey: "other" }, { categoryKey: null }] };

      // A rule that cannot apply is answered on its own, never by refusing the whole batch.
      const skipped: Array<{ merchant: string; reason: string }> = [];
      const wanted = new Map<string, { merchant: string; category: string }>(); // the last rule for a merchant wins
      for (const rule of rules) {
        const key = normMerchant(rule.merchant);
        if (!key || key === "(no merchant)" || key === "(all others)") skipped.push({ merchant: rule.merchant, reason: "not a merchant name" });
        else if (rule.category === "other") skipped.push({ merchant: rule.merchant, reason: "other is not a target: leave the merchant out" });
        else if (!SORT_TARGETS.has(rule.category)) skipped.push({ merchant: rule.merchant, reason: `${rule.category} is not an expense category` });
        else wanted.set(key, { merchant: rule.merchant, category: rule.category });
      }

      // One read of the expenses the rules may change, grouped the way merchant memory keys them.
      const rows = wanted.size
        ? await db.transaction.findMany({
            where: { userId, type: "expense", merchant: { not: null }, ...(scope === "all" ? {} : inOther) },
            select: { id: true, merchant: true, categoryKey: true, entity: true, occurredAt: true, amountBase: true, updatedAt: true },
          })
        : [];
      const byMerchant = new Map<string, typeof rows>();
      for (const r of rows) {
        const key = normMerchant(r.merchant ?? "");
        if (!key) continue;
        const list = byMerchant.get(key);
        if (list) list.push(r);
        else byMerchant.set(key, [r]);
      }

      const month = periodRange(user.timezone);
      const moved = new Map<string, number>(); // this month's base-currency sums, by category: budget alerts
      const merchants: Array<{ merchant: string; category: string; updated: number }> = [];
      const notFound: string[] = [];
      for (const [key, rule] of wanted) {
        const mine = byMerchant.get(key);
        if (!mine) {
          // Nothing of it to change: already sorted, or no expense has this name at all.
          const named = await db.transaction.findMany({
            where: { userId, type: "expense", merchant: { contains: rule.merchant.trim(), mode: "insensitive" } },
            select: { merchant: true },
            take: 50,
          });
          if (!named.some((t) => normMerchant(t.merchant ?? "") === key)) {
            notFound.push(rule.merchant);
            continue;
          }
        }
        const todo = (mine ?? []).filter((r) => r.categoryKey !== rule.category);
        let updated = 0;
        for (let i = 0; i < todo.length; i += CATEGORIZE_ROWS_PER_TX) {
          const chunk = todo.slice(i, i + CATEGORIZE_ROWS_PER_TX);
          // Row by row, each guarded by what was read (a parallel edit wins).
          // A row the bank left in other keeps its updatedAt: the syncs go on
          // applying the bank's corrections to it, and merchant memory gives
          // them this category. Re-sorting a category already chosen is the
          // user's edit, so that row's updatedAt moves like any edit's.
          const results = await db.$transaction(
            chunk.map((row) =>
              db.transaction.updateMany({
                where: { id: row.id, userId, categoryKey: row.categoryKey, updatedAt: row.updatedAt },
                data: { categoryKey: rule.category, ...((row.categoryKey ?? "other") === "other" ? { updatedAt: row.updatedAt } : {}) },
              })
            )
          );
          chunk.forEach((row, k) => {
            if (results[k]!.count !== 1) return;
            updated++;
            const at = { type: "expense" as const, entity: row.entity, occurredAt: row.occurredAt, amountBase: Number(row.amountBase) };
            for (const [c, v] of budgetDelta(user, { ...at, categoryKey: rule.category }, month)) moved.set(c, (moved.get(c) ?? 0) + v);
            for (const [c, v] of budgetDelta(user, { ...at, categoryKey: row.categoryKey }, month)) moved.set(c, (moved.get(c) ?? 0) - v);
          });
        }
        merchants.push({ merchant: rule.merchant, category: rule.category, updated });
      }
      if (merchants.length) {
        await db.$transaction(
          merchants.map((m) => {
            const merchant = normMerchant(m.merchant);
            return db.merchantCategory.upsert({
              where: { userId_merchant: { userId, merchant } },
              update: { categoryKey: m.category },
              create: { userId, merchant, categoryKey: m.category },
            });
          })
        );
      }
      const alerts = await crossedBudgets(user, moved).catch(() => []); // best-effort: the categories are written

      // What is left in other, from SQL sums, merged per merchant key, so the next call needs no new listing.
      const span = listRange ? { occurredAt: { gte: listRange.start, lt: listRange.end } } : {};
      const groups = await db.transaction.groupBy({
        by: ["merchant"],
        where: { userId, type: "expense", merchant: { not: null }, ...inOther, ...span },
        _sum: { amountBase: true },
        _count: { _all: true },
      });
      const left = new Map<string, { merchant: string; records: number; total: number }>();
      for (const g of groups) {
        const key = normMerchant(g.merchant ?? "");
        if (!key) continue;
        const entry = left.get(key) ?? { merchant: g.merchant!, records: 0, total: 0 };
        entry.records += g._count._all;
        entry.total += Number(g._sum.amountBase ?? 0);
        left.set(key, entry);
      }
      const stillInOther = [...left.values()].sort((a, b) => b.total - a.total);
      const withoutMerchant = await db.transaction.count({
        where: { userId, type: "expense", AND: [inOther, { OR: [{ merchant: null }, { merchant: "" }] }], ...span },
      });
      const updated = merchants.reduce((n, m) => n + m.updated, 0);
      logEvent("categorized", userId, { rules: rules.length, updated });
      return text({
        updated,
        merchants,
        ...(skipped.length ? { skipped } : {}),
        ...(notFound.length
          ? { not_found: notFound, not_found_hint: "No expense has this merchant name: copy it from still_in_other or get_summary group_by=merchant." }
          : {}),
        ...(alerts.length ? { budget_alerts: alerts } : {}),
        base_currency: user.baseCurrency,
        ...(listRange ? { still_in_other_period: listRange.label } : {}),
        still_in_other: stillInOther.slice(0, CATEGORIZE_LIST_NEXT).map((m) => ({ merchant: m.merchant, records: m.records, total: round2(m.total) })),
        ...(stillInOther.length > CATEGORIZE_LIST_NEXT ? { still_in_other_merchants: stillInOther.length } : {}),
        ...(withoutMerchant ? { other_without_merchant: withoutMerchant } : {}),
        note: "Future bank syncs and imports put these merchants in these categories whenever they bring no category of their own. Expenses without a merchant can only be fixed one by one (update_transaction).",
      });
    })
  );

  define(
    "get_trends",
    {
      _meta: DASHBOARD_TOOL_META,
      title: "Monthly trends",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: "Month-over-month expense/income dynamics, optionally for one category or scope.",
      inputSchema: {
        // No max in the schema: a longer ask gets the longest trend and a note, not a validation error.
        months: z.number().int().min(2).optional().describe(`How many months back, at most ${TREND_MONTHS_MAX}. Default 6.`),
        category: z.enum(EXPENSE_CATEGORIES).optional(),
        entity: entitySchema.optional().describe("personal or business only. Omit for everything."),
      },
    },
    async ({ months, category, entity }) => {
      const empty = firstRecordNext(userId); // alongside the query; never rejects
      const user = await getUser(userId);
      const n = Math.min(months ?? 6, TREND_MONTHS_MAX);
      const [ty, tm] = todayIn(user.timezone).split("-").map(Number);
      const start = new Date(Date.UTC(ty!, tm! - 1 - (n - 1), 1));
      const rows = await db.transaction.findMany({
        where: {
          userId,
          occurredAt: { gte: start },
          type: { not: "transfer" },
          ...(category ? { categoryKey: category, type: "expense" } : {}),
          ...(entity ? { entity } : {}),
        },
        select: { type: true, amountBase: true, occurredAt: true },
      });
      const buckets = new Map<string, { expense: number; income: number }>();
      for (let i = 0; i < n; i++) {
        const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
        buckets.set(d.toISOString().slice(0, 7), { expense: 0, income: 0 });
      }
      for (const r of rows) {
        const b = buckets.get(r.occurredAt.toISOString().slice(0, 7));
        if (!b) continue;
        if (r.type === "expense") b.expense += Number(r.amountBase);
        else b.income += Number(r.amountBase);
      }
      const series = [...buckets.entries()].map(([month, v], i, arr) => {
        const prev = i > 0 ? arr[i - 1]![1].expense : null;
        return {
          month,
          expense: round2(v.expense),
          income: round2(v.income),
          expense_change_pct: prev && prev > 0 ? round2(((v.expense - prev) / prev) * 100) : null,
        };
      });
      return text({
        base_currency: user.baseCurrency,
        category: category ?? "all",
        entity: entity ?? "all",
        months: series,
        ...(months && months > TREND_MONTHS_MAX
          ? { note: `At most ${TREND_MONTHS_MAX} months per trend: this one covers the last ${TREND_MONTHS_MAX}, not ${months}.` }
          : {}),
        ...(await empty),
      });
    }
  );

  define(
    "set_budget",
    {
      title: "Set budget",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Monthly spending cap, overall or per category, in the user's base currency.",
      inputSchema: {
        amount: z.number().positive(),
        category: z.enum(EXPENSE_CATEGORIES).optional().describe("Omit for the overall monthly budget."),
      },
    },
    // A cap is an amount in the base currency: a base switch must not run
    // between reading the base and writing the cap.
    pricing(async ({ amount, category }) => {
      const user = await getUser(userId);
      const key = category ?? "overall";
      await db.budget.upsert({
        where: { userId_categoryKey: { userId, categoryKey: key } },
        update: { amount },
        create: { userId, categoryKey: key, amount },
      });
      return text({ ok: true, budget: key, amount, currency: user.baseCurrency });
    })
  );

  define(
    "get_budget_progress",
    {
      _meta: DASHBOARD_TOOL_META,
      title: "Budget progress",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: "Current month (user's timezone): spent vs cap for every budget, plus days left in the month. Budgets track PERSONAL spending only; business-scope transactions never count against them. log_expense and import_transactions return budget_alerts when they push a budget over its cap.",
      inputSchema: {},
    },
    async () => {
      const user = await getUser(userId);
      const budgets = await db.budget.findMany({ where: { userId } });
      if (budgets.length === 0) {
        // An empty account starts with a record, not a budget: a budget first
        // would also keep the first record's currency from becoming the base.
        const { next } = await firstRecordNext(userId);
        return text(next ? { budgets: [], next } : { budgets: [], hint: "No budgets set. Use set_budget." });
      }
      const range = periodRange(user.timezone);
      const rows = await db.transaction.findMany({
        where: { userId, type: "expense", entity: "personal", occurredAt: { gte: range.start, lt: range.end } },
        select: { amountBase: true, categoryKey: true },
      });
      const total = rows.reduce((s, r) => s + Number(r.amountBase), 0);
      const byCat = new Map<string, number>();
      for (const r of rows) byCat.set(r.categoryKey ?? "other", (byCat.get(r.categoryKey ?? "other") ?? 0) + Number(r.amountBase));
      const [ty, tm, td] = todayIn(user.timezone).split("-").map(Number);
      const daysInMonth = new Date(Date.UTC(ty!, tm!, 0)).getUTCDate();
      return text({
        month: range.label,
        base_currency: user.baseCurrency,
        days_left: daysInMonth - td!,
        budgets: budgets.map((b) => {
          const spent = b.categoryKey === "overall" ? total : (byCat.get(b.categoryKey) ?? 0);
          const cap = Number(b.amount);
          return {
            budget: b.categoryKey ?? "overall",
            cap,
            spent: round2(spent),
            left: round2(cap - spent),
            used_pct: round2((spent / cap) * 100),
            over: spent > cap,
          };
        }),
      });
    }
  );

  define(
    "get_recurring",
    {
      title: "Recurring payments",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Subscriptions, rent, bills and other payments that repeat: the ones the user saved (set_recurring) and the ones found in their records (charges at one merchant that repeat weekly, monthly, quarterly or yearly at a steady amount; evidence=seen_once marks a single recent charge of a subscription service, cadence unknown). Each with amount, cadence, next expected date and monthly cost in the base currency; plus the monthly and yearly total (saved and repeating ones) and what is coming up in the next 30 days. Call it for 'what subscriptions do I pay', 'my fixed costs', 'what bills are coming'. Found ones are suggestions: offer to save the ones the user confirms (set_recurring).",
      inputSchema: {
        include_stopped: z.boolean().optional().describe("Also list found series that seem to have stopped (no charge since the expected date)."),
      },
    },
    async ({ include_stopped }) => {
      const user = await getUser(userId);
      const overview = await recurringOverview(user, new Date(), include_stopped === true);
      // An empty account starts with a record, not a saved payment.
      const { next } = overview.saved.length + overview.found.length === 0 ? await firstRecordNext(userId) : {};
      if (next) return text({ ...overview, next });
      const hint =
        overview.saved.length + overview.found.length === 0
          ? "Nothing repeats in the records yet. The user can save a payment with set_recurring, or import two or three months of statements so repeats show."
          : overview.found.length
            ? "Show the saved and the found payments with the monthly total. Found ones are suggestions: save only the ones the user confirms (set_recurring with name, amount, currency, cadence, next_date, and merchant = the found name when the user calls it something else). For a seen_once one, ask how often it is charged first."
            : undefined;
      return text({ ...overview, ...(hint ? { hint } : {}) });
    }
  );

  define(
    "set_recurring",
    {
      title: "Save a recurring payment",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Save, change or remove a payment the user expects again (a subscription, rent, a bill). Saved ones show in get_recurring and in the email summary's 'Coming up'. With auto_log=true the expense is written on each date automatically: only for a fixed amount charged in this currency, and only for users who log by hand (refused while a bank or ZenMoney sync is connected: the sync brings the charge). A statement import merges an auto-logged row with the bank's row of the same amount within two days. Saving again under the same name changes it; remove=true deletes it (expenses already logged stay).",
      inputSchema: {
        name: z.string().trim().min(1).max(60).describe("The payment as the user calls it, e.g. Netflix, Rent."),
        merchant: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe("The merchant as the records spell it (a found payment's name, e.g. 'LANDLORD SL'), when the user's name differs: links the saved payment to its charges."),
        amount: z.number().positive().optional().describe("Amount per charge. Required for a new one."),
        currency: currencySchema.optional(),
        cadence: z.enum(CADENCES).optional().describe("How often it is charged. Required for a new one."),
        next_date: z
          .string()
          .regex(DATE_RE)
          .refine(isCalendarDate, "Not a real calendar date")
          .optional()
          .describe("Next expected charge, YYYY-MM-DD. Required for a new one. A past date moves to the next one on or after today; nothing is logged for past dates."),
        category: z.enum(EXPENSE_CATEGORIES).optional().describe("Default: subscriptions."),
        account: z.string().optional().describe("Account the auto-logged expense goes to. Default: Manual."),
        auto_log: z.boolean().optional().describe("Write the expense automatically on each date."),
        remove: z.boolean().optional().describe("Delete the saved payment with this name."),
      },
    },
    async (args) => {
      const existing = await db.recurringPayment.findFirst({ where: { userId, name: { equals: args.name, mode: "insensitive" } } });
      if (args.remove) {
        if (!existing) {
          const names = (await db.recurringPayment.findMany({ where: { userId }, select: { name: true } })).map((r) => r.name);
          throw new Error(`No saved recurring payment named "${args.name}". Saved: ${names.join(", ") || "(none)"}.`);
        }
        await db.recurringPayment.delete({ where: { id: existing.id } });
        return text({ removed: true, name: existing.name });
      }
      if (!existing && (await db.recurringPayment.count({ where: { userId } })) >= MAX_RECURRING) {
        throw new Error(`At most ${MAX_RECURRING} recurring payments can be saved. Remove one first (remove=true).`);
      }
      const amount = args.amount ?? (existing ? Number(existing.amount) : undefined);
      const cadence = (args.cadence ?? existing?.cadence) as Cadence | undefined;
      if (amount === undefined || !cadence || (!args.next_date && !existing)) {
        throw new Error("A new recurring payment needs amount, cadence and next_date (the next expected charge).");
      }
      const account = args.account ? await resolveAccount(userId, args.account) : null;
      const user = await getUser(userId);
      const currency = (args.currency ?? existing?.currency ?? account?.currency ?? user.baseCurrency).toUpperCase();
      await assertConvertible(currency);
      // Any link, also one in error or still pending, is meant to bring the
      // charges: auto_log cannot be turned on, and one inherited from before
      // the link goes off (the scheduler writes nothing for linked users).
      const linked = (await db.bankConnection.count({ where: { userId } })) > 0;
      if (linked && args.auto_log === true) {
        throw new Error(
          "auto_log is off for users with a bank or ZenMoney sync: the sync brings this charge itself, and a logged copy would count it twice. Save it with auto_log=false."
        );
      }
      const autoLog = linked ? false : (args.auto_log ?? existing?.autoLog ?? false);
      const today = localToday(user.timezone);
      const stored = existing ? existing.nextDate.toISOString().slice(0, 10) : undefined;
      // The day of the month a payment keeps: the given date's, or the stored
      // date's when the cadence changes (a weekly payment's old anchor means nothing monthly).
      const anchorDay = args.next_date
        ? Number(args.next_date.slice(8, 10))
        : args.cadence && args.cadence !== existing!.cadence
          ? Number(stored!.slice(8, 10))
          : existing!.anchorDay;
      // A past date the user gives moves to the next one; nothing is logged
      // for it. A stored date stays as it is only while it is an auto-log
      // still waiting to be written; otherwise it moves on to today or later.
      const given = args.next_date ?? stored!;
      const keepPending = !args.next_date && autoLog && existing?.autoLog;
      const nextDate = keepPending ? given : rollForward(given, cadence, anchorDay, today);
      // Like a first entry: a new account's first payment in another currency
      // sets the base, and one in the default currency settles it (a saved
      // payment is no transaction, so the gate would not see it later).
      const adopted = await adoptFirstCurrency(userId, currency);
      if (!adopted && !user.currencySetAt && currency === user.baseCurrency) {
        await db.user.updateMany({ where: { id: userId, currencySetAt: null }, data: { currencySetAt: new Date() } });
      }
      const saved = await adoptingWrite(userId, adopted, async () => {
        const data = {
          name: args.name,
          merchant: args.merchant ?? existing?.merchant ?? null,
          amount,
          currency,
          cadence,
          nextDate: parseDate(nextDate),
          anchorDay,
          categoryKey: args.category ?? existing?.categoryKey ?? "subscriptions",
          accountId: account ? account.id : (existing?.accountId ?? null),
          autoLog,
        };
        return existing
          ? db.recurringPayment.update({ where: { id: existing.id }, data })
          : db.recurringPayment.create({ data: { userId, ...data } });
      });
      logEvent("recurring_saved", userId, { cadence, auto_log: autoLog, created: !existing });
      return text({
        saved: true,
        name: saved.name,
        ...(saved.merchant ? { merchant: saved.merchant } : {}),
        amount,
        currency,
        cadence,
        next_date: nextDate,
        category: saved.categoryKey,
        ...(account ? { account: account.name } : {}),
        auto_log: autoLog,
        ...(args.next_date && nextDate !== args.next_date
          ? { note: `${args.next_date} is past: the next date is ${nextDate}. Nothing was logged for past dates.` }
          : {}),
        ...(existing?.autoLog && linked ? { auto_log_note: "auto_log is now off: a bank or ZenMoney sync is linked and brings this charge." } : {}),
        ...setupNote(await getUser(userId), adopted),
      });
    }
  );

  define(
    "get_settings",
    {
      title: "Get settings",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: "Signed-in account email (which account is connected), base currency, timezone, the email summary choice and the server version.",
      inputSchema: {},
    },
    async () => {
      const empty = firstRecordNext(userId); // alongside the read; never rejects
      const user = await getUser(userId);
      const { next } = await empty;
      // New accounts start on EUR/UTC; dates and "this month" follow the
      // timezone, so the first conversation sets both, then makes a first record.
      const askCurrency = !user.currencySetAt;
      return text({
        email: user.email,
        server_version: SERVER_VERSION,
        base_currency: user.baseCurrency,
        timezone: user.timezone,
        email_digest: user.digest ?? "not_chosen",
        ...(askCurrency && user.timezone === "UTC"
          ? { hint: "Settings are still the defaults. Ask the user which currency they think in and where they live, then call update_settings with base_currency and timezone." }
          : askCurrency
            ? { hint: `Base currency is still the default ${user.baseCurrency}. Ask the user which currency they think in and call update_settings with base_currency.` }
          : user.timezone === "UTC"
            ? {
                hint: "Timezone is UTC. Unless the user lives on UTC, ask where they live and call update_settings with timezone.",
              }
            : {}),
        ...(next ? { next } : {}),
      });
    }
  );

  define(
    "update_settings",
    {
      title: "Update settings",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Change base currency (recomputes all historical stats at each transaction's original date rate), timezone, or the email summary (email_digest).",
      inputSchema: {
        base_currency: currencySchema.optional(),
        timezone: z.string().optional().describe("IANA timezone, e.g. Europe/Kyiv, Asia/Dubai."),
        email_digest: z
          .enum(DIGEST_CHOICES)
          .optional()
          .describe(
            "Email summary to the sign-in address: weekly (Mondays), monthly (on the 1st) or off. Set weekly/monthly ONLY after the user explicitly said yes; a confirmation with this month so far goes out at once."
          ),
      },
    },
    async ({ base_currency, timezone, email_digest }) => {
      const user = await getUser(userId);
      if ((email_digest === "weekly" || email_digest === "monthly") && !digestAvailable()) {
        throw new Error("Email summaries are not available on this server.");
      }
      if (timezone) {
        try {
          new Intl.DateTimeFormat("en", { timeZone: timezone });
        } catch {
          throw new Error(`Unknown timezone "${timezone}".`);
        }
      }
      const newBase = base_currency?.toUpperCase();
      if (newBase) {
        if (newBase !== user.baseCurrency) await assertConvertible(newBase);
        // Exclusive against every tool and sync that prices amounts (and the
        // first-entry adoption): running ones finish first, new ones wait for
        // the commit, so nothing is written in the old base after the switch
        // and an explicit choice is never overwritten by a parallel first entry.
        await asBaseSwitch(userId, async () => {
          const current = await getUser(userId); // a switch that ran first may have changed it
          if (current.baseCurrency === newBase) {
            await db.user.update({ where: { id: userId }, data: { currencySetAt: new Date() } });
            return;
          }
          // Price every (currency, day) BEFORE writing anything, then switch
          // rows, budget caps and the base in one transaction: a failure
          // half-way used to leave history in two currencies under one base.
          const rates = new Map<string, number>();
          const dayKey = (cur: string, date: Date) => `${cur}:${date.toISOString().slice(0, 10)}`;
          const rateTo = async (cur: string, date: Date) => {
            const key = dayKey(cur, date);
            let rate = rates.get(key);
            if (rate === undefined) {
              rate = (await convert(1, cur, newBase, date)).rate;
              rates.set(key, rate);
            }
            return rate;
          };
          const pairs = await db.transaction.findMany({
            where: { userId },
            select: { currency: true, occurredAt: true },
            distinct: ["currency", "occurredAt"],
          });
          await prefetchRates(pairs.map((p) => ({ currency: p.currency, date: p.occurredAt })), newBase); // one request per source, not one per day
          for (const p of pairs) await rateTo(p.currency, p.occurredAt);
          // Budget caps are amounts in the base currency too (today's rate;
          // no lookup at all without budgets). set_budget is a base writer,
          // so the list cannot change until the switch commits.
          const budgets = await db.budget.findMany({ where: { userId } });
          const budgetRate = budgets.length ? await rateTo(current.baseCurrency, parseDate(todayIn(current.timezone))) : 1;
          // Every row is rewritten in a few statements: delete and re-insert
          // with the new base (Prisma cannot set a column from another one,
          // and one UPDATE per row took minutes on a long history). Columns
          // are copied as read, updatedAt included, so a switch is no user
          // edit to the syncs. REPEATABLE READ: an edit by a tool outside the
          // base gate (category, merge, delete) between this read and the
          // rewrite aborts the switch instead of being overwritten.
          const rewrite = () =>
            db.$transaction(
              async (px) => {
                const rows = await px.transaction.findMany({ where: { userId } });
                const data = rows.map((t) => {
                  const rate = rates.get(dayKey(t.currency, t.occurredAt));
                  if (rate === undefined) throw new Error("History changed during the base currency switch. Retry.");
                  return {
                    ...t,
                    items: t.items === null ? Prisma.DbNull : (t.items as Prisma.InputJsonValue),
                    amountBase: round2(Number(t.amount) * rate),
                    fxRate: rate,
                  };
                });
                await px.transaction.deleteMany({ where: { userId } });
                await px.transaction.createMany({ data });
                for (const b of budgets) {
                  await px.budget.update({ where: { id: b.id }, data: { amount: round2(Number(b.amount) * budgetRate) } });
                }
                await px.user.update({ where: { id: userId }, data: { baseCurrency: newBase, currencySetAt: new Date() } });
              },
              { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 5 * 60_000, maxWait: 15_000 }
            );
          try {
            await rewrite();
          } catch (e) {
            // P2034: a concurrent write conflicted. One retry on fresh rows.
            if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2034")) throw e;
            await rewrite();
          }
        });
      }
      // A change of schedule (weekly <-> monthly) moves the start, but only
      // turning the summary on sends the confirmation.
      const isOn = (v: string | null | undefined) => v === "weekly" || v === "monthly";
      const subscribing = isOn(email_digest) && email_digest !== user.digest ? (email_digest as "weekly" | "monthly") : null;
      const updated = await db.user.update({
        where: { id: userId },
        data: {
          ...(timezone ? { timezone } : {}),
          ...(email_digest ? { digest: email_digest } : {}),
          // A new subscription starts after the last complete period: it
          // never mails an old one.
          ...(subscribing ? { digestSentFor: startingPoint(subscribing, timezone ?? user.timezone) } : {}),
        },
      });
      const welcome = subscribing && !isOn(user.digest) ? await sendWelcome(updated) : undefined;
      return text({
        ok: true,
        base_currency: updated.baseCurrency,
        timezone: updated.timezone,
        email_digest: updated.digest ?? "not_chosen",
        ...(welcome === undefined
          ? {}
          : welcome
            ? { confirmation_email: `sent to ${updated.email}` }
            : { confirmation_email: "could not be sent now; the summaries still go out on schedule" }),
        // Settings were the first step of most new users who then left with nothing stored.
        ...(await firstRecordNext(userId)),
      });
    }
  );

  define(
    "export_transactions",
    {
      title: "Export CSV",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: `All transactions as CSV (GDPR portability), oldest first, including the account and the other side of transfers. Up to ${EXPORT_PAGE_ROWS} rows per call: when a second text block reports has_more, call again with offset=next_offset and the same filters. Optionally one scope only, e.g. business rows for the accountant.`,
      inputSchema: {
        from: dateSchema.optional(),
        to: dateSchema.optional(),
        entity: entitySchema.optional(),
        offset: z.number().int().min(0).optional().describe("Skip this many rows (paging). Default 0."),
      },
    },
    async ({ from, to, entity, offset }) => {
      const user = await getUser(userId);
      const where = {
        userId,
        ...(entity ? { entity } : {}),
        ...(from || to
          ? { occurredAt: { ...(from ? { gte: parseDate(from) } : {}), ...(to ? { lt: new Date(parseDate(to).getTime() + 86_400_000) } : {}) } }
          : {}),
      };
      const skip = offset ?? 0;
      const [txs, total, accounts] = await Promise.all([
        db.transaction.findMany({
          where,
          orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          skip,
          take: EXPORT_PAGE_ROWS,
          select: {
            occurredAt: true, type: true, amount: true, currency: true, amountBase: true, categoryKey: true,
            merchant: true, note: true, source: true, entity: true, accountId: true, counterAccountId: true,
            counterAmount: true, counterCurrency: true, items: true,
          },
        }),
        db.transaction.count({ where }),
        db.account.findMany({ where: { userId }, select: { id: true, name: true } }),
      ]);
      const accountName = new Map(accounts.map((a) => [a.id, a.name]));
      // Merchant and note come from bank feeds as arbitrary sender text: a cell
      // starting with = + - @ (or a tab/CR) runs as a formula when the CSV is
      // opened in Excel or Sheets, so it is prefixed with ' (OWASP CSV injection).
      const esc = (v: unknown) => {
        let s = String(v ?? "");
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
      };
      const header =
        "date,type,amount,currency,amount_base,base_currency,category,merchant,note,source,entity,account,counter_account,counter_amount,counter_currency,items";
      const lines = txs.map((t) =>
        [
          t.occurredAt.toISOString().slice(0, 10),
          t.type,
          Number(t.amount),
          t.currency,
          Number(t.amountBase),
          user.baseCurrency,
          t.categoryKey ?? "",
          esc(t.merchant),
          esc(t.note),
          t.source,
          t.entity,
          esc(accountName.get(t.accountId)),
          esc(t.counterAccountId ? accountName.get(t.counterAccountId) : ""),
          t.counterAmount !== null ? Number(t.counterAmount) : "",
          t.counterCurrency ?? "",
          esc(t.items ? JSON.stringify(t.items) : ""),
        ].join(",")
      );
      const hasMore = skip + txs.length < total;
      return {
        content: [
          { type: "text" as const, text: [header, ...lines].join("\n") },
          ...(hasMore
            ? [{ type: "text" as const, text: JSON.stringify({ has_more: true, rows: txs.length, total, next_offset: skip + txs.length }) }]
            : []),
        ],
      };
    }
  );

  define(
    "export_profile",
    {
      title: "Export profile",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        "Everything except the transactions, as one JSON (GDPR portability, or a backup before moving): settings, accounts with their balance snapshots, budgets, saved recurring payments, the per-merchant category rules learned from the user's fixes, and bank/ZenMoney links (status and synced accounts; never tokens). Transactions come from export_transactions.",
      inputSchema: {},
    },
    async () => {
      const user = await getUser(userId);
      const [accounts, budgets, rules, connections, transactions, recurring] = await Promise.all([
        db.account.findMany({
          where: { userId },
          orderBy: { name: "asc" },
          include: { snapshots: { orderBy: { asOf: "asc" } } },
        }),
        db.budget.findMany({ where: { userId }, orderBy: { categoryKey: "asc" } }),
        db.merchantCategory.findMany({ where: { userId }, orderBy: { merchant: "asc" } }),
        db.bankConnection.findMany({ where: { userId }, orderBy: { provider: "asc" } }),
        db.transaction.count({ where: { userId } }),
        db.recurringPayment.findMany({ where: { userId }, orderBy: { name: "asc" }, include: { account: { select: { name: true } } } }),
      ]);
      return text({
        format: "myfinance-profile/1",
        exported_at: new Date().toISOString(),
        settings: {
          email: user.email,
          base_currency: user.baseCurrency,
          timezone: user.timezone,
          email_digest: user.digest ?? "not_chosen",
          created_at: user.createdAt.toISOString(),
        },
        accounts: accounts.map((a) => ({
          name: a.name,
          type: a.type,
          provider: a.provider,
          currency: a.currency,
          entity: a.entity,
          // Tuples keep a long daily series readable: [as_of, amount, currency]
          balance_snapshots: a.snapshots.map((b) => [b.asOf.toISOString().slice(0, 10), Number(b.amount), b.currency]),
        })),
        budgets: budgets.map((b) => ({
          category: b.categoryKey,
          amount: Number(b.amount),
          currency: user.baseCurrency,
          period: b.period,
        })),
        merchant_rules: rules.map((r) => ({ merchant: r.merchant, category: r.categoryKey })),
        recurring_payments: recurring.map((r) => ({
          name: r.name,
          ...(r.merchant ? { merchant: r.merchant } : {}),
          amount: Number(r.amount),
          currency: r.currency,
          cadence: r.cadence,
          next_date: r.nextDate.toISOString().slice(0, 10),
          category: r.categoryKey,
          ...(r.account ? { account: r.account.name } : {}),
          auto_log: r.autoLog,
        })),
        connections: await Promise.all(
          connections.map(async (c) => {
            const meta = (c.meta ?? {}) as EbConnectionMeta;
            return {
              provider: c.provider,
              status: c.status,
              ...(c.provider === "enablebanking"
                ? { bank: meta.aspsp?.name, country: meta.aspsp?.country, consent_valid_until: meta.validUntil }
                : { backend: c.apiBase.replace("https://api.", "") }),
              connected_at: c.createdAt.toISOString(),
              last_sync: c.lastSyncAt?.toISOString() ?? null,
              accounts: (await connectionAccounts(c)).map((a) => ({ account: a.name, enabled: a.enabled })),
            };
          })
        ),
        transactions: { count: transactions, export: "export_data what=transactions (CSV, paged)" },
      });
    }
  );

  define(
    "connect_zenmoney",
    {
      title: "Connect ZenMoney",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Link a ZenMoney account (both zenmoney.app international and zenmoney.ru work; the right backend is auto-detected) for read-only transaction sync. action=paste_token stores the user's personal ZenMoney API token: get it free at zerro.app - log in choosing YOUR ZenMoney version on the login screen, then open zerro.app/token and copy it. action=status shows connection health and the synced accounts list. action=set_account_sync with account + enabled turns syncing of ONE account on or off, for example when the same bank is also connected via connect_bank. action=disconnect removes the link and stored token; already-imported transactions stay. After connecting, run sync_zenmoney.",
      inputSchema: {
        action: z.enum(["paste_token", "status", "disconnect", "set_account_sync"]),
        token: z.string().min(10).optional().describe("ZenMoney API token. Required for action=paste_token."),
        account: z.string().optional().describe("set_account_sync: account name or id (see action=status)."),
        enabled: z.boolean().optional().describe("set_account_sync: true = resume syncing this account, false = stop."),
      },
    },
    async ({ action, token, account, enabled }) => {
      await getUser(userId);
      const existing = await db.bankConnection.findUnique({
        where: { userId_provider: { userId, provider: "zenmoney" } },
      });

      if (action === "status") {
        if (!existing) return text({ connected: false, hint: "Connect with action=paste_token." });
        const map = (existing.accountMap ?? {}) as Record<string, { accountId: string; enabled: boolean }>;
        return text({
          connected: true,
          status: existing.status,
          backend: existing.apiBase.replace("https://api.", ""),
          last_sync: existing.lastSyncAt?.toISOString() ?? null,
          last_error: existing.lastError ?? undefined,
          accounts_synced: Object.values(map).filter((m) => m.enabled).length,
          accounts: await connectionAccounts(existing),
          auto_sync: "Healthy connections are synced server-side roughly daily.",
        });
      }

      if (action === "set_account_sync") {
        if (!existing) throw new Error("No ZenMoney connection. Connect with action=paste_token first.");
        if (!account || enabled === undefined) throw new Error("set_account_sync requires account and enabled.");
        const name = await setAccountSync(existing, account, enabled);
        return text({
          account: name,
          provider: "zenmoney",
          enabled,
          note: enabled
            ? "Sync resumed. ZenMoney diffs are incremental; a long-disabled account may have a history gap."
            : "This account is no longer pulled from ZenMoney. Already-imported transactions were kept; remove them with get_transactions + delete_transactions if they duplicate another source.",
        });
      }

      if (action === "disconnect") {
        if (!existing) return text({ connected: false });
        await db.bankConnection.delete({ where: { id: existing.id } });
        logEvent("bank_disconnected", userId, { provider: "zenmoney" });
        return text({ disconnected: true, note: "Token erased. Imported transactions were kept." });
      }

      if (!token) throw new Error("action=paste_token requires the token parameter.");
      // Validate before storing AND detect which ZenMoney backend issued the
      // token (zenmoney.app international vs zenmoney.ru run separate servers).
      const apiBase = await detectZenHost(token);
      const tokenEnc = encryptToken(token);
      await db.bankConnection.upsert({
        where: { userId_provider: { userId, provider: "zenmoney" } },
        update: { tokenEnc, apiBase, status: "active", lastError: null, lastFailedAt: null },
        create: { userId, provider: "zenmoney", tokenEnc, apiBase },
      });
      logEvent("bank_connected", userId, { provider: "zenmoney" });
      return text({
        connected: true,
        next: "Run zenmoney action=sync to import accounts and transaction history. Use months_back to limit history, or dry_run for a preview.",
      });
    }
  );

  define(
    "sync_zenmoney",
    {
      title: "Sync ZenMoney",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Pull transactions, accounts and balances from the linked ZenMoney account (read-only, incremental after the first run, safe to re-run). First sync imports full history unless months_back is set. dry_run previews transaction changes (account mapping is still saved). Report includes unmapped ZenMoney tags: those rows land in category 'other' for the user to review. If the same real bank account is also connected via connect_bank its transactions WILL duplicate: relay any overlap_warnings from the response to the user and offer to disable one side (action=set_account_sync).",
      inputSchema: {
        dry_run: z.boolean().optional().describe("Preview transaction changes without writing them."),
        months_back: z
          .number()
          .int()
          .positive()
          .max(240)
          .optional()
          .describe("First sync only: import history no older than this many months. Default: everything."),
      },
    },
    pricing(async ({ dry_run, months_back }) => {
      const report = await syncZenMoney(userId, { dryRun: dry_run, monthsBack: months_back });
      return text(report);
    })
  );

  // Direct bank sync only for accounts that can use it (bankSyncOffered):
  // for everyone else these two tools led to a dead end.
  if (options.bankSync) {
    define(
      "connect_bank",
      {
        title: "Connect a bank",
        // Not idempotent: each start opens a new consent link.
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description:
          "Link a real bank account via open banking (Enable Banking, EU/UK/EEA coverage) for read-only transaction sync. If the user's country or bank is not listed, stop here and import a statement instead (import_transactions). Flow: action=list_banks with the user's country (and optional search) to find the exact bank name -> action=start with bank_name + country -> give the user the returned authorize_url to open and approve at their bank -> after they confirm they are done, run sync_bank. action=status shows connection health, consent expiry and the synced accounts list. action=set_account_sync with account + enabled turns syncing of ONE account on or off, for example when the same bank is also connected via another source. action=disconnect revokes the session and removes the link; imported transactions stay. Only one bank connection at a time for now; connecting a different bank replaces the previous one after disconnect. To renew the consent of the same bank (ending soon or ended), run action=start again with the same bank_name and country: no disconnect (that drops the link and its per-account settings).",
        inputSchema: {
          action: z.enum(["list_banks", "start", "status", "disconnect", "set_account_sync"]),
          country: z
            .string()
            .length(2)
            .optional()
            .describe("2-letter country code (FI, DE, FR, ...). Required for list_banks and start."),
          search: z.string().optional().describe("list_banks: case-insensitive substring filter on bank names."),
          bank_name: z
            .string()
            .optional()
            .describe("start: exact bank name as returned by list_banks. Required for action=start."),
          account: z.string().optional().describe("set_account_sync: account name or id (see action=status)."),
          enabled: z.boolean().optional().describe("set_account_sync: true = resume syncing this account, false = stop."),
        },
      },
      async ({ action, country, search, bank_name, account, enabled }) => {
        await getUser(userId);
        if (!ebConfigured()) {
          throw new Error(`Bank connections are not enabled on this server. ${STATEMENT_PATH}`);
        }
        const existing = await db.bankConnection.findUnique({
          where: { userId_provider: { userId, provider: "enablebanking" } },
        });

        if (action === "list_banks") {
          if (!country) throw new Error("list_banks requires the country parameter (2-letter code).");
          if (!bankSearchAllowed(userId)) {
            throw new Error(`Too many bank searches in the last hour. ${STATEMENT_PATH}`);
          }
          const all = await ebAspsps(country);
          const q = search?.toLowerCase();
          const matches = q ? all.filter((a) => a.name.toLowerCase().includes(q)) : all;
          if (matches.length === 0) {
            // No "try start" here: a start for a bank that is not listed only
            // sends the model back to list_banks, and clients looped on that.
            return text({
              country: country.toUpperCase(),
              total: 0,
              banks: [],
              not_available: all.length
                ? `No bank matching "${search}" is available for direct sync in ${country.toUpperCase()}.`
                : `Direct bank sync does not cover ${country.toUpperCase()}.`,
              instead: STATEMENT_PATH,
            });
          }
          return text({
            country: country.toUpperCase(),
            total: matches.length,
            banks: matches.slice(0, 30).map((a) => a.name),
            ...(matches.length > 30 ? { hint: "More than 30 matches; narrow with the search parameter." } : {}),
            next: "Call bank action=start with the exact bank_name and country.",
          });
        }

        if (action === "status") {
          if (!existing) return text({ connected: false, hint: "Connect with action=start." });
          const meta = (existing.meta ?? {}) as EbConnectionMeta;
          const map = (existing.accountMap ?? {}) as Record<string, { enabled: boolean }>;
          return text({
            connected: existing.status === "active",
            status: existing.status,
            bank: meta.aspsp?.name,
            country: meta.aspsp?.country,
            consent_valid_until: meta.validUntil,
            last_sync: existing.lastSyncAt?.toISOString() ?? null,
            last_error: existing.lastError ?? undefined,
            accounts_synced: Object.values(map).filter((m) => m.enabled).length,
            accounts: await connectionAccounts(existing),
            auto_sync: "Healthy connections are synced server-side roughly daily.",
            ...renewHint(existing),
          });
        }

        if (action === "set_account_sync") {
          if (!existing) throw new Error("No bank connection. Connect with action=start first.");
          if (!account || enabled === undefined) throw new Error("set_account_sync requires account and enabled.");
          const name = await setAccountSync(existing, account, enabled);
          return text({
            account: name,
            provider: "enablebanking",
            enabled,
            note: enabled
              ? "Sync resumed. A long-disabled account may have a history gap: the bank re-fetches only a few days behind the cursor; re-sync with months_back after reconnecting if needed."
              : "This account is no longer pulled from the bank. Already-imported transactions were kept; remove them with get_transactions + delete_transactions if they duplicate another source.",
          });
        }

        if (action === "disconnect") {
          if (!existing) return text({ connected: false });
          if (existing.tokenEnc) await revokeEbSession(existing.tokenEnc);
          await db.bankConnection.delete({ where: { id: existing.id } });
          logEvent("bank_disconnected", userId, { provider: "enablebanking" });
          return text({ disconnected: true, note: "Bank access revoked. Imported transactions were kept." });
        }

        // action=start
        if (!country || !bank_name) throw new Error("action=start requires bank_name and country.");
        // Renewal: in a consent's last week the same bank may be started again
        // without a disconnect (the reminder email and bank_notice offer it).
        const liveAspsp = (existing?.meta as EbConnectionMeta | null)?.aspsp;
        const renewing =
          !!existing &&
          !!consentPhase(existing) &&
          liveAspsp?.name.toLowerCase() === bank_name.toLowerCase() &&
          liveAspsp.country.toUpperCase() === country.toUpperCase();
        if (existing && existing.status === "active" && !renewing) {
          throw new Error(
            "A bank is already connected. Run bank action=disconnect first to replace it (renewing the same bank needs no disconnect in its consent's last 7 days)."
          );
        }
        const banks = await ebAspsps(country);
        const bank = banks.find((b) => b.name.toLowerCase() === bank_name.toLowerCase());
        if (!bank) {
          throw new Error(
            `Bank "${bank_name}" not found in ${country.toUpperCase()}. If list_banks did not show it, it is not available for direct sync. ${STATEMENT_PATH}`
          );
        }
        const state = crypto.randomUUID();
        // Consent window: as long as the bank allows, up to the 180 days PSD2
        // gives in the EU (Revolut grants all 180); 90 days when the bank does
        // not say. A 90-day cap once halved every user's time between renewals.
        const maxSeconds = Math.min(bank.maximum_consent_validity ?? 90 * 86_400, 180 * 86_400);
        const validUntil = new Date(Date.now() + maxSeconds * 1000).toISOString();
        const { url } = await ebStartAuth({ aspspName: bank.name, country, state, validUntil });
        if (renewing && existing) {
          // The current consent keeps syncing until the new one is confirmed:
          // the attempt lives in meta beside it, the confirm swaps the session
          // (and revokes the old one), and an abandoned renewal changes nothing.
          const keep = stripAttempt((existing.meta ?? {}) as Record<string, unknown>);
          await db.bankConnection.update({
            where: { id: existing.id },
            data: { meta: { ...keep, state, startedAt: Date.now(), renewal: true } as object },
          });
          logEvent("bank_connected", userId, { provider: "enablebanking", renewal: true });
          return text({
            authorize_url: url,
            bank: bank.name,
            renewal: true,
            instructions:
              "Show authorize_url to the user as a clickable link. They open it, sign in at their bank and approve read-only access again, then confirm on our page. The current access keeps syncing until then. The link works once, within 30 minutes.",
          });
        }
        await db.bankConnection.upsert({
          where: { userId_provider: { userId, provider: "enablebanking" } },
          // accountMap survives a consent renewal: it carries which accounts the
          // user switched off (set_account_sync) and their history cursors; the
          // next sync re-keys it to the new session.
          update: {
            tokenEnc: "",
            status: "pending",
            lastError: null,
            meta: { state, startedAt: Date.now(), aspsp: { name: bank.name, country: country.toUpperCase() } },
          },
          create: {
            userId,
            provider: "enablebanking",
            status: "pending",
            meta: { state, startedAt: Date.now(), aspsp: { name: bank.name, country: country.toUpperCase() } },
          },
        });
        logEvent("bank_connected", userId, { provider: "enablebanking" });
        return text({
          authorize_url: url,
          bank: bank.name,
          instructions:
            "Show authorize_url to the user as a clickable link. They open it, sign in at their bank and approve read-only access, then confirm on our page that the MyFinance account shown is theirs. The link works once, within 30 minutes. When they say they are done, run bank action=sync.",
        });
      }
    );

    define(
      "sync_bank",
      {
        title: "Sync bank",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        description:
          "Pull booked transactions and balances from the connected bank (via connect_bank; read-only, incremental, safe to re-run). First sync imports months_back of history (default 3; banks may return less). Equal-amount same-day debit/credit pairs across the user's own synced accounts are merged into transfers. Categories come from the user's remembered per-merchant fixes first, then MCC; the rest land in 'other'. The server also auto-syncs healthy connections roughly daily; run this only for immediate freshness or right after connecting. If the same real bank account is also connected via ZenMoney its transactions WILL duplicate: relay any overlap_warnings from the response to the user and offer to disable one side (action=set_account_sync).",
        inputSchema: {
          dry_run: z.boolean().optional().describe("Preview changes without writing them."),
          months_back: z
            .number()
            .int()
            .positive()
            .max(24)
            .optional()
            .describe("First sync only: how many months of history to request. Default 3."),
        },
      },
      pricing(async ({ dry_run, months_back }) => {
        await getUser(userId);
        const report = await syncEnableBanking(userId, { dryRun: dry_run, monthsBack: months_back });
        return text(report);
      })
    );
  }

  define(
    "delete_all_data",
    {
      title: "Delete all data",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Erase the user profile and ALL financial data permanently (GDPR). For removing a single money account use manage_account action=delete instead. Requires confirm='DELETE'.",
      inputSchema: { confirm: z.literal("DELETE") },
    },
    async () => {
      // A bank consent outlives our row: revoke it at Enable Banking first, as
      // disconnect does (the cascade alone would leave read access to the
      // user's bank valid for up to 180 days). Best-effort, never blocks erasure.
      const eb = await db.bankConnection.findUnique({
        where: { userId_provider: { userId, provider: "enablebanking" } },
      });
      if (eb?.tokenEnc) await revokeEbSession(eb.tokenEnc);
      const { email, reviewAccount } = await getUser(userId);
      await db.$transaction([
        db.oauthAccessToken.deleteMany({ where: { userId } }),
        db.oauthRefreshToken.deleteMany({ where: { userId } }),
        db.oauthCode.deleteMany({ where: { userId } }),
        // Events carry the user id without a relation, so nothing cascades to
        // them; they hold tool usage and error classes keyed to this person.
        db.event.deleteMany({ where: { userId } }),
        db.user.delete({ where: { id: userId } }),
      ]);
      // Whose erasure, never who: /admin counts users' own, not test runs.
      logEvent("account_deleted", undefined, { by: accountKind(email, reviewAccount) });
      return text({ deleted: true, note: "All data erased. The connector is now disconnected." });
    }
  );

  // ---- Merged tools (0.18.0). Each runs the original tools' handlers, which
  // stay callable under their old names for clients that kept an old tool
  // list (LEGACY_TOOLS). Reads and writes are never merged: a client asks
  // before every call of a tool that is not read-only.

  define(
    "manage_account",
    {
      title: "Manage accounts",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description:
        "Money accounts (bank, card, cash, investment), one action per call. create: name, type, currency (entity optional). update: account plus new_name, type, currency or entity (history stays; an entity change affects future rows). set_balance: account, amount, optional currency and date: the REAL balance from the bank app at the end of that date; balances are this snapshot plus later flows. merge: source into target, moving every row, dropping duplicates (same type, currency, amount, date within dedup_window_days; the row with a bank reference wins) and deleting source; typical for a statement-import account and a bank-sync account of the same bank; run dry_run=true first and show the counts. delete: account with its snapshots; delete_transactions=true when it still has rows; delete_all_data erases everything. Transfers between own accounts never count as spending.",
      inputSchema: {
        action: z.enum(["create", "update", "set_balance", "merge", "delete"]),
        account: z.string().min(1).optional().describe("update, set_balance, delete: the account's name (see get_accounts)."),
        name: z.string().min(1).max(40).optional().describe("create: short name, e.g. 'Revolut', 'Mono black', 'IBKR'."),
        new_name: z.string().min(1).max(40).optional().describe("update: the new name."),
        type: z.enum(ACCOUNT_TYPES).optional().describe("create (required), update: cash | bank | card | investment."),
        currency: currencySchema
          .optional()
          .describe("create (required): main currency. update: main currency the balance is shown in. set_balance: default the account's."),
        entity: entitySchema.optional().describe("create, update: personal (default) or business, the default scope of the account's rows."),
        amount: z.number().optional().describe("set_balance: the balance shown by the bank or broker."),
        date: dateSchema.optional().describe("set_balance: balance as of the end of this date. Default: today."),
        source: z.string().min(1).optional().describe("merge: account to merge FROM (deleted afterwards)."),
        target: z.string().min(1).optional().describe("merge: account to merge INTO (kept)."),
        dry_run: z.boolean().optional().describe("merge: preview counts without changing anything."),
        dedup_window_days: z.number().int().min(0).max(14).optional().describe("merge: duplicate match window in days, default 3; 0 = bank-reference duplicates only."),
        delete_transactions: z.boolean().optional().describe("delete: must be true when the account still has transactions."),
      },
    },
    async ({ action, ...rest }, extra) =>
      delegate(
        { create: "create_account", update: "update_account", set_balance: "log_balance", merge: "merge_accounts", delete: "delete_account" }[action],
        rest,
        extra
      )
  );

  define(
    "export_data",
    {
      title: "Export data",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description: `The user's data, for portability (GDPR) or a backup. what=profile: everything except the transactions as one JSON (settings, accounts with balance snapshots, budgets, saved recurring payments, the merchant category rules learned from the user's fixes, bank and ZenMoney links without tokens). what=transactions: all transactions as CSV, oldest first, with the account and the other side of transfers, up to ${EXPORT_PAGE_ROWS} rows per call: when a second text block reports has_more, call again with offset=next_offset and the same filters.`,
      inputSchema: {
        what: z.enum(["profile", "transactions"]),
        from: dateSchema.optional().describe("transactions: from this date."),
        to: dateSchema.optional().describe("transactions: up to this date."),
        entity: entitySchema.optional().describe("transactions: one scope only, e.g. business rows for the accountant."),
        offset: z.number().int().min(0).optional().describe("transactions: skip this many rows (paging). Default 0."),
      },
    },
    async ({ what, ...rest }, extra) => delegate(what === "profile" ? "export_profile" : "export_transactions", what === "profile" ? {} : rest, extra)
  );

  define(
    "zenmoney",
    {
      title: "ZenMoney sync",
      // destructive: a sync deletes rows removed in ZenMoney, disconnect drops the link
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      description:
        "Read-only sync with a ZenMoney account (zenmoney.app international and zenmoney.ru both work; the backend is detected). action=paste_token stores the user's personal ZenMoney API token: free at zerro.app (log in choosing YOUR ZenMoney version, then open zerro.app/token and copy it). action=sync pulls transactions, accounts and balances (incremental, safe to re-run; the first sync takes the full history unless months_back is set; dry_run previews; unmapped ZenMoney tags land in 'other' for the user to review). action=status: connection health and synced accounts. action=set_account_sync with account + enabled turns ONE account on or off, e.g. when the same bank also syncs from another source (relay any overlap_warnings). action=disconnect removes the link and token; imported rows stay.",
      inputSchema: {
        action: z.enum(["paste_token", "sync", "status", "set_account_sync", "disconnect"]),
        token: z.string().min(10).optional().describe("paste_token: the ZenMoney API token."),
        account: z.string().optional().describe("set_account_sync: account name or id (see action=status)."),
        enabled: z.boolean().optional().describe("set_account_sync: true = resume syncing this account, false = stop."),
        dry_run: z.boolean().optional().describe("sync: preview transaction changes without writing them."),
        months_back: z.number().int().positive().max(240).optional().describe("sync, first run only: import history no older than this many months."),
      },
    },
    async ({ action, dry_run, months_back, ...rest }, extra) =>
      action === "sync" ? delegate("sync_zenmoney", { dry_run, months_back }, extra) : delegate("connect_zenmoney", { action, ...rest }, extra)
  );

  // Direct bank sync only for accounts that can use it (bankSyncOffered).
  if (options.bankSync) {
    define(
      "bank",
      {
        title: "Bank sync",
        // Not idempotent: each start opens a new consent link. destructive:
        // disconnect revokes the consent and drops the link.
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description:
          "Read-only sync with a real bank via open banking (Enable Banking, EU/UK/EEA). If the user's country or bank is not listed, stop and import a statement instead (import_transactions). Flow: action=list_banks with the country (and optional search) for the exact bank name; action=start with bank_name + country returns an authorize_url the user opens and approves at the bank; when they are done, action=sync (first sync takes months_back of history, default 3; later ones are incremental; the server also syncs healthy connections daily). action=status: health, consent expiry, synced accounts. action=set_account_sync with account + enabled turns ONE account on or off (relay any overlap_warnings: the same bank via ZenMoney duplicates). action=disconnect revokes the session; imported rows stay. One bank connection at a time. To renew its consent (ending soon or ended), run action=start with the same bank_name and country: never disconnect first (that drops the link and its per-account settings).",
        inputSchema: {
          action: z.enum(["list_banks", "start", "sync", "status", "set_account_sync", "disconnect"]),
          country: z.string().length(2).optional().describe("2-letter country code (FI, DE, FR, ...). Required for list_banks and start."),
          search: z.string().optional().describe("list_banks: case-insensitive filter on bank names."),
          bank_name: z.string().optional().describe("start: exact bank name as list_banks returned it."),
          account: z.string().optional().describe("set_account_sync: account name or id (see action=status)."),
          enabled: z.boolean().optional().describe("set_account_sync: true = resume syncing this account, false = stop."),
          dry_run: z.boolean().optional().describe("sync: preview changes without writing them."),
          months_back: z.number().int().positive().max(24).optional().describe("sync, first run only: months of history to request. Default 3."),
        },
      },
      async ({ action, dry_run, months_back, ...rest }, extra) =>
        action === "sync" ? delegate("sync_bank", { dry_run, months_back }, extra) : delegate("connect_bank", { action, ...rest }, extra)
    );
  }
}
