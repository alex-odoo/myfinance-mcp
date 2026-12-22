/**
 * Gate A end-to-end proof, self-contained:
 * spawns the server with test credentials, then walks the exact path a
 * Claude.ai custom connector takes: metadata discovery -> dynamic client
 * registration -> authorize (login form) -> PKCE code exchange -> MCP
 * initialize/tools/ping -> refresh -> negative cases. The OAuth path runs
 * twice: as a public client and as a confidential one (client_secret_post,
 * which is how claude.ai registers).
 *
 * Usage: bun run scripts/gate-a-e2e.ts [baseUrl]
 * Spawn mode (no argument) runs on a separate local TEST database,
 * E2E_DATABASE_URL: never the one in DATABASE_URL and never Supabase.
 * With baseUrl argument it tests a running (e.g. production) server instead
 * of spawning one; set E2E_EMAIL/E2E_PASSWORD env for that mode.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Subprocess } from "bun";

const externalBase = process.argv[2];
const PORT = 8790;
const BASE = externalBase?.replace(/\/$/, "") ?? `http://localhost:${PORT}`;
// Spawn mode deletes and recreates its test user, so it never takes an
// identity from the environment: E2E_EMAIL/E2E_PASSWORD are the prod-smoke
// credentials of a REAL account.
const EMAIL = externalBase ? (process.env.E2E_EMAIL ?? "gate-a@test.local") : "gate-a@test.local";
// A random password per run: spawn mode once wrote this account into the
// production database, where a password from this public repo would have
// opened it to anyone; a test database deserves the same habit.
const PASSWORD = externalBase ? (process.env.E2E_PASSWORD ?? "gate-a-secret") : randomBytes(18).toString("base64url");
const REDIRECT_URI = "http://localhost:19999/callback";
/** Short refresh-reuse grace for the spawned server, so expiry is testable. */
const E2E_REFRESH_GRACE_MS = 1500;
/**
 * How long a repeated sign-in form waits for the client to redeem the first
 * one's code. The production default: a redemption here is several round
 * trips to the remote database and must land inside it.
 */
const E2E_SIGN_IN_REPEAT_WAIT_MS = 4000;

/**
 * The separate test database for spawn mode, schema synced. The hosted
 * database accepts connections only from the app server, and a test run must
 * never write accounts into real data.
 */
function testDatabaseUrl(): string {
  const url = process.env.E2E_DATABASE_URL ?? "";
  if (!url) throw new Error("E2E_DATABASE_URL is required: a separate local test database (never production).");
  if (url === process.env.DATABASE_URL) throw new Error("E2E_DATABASE_URL equals DATABASE_URL: the e2e never runs on the main database.");
  if (/supabase\.(com|co)/.test(url)) throw new Error("E2E_DATABASE_URL points at Supabase: use a local test database.");
  // Non-destructive schema sync: fails instead of dropping anything.
  const push = Bun.spawnSync(["./node_modules/.bin/prisma", "db", "push"], {
    env: { ...process.env, DATABASE_URL: url },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (push.exitCode !== 0) throw new Error(`prisma db push on the test database failed: ${push.stderr.toString().slice(0, 400)}`);
  return url;
}

let passed = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (!cond) throw new Error(`FAIL: ${name}${detail ? ` :: ${detail}` : ""}`);
  passed += 1;
  console.log(`  ok ${name}`);
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function round2c(n: number): number {
  return Math.round(n * 100) / 100;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function mcpCall(token: string, body: unknown): Promise<any> {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: res.status === 202 ? null : await res.json() };
}

let serverProc: Subprocess | null = null;
/** OAuth clients this run registered; spawn mode deletes them on exit. */
const createdClients: string[] = [];
/** Spawn-mode test user, to prove delete_all_data leaves nothing keyed to it. */
let testUserId = "";
let zenStub: { stop: (closeActiveConnections?: boolean) => void } | null = null;
let ebStub: { stop: (closeActiveConnections?: boolean) => void } | null = null;

const ZEN_PORT = 8791;
const ZEN_TOKEN = "zen-e2e-token-0123456789";
const EB_PORT = 8792;
const MAIL_PORT = 8793;
/** Every email the spawned server sent (Resend stub): sign-in codes and signup notices. */
const sentMail: Array<{ to: string; subject: string; text: string; headers?: Record<string, string> }> = [];
let mailStub: { stop: (closeActiveConnections?: boolean) => void } | null = null;
/** Users this run created besides the gate-a test user; spawn mode deletes them on exit. */
const createdUserEmails: string[] = [];
const GOOGLE_CLIENT_ID = "e2e-google-client.apps.googleusercontent.com";
/** The only address the spawned server lets into /admin. */
const ADMIN_EMAIL = "admin@test.local";
let googleStub: { port?: number; stop: (closeActiveConnections?: boolean) => void } | null = null;
const runStartedAt = new Date();
let cimdStub: { port?: number; stop: (closeActiveConnections?: boolean) => void } | null = null;
/** What /flaky.json answers: its document, 503 (host down) or 404 (withdrawn). */
let cimdMode: "ok" | "down" | "gone" = "ok";
let cimdFlakyHits = 0;

/**
 * Published client documents (CIMD) on a free loopback port. /client.json is
 * a valid one; the others each break one rule; /flaky.json is steered by
 * cimdMode.
 */
function startCimdStub() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const doc = (extra: object = {}) => ({
        client_id: `http://127.0.0.1:${url.port}${url.pathname}`,
        client_name: "E2E Published Client",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...extra,
      });
      switch (url.pathname) {
        case "/client.json":
          return Response.json(doc(), { headers: { "cache-control": "public, max-age=300" } });
        case "/wrong-id.json":
          return Response.json(doc({ client_id: "http://127.0.0.1:1/other.json" }));
        case "/secret.json":
          return Response.json(doc({ client_secret: "e2e-secret" }));
        case "/jwt.json":
          return Response.json(doc({ token_endpoint_auth_method: "private_key_jwt" }));
        case "/noauth.json": {
          const { token_endpoint_auth_method: _method, ...rest } = doc();
          return Response.json(rest);
        }
        case "/chatgpt.json":
          // ChatGPT's shape: a signed-assertion preference, "none" in the plural list
          return Response.json(
            doc({ client_name: "E2E ChatGPT-style", token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"] })
          );
        case "/norefresh.json":
          return Response.json(doc({ client_name: "E2E No Refresh", grant_types: ["authorization_code"] }));
        case "/moved.json":
          return new Response(null, { status: 302, headers: { location: "/client.json" } });
        case "/big.json":
          return Response.json(doc({ padding: "x".repeat(20_000) }));
        case "/flaky.json":
          cimdFlakyHits++;
          if (cimdMode === "down") return new Response("unavailable", { status: 503 });
          if (cimdMode === "gone") return new Response("not found", { status: 404 });
          return Response.json(doc({ client_name: "E2E Flaky Client" }));
        default:
          return new Response("not found", { status: 404 });
      }
    },
  });
}

/**
 * Google token endpoint stub, on a free port. A code "e2e-email:<address>[#n]"
 * comes back once as an id_token for that verified address; any other code,
 * or one already exchanged, is refused, as Google refuses them.
 */
function startGoogleStub() {
  const spent = new Set<string>();
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname !== "/token" || req.method !== "POST") return new Response("not found", { status: 404 });
      const code = new URLSearchParams(await req.text()).get("code") ?? "";
      if (!code.startsWith("e2e-email:") || spent.has(code)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      spent.add(code);
      const email = code.slice("e2e-email:".length).split("#")[0]!;
      const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const claims = {
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        exp: Math.floor(Date.now() / 1000) + 300,
        sub: `e2e-sub-${email}`,
        email,
        email_verified: true,
      };
      return Response.json({ id_token: `${part({ alg: "none" })}.${part(claims)}.sig` });
    },
  });
}

function startMailStub() {
  return Bun.serve({
    port: MAIL_PORT,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/emails" || req.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await req.json()) as { to: string[]; subject: string; text: string; headers?: Record<string, string> };
      sentMail.push({ to: body.to[0] ?? "", subject: body.subject, text: body.text, headers: body.headers });
      return Response.json({ id: `e2e-mail-${sentMail.length}` });
    },
  });
}
/** USD credit of the EB cross-currency pair, derived from the cached real rate (main). */
let ebFxCredit = "0.00";

/**
 * ZenMoney Diff API stub. Phases keyed by the cursor the server sends:
 * 0 -> full fixture; 1000 -> incremental (one changed row + deletions);
 * anything else (incl. the token-validation call with cursor=now) -> empty diff.
 */
function startZenStub() {
  const instruments = [
    { id: 3, shortTitle: "EUR" },
    { id: 9, shortTitle: "USDT" }, // crypto: no 3-letter code
  ];
  const accounts = [
    { id: "za-card", title: "Zen Card", type: "ccard", instrument: 3, balance: 900 },
    { id: "za-cash", title: "Zen Cash", type: "cash", instrument: 3, balance: 100 },
    { id: "za-loan", title: "Zen Loan", type: "loan", instrument: 3, balance: -5000 },
    { id: "za-arch", title: "Old Card", type: "ccard", instrument: 3, balance: 0, archive: true },
    { id: "za-usdt", title: "MEXC Spot", type: "ccard", instrument: 9, balance: 42 },
  ];
  const tags = [
    { id: "zt-food", title: "Продукты" },
    { id: "zt-garage", title: "Гараж" },
    { id: "zt-salary", title: "Зарплата" },
  ];
  const merchants = [{ id: "zm-lidl", title: "Lidl" }];
  const tx = (o: Record<string, unknown>) => ({
    income: 0,
    outcome: 0,
    incomeAccount: null,
    outcomeAccount: null,
    incomeInstrument: null,
    outcomeInstrument: null,
    changed: 900,
    ...o,
  });
  return Bun.serve({
    port: ZEN_PORT,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v8/diff/") return new Response("not found", { status: 404 });
      if (req.headers.get("authorization") !== `Bearer ${ZEN_TOKEN}`)
        return new Response("unauthorized", { status: 401 });
      const body = (await req.json()) as { serverTimestamp: number };
      if (body.serverTimestamp === 0) {
        return Response.json({
          serverTimestamp: 1000,
          instrument: instruments,
          account: accounts,
          tag: tags,
          merchant: merchants,
          transaction: [
            tx({ id: "zt1", date: "2026-07-10", outcome: 50, outcomeAccount: "za-card", outcomeInstrument: 3, tag: ["zt-food"], merchant: "zm-lidl" }),
            tx({ id: "zt2", date: "2026-07-10", outcome: 20, outcomeAccount: "za-card", outcomeInstrument: 3, tag: ["zt-garage"] }),
            tx({ id: "zt3", date: "2026-07-11", income: 1000, incomeAccount: "za-card", incomeInstrument: 3, tag: ["zt-salary"] }),
            tx({ id: "zt4", date: "2026-07-11", outcome: 100, outcomeAccount: "za-card", outcomeInstrument: 3, income: 100, incomeAccount: "za-cash", incomeInstrument: 3 }),
            tx({ id: "zt5", date: "2026-07-12", outcome: 30, outcomeAccount: "za-loan", outcomeInstrument: 3 }),
            tx({ id: "zt6", date: "2026-07-12", outcome: 15, outcomeAccount: "za-card", outcomeInstrument: 3, mcc: 5812, payee: "Trattoria" }),
            tx({ id: "zt7", date: "2026-07-12", outcome: 40, outcomeAccount: "za-card", outcomeInstrument: 3, income: 42, incomeAccount: "za-usdt", incomeInstrument: 9 }),
          ],
        });
      }
      if (body.serverTimestamp === 1000) {
        return Response.json({
          serverTimestamp: 2000,
          instrument: instruments,
          account: accounts,
          tag: tags,
          merchant: merchants,
          transaction: [
            tx({ id: "zt1", date: "2026-07-10", outcome: 55, outcomeAccount: "za-card", outcomeInstrument: 3, tag: ["zt-food"], merchant: "zm-lidl", changed: 1500 }),
          ],
          deletion: [
            { id: "zt2", object: "transaction", stamp: 1500 },
            { id: "zt3", object: "transaction", stamp: 1500 },
          ],
        });
      }
      return Response.json({ serverTimestamp: body.serverTimestamp + 1 });
    },
  });
}

/**
 * Enable Banking API stub. /auth returns a "bank consent" URL that points
 * straight at the server's callback (instant approval); two accounts, paged
 * transactions, one cross-account transfer pair, one cross-CURRENCY pair
 * (EUR debit + USD credit, FX-tolerance matched), one pending row.
 */
let ebCodesIssued = 0;
let ebLastValidUntil = ""; // the consent window the server asked for in its last /auth
let ebLastSessionId = ""; // the last Mock Bank session handed out
const ebSessionsDeleted: string[] = [];
const ebCodesUsed = new Set<string>();

function startEbStub() {
  const eur = (amount: string) => ({ currency: "EUR", amount });
  return Bun.serve({
    port: EB_PORT,
    async fetch(req) {
      const url = new URL(req.url);
      if (!req.headers.get("authorization")?.startsWith("Bearer ")) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.pathname === "/aspsps") {
        const country = url.searchParams.get("country") ?? "FI";
        return Response.json({
          aspsps: [
            { name: "Mock Bank", country, maximum_consent_validity: 15_552_000 }, // 180 days, as Revolut
            // Approves the sign-in but shares no account (the restricted tier).
            { name: "Empty Mock Bank", country, maximum_consent_validity: 7_776_000 },
          ],
        });
      }
      if (url.pathname === "/auth" && req.method === "POST") {
        const body = (await req.json()) as { state: string; redirect_url: string; aspsp?: { name?: string }; access?: { valid_until?: string } };
        ebLastValidUntil = body.access?.valid_until ?? "";
        const empty = body.aspsp?.name === "Empty Mock Bank" ? "empty-" : "";
        return Response.json({ url: `${body.redirect_url}?code=e2e-eb-code-${empty}${++ebCodesIssued}&state=${body.state}` });
      }
      if (url.pathname === "/sessions" && req.method === "POST") {
        const body = (await req.json()) as { code: string };
        // A bank's authorization code works once, as at a real bank
        if (!body.code.startsWith("e2e-eb-code-") || ebCodesUsed.has(body.code)) return new Response("bad code", { status: 400 });
        ebCodesUsed.add(body.code);
        await Bun.sleep(150); // a real session call takes a moment: room for a double click
        if (body.code.startsWith("e2e-eb-code-empty-")) {
          return Response.json({
            session_id: "e2e-eb-session-empty",
            aspsp: { name: "Empty Mock Bank", country: "FI" },
            access: { valid_until: new Date(Date.now() + 90 * 86_400_000).toISOString() },
            accounts: [],
          });
        }
        ebLastSessionId = `e2e-eb-session-${body.code}`;
        return Response.json({
          session_id: ebLastSessionId,
          aspsp: { name: "Mock Bank", country: "FI" },
          access: { valid_until: new Date(Date.now() + 90 * 86_400_000).toISOString() },
          accounts: [
            { uid: "eb-acc-1", name: "Main Account", currency: "EUR", account_id: { iban: "FI2112345600000785" } },
            { uid: "eb-acc-2", name: "Savings", currency: "EUR", account_id: { iban: "FI2112345600000786" } },
            // Multi-currency sub-account repeating the same display name, like
            // Revolut repeats the holder's name on RON/EUR/USD sub-accounts.
            { uid: "eb-acc-3", name: "Main Account", currency: "RON", account_id: { iban: "FI2112345600000787" } },
          ],
        });
      }
      if (url.pathname === "/accounts/eb-acc-1/transactions") {
        if (url.searchParams.get("continuation_key") === "p2") {
          return Response.json({
            transactions: [
              { entry_reference: "ref-3", transaction_amount: eur("200.00"), credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-07-16", remittance_information: ["Own transfer"] },
              { entry_reference: "ref-4", transaction_amount: eur("15.30"), credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-07-16", creditor: { name: "Cafe X" } },
              { entry_reference: "ref-5", transaction_amount: eur("9.99"), credit_debit_indicator: "DBIT", status: "PDNG", booking_date: "2026-07-17", creditor: { name: "Pending Shop" } },
            ],
          });
        }
        return Response.json({
          transactions: [
            { entry_reference: "ref-1", transaction_amount: eur("12.50"), credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-07-15", creditor: { name: "Lidl Helsinki" }, merchant_category_code: "5411" },
            { entry_reference: "ref-2", transaction_amount: eur("2500.00"), credit_debit_indicator: "CRDT", status: "BOOK", booking_date: "2026-07-14", debtor: { name: "ACME Oy" }, remittance_information: ["Salary July"] },
            { entry_reference: "ref-fx-1", transaction_amount: eur("100.00"), credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-07-14", remittance_information: ["Exchanged to USD"] },
          ],
          continuation_key: "p2",
        });
      }
      if (url.pathname === "/accounts/eb-acc-2/transactions") {
        return Response.json({
          transactions: [
            { entry_reference: "ref-6", transaction_amount: eur("200.00"), credit_debit_indicator: "CRDT", status: "BOOK", booking_date: "2026-07-16", remittance_information: ["Own transfer"] },
          ],
        });
      }
      if (url.pathname === "/accounts/eb-acc-3/transactions") {
        return Response.json({
          transactions: [
            // 100 EUR at the day's rate + 1%: within the 2% pairing tolerance
            // (banks apply their own FX spread).
            { entry_reference: "ref-fx-2", transaction_amount: { currency: "USD", amount: ebFxCredit }, credit_debit_indicator: "CRDT", status: "BOOK", booking_date: "2026-07-14", remittance_information: ["Exchanged from EUR"] },
          ],
        });
      }
      if (url.pathname === "/accounts/eb-acc-3/balances") {
        return Response.json({ balances: [{ balance_type: "CLBD", balance_amount: { currency: "RON", amount: "0.00" } }] });
      }
      if (url.pathname === "/accounts/eb-acc-1/balances") {
        return Response.json({ balances: [{ balance_type: "CLBD", balance_amount: eur("3000.55") }] });
      }
      if (url.pathname === "/accounts/eb-acc-2/balances") {
        return Response.json({ balances: [{ balance_type: "CLBD", balance_amount: eur("1200.00") }] });
      }
      if (url.pathname.startsWith("/sessions/") && req.method === "DELETE") {
        ebSessionsDeleted.push(decodeURIComponent(url.pathname.slice("/sessions/".length)));
        return Response.json({ deleted: true });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

async function main(): Promise<void> {
  if (!externalBase) {
    // Before any src import: config.ts snapshots process.env at module load,
    // and the spawned server inherits it.
    process.env.DATABASE_URL = testDatabaseUrl();
    const { generateKeyPairSync } = await import("node:crypto");
    const ebKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    // The e2e process itself imports src modules (db, autosync); they must see
    // the same stub-pointing env as the spawned server BEFORE the first import,
    // because config.ts snapshots process.env at module load.
    process.env.TOKEN_ENC_KEY = "ab".repeat(32);
    process.env.EB_APP_ID = "e2e-eb-app";
    process.env.EB_PRIVATE_KEY_B64 = Buffer.from(ebKey).toString("base64");
    process.env.EB_API_ORIGIN = `http://localhost:${EB_PORT}`;
    process.env.ZENMONEY_API_BASE = `http://localhost:${ZEN_PORT}`;
    // In-process checks (13c) build MCP servers here: links they mint must
    // point at the spawned server, and their mail goes to the local stub.
    process.env.BASE_URL = BASE;
    process.env.RESEND_API_KEY = "e2e-resend-key";
    process.env.RESEND_API_BASE = `http://localhost:${MAIL_PORT}`;
    process.env.FROM_EMAIL = "noreply@test.local";
    // The run's own account keeps direct bank sync (12eb); new accounts do not.
    process.env.BANK_SYNC_EMAILS = EMAIL;
    // Published client documents come from a local http stub (2c).
    process.env.CIMD_ALLOW_LOOPBACK = "1";
    // Idempotency: a previously crashed run may have left the test user behind
    if (!EMAIL.endsWith("@test.local")) throw new Error(`refusing to wipe non-test user ${EMAIL}`);
    const { db } = await import("../src/db");
    await db.user.deleteMany({ where: { email: EMAIL } });
    // The cross-currency pairing fixture needs the real EUR->USD rate of its
    // date: fx_rates is the cache every conversion reads, so a fixture rate
    // must never be written into it. The stub's USD credit is that rate + 1%,
    // inside the 2% pairing tolerance banks' FX spreads need.
    const { convert } = await import("../src/fx");
    const fxEurUsd = await convert(100, "EUR", "USD", new Date("2026-07-14T00:00:00.000Z"));
    ebFxCredit = (Math.round(fxEurUsd.converted * 1.01 * 100) / 100).toFixed(2);
    const hash = await Bun.password.hash(PASSWORD);
    zenStub = startZenStub();
    ebStub = startEbStub();
    mailStub = startMailStub();
    googleStub = startGoogleStub();
    cimdStub = startCimdStub();
    serverProc = Bun.spawn(["bun", "run", "src/index.ts"], {
      env: {
        ...process.env,
        PORT: String(PORT),
        BASE_URL: BASE,
        MYFINANCE_MCP_EMAIL: EMAIL,
        MYFINANCE_MCP_PASSWORD_HASH: hash,
        // Fake Google OAuth client: enables the button + start/callback routes
        // so the redirect and CSRF-state negative paths are testable offline.
        GOOGLE_CLIENT_ID,
        GOOGLE_CLIENT_SECRET: "e2e-google-secret",
        GOOGLE_TOKEN_URL: `http://127.0.0.1:${googleStub.port}/token`,
        ADMIN_EMAILS: ADMIN_EMAIL,
        ZENMONEY_API_BASE: `http://localhost:${ZEN_PORT}`,
        TOKEN_ENC_KEY: "ab".repeat(32),
        REFRESH_REUSE_GRACE_MS: String(E2E_REFRESH_GRACE_MS),
        SIGN_IN_REPEAT_WAIT_MS: String(E2E_SIGN_IN_REPEAT_WAIT_MS),
        EB_APP_ID: "e2e-eb-app",
        EB_PRIVATE_KEY_B64: Buffer.from(ebKey).toString("base64"),
        EB_API_ORIGIN: `http://localhost:${EB_PORT}`,
        // Email sign-in on, every mail to the local stub; no real alert leaves
        // the run (signup notices would reach Telegram).
        RESEND_API_KEY: "e2e-resend-key",
        RESEND_API_BASE: `http://localhost:${MAIL_PORT}`,
        FROM_EMAIL: "noreply@test.local",
        NOTIFY_EMAIL: "ops@test.local",
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_CHAT_ID: "",
        // The run sends summaries itself (runDigests with a fixed clock).
        DIGEST_INTERVAL_MS: "0",
        // Directory review: the challenge token is served; the review account
        // is driven in process (13f), never from a developer's .env.
        OPENAI_APPS_CHALLENGE: "e2e-challenge-token",
        REVIEW_EMAIL: "",
        REVIEW_PASSWORD_HASH: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`${BASE}/health`);
        if (r.ok) break;
      } catch {
        /* not up yet */
      }
      await Bun.sleep(100);
      if (i === 49) throw new Error("server did not start");
    }
  }

  console.log(`Gate A e2e against ${BASE}`);

  // 0. Public landing stats: counts only, never amounts
  const statsRes = await fetch(`${BASE}/api/stats`);
  ok("stats endpoint responds", statsRes.ok);
  const stats: any = await statsRes.json();
  ok(
    "stats shape (counts only)",
    typeof stats.transactions === "number" &&
      typeof stats.currencies === "number" &&
      typeof stats.files === "number" &&
      Array.isArray(stats.timezone_list),
    JSON.stringify(stats).slice(0, 200)
  );

  // 1. Discovery
  const asMeta: any = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  ok("AS metadata", !!asMeta.authorization_endpoint && !!asMeta.token_endpoint);
  ok("PKCE S256 advertised", asMeta.code_challenge_methods_supported?.includes("S256"));
  const prm: any = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  ok("protected resource metadata", prm.resource?.endsWith("/mcp"));
  const prmRoot: any = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
  ok("protected resource metadata (root variant)", prmRoot.resource?.endsWith("/mcp"));
  // claude.ai picks its published identity (CIMD) only when both are listed
  ok(
    "AS metadata advertises client ID metadata documents for public clients",
    asMeta.client_id_metadata_document_supported === true && asMeta.token_endpoint_auth_methods_supported?.includes("none")
  );
  ok(
    "AS metadata lists offline_access next to finance",
    asMeta.scopes_supported?.includes("offline_access") && asMeta.scopes_supported?.includes("finance"),
    JSON.stringify(asMeta.scopes_supported)
  );
  ok(
    "issuer identification (RFC 9207) advertised, and both resource documents name the issuer exactly",
    asMeta.authorization_response_iss_parameter_supported === true &&
      prm.authorization_servers?.[0] === asMeta.issuer &&
      prmRoot.authorization_servers?.[0] === asMeta.issuer,
    JSON.stringify({ issuer: asMeta.issuer, prm: prm.authorization_servers, root: prmRoot.authorization_servers })
  );
  ok(
    "resource metadata keeps the resource's own scopes",
    JSON.stringify(prm.scopes_supported) === JSON.stringify(["finance"]),
    JSON.stringify(prm.scopes_supported)
  );

  const form = (url: string, params: Record<string, string>) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  const tokenPost = (params: Record<string, string>) => form(asMeta.token_endpoint, params);
  const oauthError = async (res: Response) => ((await res.json()) as { error?: string }).error;
  // /authorize binds the sign-in to the browser (mf_bid cookie); the login
  // POST and the Google leg must send it back, as a browser does.
  const browserCookie = (res: Response): string =>
    res.headers.getSetCookie().find((c) => c.startsWith("mf_bid="))?.split(";")[0] ?? "";
  // `ip`: a failure check of its own address, so the failed sign-ins it
  // counts never lock the run's real sign-ins out (5 per 15 minutes per IP).
  const loginPost = (requestId: string, password: string, cookie: string, ip?: string) =>
    fetch(`${BASE}/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie ? { cookie } : {}),
        ...(ip ? { "x-forwarded-for": ip } : {}),
      },
      body: new URLSearchParams({ request_id: requestId, email: EMAIL, password }),
      redirect: "manual",
    });
  const register = async (clientName: string, authMethod: "none" | "client_secret_post") => {
    const res = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod,
      }),
    });
    const json: any = await res.json();
    if (json.client_id) createdClients.push(json.client_id);
    return { status: res.status, json };
  };

  // 2. Dynamic client registration
  const { status: regStatus, json: client } = await register("Gate A e2e", "none");
  ok("dynamic registration", regStatus === 201 && !!client.client_id, JSON.stringify(client));
  // Registration is anonymous and permanent: oversized metadata is refused
  const { status: bigNameStatus, json: bigName } = await register("x".repeat(5000), "none");
  ok(
    "registration with a 5000-char client_name -> 400",
    bigNameStatus === 400 && bigName.error === "invalid_client_metadata",
    JSON.stringify({ status: bigNameStatus, error: bigName.error })
  );

  // 2b. Confidential client, registered the way claude.ai does it
  // (client_secret_post). The secret must never expire (the SDK's 30-day
  // default killed every claude.ai connector on day 31, 2026-09-24), it must
  // really be checked, refusals must leave a trace, and the whole flow must
  // work with it. Spawn mode only: writes to the DB.
  if (!externalBase) {
    const { status: confStatus, json: conf } = await register("Gate A e2e confidential", "client_secret_post");
    ok(
      "confidential client secret never expires",
      confStatus === 201 && !!conf.client_secret && conf.client_secret_expires_at === 0,
      JSON.stringify({ status: confStatus, expires: conf.client_secret_expires_at })
    );
    const auth = { client_id: conf.client_id, client_secret: conf.client_secret };
    const fakeRefresh = { grant_type: "refresh_token", refresh_token: "e2e-not-a-real-token" };
    // invalid_grant = client auth passed and the (fake) grant was judged
    ok("right secret passes client auth", (await oauthError(await tokenPost({ ...fakeRefresh, ...auth }))) === "invalid_grant");
    ok(
      "wrong secret -> invalid_client",
      (await oauthError(await tokenPost({ ...fakeRefresh, ...auth, client_secret: "wrong" }))) === "invalid_client"
    );
    ok(
      "missing secret -> invalid_client",
      (await oauthError(await tokenPost({ ...fakeRefresh, client_id: conf.client_id }))) === "invalid_client"
    );
    const { db: cdb } = await import("../src/db");
    const refusalWhere = {
      type: "oauth_error",
      AND: [
        { meta: { path: ["client_id"], equals: conf.client_id } },
        { meta: { path: ["error"], equals: "invalid_client" } },
      ],
    };
    let refusals = 0;
    for (let i = 0; i < 30 && refusals < 2; i++) {
      await Bun.sleep(100); // logEvent is fire-and-forget
      refusals = await cdb.event.count({ where: refusalWhere });
    }
    ok("client refusals logged as oauth_error events", refusals === 2, `found ${refusals}`);

    // Full flow with the secret: code exchange, refresh rotation, revocation
    const signIn = async () => {
      const verifier = b64url(randomBytes(48));
      const url = new URL(asMeta.authorization_endpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", conf.client_id);
      url.searchParams.set("redirect_uri", REDIRECT_URI);
      url.searchParams.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
      url.searchParams.set("code_challenge_method", "S256");
      const authRes = await fetch(url);
      const browser = browserCookie(authRes);
      const rid = (await authRes.text()).match(/name="request_id" value="([^"]+)"/)?.[1] ?? "";
      const login = await loginPost(rid, PASSWORD, browser);
      const code = new URL(login.headers.get("location") ?? "http://invalid/").searchParams.get("code") ?? "";
      const res = await tokenPost({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT_URI, ...auth });
      return { login, code, res, tok: (await res.json()) as any };
    };
    const refreshWith = (refresh_token: string) => tokenPost({ grant_type: "refresh_token", refresh_token, ...auth });
    const pingWith = async (token: string) =>
      (await mcpCall(token, { jsonrpc: "2.0", id: 90, method: "tools/call", params: { name: "ping", arguments: {} } })).status;

    const first = await signIn();
    ok("confidential: login redirects with code", first.login.status === 302 && !!first.code);
    const confTok = first.tok;
    ok("confidential: code + secret -> tokens", first.res.status === 200 && !!confTok.refresh_token, JSON.stringify(confTok));
    // Tokens are stored as their sha256, never as the bearer value
    const keyOf = (v: string) => createHash("sha256").update(v).digest("hex");
    const [rawRows, hashedRows] = await Promise.all([
      cdb.oauthRefreshToken.count({ where: { token: { in: [confTok.refresh_token, confTok.access_token] } } }),
      cdb.oauthRefreshToken.count({ where: { token: keyOf(confTok.refresh_token), grantId: { not: null }, grantIssuedAt: { not: null } } }),
    ]);
    const rawAccess = await cdb.oauthAccessToken.count({ where: { token: confTok.access_token } });
    ok(
      "tokens stored hashed, refresh token carries its grant",
      rawRows === 0 && rawAccess === 0 && hashedRows === 1,
      JSON.stringify({ rawRows, rawAccess, hashedRows })
    );
    const confRefRes = await refreshWith(confTok.refresh_token);
    const confRef: any = await confRefRes.json();
    ok(
      "confidential: refresh with secret rotates",
      confRefRes.status === 200 && !!confRef.refresh_token && confRef.refresh_token !== confTok.refresh_token,
      JSON.stringify({ status: confRefRes.status, error: confRef.error })
    );
    ok("confidential: refreshed access token works", (await pingWith(confRef.access_token)) === 200);
    const grantOf = async (refresh: string) =>
      (await cdb.oauthRefreshToken.findUnique({ where: { token: keyOf(refresh) } }))?.grantId ?? null;
    ok(
      "rotation keeps the grant",
      !!(await grantOf(confRef.refresh_token)) && (await grantOf(confRef.refresh_token)) === (await grantOf(confTok.refresh_token))
    );

    // A grant cannot be refreshed past a year after its sign-in
    await cdb.oauthRefreshToken.update({
      where: { token: keyOf(confRef.refresh_token) },
      data: { grantIssuedAt: new Date(Date.now() - 366 * 86_400_000) },
    });
    const tooOld = await refreshWith(confRef.refresh_token);
    ok("refresh of a year-old grant -> invalid_grant", tooOld.status === 400 && (await oauthError(tooOld)) === "invalid_grant");

    // Revoking the refresh token ends the grant: its access token dies too
    const revRes = await form(asMeta.revocation_endpoint, { token: confRef.refresh_token, ...auth });
    ok("confidential: revoke with secret", revRes.status === 200);
    ok("revoked refresh token refused", (await oauthError(await refreshWith(confRef.refresh_token))) === "invalid_grant");
    ok("revoking the refresh token revokes its access token", (await pingWith(confRef.access_token)) === 401);

    // Replay: a rotated token presented after the grace window means a copy
    // is out there, so the whole grant goes, the thief's successor included
    const second = await signIn();
    const victim = second.tok;
    const rotated: any = await (await refreshWith(victim.refresh_token)).json();
    ok("second sign-in rotates", !!rotated.refresh_token, JSON.stringify(rotated));
    await Bun.sleep(E2E_REFRESH_GRACE_MS + 300);
    const replay = await refreshWith(victim.refresh_token);
    ok("replayed refresh token -> invalid_grant", replay.status === 400 && (await oauthError(replay)) === "invalid_grant");
    ok("replay revokes the successor refresh token", (await oauthError(await refreshWith(rotated.refresh_token))) === "invalid_grant");
    ok("replay revokes the successor access token", (await pingWith(rotated.access_token)) === 401);
    let replays = 0;
    for (let i = 0; i < 30 && replays < 1; i++) {
      await Bun.sleep(100); // logEvent is fire-and-forget
      replays = await cdb.event.count({
        where: { type: "oauth_refresh_replay", meta: { path: ["client_id"], equals: conf.client_id } },
      });
    }
    ok("replay logged as an oauth_refresh_replay event", replays === 1, `found ${replays}`);

    // Idle registrations: no live token or code and over 30 days old -> gone;
    // a client holding a live refresh token is never touched
    const { OAuthStore } = await import("../src/oauth/store");
    const { json: idle } = await register("Gate A e2e idle", "none");
    const third = await signIn();
    ok("third sign-in for the prune check", third.res.status === 200);
    const monthAgo = new Date(Date.now() - 31 * 86_400_000);
    await cdb.oauthClient.updateMany({ where: { clientId: { in: [idle.client_id, conf.client_id] } }, data: { createdAt: monthAgo } });
    await new OAuthStore().pruneIdleClients();
    const left = await cdb.oauthClient.findMany({ where: { clientId: { in: [idle.client_id, conf.client_id] } }, select: { clientId: true } });
    ok(
      "idle client pruned, client with a live grant kept",
      left.length === 1 && left[0]!.clientId === conf.client_id,
      JSON.stringify(left)
    );
    const goneUrl = new URL(asMeta.authorization_endpoint);
    goneUrl.searchParams.set("response_type", "code");
    goneUrl.searchParams.set("client_id", idle.client_id);
    goneUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    goneUrl.searchParams.set("code_challenge", b64url(randomBytes(32)));
    goneUrl.searchParams.set("code_challenge_method", "S256");
    const gone = await fetch(goneUrl, { redirect: "manual" });
    ok(
      "pruned client at /authorize -> 400 page that says what to do",
      gone.status === 400 && (await gone.text()).includes("no longer registered"),
      String(gone.status)
    );
    await form(asMeta.revocation_endpoint, { token: third.tok.refresh_token, ...auth });

    // A row registered before 2026-09-27 carries the SDK's 30-day default
    // stamp (issued 31 days ago, so expired yesterday): it must keep working.
    const legacyIssued = Math.floor(Date.now() / 1000) - 31 * 86_400;
    await cdb.oauthClient.update({
      where: { clientId: conf.client_id },
      data: { data: { ...conf, client_id_issued_at: legacyIssued, client_secret_expires_at: legacyIssued + 30 * 86_400 } },
    });
    ok(
      "legacy 30-day default stamp still passes client auth",
      (await oauthError(await tokenPost({ ...fakeRefresh, ...auth }))) === "invalid_grant"
    );
    // Any other past expiry on the row is enforced: that is how a leaked
    // client gets cut off.
    await cdb.oauthClient.update({
      where: { clientId: conf.client_id },
      data: { data: { ...conf, client_secret_expires_at: Math.floor(Date.now() / 1000) - 60 } },
    });
    ok(
      "stored past secret expiry is enforced",
      (await oauthError(await tokenPost({ ...fakeRefresh, ...auth }))) === "invalid_client"
    );
  }

  // 2c. Published client identity (CIMD), claude.ai's "Use Claude's
  // published identity": the client_id is the URL of a document the client
  // serves. The server fetches and checks it; nothing is registered. Spawn
  // mode only: the documents come from a local stub.
  if (!externalBase && cimdStub) {
    const docUrl = (name: string) => `http://127.0.0.1:${cimdStub!.port}/${name}`;
    const published = docUrl("client.json");
    const flaky = docUrl("flaky.json");
    createdClients.push(published, flaky);
    const authorizeAs = async (clientId: string, scope?: string, redirectUri = REDIRECT_URI) => {
      const verifier = b64url(randomBytes(48));
      const url = new URL(asMeta.authorization_endpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
      url.searchParams.set("code_challenge_method", "S256");
      if (scope) url.searchParams.set("scope", scope);
      const res = await fetch(url, { redirect: "manual" });
      return { res, verifier, html: await res.text() };
    };
    const pub = await authorizeAs(published, "finance offline_access");
    const pubRid = pub.html.match(/name="request_id" value="([^"]+)"/)?.[1] ?? "";
    ok(
      "published client: /authorize shows the sign-in page with its published name",
      pub.res.status === 200 && !!pubRid && pub.html.includes("E2E Published Client"),
      String(pub.res.status)
    );
    const pubLogin = await loginPost(pubRid, PASSWORD, browserCookie(pub.res));
    const pubBack = new URL(pubLogin.headers.get("location") ?? "http://invalid/");
    const pubCode = pubBack.searchParams.get("code") ?? "";
    ok("authorization response carries iss = the metadata issuer (RFC 9207)", pubBack.searchParams.get("iss") === asMeta.issuer, pubBack.searchParams.get("iss") ?? "none");
    const pubTokRes = await tokenPost({
      grant_type: "authorization_code",
      code: pubCode,
      code_verifier: pub.verifier,
      redirect_uri: REDIRECT_URI,
      client_id: published,
    });
    const pubTok: any = await pubTokRes.json();
    ok(
      "published client: code -> tokens without a secret, refresh token included",
      pubTokRes.status === 200 && !!pubTok.access_token && !!pubTok.refresh_token,
      JSON.stringify({ status: pubTokRes.status, error: pubTok.error, desc: pubTok.error_description })
    );
    ok("offline_access asked for -> granted back in scope", String(pubTok.scope ?? "").split(" ").includes("offline_access"), String(pubTok.scope));
    ok(
      "published client: access token works",
      (await mcpCall(pubTok.access_token, { jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "ping", arguments: {} } })).status === 200
    );
    const pubRef = await tokenPost({ grant_type: "refresh_token", refresh_token: pubTok.refresh_token, client_id: published });
    const pubRefJson: any = await pubRef.json();
    ok(
      "published client: refresh rotates",
      pubRef.status === 200 && !!pubRefJson.refresh_token && pubRefJson.refresh_token !== pubTok.refresh_token,
      JSON.stringify({ status: pubRef.status, error: pubRefJson.error })
    );
    const { db: cdb } = await import("../src/db");
    const keptRow = await cdb.oauthClient.findUnique({ where: { clientId: published } });
    ok(
      "published client keeps a copy of its document after a sign-in",
      typeof (keptRow?.data as { cimd_fetched_at?: unknown } | undefined)?.cimd_fetched_at === "number"
    );
    const elsewhere = await authorizeAs(published, undefined, "https://elsewhere.example/callback");
    ok(
      "published client: a redirect_uri its document does not list -> 400, no redirect",
      elsewhere.res.status === 400 && !elsewhere.res.headers.get("location"),
      String(elsewhere.res.status)
    );
    const refusals: Array<[string, string]> = [
      ["wrong-id.json", "different client_id"],
      ["secret.json", "client secret"],
      ["jwt.json", "public clients only"],
      ["noauth.json", "public clients only"],
      ["moved.json", "redirects"],
      ["big.json", "too large"],
      ["missing.json", "no client metadata"],
    ];
    for (const [name, why] of refusals) {
      const bad = await authorizeAs(docUrl(name));
      ok(
        `published client ${name} -> 400 page naming the reason`,
        bad.res.status === 400 && bad.html.includes("could not verify") && bad.html.includes(why),
        `${bad.res.status} ${bad.html.match(/could not verify[^<]*/)?.[0] ?? bad.html.slice(0, 160)}`
      );
    }
    await form(asMeta.revocation_endpoint, { token: pubRefJson.refresh_token, client_id: published });

    // ChatGPT's document: private_key_jwt preferred, "none" in the plural list -> a public client
    const chatgptStyle = await authorizeAs(docUrl("chatgpt.json"));
    ok(
      "a ChatGPT-style document (plural methods include none) is accepted",
      chatgptStyle.res.status === 200 && chatgptStyle.html.includes("E2E ChatGPT-style"),
      `${chatgptStyle.res.status} ${chatgptStyle.html.match(/could not verify[^<]*/)?.[0] ?? ""}`
    );
    // A full sign-in with a document that lists its grants without
    // refresh_token, and one asking only for offline_access.
    const signInAs = async (clientId: string, scope?: string) => {
      const a = await authorizeAs(clientId, scope);
      const rid = a.html.match(/name="request_id" value="([^"]+)"/)?.[1] ?? "";
      const login = await loginPost(rid, PASSWORD, browserCookie(a.res));
      const code = new URL(login.headers.get("location") ?? "http://invalid/").searchParams.get("code") ?? "";
      const res = await tokenPost({ grant_type: "authorization_code", code, code_verifier: a.verifier, redirect_uri: REDIRECT_URI, client_id: clientId });
      return { status: res.status, tok: (await res.json()) as any };
    };
    const noRefresh = await signInAs(docUrl("norefresh.json"));
    createdClients.push(docUrl("norefresh.json"));
    ok(
      "a document whose grants leave out refresh_token still gets a refresh token, as DCR clients do",
      noRefresh.status === 200 && !!noRefresh.tok.access_token && !!noRefresh.tok.refresh_token,
      JSON.stringify({ status: noRefresh.status, refresh: !!noRefresh.tok.refresh_token })
    );
    await form(asMeta.revocation_endpoint, { token: noRefresh.tok.refresh_token ?? "", client_id: docUrl("norefresh.json") });
    const offlineOnly = await signInAs(published, "offline_access");
    const offlineRefresh = await tokenPost({ grant_type: "refresh_token", refresh_token: offlineOnly.tok.refresh_token, client_id: published, scope: "finance" });
    const offlineRefreshJson: any = await offlineRefresh.json();
    ok(
      "a grant asked only for offline_access still refreshes with finance (empty resource grant = all of it)",
      offlineRefresh.status === 200 && String(offlineRefreshJson.scope ?? "").split(" ").includes("finance"),
      JSON.stringify({ status: offlineRefresh.status, scope: offlineRefreshJson.scope, error: offlineRefreshJson.error })
    );
    await form(asMeta.revocation_endpoint, { token: offlineRefreshJson.refresh_token ?? "", client_id: published });

    // In-process (the server's cache lives in the other process): URL and
    // address rules, the cache, the kept copy.
    const cimd = await import("../src/oauth/cimd");
    const urlCases: Array<[string, string | undefined]> = [
      ["https://claude.ai/oauth/mcp-oauth-client-metadata", undefined],
      ["https://10.0.0.1/client.json", "must name a host, not an IP address"],
      ["https://example.com/", "must have a path"],
      ["https://example.com", "is not in canonical form"],
      ["https://Example.com/client.json", "is not in canonical form"],
      ["https://example.com/a/../client.json", "is not in canonical form"],
      ["https://example.com:8443/client.json", "must use the default https port"],
      ["https://user:pw@example.com/client.json", "must not carry credentials"],
      ["https://example.com/client.json#x", "must not have a fragment"],
      ["http://example.com/client.json", "must use https"],
      ["https://intranet/client.json", "must name a public host"],
    ];
    const urlMisses = urlCases
      .filter(([u, want]) => cimd.cimdUrlProblem(u) !== want)
      .map(([u]) => `${u} -> ${cimd.cimdUrlProblem(u)}`);
    ok("CIMD client_id URL rules", urlMisses.length === 0, urlMisses.join("; "));
    const addressCases: Array<[string, boolean]> = [
      ["8.8.8.8", true],
      ["160.79.104.10", true],
      ["10.1.2.3", false],
      ["172.20.0.1", false],
      ["192.168.1.1", false],
      ["127.0.0.1", false],
      ["169.254.169.254", false],
      ["100.64.0.1", false],
      ["0.0.0.0", false],
      ["224.0.0.1", false],
      ["2607:6bc0::10", true],
      ["::1", false],
      ["::", false],
      ["fe80::1", false],
      ["fd00::1", false],
      ["ff02::1", false],
      ["::ffff:127.0.0.1", false],
      ["::ffff:8.8.8.8", true],
      ["2002:a00:1::", false],
      ["64:ff9b::a00:1", false],
      ["2001:db8::1", false],
    ];
    const addressMisses = addressCases.filter(([a, want]) => cimd.cimdPublicAddress(a) !== want).map(([a]) => a);
    ok("CIMD fetch reaches public addresses only", addressMisses.length === 0, addressMisses.join(", "));
    const builtIn = Object.entries(cimd.CIMD_BUILT_IN).map(([id, doc]) => cimd.clientFromDocument(id, doc));
    ok(
      "built-in copies of the Claude, Claude Code, ChatGPT and Codex documents pass the document checks",
      builtIn.length === 4 &&
        builtIn.every((c) => c.token_endpoint_auth_method === "none" && c.grant_types?.includes("refresh_token")) &&
        builtIn[0]!.redirect_uris[0] === "https://claude.ai/api/mcp/auth_callback" &&
        builtIn[2]!.redirect_uris[0] === "https://chatgpt.com/connector_platform_oauth_redirect"
    );

    const errorCode = (e: unknown) => (e as { errorCode?: string }).errorCode ?? String(e);
    cimdMode = "ok";
    const read = await cimd.cimdClient(flaky);
    ok("in-process: document read", read.client_name === "E2E Flaky Client" && read.token_endpoint_auth_method === "none");
    await cimd.keepCimdClient(flaky);
    const hits = cimdFlakyHits;
    cimdMode = "down";
    const cached = await cimd.cimdClient(flaky);
    ok("a fresh document comes from the cache, no refetch", cached.client_name === "E2E Flaky Client" && cimdFlakyHits === hits);
    cimd.forgetCimdCache();
    const stale = await cimd.cimdClient(flaky).then((c) => c.client_name, errorCode);
    ok("host down: the copy kept at sign-in stands in", stale === "E2E Flaky Client" && cimdFlakyHits === hits + 1, String(stale));
    const again = await cimd.cimdClient(flaky).then((c) => c.client_name, errorCode);
    ok("a copy that stood in is served for a minute without asking the host again", again === "E2E Flaky Client" && cimdFlakyHits === hits + 1);
    // The copy in memory stands in by itself (no row to fall back on)
    await cdb.oauthClient.deleteMany({ where: { clientId: flaky } });
    cimd.expireCimdCache();
    const fromMemory = await cimd.cimdClient(flaky).then((c) => c.client_name, errorCode);
    ok("host down: the last copy read stands in from memory", fromMemory === "E2E Flaky Client" && cimdFlakyHits === hits + 2, String(fromMemory));
    // A kept copy older than 7 days does not
    await cimd.keepCimdClient(flaky);
    const flakyRow = await cdb.oauthClient.findUniqueOrThrow({ where: { clientId: flaky } });
    const keptJson = flakyRow.data as Record<string, unknown>;
    await cdb.oauthClient.update({ where: { clientId: flaky }, data: { data: { ...keptJson, cimd_fetched_at: Date.now() - 8 * 86_400_000 } } });
    cimd.forgetCimdCache();
    const tooOld = await cimd.cimdClient(flaky).then(() => "accepted", errorCode);
    ok("a kept copy over 7 days old does not stand in", tooOld === "server_error", tooOld);
    await cdb.oauthClient.update({ where: { clientId: flaky }, data: { data: { ...keptJson, cimd_fetched_at: Date.now() } } });
    cimd.forgetCimdCache();
    cimdMode = "gone";
    const withdrawn = await cimd.cimdClient(flaky).then((c) => c.client_name, errorCode);
    ok("document gone (404) with a kept copy: the copy stands in (a minute of 404 must not end every refresh)", withdrawn === "E2E Flaky Client", withdrawn);
    await cdb.oauthClient.deleteMany({ where: { clientId: flaky } });
    cimd.forgetCimdCache();
    const goneNoCopy = await cimd.cimdClient(flaky).then(() => "accepted", errorCode);
    ok("document gone and no copy: invalid_client", goneNoCopy === "invalid_client", goneNoCopy);
    cimd.forgetCimdCache();
    cimdMode = "down";
    const noCopy = await cimd.cimdClient(flaky).then(() => "accepted", errorCode);
    ok("host down and no copy: a server error (retry), not a refusal", noCopy === "server_error", noCopy);
    cimdMode = "ok";
    // The built-in copies stand in when claude.ai or chatgpt.com cannot be read
    cimd.blockCimdFetches(true);
    cimd.forgetCimdCache();
    const claudeBuiltIn = await cimd.cimdClient("https://claude.ai/oauth/mcp-oauth-client-metadata").then((c) => c.client_name, errorCode);
    const chatgptBuiltIn = await cimd.cimdClient("https://chatgpt.com/oauth/client.json").then((c) => c.client_name, errorCode);
    cimd.blockCimdFetches(false);
    cimd.forgetCimdCache();
    ok(
      "claude.ai and chatgpt.com unreachable: their built-in documents stand in",
      claudeBuiltIn === "Claude" && chatgptBuiltIn === "ChatGPT",
      `${claudeBuiltIn} / ${chatgptBuiltIn}`
    );
    // RFC 9207 on the SDK's error redirects (reached only past the /authorize pre-check)
    const { withIssuer } = await import("../src/oauth/provider");
    const issOf = (location: string) => new URL(withIssuer(location)).searchParams.get("iss");
    ok(
      "iss added to error redirects to any client, never to this server's own pages",
      issOf("https://claude.ai/api/mcp/auth_callback?error=invalid_request&state=s") === asMeta.issuer &&
        issOf("cursor://anysphere.cursor-retrieval/oauth/callback?error=invalid_request") === asMeta.issuer &&
        withIssuer(`${BASE}/login`) === `${BASE}/login` &&
        issOf("https://elsewhere.example/cb?iss=x") === "x"
    );
  }

  // 3. Authorize -> login form
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", "e2e-state-123");
  const authRes = await fetch(authUrl);
  const cookie = browserCookie(authRes);
  const authHtml = await authRes.text();
  const requestId = authHtml.match(/name="request_id" value="([^"]+)"/)?.[1];
  ok("authorize renders login form", authRes.status === 200 && !!requestId);
  ok("authorize sets the browser-binding cookie", cookie.length > "mf_bid=".length);
  // The page names where the code goes, not just the self-chosen client_name
  ok(
    "login page shows the redirect destination",
    authHtml.includes("After sign-in you return to <b>an app on this device</b>")
  );

  // 3a. Malformed or foreign authorization requests get a 400 page, never a
  // redirect to the (anonymously registered) redirect_uri.
  const badAuthorize = async (patch: Record<string, string>) => {
    const url = new URL(authUrl);
    for (const [k, v] of Object.entries(patch)) url.searchParams.set(k, v);
    const res = await fetch(url, { redirect: "manual" });
    return {
      status: res.status,
      location: res.headers.get("location") ?? "",
      type: res.headers.get("content-type") ?? "",
      html: await res.text(),
    };
  };
  const implicit = await badAuthorize({ response_type: "token" });
  ok(
    "authorize response_type=token -> 400 page, no redirect",
    implicit.status === 400 && !implicit.location && implicit.type.includes("text/html"),
    JSON.stringify({ status: implicit.status, location: implicit.location })
  );
  const foreign = await badAuthorize({ resource: "https://evil.example/mcp" });
  ok(
    "authorize with a foreign resource -> invalid_target",
    (foreign.status === 400 && foreign.html.includes("invalid_target")) ||
      (foreign.status === 302 && foreign.location.includes("error=invalid_target")),
    JSON.stringify({ status: foreign.status, location: foreign.location })
  );

  // 3b. Google sign-in wiring
  if (!externalBase) {
    ok("login page offers Google", authHtml.includes(`/auth/google?request_id=`));
    const gNoCookie = await fetch(`${BASE}/auth/google?request_id=${requestId}`, { redirect: "manual" });
    ok("google start without the browser cookie -> 400", gNoCookie.status === 400);
    const gStart = await fetch(`${BASE}/auth/google?request_id=${requestId}`, { redirect: "manual", headers: { cookie } });
    const gLoc = gStart.headers.get("location") ?? "";
    ok(
      "google start -> 302 to accounts.google.com",
      gStart.status === 302 && gLoc.startsWith("https://accounts.google.com/o/oauth2/v2/auth")
    );
    ok("google start carries state + client_id", /[?&]state=/.test(gLoc) && gLoc.includes("client_id="));
    const gState = new URL(gLoc || "http://invalid/").searchParams.get("state") ?? "";
    const googleCallback = (withCookie: string) =>
      fetch(`${BASE}/auth/google/callback?state=${gState}&code=e2e-google-code`, {
        redirect: "manual",
        headers: withCookie ? { cookie: withCookie } : {},
      });
    const gOther = await googleCallback("");
    ok("google callback from another browser -> 400, the state is spent", gOther.status === 400 && (await gOther.text()).includes("different browser"));
    const gAgain = await googleCallback(cookie);
    const gAgainHtml = await gAgain.text();
    ok(
      "a spent google state is never exchanged again: the sign-in form comes back",
      gAgain.status === 400 && gAgainHtml.includes("did not complete") && gAgainHtml.includes(`value="${requestId}"`)
    );
  }
  // 3c. Email sign-in: a 6-digit code by email, bound to this browser and
  // this sign-in; the first verified sign-in creates the account. An account
  // linked to Google gets a pointer to Google instead of a code.
  if (!externalBase) {
    ok("login page offers email sign-in", authHtml.includes('action="/login/email"'));
    const { db: mdb } = await import("../src/db");
    const startSignIn = async () => {
      const res = await fetch(authUrl);
      const browser = browserCookie(res);
      const rid = (await res.text()).match(/name="request_id" value="([^"]+)"/)?.[1] ?? "";
      return { rid, browser };
    };
    const postForm = (path: string, params: Record<string, string>, cookie: string, ip?: string) =>
      fetch(`${BASE}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(cookie ? { cookie } : {}),
          ...(ip ? { "x-forwarded-for": ip } : {}),
        },
        body: new URLSearchParams(params),
        redirect: "manual",
      });
    const mailTo = (to: string) => sentMail.filter((m) => m.to === to);

    const newcomer = `gate-a-mail-${randomBytes(4).toString("hex")}@test.local`;
    createdUserEmails.push(newcomer);
    const si = await startSignIn();
    ok("email code without the browser cookie -> 400", (await postForm("/login/email", { request_id: si.rid, email: newcomer }, "")).status === 400);
    ok("email code for a malformed address -> 400", (await postForm("/login/email", { request_id: si.rid, email: "not-an-email" }, si.browser)).status === 400);
    const sendRes = await postForm("/login/email", { request_id: si.rid, email: newcomer }, si.browser);
    const sendHtml = await sendRes.text();
    const codeMail = mailTo(newcomer).at(-1);
    const emailCode = codeMail?.subject.match(/^(\d{8}) is your MyFinance sign-in code$/)?.[1] ?? "";
    ok(
      "email code sent, page names the masked address",
      sendRes.status === 200 && sendHtml.includes("ga•••@test.local") && !!emailCode && !!codeMail?.text.includes(emailCode),
      JSON.stringify({ status: sendRes.status, subject: codeMail?.subject })
    );
    ok("code email names where the code connects", !!codeMail?.text.includes("connects MyFinance to an app on this device"));
    const wrong = await postForm(
      "/login/email/verify",
      { request_id: si.rid, code: emailCode === "00000000" ? "00000001" : "00000000" },
      si.browser,
      "10.78.0.3"
    );
    ok("wrong email code -> 401", wrong.status === 401 && (await wrong.text()).includes("Wrong code"));
    ok(
      "email code from another browser -> 400",
      (await postForm("/login/email/verify", { request_id: si.rid, code: emailCode }, "")).status === 400
    );
    const verified = await postForm("/login/email/verify", { request_id: si.rid, code: emailCode }, si.browser);
    const emailCodeGrant = new URL(verified.headers.get("location") ?? "http://invalid/").searchParams.get("code") ?? "";
    ok("right email code -> redirect with code", verified.status === 302 && !!emailCodeGrant, String(verified.status));
    // A second tap while the redirect is loading: the repeat waits, the client
    // redeems meanwhile, and the repeat is told so. It never gets a code.
    const [verifiedAgain, emailTokRes] = await Promise.all([
      postForm("/login/email/verify", { request_id: si.rid, code: emailCode }, si.browser),
      Bun.sleep(150).then(() =>
        tokenPost({
          grant_type: "authorization_code",
          code: emailCodeGrant,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: REDIRECT_URI,
        })
      ),
    ]);
    ok(
      "a repeated code while the client redeems -> connected page, no code",
      verifiedAgain.status === 200 &&
        !verifiedAgain.headers.get("location") &&
        (await verifiedAgain.text()).includes("Connected. You can close this tab")
    );
    const otherCode = await postForm(
      "/login/email/verify",
      { request_id: si.rid, code: emailCode === "00000000" ? "00000001" : "00000000" },
      si.browser,
      "10.78.0.1"
    );
    ok(
      "another code on a finished sign-in -> refused, no code",
      otherCode.status === 400 && !otherCode.headers.get("location") && (await otherCode.text()).includes("Wrong code")
    );
    const emailTok: any = await emailTokRes.json();
    const emailPing = await mcpCall(emailTok.access_token ?? "", {
      jsonrpc: "2.0",
      id: 95,
      method: "tools/call",
      params: { name: "ping", arguments: {} },
    });
    ok(
      "email sign-in creates the account and connects it",
      JSON.parse(emailPing.json?.result?.content?.[0]?.text ?? "{}").user === newcomer,
      JSON.stringify(emailPing.json).slice(0, 200)
    );
    let notice = false;
    for (let i = 0; i < 30 && !notice; i++) {
      await Bun.sleep(100); // notifySignup is fire-and-forget
      notice = sentMail.some((m) => m.to === "ops@test.local" && m.subject.includes(newcomer));
    }
    ok("email signup sends the signup notice", notice);
    await form(asMeta.revocation_endpoint, { token: emailTok.refresh_token ?? "", client_id: client.client_id });

    // An account that signs in with Google: never a code, same page
    const googler = `gate-a-google-${randomBytes(4).toString("hex")}@test.local`;
    createdUserEmails.push(googler);
    await mdb.user.create({ data: { email: googler, googleSub: `e2e-sub-${randomBytes(4).toString("hex")}` } });
    const sg = await startSignIn();
    const gSend = await postForm("/login/email", { request_id: sg.rid, email: googler }, sg.browser);
    ok(
      "Google-linked address gets a pointer to Google, not a code",
      gSend.status === 200 && mailTo(googler).at(-1)?.subject === "Sign in to MyFinance with Google" &&
        !/\d{6}/.test(mailTo(googler).at(-1)?.text ?? ""),
      JSON.stringify(mailTo(googler).at(-1))
    );
    // The operator account has a password: the mailbox alone must not open it
    const sp = await startSignIn();
    const pSend = await postForm("/login/email", { request_id: sp.rid, email: EMAIL }, sp.browser);
    ok(
      "password account gets a pointer to its password, not a code",
      pSend.status === 200 && mailTo(EMAIL).at(-1)?.subject === "Sign in to MyFinance with your password" &&
        !/\d{6}/.test(mailTo(EMAIL).at(-1)?.text ?? ""),
      JSON.stringify(mailTo(EMAIL).at(-1))
    );

    // Wrong codes are budgeted per address across resends and IPs: attackers
    // on many IPs cannot buy fresh guesses with a new code
    const grind = `gate-a-grind-${randomBytes(4).toString("hex")}@test.local`;
    createdUserEmails.push(grind);
    const sgr = await startSignIn();
    const fromIp = (n: number, path: string, params: Record<string, string>) =>
      fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: sgr.browser, "x-forwarded-for": `10.77.0.${n}` },
        body: new URLSearchParams({ request_id: sgr.rid, ...params }),
        redirect: "manual",
      });
    let lastWrong = "";
    for (let i = 0; i < 10; i++) {
      if (i % 5 === 0) await fromIp(100 + i, "/login/email", { email: grind }); // a fresh code every 5 tries
      const real = mailTo(grind).at(-1)?.subject.slice(0, 8) ?? "";
      lastWrong = await (await fromIp(i + 1, "/login/email/verify", { code: real === "00000000" ? "00000001" : "00000000" })).text();
    }
    ok("10th wrong code for one address locks it, across resends and IPs", lastWrong.includes("Too many wrong codes for this address"));
    ok(
      "locked address gets no new code",
      (await fromIp(200, "/login/email", { email: grind })).status === 429 && mailTo(grind).length === 2,
      String(mailTo(grind).length)
    );

    // A second tap on "Email me a sign-in code": one email, and both pages
    // ask for that email's code (a second send would void it).
    // (Sends here come from addresses of their own: the run's default one
    // carries 10 code sends an hour.)
    const sendIp = "10.78.1.1";
    const twiceMail = `gate-a-twice-${randomBytes(4).toString("hex")}@test.local`;
    const st = await startSignIn();
    const doubleTap = async (s: { rid: string; browser: string }, address: string) => {
      const both = await Promise.all([
        postForm("/login/email", { request_id: s.rid, email: address }, s.browser, sendIp),
        postForm("/login/email", { request_id: s.rid, email: address }, s.browser, sendIp),
      ]);
      const pages = await Promise.all(both.map((r) => r.text()));
      return { statuses: both.map((r) => r.status), codePages: pages.every((t) => t.includes('action="/login/email/verify"')) };
    };
    const twoSends = await doubleTap(st, twiceMail);
    ok(
      "two overlapping code requests -> one email, both pages ask for its code",
      mailTo(twiceMail).length === 1 && twoSends.statuses.every((s) => s === 200) && twoSends.codePages,
      JSON.stringify({ mails: mailTo(twiceMail).length, ...twoSends })
    );
    const correctedMail = `gate-a-corrected-${randomBytes(4).toString("hex")}@test.local`;
    const corrected = await postForm("/login/email", { request_id: st.rid, email: correctedMail }, st.browser, sendIp);
    ok("a corrected address right after a send -> mailed", corrected.status === 200 && mailTo(correctedMail).length === 1);
    // At the address's last send, a double tap still ends on the code page
    const capMail = `gate-a-cap-${randomBytes(4).toString("hex")}@test.local`;
    for (let i = 0; i < 2; i++) {
      const s = await startSignIn();
      await postForm("/login/email", { request_id: s.rid, email: capMail }, s.browser, sendIp);
    }
    const atCap = await doubleTap(await startSignIn(), capMail);
    ok(
      "a double tap on the address's last send -> both pages ask for its code",
      mailTo(capMail).length === 3 && atCap.statuses.every((s) => s === 200) && atCap.codePages,
      JSON.stringify({ mails: mailTo(capMail).length, ...atCap })
    );

    // Sends per address are capped across sign-ins: two more pass, the fourth
    // is refused. (Within one sign-in a quick resend repeats the last send.)
    const sendFresh = async () => {
      const s = await startSignIn();
      return postForm("/login/email", { request_id: s.rid, email: googler }, s.browser);
    };
    await sendFresh();
    await sendFresh();
    ok("fourth code for one address in 15 min -> 429", (await sendFresh()).status === 429);
  }

  // Enabled -> 400 (bad request), not configured -> 404; both prove routing works.
  const gBadReq = await fetch(`${BASE}/auth/google?request_id=bogus`, { redirect: "manual" });
  ok("google start with bogus request rejected", gBadReq.status === 400 || gBadReq.status === 404);
  const gBadState = await fetch(`${BASE}/auth/google/callback?state=bogus&code=x`, { redirect: "manual" });
  ok("google callback with bogus state rejected", gBadState.status === 400 || gBadState.status === 404);

  // 4. Wrong password rejected; the right one from another browser too
  const badLogin = await loginPost(requestId!, "wrong", cookie);
  ok("wrong password -> 401", badLogin.status === 401);
  const otherBrowser = await loginPost(requestId!, PASSWORD, "");
  ok(
    "login without the browser cookie -> 400",
    otherBrowser.status === 400 && (await otherBrowser.text()).includes("different browser")
  );

  // 5. Login -> code
  const login = await loginPost(requestId!, PASSWORD, cookie);
  const location = login.headers.get("location") ?? "";
  const cbUrl = new URL(location);
  const code = cbUrl.searchParams.get("code");
  ok("login redirects with code", login.status === 302 && !!code);
  ok("state round-trip", cbUrl.searchParams.get("state") === "e2e-state-123");
  // The form can arrive twice: a second tap while the redirect is loading, or
  // a reload. A repeat is told how the first one ended and never gets a code.
  const repeated = await loginPost(requestId!, PASSWORD, cookie);
  ok(
    "a repeat before the client redeemed -> already sent, no code",
    repeated.status === 200 && !repeated.headers.get("location") && (await repeated.text()).includes("already sent to")
  );
  const repeatedElsewhere = await loginPost(requestId!, PASSWORD, "");
  ok(
    "the same repeat from another browser -> expired",
    repeatedElsewhere.status === 400 && (await repeatedElsewhere.text()).includes("expired")
  );
  const twiceRes = await fetch(authUrl);
  const twiceCookie = browserCookie(twiceRes);
  const twiceRid = (await twiceRes.text()).match(/name="request_id" value="([^"]+)"/)?.[1] ?? "";
  // The first answer is the sign-in; its code is redeemed at once, as a
  // client does, so the second one, queued behind it, hears "Connected".
  const overlappingSent = [loginPost(twiceRid, PASSWORD, twiceCookie), loginPost(twiceRid, PASSWORD, twiceCookie)];
  const firstAnswer = await Promise.race(overlappingSent);
  const twiceCode = new URL(firstAnswer.headers.get("location") ?? "http://invalid/").searchParams.get("code") ?? "";
  const twiceTok: any = await (
    await tokenPost({ grant_type: "authorization_code", code: twiceCode, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT_URI })
  ).json();
  const overlapping = await Promise.all(overlappingSent);
  const queuedPage = await (overlapping.find((r) => r.status === 200) ?? overlapping[1]!).text();
  // Revoked before the check: a failed check must not leave a live grant
  // behind for the real account of a production smoke run.
  await form(asMeta.revocation_endpoint, { token: twiceTok.refresh_token ?? "", client_id: client.client_id });
  ok(
    "two overlapping sign-in POSTs -> one code, the queued one says connected",
    overlapping.filter((r) => r.status === 302 && !!r.headers.get("location")).length === 1 &&
      overlapping.filter((r) => r.status === 200).length === 1 &&
      queuedPage.includes("Connected. You can close this tab") &&
      !!twiceTok.access_token,
    JSON.stringify(overlapping.map((r) => r.status))
  );

  // 6. Token exchange with wrong verifier rejected
  const badToken = await tokenPost({
    grant_type: "authorization_code",
    code: code!,
    code_verifier: b64url(randomBytes(48)),
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
  });
  ok("wrong PKCE verifier rejected", badToken.status === 400);

  // 7. Token exchange, sent twice at once: the code is consumed atomically,
  // so exactly one of two concurrent redemptions gets tokens
  const codeExchange = {
    grant_type: "authorization_code",
    code: code!,
    code_verifier: verifier,
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
  };
  const exchanges = await Promise.all([tokenPost(codeExchange), tokenPost(codeExchange)]);
  ok(
    "concurrent double redemption: exactly one 200",
    exchanges.filter((r) => r.status === 200).length === 1,
    JSON.stringify(exchanges.map((r) => r.status))
  );
  const tokenRes = exchanges.find((r) => r.status === 200) ?? exchanges[0]!;
  const tokens: any = await tokenRes.json();
  ok(
    "code -> tokens",
    tokenRes.status === 200 && !!tokens.access_token && !!tokens.refresh_token,
    JSON.stringify(tokens)
  );

  // 8. Code is single-use
  const replay = await tokenPost(codeExchange);
  ok("code replay rejected", replay.status === 400);
  const repeatedLater = await loginPost(requestId!, PASSWORD, cookie);
  const repeatedLaterHtml = await repeatedLater.text();
  ok(
    "a repeat after the client redeemed -> connected page, no form, no code",
    repeatedLater.status === 200 &&
      !repeatedLater.headers.get("location") &&
      repeatedLaterHtml.includes("Connected. You can close this tab") &&
      !repeatedLaterHtml.includes("<form")
  );
  // Other buttons left on a finished sign-in's page: "Use a different email",
  // "Send a new code", "Continue with Google".
  const finishedPages = await Promise.all([
    fetch(`${BASE}/login?request_id=${requestId}`, { headers: { cookie } }),
    fetch(`${BASE}/login/email`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ request_id: requestId!, email: EMAIL }),
      redirect: "manual",
    }),
    fetch(`${BASE}/auth/google?request_id=${requestId}`, { headers: { cookie }, redirect: "manual" }),
  ]);
  const finishedHtml = await Promise.all(finishedPages.map((r) => r.text()));
  ok(
    "other buttons on a finished sign-in's page -> already finished, no form",
    finishedPages.every((r) => r.status === 200) && finishedHtml.every((t) => t.includes("already finished") && !t.includes("<form")),
    JSON.stringify(finishedPages.map((r) => r.status))
  );
  if (!externalBase) {
    // Counts as a failed sign-in, so it stays off the production smoke run.
    const repeatedOtherPassword = await loginPost(requestId!, "not-the-password", cookie, "10.78.0.2");
    ok(
      "a repeat with a wrong password -> says so, no code",
      repeatedOtherPassword.status === 400 &&
        !repeatedOtherPassword.headers.get("location") &&
        (await repeatedOtherPassword.text()).includes("Wrong email or password")
    );
  }

  // 9. MCP without token -> 401 + WWW-Authenticate
  const noAuth = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 0 }),
  });
  ok("MCP without token -> 401", noAuth.status === 401);
  ok("WWW-Authenticate present", (noAuth.headers.get("www-authenticate") ?? "").includes("resource_metadata"));

  // 10. MCP initialize
  const init = await mcpCall(tokens.access_token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "gate-a-e2e", version: "1.0.0" },
    },
  });
  ok("MCP initialize", init.status === 200 && init.json?.result?.serverInfo?.name === "myfinancemcp", JSON.stringify(init.json));

  // 11. tools/list
  const list = await mcpCall(tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const toolNames = (list.json?.result?.tools ?? []).map((t: any) => t.name);
  // 0.18.0 merged 14 tools into others: the list shows the merged ones only,
  // the old names stay callable for clients that kept an old list (ping below).
  const LISTED = [
    "log_expense", "log_income", "log_transfer", "import_transactions", "get_summary", "get_transactions",
    "update_transaction", "delete_transactions", "categorize", "get_accounts", "manage_account", "set_budget", "get_budget_progress",
    "get_recurring", "set_recurring", "get_settings", "update_settings", "export_data", "zenmoney", "delete_all_data",
  ];
  const { LEGACY_TOOLS } = await import("../src/tools");
  ok(
    "tools/list: the merged set (bank only where bank sync is offered), no old names",
    LISTED.every((n) => toolNames.includes(n)) &&
      toolNames.every((n: string) => LISTED.includes(n) || n === "bank") &&
      !toolNames.some((n: string) => LEGACY_TOOLS.has(n)),
    JSON.stringify(toolNames)
  );

  // 11a. Directory review (Claude, ChatGPT): every listed tool carries a title
  // and explicit readOnlyHint, destructiveHint and openWorldHint; a read-only
  // tool says destructiveHint false (ChatGPT asks for all three spelled out).
  const unannotated = (list.json?.result?.tools ?? []).filter((t: any) => {
    const a = t.annotations ?? {};
    const explicit = ["readOnlyHint", "destructiveHint", "openWorldHint"].every((k) => typeof a[k] === "boolean");
    return !t.title || !explicit || (a.readOnlyHint === true && a.destructiveHint !== false);
  });
  ok("tools/list: title + explicit readOnly/destructive/openWorld hints on every tool", unannotated.length === 0, unannotated.map((t: any) => t.name).join(", "));
  // The Claude directory scanner reads each parameter on its own (a `$ref` to
  // a sibling showed as "add a type", 2026-12-22) and the title from
  // annotations.title.
  const unscannable = (list.json?.result?.tools ?? []).flatMap((t: any) => {
    const bad = Object.entries(t.inputSchema?.properties ?? {})
      .filter(([, p]: [string, any]) => !p?.type && !p?.anyOf && !p?.oneOf && !p?.enum)
      .map(([k]) => `${t.name}.${k}`);
    if (JSON.stringify(t.inputSchema ?? {}).includes('"$ref"')) bad.push(`${t.name}: $ref`);
    if (t.annotations?.title !== t.title) bad.push(`${t.name}: annotations.title`);
    return bad;
  });
  ok("tools/list: every parameter typed, no $ref, annotations.title = title", unscannable.length === 0, unscannable.join(", "));

  // 11b. MCP Apps: tool _meta links + UI resource served
  const sumTool = (list.json?.result?.tools ?? []).find((t: any) => t.name === "get_summary");
  ok(
    "get_summary linked to dashboard UI",
    sumTool?._meta?.ui?.resourceUri === "ui://myfinancemcp/dashboard",
    JSON.stringify(sumTool?._meta)
  );
  const uiRes = await mcpCall(tokens.access_token, {
    jsonrpc: "2.0",
    id: 21,
    method: "resources/read",
    params: { uri: "ui://myfinancemcp/dashboard" },
  });
  const uiContent = uiRes.json?.result?.contents?.[0];
  ok(
    "dashboard resource serves HTML",
    uiContent?.mimeType === "text/html;profile=mcp-app" && String(uiContent?.text).includes("ui/notifications/tool-result"),
    JSON.stringify({ mime: uiContent?.mimeType, len: String(uiContent?.text).length })
  );

  // 12. tools/call ping
  const call = await mcpCall(tokens.access_token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "ping", arguments: {} },
  });
  const pingPayload = JSON.parse(call.json?.result?.content?.[0]?.text ?? "{}");
  ok("ping returns ok", pingPayload.ok === true && pingPayload.user === EMAIL, JSON.stringify(pingPayload));

  // 12b. Finance flow (spawn mode only: creates + wipes a test user; never against prod)
  if (!externalBase) {
    const call = (name: string, args: Record<string, unknown> = {}, id = 100) =>
      mcpCall(tokens.access_token, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const payload = (r: any) => JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    const isErr = (r: any) => r.json?.result?.isError === true;

    const e1 = payload(await call("log_expense", { amount: 250, currency: "UAH", category: "groceries", merchant: "Silpo" }));
    ok("log_expense UAH", e1.id && e1.currency === "UAH" && e1.amount_base > 0 && e1.base_currency === "EUR", JSON.stringify(e1));
    const e2 = payload(await call("log_expense", { amount: 12.5, category: "restaurants", merchant: "Cafe", items: [{ name: "lunch", price: 12.5 }] }));
    ok("log_expense receipt items", e2.id && e2.amount_base === 12.5, JSON.stringify(e2));
    const inc = payload(await call("log_income", { amount: 1000, currency: "USD", category: "freelance" }));
    ok("log_income USD", inc.id && inc.amount_base > 0, JSON.stringify(inc));

    const sum = payload(await call("get_summary", {}));
    ok(
      "get_summary totals",
      sum.total_expense > 0 && sum.total_income > 0 && sum.groups.length === 2 && sum.groups[0].share_pct > 0,
      JSON.stringify(sum)
    );

    const list = payload(await call("get_transactions", { merchant: "silpo" }));
    ok("get_transactions merchant search", list.count === 1 && list.transactions[0].merchant === "Silpo");

    const upd = payload(await call("update_transaction", { id: e1.id, category: "restaurants" }));
    ok("update_transaction recategorize", upd.updated === true && upd.category === "restaurants");

    const sumInc = payload(await call("get_summary", { type: "income" }));
    ok(
      "get_summary income breakdown",
      sumInc.grouped_type === "income" &&
        sumInc.groups.length === 1 &&
        sumInc.groups[0].key === "freelance" &&
        sumInc.groups[0].share_pct === 100 &&
        sumInc.groups[0].total === sumInc.total_income,
      JSON.stringify(sumInc)
    );
    const sumDrill = payload(await call("get_summary", { category: "restaurants", group_by: "merchant" }));
    ok(
      "get_summary category drill-down by merchant",
      sumDrill.category === "restaurants" &&
        sumDrill.groups.length === 2 &&
        sumDrill.groups.every((g: any) => ["Silpo", "Cafe"].includes(g.key)),
      JSON.stringify(sumDrill)
    );
    const sumExcl = payload(await call("get_summary", { exclude_categories: ["restaurants"] }));
    ok(
      "get_summary exclude_categories",
      sumExcl.total_expense === 0 && sumExcl.total_income > 0 && sumExcl.excluded_categories?.[0] === "restaurants",
      JSON.stringify(sumExcl)
    );

    const trends = payload(await call("get_trends", { months: 3 }));
    ok("get_trends buckets", trends.months.length === 3 && trends.months[2].expense > 0, JSON.stringify(trends));

    const bud = payload(await call("set_budget", { amount: 500 }));
    ok("set_budget overall", bud.ok === true);
    const prog = payload(await call("get_budget_progress", {}));
    ok("budget progress computed", prog.budgets?.[0]?.spent > 0 && prog.budgets[0].cap === 500, JSON.stringify(prog));

    const csvRes = await call("export_transactions", {});
    const csv = csvRes.json?.result?.content?.[0]?.text ?? "";
    ok("export CSV", csv.startsWith("date,type,") && csv.split("\n").length === 4);

    const del = payload(await call("delete_transaction", { id: e2.id }));
    ok("delete_transaction", del.deleted === true);

    const badCat = await call("log_expense", { amount: 5, category: "not-a-category" });
    ok("invalid category rejected", badCat.status !== 200 || isErr(badCat) || badCat.json?.error);

    // 12b-tel. Telemetry: tool calls + errors captured as events, no amounts/merchants leaked
    await Bun.sleep(400); // fire-and-forget writes settle
    const { db } = await import("../src/db");
    const since = new Date(Date.now() - 5 * 60_000);
    const telemetry = await db.event.findMany({ where: { type: "tool_call", createdAt: { gte: since } } });
    ok("telemetry: tool_call events written", telemetry.length >= 5, String(telemetry.length));
    const errEvent = telemetry.find((e: any) => e.meta?.error === true && String(e.meta?.tool) === "log_expense");
    ok("telemetry: error call captured with err text", !!errEvent && String((errEvent.meta as any).err).length > 0);
    const leaky = telemetry.filter((e: any) => {
      const s = JSON.stringify(e.meta);
      const keys = Object.keys(e.meta ?? {});
      return s.includes("Vitalvit") || s.includes("Silpo") || keys.some((k) => ["a_amount", "a_merchant", "a_note", "a_items"].includes(k));
    });
    ok("telemetry: no merchants/amounts leaked", leaky.length === 0, JSON.stringify(leaky[0]?.meta ?? {}));
    const initEv = await db.event.findFirst({ where: { type: "client_init", createdAt: { gte: since } } });
    ok("telemetry: clientInfo recorded", !!initEv && !!(initEv.meta as any)?.client);

    // 12c. Accounts, transfers, balances
    const accRev = payload(await call("create_account", { name: "Revolut", type: "bank", currency: "RON" }));
    ok("create_account Revolut RON", accRev.ok === true && accRev.currency === "RON");
    const accBroker = payload(await call("create_account", { name: "IBKR", type: "investment", currency: "USD" }));
    ok("create_account IBKR USD", accBroker.ok === true);

    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const snap = payload(await call("log_balance", { account: "Revolut", amount: 1000, date: yesterday }));
    ok("log_balance anchors Revolut", snap.ok === true && snap.balance === 1000 && snap.currency === "RON");

    const spent = payload(await call("log_expense", { amount: 145, account: "revolut", category: "health", merchant: "Vitalvit" }));
    ok("log_expense on account (case-insensitive)", spent.currency === "RON", JSON.stringify(spent));

    const tr = payload(
      await call("log_transfer", { amount: 46.05, from_account: "Revolut", to_account: "IBKR", received_amount: 10, received_currency: "USD" })
    );
    ok("log_transfer cross-currency", tr.transfer === "Revolut -> IBKR" && tr.received.currency === "USD", JSON.stringify(tr));

    const accounts = payload(await call("get_accounts", {}));
    const rev = accounts.accounts.find((a: any) => a.name === "Revolut");
    const ibkr = accounts.accounts.find((a: any) => a.name === "IBKR");
    ok("Revolut balance = snapshot - expense - transfer", rev.balance === round2c(1000 - 145 - 46.05), JSON.stringify(rev));
    ok("IBKR received 10 USD", ibkr.balance === 10, JSON.stringify(ibkr));
    ok("net worth computed in base", accounts.net_worth > 0 && accounts.base_currency === "EUR");

    const sumAfterTransfer = payload(await call("get_summary", {}));
    ok(
      "transfer excluded from spending",
      sumAfterTransfer.total_expense === round2c(sum.total_expense - 12.5 + spent.amount_base),
      JSON.stringify({ before: sum.total_expense, after: sumAfterTransfer.total_expense })
    );

    // 12d. Bulk import with dedup + reconciliation
    const imp = payload(
      await call("import_transactions", {
        account: "Revolut",
        statement_total: -173.01,
        transactions: [
          { date: today(), amount: -145, merchant: "Vitalvit SRL", category: "health" }, // dup of logged expense
          { date: today(), amount: -14, merchant: "A Roastery", category: "restaurants", external_id: "stmt-001" },
          { date: today(), amount: -14.01, merchant: "Weird Shop", category: "not-real-category" },
        ],
      })
    );
    ok("import: dup skipped", imp.duplicates_skipped === 1, JSON.stringify(imp));
    ok("import: 2 imported", imp.imported === 2);
    ok("import: category coerced", imp.unknown_categories_coerced_to_other === 1);
    ok("import: reconciliation ok", imp.reconciliation === "ok");

    const impReplay = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: today(), amount: -14, merchant: "A Roastery", external_id: "stmt-001" }],
      })
    );
    ok("import replay: external_id dedup", impReplay.imported === 0 && impReplay.duplicates_skipped === 1);

    const impBad = payload(
      await call("import_transactions", {
        account: "Revolut",
        statement_total: -500,
        transactions: [{ date: today(), amount: -20, merchant: "Gap Store" }],
      })
    );
    ok("import: mismatch flagged", String(impBad.reconciliation).startsWith("MISMATCH"), JSON.stringify(impBad));

    // 12e. Cross-account dedup: hand-logged row on Manual must block its bank twin on Revolut
    const handLogged = payload(await call("log_expense", { amount: 33.33, currency: "RON", category: "clothing", merchant: "Zara" }));
    const impCross = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: today(), amount: -33.33, merchant: "ZARA ROMANIA SRL" }],
      })
    );
    ok(
      "import: manual twin on other account merged",
      impCross.duplicates_skipped === 1 &&
        impCross.imported === 0 &&
        impCross.manual_twins_merged === 1 &&
        impCross.skipped?.[0]?.reason === "manual_twin_merged",
      JSON.stringify(impCross)
    );
    const zaraAfter = payload(await call("get_transactions", { merchant: "Zara" }));
    ok(
      "merged twin moved to bank account, category kept",
      zaraAfter.transactions[0].account === "Revolut" && zaraAfter.transactions[0].category === "clothing",
      JSON.stringify(zaraAfter.transactions[0])
    );

    // 12f. A hand-logged transfer between two OTHER accounts is not the twin of a
    // statement row on a third account (Wise -> Mono EUR -> Mono UAH hops, 2026-09-07).
    await call("create_account", { name: "Twin Wise", type: "bank", currency: "RON" });
    await call("log_transfer", { amount: 77.77, from_account: "Revolut", to_account: "IBKR", received_amount: 15, received_currency: "USD", note: "hop-elsewhere" });
    const impHop = payload(
      await call("import_transactions", {
        account: "Twin Wise",
        transactions: [{ date: today(), amount: -77.77, currency: "RON", type: "transfer", external_id: "TRANSFER-hop-1" }],
      })
    );
    ok(
      "import: transfer between two other accounts is NOT merged as a twin",
      impHop.imported === 1 && impHop.manual_twins_merged === 0,
      JSON.stringify(impHop)
    );
    const hopRow = payload(await call("get_transactions", { query: "hop-elsewhere" })).transactions?.[0];
    ok("import: the other transfer stays on its own account", hopRow?.account === "Revolut", JSON.stringify(hopRow));
    // Receiving leg: statement of the DESTINATION account confirms a hand-logged transfer
    // into it - the row keeps its source account, only the counter key is stamped.
    await call("log_transfer", { amount: 55.55, from_account: "Twin Wise", to_account: "Revolut", note: "twin-leg-in" });
    const impLeg = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: today(), amount: 55.55, currency: "RON", external_id: "TOPUP-leg-1" }],
      })
    );
    ok("import: receiving leg merges into the hand-logged transfer", impLeg.manual_twins_merged === 1 && impLeg.imported === 0, JSON.stringify(impLeg));
    const legRow = payload(await call("get_transactions", { query: "twin-leg-in" })).transactions?.[0];
    ok("import: merged receiving leg is not flipped onto its destination", legRow?.account === "Twin Wise", JSON.stringify(legRow));
    const impLegAgain = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: today(), amount: 55.55, currency: "RON", external_id: "TOPUP-leg-1" }],
      })
    );
    ok("import: receiving leg re-import is skipped by counter key", impLegAgain.imported === 0 && impLegAgain.skipped?.[0]?.reason === "merged_transfer_leg", JSON.stringify(impLegAgain));

    // 12g. Dedup precision: recurring merchants, same-day twins, external_id authority
    const lime = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-04-17", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
          { date: "2026-04-18", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
          { date: "2026-04-20", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
          { date: "2026-04-20", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
        ],
      })
    );
    ok("import: recurring merchant+amount not deduped", lime.imported === 4 && lime.duplicates_skipped === 0, JSON.stringify(lime));

    const limeReplay = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-04-17", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
          { date: "2026-04-20", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
          { date: "2026-04-20", amount: -9.5, currency: "RON", merchant: "Lime Ride", category: "transport" },
        ],
      })
    );
    ok("import replay: exact bank rows deduped", limeReplay.imported === 0 && limeReplay.duplicates_skipped === 3, JSON.stringify(limeReplay));

    const atm = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-05-17", amount: -900, currency: "RON", merchant: "Cash withdrawal at Str. Vasile Alecsandri", type: "transfer", external_id: "e2e-atm-1" },
          { date: "2026-05-18", amount: -900, currency: "RON", merchant: "Cash withdrawal at Str. Vasile Alecsandri", type: "transfer", external_id: "e2e-atm-2" },
        ],
      })
    );
    ok("import: distinct external_ids never merged", atm.imported === 2 && atm.duplicates_skipped === 0, JSON.stringify(atm));

    const coffeeManual = payload(
      await call("log_expense", { amount: 4.5, currency: "RON", category: "restaurants", merchant: "5 to go", date: "2026-04-25" })
    );
    const impCoffee = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-04-25", amount: -4.5, currency: "RON", merchant: "5 TO GO SRL" },
          { date: "2026-04-26", amount: -4.5, currency: "RON", merchant: "5 TO GO SRL" },
        ],
      })
    );
    ok(
      "import: manual twin absorbs ONE bank row only",
      impCoffee.duplicates_skipped === 1 && impCoffee.imported === 1 && impCoffee.manual_twins_merged === 1,
      JSON.stringify(impCoffee)
    );
    void coffeeManual;

    // 12h. Dry run, synthetic-key idempotency under merchant drift, real-id upgrade
    const dryRows = [
      { date: "2026-04-28", amount: -77.7, currency: "RON", merchant: "AAA Market" },
      { date: "2026-04-28", amount: -77.7, currency: "RON", merchant: "AAA Market" },
    ];
    const dry = payload(await call("import_transactions", { account: "Revolut", dry_run: true, transactions: dryRows }));
    ok("dry_run: previews without writing", dry.dry_run === true && dry.imported === 2, JSON.stringify(dry));
    const wet = payload(await call("import_transactions", { account: "Revolut", transactions: dryRows }));
    ok("dry_run wrote nothing: same rows import for real", wet.imported === 2 && wet.duplicates_skipped === 0, JSON.stringify(wet));
    const drift = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-04-28", amount: -77.7, currency: "RON", merchant: "AAA MARKET SRL CLUJ 042" },
          { date: "2026-04-28", amount: -77.7, currency: "RON", merchant: "aaa market" },
        ],
      })
    );
    ok(
      "re-import with drifted merchant wording deduped",
      drift.imported === 0 && drift.duplicates_skipped === 2 && drift.skipped?.length === 2,
      JSON.stringify(drift)
    );

    const leg1 = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-05-02", amount: -55, currency: "RON", merchant: "Carrefour", external_id: "e2e-leg-1" }],
      })
    );
    const leg2 = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-05-02", amount: -55, currency: "RON", merchant: "CARREFOUR ROMANIA SA" }],
      })
    );
    ok(
      "row without id matches existing bank row same day+amount",
      leg1.imported === 1 && leg2.imported === 0 && leg2.skipped?.[0]?.reason === "already_imported",
      JSON.stringify(leg2)
    );

    const up1 = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-05-03", amount: -21.4, currency: "RON", merchant: "Mega Image" }],
      })
    );
    const up2 = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-05-03", amount: -21.4, currency: "RON", merchant: "Mega Image", external_id: "e2e-up-1" }],
      })
    );
    const up3 = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-05-03", amount: -21.4, currency: "RON", merchant: "Mega Image", external_id: "e2e-up-1" }],
      })
    );
    ok(
      "bank row upgraded from synthetic to real external_id",
      up1.imported === 1 && up2.duplicates_skipped === 1 && up3.skipped?.[0]?.reason === "external_id_exists",
      JSON.stringify({ up2, up3 })
    );

    // 12i. Chunk-collision recovery protocol: a second call with an identical no-id row
    // looks like a re-import (skipped + hint); re-sending with external_id + force recovers it.
    const chunkA = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-03-06", amount: -33, currency: "RON", merchant: "Shop A" }],
      })
    );
    const chunkB = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [{ date: "2026-03-06", amount: -33, currency: "RON", merchant: "Shop B" }],
      })
    );
    ok(
      "continuation chunk without ids collides and returns hint",
      chunkA.imported === 1 && chunkB.imported === 0 && typeof chunkB.hint === "string" && chunkB.hint.includes("force"),
      JSON.stringify(chunkB)
    );
    const chunkRetry = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-03-06", amount: -33, currency: "RON", merchant: "Shop B", external_id: "e2e-chunk-b1", force: true },
        ],
      })
    );
    const chunkReplay = payload(
      await call("import_transactions", {
        account: "Revolut",
        transactions: [
          { date: "2026-03-06", amount: -33, currency: "RON", merchant: "Shop B", external_id: "e2e-chunk-b1", force: true },
        ],
      })
    );
    ok(
      "forced re-send recovers the row, stays idempotent",
      chunkRetry.imported === 1 && chunkReplay.imported === 0 && chunkReplay.skipped?.[0]?.reason === "external_id_exists",
      JSON.stringify({ chunkRetry, chunkReplay })
    );

    // 12j. Entity scope: personal vs business separation
    const biz = payload(await call("create_account", { name: "BizBank", type: "bank", currency: "EUR", entity: "business" }));
    ok("create_account with entity", biz.ok === true && biz.entity === "business", JSON.stringify(biz));

    const bizExp = payload(
      await call("log_expense", { amount: 200, account: "BizBank", category: "business", merchant: "Hetzner", date: "2026-02-10" })
    );
    ok("expense inherits account entity", bizExp.entity === "business", JSON.stringify(bizExp));

    const persOnBiz = payload(
      await call("log_expense", {
        amount: 40,
        account: "BizBank",
        category: "restaurants",
        merchant: "Dinner Bali",
        date: "2026-02-10",
        entity: "personal",
      })
    );
    ok("entity override on business card", persOnBiz.entity === "personal", JSON.stringify(persOnBiz));

    const impEnt = payload(
      await call("import_transactions", {
        account: "BizBank",
        transactions: [
          { date: "2026-02-11", amount: -60, merchant: "AWS", category: "business" },
          { date: "2026-02-11", amount: -25, merchant: "Vienna Shopping", category: "clothing", entity: "personal" },
        ],
      })
    );
    ok("import: rows scoped by account + override", impEnt.imported === 2, JSON.stringify(impEnt));

    const sumBiz = payload(await call("get_summary", { period: "2026-02", entity: "business" }));
    const sumPers = payload(await call("get_summary", { period: "2026-02", entity: "personal" }));
    const sumAll = payload(await call("get_summary", { period: "2026-02" }));
    ok(
      "summary splits by entity",
      sumBiz.total_expense === 260 && sumPers.total_expense === 65 && sumAll.total_expense === 325,
      JSON.stringify({ business: sumBiz.total_expense, personal: sumPers.total_expense, all: sumAll.total_expense })
    );

    const sumMon = payload(await call("get_summary", { from: "2026-02-01", to: "2099-01-01", group_by: "month" }));
    const monthKeys = sumMon.groups.map((g: any) => g.key);
    ok(
      "summary by month is chronological",
      monthKeys.length >= 2 && monthKeys.every((k: string, i: number) => i === 0 || k > monthKeys[i - 1]!),
      JSON.stringify(monthKeys)
    );

    const txPers = payload(await call("get_transactions", { from: "2026-02-01", to: "2026-02-28", entity: "personal" }));
    ok(
      "transactions filtered by entity",
      txPers.count === 2 && txPers.transactions.every((t: any) => t.entity === "personal"),
      JSON.stringify(txPers.count)
    );

    const flip = payload(await call("update_transaction", { id: bizExp.id, entity: "personal" }));
    const sumPers2 = payload(await call("get_summary", { period: "2026-02", entity: "personal" }));
    ok("update_transaction reclassifies scope", flip.entity === "personal" && sumPers2.total_expense === 265, JSON.stringify(sumPers2.total_expense));

    const progBefore = payload(await call("get_budget_progress", {}));
    await call("log_expense", { amount: 999, account: "BizBank", category: "business", merchant: "Big Biz Spend" });
    const progAfter = payload(await call("get_budget_progress", {}));
    ok(
      "business spend never hits budgets",
      JSON.stringify(progBefore.budgets) === JSON.stringify(progAfter.budgets),
      JSON.stringify({ before: progBefore.budgets?.[0], after: progAfter.budgets?.[0] })
    );

    const accsEnt = payload(await call("get_accounts", {}));
    const bizAcc = accsEnt.accounts.find((a: any) => a.name === "BizBank");
    ok(
      "accounts expose entity + split net worth",
      bizAcc.entity === "business" && !!accsEnt.net_worth_by_entity,
      JSON.stringify(accsEnt.net_worth_by_entity)
    );

    const csvEnt = await call("export_transactions", { entity: "business" });
    const csvText: string = csvEnt.json?.result?.content?.[0]?.text ?? "";
    ok(
      "export filters by entity + column",
      csvText.split("\n")[0]!.includes(",entity,account,counter_account,") && csvText.includes(",business") && !csvText.includes(",personal"),
      csvText.split("\n")[0]
    );

    // 12k. ZenMoney connector: connect -> full sync -> incremental -> protections
    const zenBad = await call("connect_zenmoney", { action: "paste_token", token: "wrong-token-000000" });
    ok("zenmoney rejects bad token", isErr(zenBad), JSON.stringify(zenBad.json));

    const zenConn = payload(await call("connect_zenmoney", { action: "paste_token", token: ZEN_TOKEN }));
    ok("zenmoney connect", zenConn.connected === true, JSON.stringify(zenConn));

    // Hand-logged twin the sync must merge instead of duplicating (15 EUR = zt6)
    const twin = payload(await call("log_expense", { amount: 15, currency: "EUR", category: "restaurants", merchant: "Trattoria", date: "2026-07-12" }));
    ok("zen twin pre-logged", !!twin.id);

    // P1/P2: same-name account owned by ANOTHER provider - zen must NOT adopt
    // it (create with suffix instead) and must warn about the overlap.
    const { db: pdb } = await import("../src/db");
    const zenUser = await pdb.user.findFirstOrThrow({ where: { email: EMAIL } });
    await pdb.account.create({
      data: { userId: zenUser.id, name: "Zen Cash", type: "cash", provider: "enablebanking", externalId: "eb-foreign", currency: "EUR" },
    });

    const zs1 = payload(await call("sync_zenmoney", {}));
    ok(
      "zen first sync report",
      zs1.first_sync === true &&
        zs1.accounts_created === 2 &&
        zs1.accounts_synced === 2 &&
        zs1.accounts_skipped?.length === 3 &&
        zs1.imported === 3 &&
        zs1.transfers === 2 &&
        zs1.manual_twins_merged === 1 &&
        zs1.rows_on_unsynced_accounts === 1 &&
        zs1.balances_anchored === 2,
      JSON.stringify(zs1)
    );
    ok(
      "zen unmapped tag surfaced",
      zs1.unmapped_tags?.length === 1 && zs1.unmapped_tags[0].tag === "Гараж" && zs1.unmapped_tags[0].count === 1,
      JSON.stringify(zs1.unmapped_tags)
    );
    ok(
      "zen skips cross-provider adopt + overlap warning",
      zs1.overlap_warnings?.length === 1 &&
        zs1.overlap_warnings[0].created_account === "Zen Cash (EUR)" &&
        zs1.overlap_warnings[0].existing_account === "Zen Cash" &&
        zs1.overlap_warnings[0].existing_provider === "enablebanking",
      JSON.stringify(zs1.overlap_warnings)
    );

    ok(
      "zen skips a crypto account with its reason instead of failing the sync",
      zs1.accounts_skipped?.some((a: any) => a.title === "MEXC Spot" && /USDT/.test(a.reason) && /ISO/.test(a.reason)),
      JSON.stringify(zs1.accounts_skipped)
    );
    const zenCrypto = await pdb.transaction.findFirst({ where: { userId: zenUser.id, externalId: "zenmoney:zt7" } });
    ok(
      "a transfer into the skipped crypto account stays one-legged on the synced side",
      zenCrypto?.type === "transfer" && zenCrypto.currency === "EUR" && zenCrypto.counterAccountId === null && /MEXC Spot \(not synced\)/.test(zenCrypto.note ?? ""),
      JSON.stringify({ type: zenCrypto?.type, currency: zenCrypto?.currency, note: zenCrypto?.note })
    );

    // A sync failing for days: the read tools say so, autosync backs off
    const zenRow = await pdb.bankConnection.findFirstOrThrow({ where: { userId: zenUser.id, provider: "zenmoney" } });
    await pdb.bankConnection.update({
      where: { id: zenRow.id },
      data: { lastError: "ZenMoney answered 503", lastFailedAt: new Date(), lastSyncAt: new Date(Date.now() - 3 * 86_400_000) },
    });
    const zenFailing = payload(await call("get_summary", {}));
    ok(
      "get_summary carries sync_failing for a link failing for days",
      zenFailing.bank_notice?.length === 1 &&
        zenFailing.bank_notice[0].problem === "sync_failing" &&
        zenFailing.bank_notice[0].source === "ZenMoney" &&
        zenFailing.bank_notice[0].detail === "ZenMoney answered 503",
      JSON.stringify(zenFailing.bank_notice)
    );
    const { runAutoSync: zenAuto } = await import("../src/autosync");
    const zenBack = await zenAuto(zenUser.id);
    ok("autosync backs off a ZenMoney link that just failed", zenBack.due === 0 && zenBack.backoff === 1, JSON.stringify(zenBack));
    // An informational lastError after a success (skipped unpriced rows) is not a failure
    await pdb.bankConnection.update({ where: { id: zenRow.id }, data: { lastFailedAt: null } });
    const zenNoted = payload(await call("get_summary", {}));
    ok("a lastError without a failure raises no notice", zenNoted.bank_notice === undefined, JSON.stringify(zenNoted.bank_notice));
    await pdb.bankConnection.update({ where: { id: zenRow.id }, data: { lastError: zenRow.lastError, lastSyncAt: zenRow.lastSyncAt } });

    const zenAccs = payload(await call("get_accounts", {}));
    const zenCard = zenAccs.accounts.find((a: any) => a.name === "Zen Card");
    ok("zen balances anchored", zenCard?.balance === 900 && zenCard?.anchored_at, JSON.stringify(zenCard));

    const zenLidl = payload(await call("get_transactions", { merchant: "Lidl" }));
    ok(
      "zen tag dictionary mapped",
      zenLidl.count === 1 && zenLidl.transactions[0].category === "groceries",
      JSON.stringify(zenLidl.transactions)
    );
    const zenTwin = payload(await call("get_transactions", { merchant: "Trattoria" }));
    ok(
      "zen twin merged to synced account, category kept",
      zenTwin.count === 1 && zenTwin.transactions[0].account === "Zen Card" && zenTwin.transactions[0].category === "restaurants",
      JSON.stringify(zenTwin.transactions)
    );

    // User edits the salary row -> incremental sync must NOT delete it
    const zenSalary = payload(await call("get_transactions", { category: "salary" }));
    ok("zen salary imported", zenSalary.count === 1, JSON.stringify(zenSalary));
    await Bun.sleep(2100); // outlive the touch grace window
    const touchUpd = payload(await call("update_transaction", { id: zenSalary.transactions[0].id, note: "user edit" }));
    ok("zen salary touched by user", touchUpd.updated === true);

    const zs2 = payload(await call("sync_zenmoney", {}));
    ok(
      "zen incremental: update + deletion + user-edit protection",
      zs2.first_sync === false &&
        zs2.imported === 0 &&
        zs2.updated === 1 &&
        zs2.deleted === 1 &&
        zs2.kept_user_modified === 1,
      JSON.stringify(zs2)
    );
    const zenLidl2 = payload(await call("get_transactions", { merchant: "Lidl" }));
    ok("zen changed amount applied", zenLidl2.transactions[0].amount === 55, JSON.stringify(zenLidl2.transactions));
    const zenSalary2 = payload(await call("get_transactions", { category: "salary" }));
    ok("zen user-edited row survived deletion", zenSalary2.count === 1);

    const zs3 = payload(await call("sync_zenmoney", {}));
    ok("zen idempotent re-sync", zs3.imported === 0 && zs3.updated === 0 && zs3.deleted === 0, JSON.stringify(zs3));
    ok("zen overlap warning fires only on creation", zs3.overlap_warnings === undefined, JSON.stringify(zs3));

    const zenStatus = payload(await call("connect_zenmoney", { action: "status" }));
    ok(
      "zen status",
      zenStatus.connected === true && zenStatus.status === "active" && zenStatus.accounts_synced === 2 && !!zenStatus.last_sync,
      JSON.stringify(zenStatus)
    );
    const zenDisc = payload(await call("connect_zenmoney", { action: "disconnect" }));
    ok("zen disconnect", zenDisc.disconnected === true);
    const zenSyncAfter = await call("sync_zenmoney", {});
    ok("zen sync after disconnect errors", isErr(zenSyncAfter));
    const zenLidl3 = payload(await call("get_transactions", { merchant: "Lidl" }));
    ok("zen imported rows kept after disconnect", zenLidl3.count === 1);

    // 12eb. Enable Banking connector: consent flow + sync semantics
    const ebList = payload(await call("connect_bank", { action: "list_banks", country: "FI" }));
    ok("eb list_banks", ebList.banks?.includes("Mock Bank"), JSON.stringify(ebList));

    const ebBadBank = await call("connect_bank", { action: "start", country: "FI", bank_name: "No Such Bank" });
    ok("eb start rejects unknown bank", isErr(ebBadBank));

    const ebStart = payload(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }));
    ok("eb start returns authorize_url", typeof ebStart.authorize_url === "string" && ebStart.authorize_url.includes("/connect/enablebanking/callback"), JSON.stringify(ebStart));

    const ebSyncEarly = await call("sync_bank", {});
    ok("eb sync before consent errors", isErr(ebSyncEarly));

    const badState = await fetch(`${BASE}/connect/enablebanking/callback?code=x&state=wrong-state`);
    ok("eb callback rejects unknown state", badState.status === 400);

    // Twin: hand-logged before the bank confirms the same 15.30 EUR spend
    await call("log_expense", { amount: 15.3, currency: "EUR", category: "restaurants", merchant: "Cafe X", date: "2026-07-16" });

    // Name clash: the user already tracks "Main Account" by hand (CSV-import style)
    await call("create_account", { name: "Main Account", type: "bank", currency: "EUR" });
    // Orphan from an "interrupted" earlier sync: created but never mapped
    const { db: odb } = await import("../src/db");
    const testUser = await odb.user.findFirstOrThrow({ where: { email: EMAIL } });
    testUserId = testUser.id;
    await odb.account.create({
      data: { userId: testUser.id, name: "Orphan Savings", type: "bank", provider: "enablebanking", externalId: "eb-acc-2", currency: "EUR" },
    });
    // The bank's return binds nothing: the page names the MyFinance account
    // that would get the access, and only a confirm from this browser binds.
    const bankLink = async (authorizeUrl: string) => {
      const page = await fetch(authorizeUrl);
      const html = await page.text();
      const cookie = page.headers.getSetCookie().find((c) => c.startsWith("mf_bank="))?.split(";")[0] ?? "";
      const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
      const confirm = (decision: string, withCookie = cookie) =>
        fetch(`${BASE}/connect/enablebanking/confirm`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", ...(withCookie ? { cookie: withCookie } : {}) },
          body: new URLSearchParams({ state, decision }),
        });
      return { page, html, cookie, confirm };
    };
    type Rec2 = Record<string, unknown>;
    const declined = await bankLink(ebStart.authorize_url);
    ok(
      "eb callback asks to confirm, naming the masked account",
      declined.page.status === 200 &&
        declined.html.includes("Connect Mock Bank to MyFinance?") &&
        declined.html.includes("ga•••@test.local") &&
        !!declined.cookie,
      declined.html.slice(0, 300)
    );
    ok("eb confirm from another browser -> 400", (await declined.confirm("connect", "")).status === 400);
    ok("nothing bound before the confirm", payload(await call("connect_bank", { action: "status" })).status === "pending");
    const cancelled = await declined.confirm("cancel");
    ok("eb cancel binds nothing", cancelled.status === 200 && (await cancelled.text()).includes("Not connected"));
    ok("cancelled link is dead", (await declined.confirm("connect")).status === 400);
    ok("connection left in error after cancel", payload(await call("connect_bank", { action: "status" })).status === "error");

    // The link's 30 minutes run from the start: a reload does not extend them
    const ebStale = payload(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }));
    const staleRow = await odb.bankConnection.findFirstOrThrow({ where: { userId: testUser.id, provider: "enablebanking" } });
    await odb.bankConnection.update({
      where: { id: staleRow.id },
      data: { meta: { ...(staleRow.meta as object), startedAt: Date.now() - 31 * 60_000 } },
    });
    ok("eb link older than 30 minutes from its start -> expired", (await fetch(ebStale.authorize_url)).status === 400);

    const ebStart2 = payload(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }));
    const accepted = await bankLink(ebStart2.authorize_url);
    const heldCode = new URL(ebStart2.authorize_url).searchParams.get("code") ?? "";
    const heldMeta = (await odb.bankConnection.findFirstOrThrow({ where: { userId: testUser.id, provider: "enablebanking" } })).meta as Rec2;
    ok(
      "bank code held for the confirm is encrypted",
      typeof heldMeta.pendingCode === "string" && !!heldCode && !String(heldMeta.pendingCode).includes(heldCode),
      JSON.stringify({ held: String(heldMeta.pendingCode).slice(0, 12) })
    );
    // A reload of the bank's return page keeps the held code (a confirm
    // already on its way still matches) and hands out a new browser key
    const reloaded = await bankLink(ebStart2.authorize_url);
    const reloadMeta = (await odb.bankConnection.findFirstOrThrow({ where: { userId: testUser.id, provider: "enablebanking" } })).meta as Rec2;
    ok(
      "reload keeps the held bank code and its clock",
      reloadMeta.pendingCode === heldMeta.pendingCode && reloadMeta.codeAt === heldMeta.codeAt && reloaded.cookie !== accepted.cookie
    );
    ok("old browser key refused after a reload", (await accepted.confirm("connect")).status === 400);
    // Double click: one confirm binds, the other finds the code taken and
    // cannot undo the connection with its failed bank call
    const [c1, c2] = await Promise.all([reloaded.confirm("connect"), reloaded.confirm("connect")]);
    const bodies = [await c1.text(), await c2.text()];
    ok(
      "double-clicked confirm connects exactly once",
      bodies.filter((b) => b.includes("Bank connected")).length === 1 && bodies.filter((b) => b.includes("already used")).length === 1,
      JSON.stringify([c1.status, c2.status])
    );
    ok("connection active after the double click", payload(await call("connect_bank", { action: "status" })).status === "active");
    ok("confirmed link cannot be confirmed again", (await reloaded.confirm("connect")).status === 400);

    const ebs1 = payload(await call("sync_bank", {}));
    ok("eb first sync counts", ebs1.accounts_created === 2 && ebs1.imported === 2 && ebs1.transfers === 2 && ebs1.manual_twins_merged === 1, JSON.stringify(ebs1));
    const fxTr = await odb.transaction.findFirst({ where: { userId: testUser.id, externalId: { endsWith: "ref-fx-1" } } });
    ok(
      "cross-currency pair -> one transfer",
      fxTr?.type === "transfer" &&
        Number(fxTr.amount) === 100 &&
        fxTr.currency === "EUR" &&
        Number(fxTr.counterAmount) === Number(ebFxCredit) &&
        fxTr.counterCurrency === "USD" &&
        !!fxTr.counterExternalId?.endsWith("ref-fx-2"),
      JSON.stringify(fxTr)
    );
    ok("eb pending skipped + balances anchored", ebs1.pending_rows_skipped === 1 && ebs1.balances_anchored === 3, JSON.stringify(ebs1));

    const ebAccs = payload(await call("get_accounts", {}));
    const ebNames = ebAccs.accounts.map((a: any) => a.name);
    ok(
      "eb multi-currency naming + orphan adoption",
      ebNames.includes("Main Account (EUR)") &&
        ebNames.includes("Main Account (RON)") &&
        ebNames.includes("Orphan Savings") &&
        !ebNames.includes("Savings"),
      JSON.stringify(ebNames)
    );

    const ebLidl = payload(await call("get_transactions", { merchant: "Lidl Helsinki" }));
    ok("eb mcc category mapping", ebLidl.count === 1 && ebLidl.transactions[0].category === "groceries", JSON.stringify(ebLidl));

    const ebs2 = payload(await call("sync_bank", {}));
    ok("eb idempotent re-sync (transfer credit side included)", ebs2.imported === 0 && ebs2.transfers === 0 && ebs2.updated === 0 && ebs2.manual_twins_merged === 0, JSON.stringify(ebs2));

    // 12eb2. Type conversion (0.10.0): cash-withdrawal-style fix into a transfer
    await call("create_account", { name: "Cash Stash", type: "cash", currency: "EUR" });
    const lidlId = ebLidl.transactions[0].id;
    const noCounter = await call("update_transaction", { id: lidlId, type: "transfer" });
    ok("convert to transfer requires counter_account", isErr(noCounter));
    const conv = payload(await call("update_transaction", { id: lidlId, type: "transfer", counter_account: "Cash Stash" }));
    ok("expense converted to transfer", conv.type === "transfer" && conv.category === null && conv.transfer === true, JSON.stringify(conv));
    const ebs3 = payload(await call("sync_bank", {}));
    ok("converted transfer survives re-sync untouched", ebs3.imported === 0 && ebs3.transfers === 0 && ebs3.updated === 0, JSON.stringify(ebs3));
    const convBack = payload(await call("update_transaction", { id: lidlId, type: "expense", category: "groceries" }));
    ok("transfer converted back to expense", convBack.type === "expense" && convBack.category === "groceries", JSON.stringify(convBack));

    // 12eb2b. counter_transaction_id (0.13.0): glue two EXISTING rows into one
    // transfer (currency exchange booked as expense + income on two accounts).
    await call("create_account", { name: "USD Wallet", type: "bank", currency: "USD" });
    const impOut = payload(await call("import_transactions", {
      account: "Cash Stash",
      transactions: [{ date: "2026-07-10", amount: -500, currency: "EUR", merchant: "Exchange Kantor", external_id: "mrg-out-1" }],
    }));
    const impIn = payload(await call("import_transactions", {
      account: "USD Wallet",
      transactions: [{ date: "2026-07-10", amount: 552.5, currency: "USD", merchant: "Exchange Kantor", external_id: "mrg-in-1" }],
    }));
    ok("merge fixture imported", impOut.imported === 1 && impIn.imported === 1, JSON.stringify({ impOut, impIn }));
    const legs = payload(await call("get_transactions", { merchant: "Exchange Kantor" }));
    const outLeg = legs.transactions.find((t: any) => t.type === "expense");
    const inLeg = legs.transactions.find((t: any) => t.type === "income");
    const mrgBoth = await call("update_transaction", { id: outLeg.id, counter_transaction_id: inLeg.id, counter_account: "Cash Stash" });
    ok("merge rejects counter_account combo", isErr(mrgBoth));
    const mrgSelf = await call("update_transaction", { id: outLeg.id, counter_transaction_id: outLeg.id });
    ok("merge rejects self-merge", isErr(mrgSelf));
    // Survivor deliberately = the INCOME leg: exercises the flip to the source
    // account and the (accountId, externalId) unique-constraint ordering.
    const mrg = payload(await call("update_transaction", { id: inLeg.id, counter_transaction_id: outLeg.id }));
    ok(
      "merge glues expense+income into transfer",
      mrg.merged_transfer === true &&
        mrg.transfer === "Cash Stash -> USD Wallet" &&
        mrg.amount === 500 &&
        mrg.currency === "EUR" &&
        mrg.received.amount === 552.5 &&
        mrg.received.currency === "USD",
      JSON.stringify(mrg)
    );
    const legsAfter = payload(await call("get_transactions", { merchant: "Exchange Kantor" }));
    ok("absorbed leg gone, merchant cleared", legsAfter.count === 0, JSON.stringify(legsAfter));
    const reOut = payload(await call("import_transactions", {
      account: "Cash Stash",
      transactions: [{ date: "2026-07-10", amount: -500, currency: "EUR", merchant: "Exchange Kantor", external_id: "mrg-out-1" }],
    }));
    const reIn = payload(await call("import_transactions", {
      account: "USD Wallet",
      transactions: [{ date: "2026-07-10", amount: 552.5, currency: "USD", merchant: "Exchange Kantor", external_id: "mrg-in-1" }],
    }));
    ok(
      "merged legs survive re-import",
      reOut.imported === 0 && reOut.skipped?.[0]?.reason === "external_id_exists" &&
        reIn.imported === 0 && reIn.skipped?.[0]?.reason === "merged_transfer_leg",
      JSON.stringify({ reOut, reIn })
    );

    // 12eb3. Merchant category memory: one manual fix sticks on future imports
    const cafe = payload(await call("get_transactions", { merchant: "Cafe X" }));
    await call("update_transaction", { id: cafe.transactions[0].id, category: "entertainment" });
    await call("delete_transaction", { id: cafe.transactions[0].id });
    const ebs4 = payload(await call("sync_bank", {}));
    ok("deleted bank row re-imports on sync", ebs4.imported === 1, JSON.stringify(ebs4));
    const cafe2 = payload(await call("get_transactions", { merchant: "Cafe X" }));
    ok(
      "merchant memory categorizes re-import",
      cafe2.count === 1 && cafe2.transactions[0].category === "entertainment",
      JSON.stringify(cafe2)
    );

    // 12eb4. Daily auto-sync: the server-side scheduler syncs stale connections
    const { db: adb } = await import("../src/db");
    // The test user's connection only: when the e2e still ran on the
    // production database, backdating every connection made prod re-pull
    // real users' banks.
    await adb.bankConnection.updateMany({
      where: { userId: testUser.id, provider: "enablebanking" },
      data: { lastSyncAt: new Date(Date.now() - 30 * 3600 * 1000) },
    });
    const { runAutoSync } = await import("../src/autosync");
    const auto = await runAutoSync(testUser.id);
    ok("auto-sync syncs the stale connection", auto.due === 1 && auto.synced === 1 && auto.failed === 0, JSON.stringify(auto));
    const ebStatusAuto = payload(await call("connect_bank", { action: "status" }));
    ok(
      "auto-sync refreshed last_sync",
      !!ebStatusAuto.last_sync && Date.now() - new Date(ebStatusAuto.last_sync).getTime() < 60_000,
      JSON.stringify({ last_sync: ebStatusAuto.last_sync })
    );

    const ebStatus = payload(await call("connect_bank", { action: "status" }));
    ok("eb status", ebStatus.connected === true && ebStatus.bank === "Mock Bank" && ebStatus.accounts_synced === 3 && !!ebStatus.consent_valid_until, JSON.stringify(ebStatus));
    ok(
      "eb status lists synced accounts",
      Array.isArray(ebStatus.accounts) && ebStatus.accounts.length === 3 && ebStatus.accounts.every((a: any) => a.enabled === true && a.id && a.name),
      JSON.stringify(ebStatus.accounts)
    );

    // 12eb5. set_account_sync: per-account toggle
    const togBad = await call("connect_bank", { action: "set_account_sync", account: "No Such Acc", enabled: false });
    ok("set_account_sync unknown account errors", isErr(togBad));
    const togOff = payload(await call("connect_bank", { action: "set_account_sync", account: "Main Account (EUR)", enabled: false }));
    ok("set_account_sync disables", togOff.enabled === false && togOff.account === "Main Account (EUR)", JSON.stringify(togOff));
    const stTog = payload(await call("connect_bank", { action: "status" }));
    ok(
      "status reflects disabled account",
      stTog.accounts_synced === 2 && stTog.accounts.find((a: any) => a.name === "Main Account (EUR)")?.enabled === false,
      JSON.stringify(stTog.accounts)
    );
    const cafeTog = payload(await call("get_transactions", { merchant: "Cafe X" }));
    await call("delete_transaction", { id: cafeTog.transactions[0].id });
    const ebs5 = payload(await call("sync_bank", {}));
    ok("disabled account not pulled", ebs5.imported === 0 && ebs5.accounts_synced === 2, JSON.stringify(ebs5));
    const togOn = payload(await call("connect_bank", { action: "set_account_sync", account: "Main Account (EUR)", enabled: true }));
    ok("set_account_sync re-enables", togOn.enabled === true, JSON.stringify(togOn));
    const ebs6 = payload(await call("sync_bank", {}));
    ok("re-enabled account pulls again", ebs6.imported === 1, JSON.stringify(ebs6));

    // 12eb6. Consent ending (0.19.0): the bank's full window, a notice in the
    // read tools, one reminder email, renewal without a disconnect
    ok(
      "consent asks for the bank's own maximum (180 days), not a 90-day cap",
      Math.abs(Date.parse(ebLastValidUntil) - Date.now() - 180 * 86_400_000) < 3_600_000,
      ebLastValidUntil
    );
    const ebQuiet = payload(await call("get_summary", {}));
    ok("no bank notice while the link is healthy", ebQuiet.bank_notice === undefined, JSON.stringify(ebQuiet.bank_notice));
    ok(
      "start on a healthy link is refused outside the consent's last week",
      isErr(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }))
    );
    const ebLive = await odb.bankConnection.findFirstOrThrow({ where: { userId: testUser.id, provider: "enablebanking" } });
    const endsSoon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await odb.bankConnection.update({ where: { id: ebLive.id }, data: { meta: { ...(ebLive.meta as object), validUntil: endsSoon } } });
    const ebSoon = payload(await call("get_summary", {}));
    ok(
      "get_summary carries consent_ending with the date and the renewal",
      ebSoon.bank_notice?.length === 1 &&
        ebSoon.bank_notice[0].problem === "consent_ending" &&
        ebSoon.bank_notice[0].ends_on === endsSoon.slice(0, 10) &&
        /bank action=start with bank_name "Mock Bank" and country "FI"/.test(ebSoon.bank_notice[0].action),
      JSON.stringify(ebSoon.bank_notice)
    );
    const ebStatusSoon = payload(await call("connect_bank", { action: "status" }));
    ok(
      "bank status says how to renew, and not to disconnect",
      /ends on/.test(ebStatusSoon.renew ?? "") && /action=start/.test(ebStatusSoon.renew ?? "") && /do NOT disconnect/.test(ebStatusSoon.renew ?? ""),
      JSON.stringify(ebStatusSoon.renew)
    );
    const { remindBankConsents } = await import("../src/bankNotice");
    // A renewal link in progress holds the email back; one never opened does not, after its 30 minutes
    payload(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }));
    ok("no reminder while a renewal link is in progress", (await remindBankConsents(testUser.id)) === 0);
    const unopened = await odb.bankConnection.findFirstOrThrow({ where: { userId: testUser.id, provider: "enablebanking" } });
    await odb.bankConnection.update({
      where: { id: unopened.id },
      data: { meta: { ...(unopened.meta as object), startedAt: Date.now() - 31 * 60_000 } },
    });
    const mailMark = sentMail.length;
    const remind1 = await remindBankConsents(testUser.id);
    const remind2 = await remindBankConsents(testUser.id);
    const reminders = sentMail.slice(mailMark);
    ok(
      "one reminder email per consent, naming the bank and the date",
      remind1 === 1 &&
        remind2 === 0 &&
        reminders.length === 1 &&
        reminders[0]!.to === testUser.email &&
        reminders[0]!.subject === `Mock Bank sync stops on ${endsSoon.slice(0, 10)}` &&
        reminders[0]!.text.includes("Renew my bank connection") &&
        !/\d+[.,]\d{2}/.test(reminders[0]!.text),
      JSON.stringify({ remind1, remind2, n: reminders.length, subject: reminders[0]?.subject })
    );
    ok(
      "renewal is for the same bank only",
      isErr(await call("connect_bank", { action: "start", country: "FI", bank_name: "Empty Mock Bank" }))
    );
    ok(
      "renewal is for the same bank in the same country only",
      isErr(await call("connect_bank", { action: "start", country: "SE", bank_name: "Mock Bank" }))
    );
    const oldSession = ebLastSessionId;
    // An abandoned renewal changes nothing: the current consent keeps syncing
    const ebRenewDropped = payload(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }));
    ok("renewal starts in the consent's last week, no disconnect", ebRenewDropped.renewal === true && typeof ebRenewDropped.authorize_url === "string", JSON.stringify(ebRenewDropped));
    ok("a started renewal keeps the link active", payload(await call("connect_bank", { action: "status" })).status === "active");
    ok("a started renewal keeps syncing on the current consent", !isErr(await call("sync_bank", {})));
    const dropped = await (await bankLink(ebRenewDropped.authorize_url)).confirm("cancel");
    ok("a cancelled renewal is reported as not connected", dropped.status === 200 && (await dropped.text()).includes("Not connected"));
    const afterDrop = payload(await call("connect_bank", { action: "status" }));
    const dropNotice = payload(await call("get_summary", {})).bank_notice;
    ok(
      "a cancelled renewal leaves the live link and its notice as they were",
      afterDrop.status === "active" && ebSessionsDeleted.length === 0 && dropNotice?.[0]?.problem === "consent_ending",
      JSON.stringify({ status: afterDrop.status, deleted: ebSessionsDeleted, dropNotice })
    );
    const ebRenew = payload(await call("connect_bank", { action: "start", country: "FI", bank_name: "Mock Bank" }));
    const renewLink = await bankLink(ebRenew.authorize_url);
    const renewed = await renewLink.confirm("connect");
    ok("renewed consent connects", renewed.status === 200 && (await renewed.text()).includes("Bank connected"));
    ok(
      "renewal revokes the replaced session at the bank",
      ebLastSessionId !== oldSession && ebSessionsDeleted.includes(oldSession) && !ebSessionsDeleted.includes(ebLastSessionId),
      JSON.stringify({ oldSession, ebLastSessionId, ebSessionsDeleted })
    );
    const ebs7 = await call("sync_bank", {});
    ok("renewed consent syncs without duplicates", !isErr(ebs7) && payload(ebs7).imported === 0, JSON.stringify(payload(ebs7)));
    const ebFresh = payload(await call("get_accounts", {}));
    ok("renewed consent clears the notice", ebFresh.bank_notice === undefined, JSON.stringify(ebFresh.bank_notice));

    const ebRenewedRow = await odb.bankConnection.findFirstOrThrow({ where: { userId: testUser.id, provider: "enablebanking" } });
    await odb.bankConnection.update({
      where: { id: ebRenewedRow.id },
      data: { meta: { ...(ebRenewedRow.meta as object), validUntil: new Date(Date.now() - 86_400_000).toISOString() } },
    });
    // Ended but still active until a sync notices: already a reconnect notice, and renewable
    const endedActive = payload(await call("get_summary", {}));
    ok(
      "an ended consent on a still-active link is reconnect_needed at once",
      endedActive.bank_notice?.[0]?.problem === "reconnect_needed" && /no disconnect needed/.test(endedActive.bank_notice[0].action),
      JSON.stringify(endedActive.bank_notice)
    );
    ok("no reminder email for a consent that already ended", (await remindBankConsents(testUser.id)) === 0);
    ok("sync after the consent ended errors", isErr(await call("sync_bank", {})));
    const ebEnded = payload(await call("get_accounts", {}));
    ok(
      "get_accounts carries reconnect_needed with the bank and country",
      ebEnded.bank_notice?.length === 1 &&
        ebEnded.bank_notice[0].problem === "reconnect_needed" &&
        /Bank consent expired/.test(ebEnded.bank_notice[0].detail ?? "") &&
        /bank_name "Mock Bank" and country "FI"/.test(ebEnded.bank_notice[0].action) &&
        !!ebEnded.bank_notice[0].last_sync,
      JSON.stringify(ebEnded.bank_notice)
    );

    const ebDisc = payload(await call("connect_bank", { action: "disconnect" }));
    ok("eb disconnect", ebDisc.disconnected === true);
    const ebSyncAfter = await call("sync_bank", {});
    ok("eb sync after disconnect errors", isErr(ebSyncAfter));
    const ebLidl2 = payload(await call("get_transactions", { merchant: "Lidl Helsinki" }));
    ok("eb imported rows kept after disconnect", ebLidl2.count === 1);

    // 12f. Bulk delete
    const listForDel = payload(await call("get_transactions", { limit: 3 }));
    const delIds = listForDel.transactions.map((t: any) => t.id);
    const bulkDel = payload(await call("delete_transactions", { ids: delIds }));
    ok("bulk delete by ids", bulkDel.deleted === delIds.length, JSON.stringify(bulkDel));

    // 12g. Account management: update_account + delete_account (one account, not GDPR)
    const tmpA = payload(await call("create_account", { name: "Temp Acc", type: "cash", currency: "EUR" }));
    ok("create temp account", tmpA.ok === true);
    const updNoop = await call("update_account", { account: "Temp Acc" });
    ok("update_account requires a change", isErr(updNoop));
    const updClash = await call("update_account", { account: "Temp Acc", new_name: "Cash Stash" });
    ok("update_account rejects name clash", isErr(updClash));
    const updAcc = payload(await call("update_account", { account: "Temp Acc", new_name: "Temp Renamed", entity: "business", type: "bank" }));
    ok(
      "update_account renames + retypes",
      updAcc.ok === true && updAcc.account === "Temp Renamed" && updAcc.entity === "business" && updAcc.type === "bank",
      JSON.stringify(updAcc)
    );
    await call("log_expense", { amount: 5, currency: "EUR", category: "groceries", account: "Temp Renamed" });
    const delGuard = await call("delete_account", { account: "Temp Renamed" });
    ok("delete_account guards non-empty account", isErr(delGuard));
    const delAcc = payload(await call("delete_account", { account: "Temp Renamed", delete_transactions: true }));
    ok("delete_account cascades transactions", delAcc.deleted === "Temp Renamed" && delAcc.transactions_deleted === 1, JSON.stringify(delAcc));
    const accsAfterDel = payload(await call("get_accounts", {}));
    ok("deleted account gone", !accsAfterDel.accounts.some((a: any) => a.name === "Temp Renamed"), JSON.stringify(accsAfterDel.accounts.map((a: any) => a.name)));

    // 12h. merge_accounts: CSV-style account folded into another with dedup
    await call("create_account", { name: "Merge Src", type: "bank", currency: "EUR" });
    await call("create_account", { name: "Merge Dst", type: "bank", currency: "EUR" });
    await call("log_expense", { amount: 20, currency: "EUR", category: "other", merchant: "DupShop", date: "2026-07-10", account: "Merge Dst" });
    await call("log_expense", { amount: 20, currency: "EUR", category: "groceries", merchant: "DupShop CSV", date: "2026-07-11", account: "Merge Src" });
    await call("log_income", { amount: 77, currency: "EUR", category: "other", merchant: "UniqPay", date: "2026-07-01", account: "Merge Src" });
    await call("log_transfer", { amount: 5, from_account: "Merge Src", to_account: "Merge Dst", date: "2026-07-12" });
    await call("log_transfer", { amount: 7, from_account: "Cash Stash", to_account: "Merge Src", date: "2026-07-12" });

    const mSame = await call("merge_accounts", { source: "Merge Src", target: "Merge Src" });
    ok("merge rejects same account", isErr(mSame));
    const mDry = payload(await call("merge_accounts", { source: "Merge Src", target: "Merge Dst", dry_run: true }));
    ok(
      "merge dry_run counts",
      mDry.dry_run === true && mDry.moved === 1 && mDry.merged_duplicates === 1 && mDry.internal_transfers_removed === 1 && mDry.transfer_refs_rewritten === 1,
      JSON.stringify(mDry)
    );
    const mReal = payload(await call("merge_accounts", { source: "Merge Src", target: "Merge Dst" }));
    ok("merge executes", mReal.moved === 1 && mReal.merged_duplicates === 1 && mReal.source_deleted === true, JSON.stringify(mReal));
    const mAccs = payload(await call("get_accounts", {}));
    ok("merge source gone", !mAccs.accounts.some((a: any) => a.name === "Merge Src"), JSON.stringify(mAccs.accounts.map((a: any) => a.name)));
    const mDup = payload(await call("get_transactions", { merchant: "DupShop" }));
    ok("merge winner absorbed category", mDup.count === 1 && mDup.transactions[0].category === "groceries", JSON.stringify(mDup.transactions));
    const mUniq = payload(await call("get_transactions", { merchant: "UniqPay" }));
    ok("merge moved unique row", mUniq.count === 1 && mUniq.transactions[0].account === "Merge Dst", JSON.stringify(mUniq.transactions));
    const mDst = mAccs.accounts.find((a: any) => a.name === "Merge Dst");
    ok("merge counter rewrite + balance", mDst?.balance === 64, JSON.stringify(mDst));
    // 12r. Whole-repo review fixes (2026-10-01): each check pins a bug the
    // review reproduced (finding ids of that review).
    type Rec = { id: string; amount: number; name: string; account: string; budget: string };
    // TR-7: an impossible date is refused, not rolled into the next month
    ok("impossible date refused", isErr(await call("log_expense", { amount: 1, category: "other", date: "2026-09-31" })));
    // TR-5: a currency no FX source covers never reaches an account
    ok("unpriceable account currency refused", isErr(await call("create_account", { name: "Xyz Card", type: "card", currency: "XYZ" })));

    await call("create_account", { name: "Fix Card", type: "card", currency: "EUR" });
    await call("create_account", { name: "Fix UAH", type: "card", currency: "UAH" });
    await call("log_balance", { account: "Fix Card", amount: 1000, date: "2026-07-01" });
    // TW-3: a refund never absorbs the purchase it refunds; TW-5: an explicit
    // type keeps the statement's sign (positive expense = refund)
    await call("log_expense", { amount: 50, currency: "EUR", category: "clothing", merchant: "Mango", date: "2026-07-20" });
    const zara = payload(await call("import_transactions", {
      account: "Fix Card",
      transactions: [
        { date: "2026-07-22", amount: 50, currency: "EUR", type: "expense", merchant: "MANGO refund" },
        { date: "2026-07-20", amount: -50, currency: "EUR", merchant: "MANGO" },
      ],
    }));
    const zRows = payload(await call("get_transactions", { merchant: "mango" }));
    ok(
      "refund kept apart from its purchase",
      zara.imported === 1 && zara.manual_twins_merged === 1 && zRows.total === 2 &&
        zRows.transactions.some((t: Rec) => t.amount === -50) && zRows.transactions.some((t: Rec) => t.amount === 50),
      JSON.stringify({ zara, rows: zRows.transactions.map((t: Rec) => t.amount) })
    );
    // TW-6: a statement credit confirms a cross-currency transfer into the account
    await call("log_transfer", { amount: 100, from_account: "Fix Card", to_account: "Fix UAH", received_amount: 4500, received_currency: "UAH", date: "2026-07-21" });
    const uahImp = payload(await call("import_transactions", {
      account: "Fix UAH",
      transactions: [{ date: "2026-07-21", amount: 4500, currency: "UAH", merchant: "From EUR card" }],
    }));
    ok("credit confirms the transfer leg", uahImp.imported === 0 && uahImp.skipped?.[0]?.reason === "transfer_leg_matched", JSON.stringify(uahImp));
    // TW-5: a positive transfer row is money IN (own top-up), not out
    await call("import_transactions", {
      account: "Fix Card",
      transactions: [{ date: "2026-07-25", amount: 500, currency: "EUR", type: "transfer", merchant: "Top-up from Wise" }],
    });
    const fixAccs = payload(await call("get_accounts", {}));
    const fixCard = fixAccs.accounts.find((a: Rec) => a.name === "Fix Card");
    // 1000 - 50 purchase - 100 transfer + 50 refund + 500 top-up
    ok("incoming transfer and refund add to the balance", fixCard?.balance === 1400, JSON.stringify(fixCard));
    // TW-1: filler references do not swallow rows; a reused row number is a new
    // transaction once (date-scoped key), and re-importing it is idempotent
    const filler = payload(await call("import_transactions", {
      account: "Fix Card",
      transactions: [
        { date: "2026-07-26", amount: -3, currency: "EUR", merchant: "Kiosk A", external_id: "" },
        { date: "2026-07-26", amount: -4, currency: "EUR", merchant: "Kiosk B", external_id: "N/A" },
      ],
    }));
    ok("filler external_ids do not swallow rows", filler.imported === 2, JSON.stringify(filler));
    const rowSep = { date: "2026-07-02", amount: -12.5, currency: "EUR", merchant: "Shop X", external_id: "r001" };
    const rowOct = { date: "2026-08-02", amount: -30, currency: "EUR", merchant: "Shop Y", external_id: "r001" };
    const sep = payload(await call("import_transactions", { account: "Fix Card", transactions: [rowSep] }));
    const oct = payload(await call("import_transactions", { account: "Fix Card", transactions: [rowOct] }));
    const octAgain = payload(await call("import_transactions", { account: "Fix Card", transactions: [rowOct] }));
    ok(
      "reused row-number id imports the new transaction once",
      sep.imported === 1 && oct.imported === 1 && oct.external_id_conflicts === 1 && octAgain.imported === 0,
      JSON.stringify({ oct, octAgain })
    );
    // TW-4: a merged hand-logged row leaves the fuzzy pool for good
    await call("log_expense", { amount: 8, currency: "EUR", category: "transport", merchant: "Metro", date: "2026-07-27" });
    const metro1 = payload(await call("import_transactions", {
      account: "Fix Card",
      transactions: [
        { date: "2026-07-27", amount: -8, currency: "EUR", merchant: "METRO" },
        { date: "2026-07-28", amount: -8, currency: "EUR", merchant: "METRO" },
      ],
    }));
    const metro2 = payload(await call("import_transactions", {
      account: "Fix Card",
      transactions: [
        { date: "2026-07-28", amount: -8, currency: "EUR", merchant: "METRO" },
        { date: "2026-07-29", amount: -8, currency: "EUR", merchant: "METRO" },
      ],
    }));
    const metro = payload(await call("get_transactions", { merchant: "metro", limit: 2 }));
    ok(
      "merged hand-logged row is not merged again",
      metro1.manual_twins_merged === 1 && metro2.imported === 1 && metro.total === 3,
      JSON.stringify({ metro1, metro2, total: metro.total })
    );
    // TR-11: paging reports the real total and never repeats a row
    const metroP2 = payload(await call("get_transactions", { merchant: "metro", limit: 2, offset: metro.next_offset }));
    ok(
      "get_transactions pages with total/has_more",
      metro.has_more === true && metroP2.count === 1 && metroP2.has_more === false &&
        !metroP2.transactions.some((t: Rec) => metro.transactions.some((u: Rec) => u.id === t.id)),
      JSON.stringify({ next: metro.next_offset, p2: metroP2.count })
    );
    // TW-7: income converted to a transfer survives a re-import of its statement
    const fromWise = { date: "2026-07-23", amount: 1000, currency: "UAH", merchant: "Payout 777", external_id: "uah-777" };
    const w1 = payload(await call("import_transactions", { account: "Fix UAH", transactions: [fromWise] }));
    const wiseRow = payload(await call("get_transactions", { merchant: "Payout 777" })).transactions[0];
    await call("update_transaction", { id: wiseRow.id, type: "transfer", counter_account: "Fix Card" });
    const w2 = payload(await call("import_transactions", { account: "Fix UAH", transactions: [fromWise] }));
    ok(
      "converted income is found as its transfer leg",
      w1.imported === 1 && w2.imported === 0 && w2.skipped?.[0]?.reason === "merged_transfer_leg",
      JSON.stringify(w2)
    );
    // TW-15: a row moves to another account
    const kioskA = payload(await call("get_transactions", { merchant: "Kiosk A" })).transactions[0];
    await call("update_transaction", { id: kioskA.id, account: "Cash Stash" });
    const kioskAfter = payload(await call("get_transactions", { merchant: "Kiosk A" })).transactions[0];
    ok("update_transaction moves a row", kioskAfter.account === "Cash Stash", JSON.stringify(kioskAfter));
    // TW-10: a received currency without an amount is priced, never paired raw
    const tr10 = payload(await call("log_transfer", { amount: 10, from_account: "Fix Card", to_account: "Fix UAH", received_currency: "UAH", date: "2026-07-30" }));
    ok("received currency alone is priced", tr10.received?.currency === "UAH" && tr10.received.amount > 100, JSON.stringify(tr10));
    // TR-4: a snapshot logged in another currency is converted, not relabelled
    await call("create_account", { name: "Fix Wallet", type: "bank", currency: "EUR" });
    await call("log_balance", { account: "Fix Wallet", amount: 100, currency: "USD", date: "2026-07-14" });
    const wallet = payload(await call("get_accounts", {})).accounts.find((a: Rec) => a.name === "Fix Wallet");
    ok("foreign-currency snapshot converted", wallet?.currency === "EUR" && wallet.balance > 80 && wallet.balance < 95, JSON.stringify(wallet));
    // TR-9: exported cells cannot run as spreadsheet formulas
    await call("log_expense", { amount: 1, currency: "EUR", category: "other", merchant: '=HYPERLINK("https://evil.example")', date: "2026-07-31" });
    const csvInj = (await call("export_transactions", { from: "2026-07-31", to: "2026-07-31" })).json?.result?.content?.[0]?.text ?? "";
    ok("CSV export neutralises formulas", csvInj.includes(`"'=HYPERLINK(""https://evil.example"")"`), csvInj.split("\n")[1]);
    // ST-10: a budget alerts once, when an expense pushes it over the cap
    await call("set_budget", { amount: 10, category: "gifts" });
    const g1 = payload(await call("log_expense", { amount: 8, currency: "EUR", category: "gifts", merchant: "Flowers" }));
    const g2 = payload(await call("log_expense", { amount: 5, currency: "EUR", category: "gifts", merchant: "Card" }));
    const g3 = payload(await call("log_expense", { amount: 1, currency: "EUR", category: "gifts", merchant: "Ribbon" }));
    const giftAlert = (r: { budget_alerts?: Rec[] }) => (r.budget_alerts ?? []).some((b: Rec) => b.budget === "gifts");
    ok("budget alert fires once on crossing", !giftAlert(g1) && giftAlert(g2) && !giftAlert(g3), JSON.stringify({ g1: g1.budget_alerts, g2: g2.budget_alerts, g3: g3.budget_alerts }));
    const progress = payload(await call("get_budget_progress", {}));
    ok("budget progress reports days left", Number.isInteger(progress.days_left) && progress.days_left >= 0 && progress.days_left <= 30, JSON.stringify({ days_left: progress.days_left }));
    // Currencies outside ECB + NBU are priced by the fallback source (from
    // 2024-03-02); a code that is not ISO 4217 is refused
    const rub = payload(await call("log_expense", { amount: 1000, currency: "RUB", category: "other", merchant: "Fallback FX", date: "2026-09-30" }));
    ok("RUB priced by the fallback source", rub.currency === "RUB" && rub.amount_base > 5 && rub.amount_base < 20, JSON.stringify(rub));
    ok(
      "RUB before the fallback's first day refused",
      isErr(await call("log_expense", { amount: 1000, currency: "RUB", category: "other", merchant: "Fallback FX", date: "2023-05-01" }))
    );
    ok("non-ISO code refused", isErr(await call("log_expense", { amount: 1, currency: "BTC", category: "other", date: "2026-09-30" })));
    // Profile export: everything but the transactions, no secrets
    const profile = payload(await call("export_profile", {}));
    ok(
      "export_profile: settings, accounts with snapshots, budgets, rules, links",
      profile.format === "myfinance-profile/1" &&
        profile.settings?.email === EMAIL &&
        profile.accounts?.some((a: any) => Array.isArray(a.balance_snapshots) && a.balance_snapshots[0]?.length === 3) &&
        profile.budgets?.some((b: any) => b.category === "gifts") &&
        profile.merchant_rules?.length > 0 &&
        Array.isArray(profile.connections) &&
        profile.transactions?.count > 0 &&
        !/tokenEnc|session_id|e2e-eb-session/.test(JSON.stringify(profile)),
      JSON.stringify(profile).slice(0, 500)
    );
    // TR-2/TR-8: a base change is atomic and converts budget caps too
    const capOf = async () =>
      Number((await odb.budget.findFirstOrThrow({ where: { userId: testUser.id, categoryKey: "gifts" } })).amount);
    const capEur = await capOf();
    const rowsBefore = await odb.transaction.count({ where: { userId: testUser.id } });
    const synced = await odb.transaction.findFirstOrThrow({ where: { userId: testUser.id, source: "bank", currency: "EUR" } });
    const toUsd = payload(await call("update_settings", { base_currency: "USD" }));
    const capUsd = await capOf();
    const syncedUsd = await odb.transaction.findUniqueOrThrow({ where: { id: synced.id } });
    const rowsUsd = await odb.transaction.count({ where: { userId: testUser.id } });
    const toEur = payload(await call("update_settings", { base_currency: "EUR" }));
    const capBack = await capOf();
    const syncedBack = await odb.transaction.findUniqueOrThrow({ where: { id: synced.id } });
    ok(
      "base change converts budgets and round-trips",
      toUsd.base_currency === "USD" && capUsd > capEur && toEur.base_currency === "EUR" && Math.abs(capBack - capEur) <= 0.02,
      JSON.stringify({ capEur, capUsd, capBack })
    );
    ok(
      "base change reprices every row in place",
      rowsUsd === rowsBefore &&
        // the row may be a refund (negative): EUR -> USD grows its size, whatever its sign
        Math.abs(Number(syncedUsd.amountBase)) > Math.abs(Number(synced.amountBase)) &&
        Number(syncedUsd.fxRate) > 1 &&
        Math.abs(Number(syncedBack.amountBase) - Number(synced.amountBase)) <= 0.01 &&
        syncedBack.merchant === synced.merchant &&
        syncedBack.createdAt.getTime() === synced.createdAt.getTime(),
      JSON.stringify({ rowsBefore, rowsUsd, before: synced.amountBase, usd: syncedUsd.amountBase, back: syncedBack.amountBase })
    );
    // A switch is no user edit: syncs keep updating rows it repriced
    ok(
      "base change leaves updatedAt alone",
      syncedUsd.updatedAt.getTime() === synced.updatedAt.getTime() && syncedBack.updatedAt.getTime() === synced.updatedAt.getTime(),
      JSON.stringify({ before: synced.updatedAt, usd: syncedUsd.updatedAt, back: syncedBack.updatedAt })
    );
    void handLogged;

    // 13c. Activation and retention (0.16.0), on fresh accounts driven through
    // an in-process MCP server (no OAuth needed): first currency becomes the
    // base, learned categories, import summary, week/compare/currency views,
    // bank sync only where it works, email summaries.
    {
      const { buildMcpServer } = await import("../src/mcp");
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const { db: cdb } = await import("../src/db");
      const { bankSyncOffered } = await import("../src/bankAccess");
      const { runDigests } = await import("../src/digest");
      const fresh = async (data: Record<string, unknown> = {}) => {
        const email = `fresh-${randomBytes(4).toString("hex")}@test.local`;
        createdUserEmails.push(email);
        return cdb.user.create({ data: { email, ...data } });
      };
      const inProcess = async (uid: string, bankSync = false) => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const server = buildMcpServer(uid, { bankSync });
        await server.connect(serverSide);
        const client = new Client({ name: "e2e-in-process", version: "1.0.0" });
        await client.connect(clientSide);
        const tool = async (name: string, args: Record<string, unknown> = {}) => {
          const r = await client.callTool({ name, arguments: args });
          const textOut = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
          let json: any;
          try {
            json = JSON.parse(textOut);
          } catch {
            json = undefined;
          }
          return { isError: r.isError === true, text: textOut, json };
        };
        const names = async () => (await client.listTools()).tools.map((t) => t.name);
        return { tool, names, close: async () => { await client.close(); await server.close(); } };
      };

      // First entry's currency becomes the base of a new account
      const ua = await fresh();
      const a = await inProcess(ua.id);
      const first = await a.tool("log_expense", { amount: 12500, currency: "ARS", category: "groceries", merchant: "Coto" });
      const uaAfter = await cdb.user.findUniqueOrThrow({ where: { id: ua.id } });
      ok(
        "first entry in ARS makes ARS the base, and says so",
        !first.isError && uaAfter.baseCurrency === "ARS" && !!uaAfter.currencySetAt && first.json.amount_base === 12500 &&
          first.json.base_currency === "ARS" && /Base currency set to ARS/.test(first.json.setup ?? ""),
        first.text
      );
      ok("a UTC account is asked for its timezone on writes", /Timezone is UTC/.test(first.json.setup ?? ""), first.text);
      const second = await a.tool("log_expense", { amount: 10, currency: "USD", category: "transport", merchant: "Uber" });
      ok(
        "a second entry in another currency keeps the base",
        (await cdb.user.findUniqueOrThrow({ where: { id: ua.id } })).baseCurrency === "ARS" && !/Base currency set/.test(second.json.setup ?? ""),
        second.text
      );
      const chose = await fresh({ currencySetAt: new Date(), timezone: "Europe/Madrid" });
      const b = await inProcess(chose.id);
      const bLog = await b.tool("log_expense", { amount: 50, currency: "USD", category: "groceries" });
      ok(
        "a chosen base is never replaced by an entry's currency; no setup note once settled",
        (await cdb.user.findUniqueOrThrow({ where: { id: chose.id } })).baseCurrency === "EUR" && bLog.json.setup === undefined,
        bLog.text
      );

      // Learned categories reach manual entries and imports
      await a.tool("update_transaction", { id: second.json.id, category: "transport" });
      const relog = await a.tool("log_expense", { amount: 8, currency: "USD", category: "other", merchant: "uber" });
      ok("a known merchant keeps the user's category on log_expense", relog.json.category === "transport", relog.text);
      const refund = await a.tool("log_income", { amount: 5, currency: "USD", merchant: "Uber" });
      ok("an expense category learned for a merchant never lands on an income row", refund.json.category === "other", refund.text);
      const failing = await fresh();
      const f = await inProcess(failing.id);
      const failed = await f.tool("log_expense", { amount: 100, currency: "ARS", account: "No Such Account" });
      const failingAfter = await cdb.user.findUniqueOrThrow({ where: { id: failing.id } });
      ok(
        "a first entry that fails leaves the base currency unadopted",
        failed.isError && failingAfter.baseCurrency === "EUR" && failingAfter.currencySetAt === null,
        failed.text
      );
      await f.close();
      // A pre-0.16 account (chosen UAH, never marked): a failed first entry restores UAH, not EUR
      const legacy = await fresh({ baseCurrency: "UAH" });
      const l = await inProcess(legacy.id);
      await l.tool("log_expense", { amount: 100, currency: "ARS", account: "No Such Account" });
      ok("an undone adoption restores the base that was there", (await cdb.user.findUniqueOrThrow({ where: { id: legacy.id } })).baseCurrency === "UAH");
      await l.close();
      // Choosing the default currency explicitly settles it: no adoption afterwards
      const explicitEur = await fresh();
      const ee = await inProcess(explicitEur.id);
      await ee.tool("update_settings", { base_currency: "EUR" });
      await ee.tool("log_expense", { amount: 100, currency: "ARS" });
      ok("an explicit choice of the default currency is never replaced", (await cdb.user.findUniqueOrThrow({ where: { id: explicitEur.id } })).baseCurrency === "EUR");
      await ee.close();
      const today = new Date().toISOString().slice(0, 10);
      const imp = await a.tool("import_transactions", {
        transactions: [
          { date: today, amount: -3000, currency: "ARS", merchant: "UBER ", external_id: "e2e-13c-1" },
          { date: today, amount: -45000, currency: "ARS", category: "restaurants", merchant: "Don Julio", external_id: "e2e-13c-2" },
        ],
      });
      const uberRow = await cdb.transaction.findFirst({ where: { userId: ua.id, externalId: "e2e-13c-1" } });
      ok("an imported row of a known merchant takes the learned category", uberRow?.categoryKey === "transport", imp.text);
      ok(
        "an import says where the money went, and on the first import the email summary is its one next step",
        imp.json.where_it_went?.top_categories?.[0]?.category === "restaurants" &&
          /make the offer in offer/.test(imp.json.next ?? "") &&
          !/set_budget/.test(imp.json.next ?? "") &&
          /email_digest=weekly or monthly/.test(imp.json.offer ?? ""),
        imp.text
      );
      const imp2 = await a.tool("import_transactions", {
        transactions: [{ date: today, amount: -1200, currency: "ARS", category: "groceries", merchant: "Dia", external_id: "e2e-13c-3" }],
      });
      ok(
        "a later import never offers the email summary again, and offers a budget as its one next step",
        imp2.json.imported === 1 && /set_budget/.test(imp2.json.next ?? "") && !/email_digest|offer in offer/.test(imp2.json.next ?? "") && !imp2.json.offer,
        imp2.text
      );
      const adoptByImport = await fresh();
      const c = await inProcess(adoptByImport.id);
      const cImp = await c.tool("import_transactions", {
        transactions: [
          { date: today, amount: -250, currency: "THB", category: "restaurants", merchant: "Som Tam" },
          { date: today, amount: -90, currency: "THB", category: "transport", merchant: "BTS" },
        ],
      });
      ok(
        "a first statement in one currency makes it the base",
        (await cdb.user.findUniqueOrThrow({ where: { id: adoptByImport.id } })).baseCurrency === "THB" && /Base currency set to THB/.test(cImp.json.setup ?? ""),
        cImp.text
      );

      // Week view, comparison with the period before, totals in another currency
      const week = await a.tool("get_summary", { group_by: "week", type: "expense" });
      const monday = (() => {
        const d = new Date(`${today}T00:00:00.000Z`);
        return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
      })();
      ok("group_by=week groups by the Monday of each week", week.json.groups?.some((g: any) => g.key === monday), week.text);
      const cmp = await a.tool("get_summary", { compare: "previous" });
      ok(
        "compare=previous returns the period before and each group's change",
        cmp.json.previous && typeof cmp.json.previous.total_expense === "number" && "previous_total" in (cmp.json.groups?.[0] ?? {}),
        cmp.text
      );
      const inUsd = await a.tool("get_summary", { currency: "USD" });
      const inArs = await a.tool("get_summary", {});
      ok(
        "currency=USD reports in USD at each record's rate",
        inUsd.json.report_currency === "USD" && inUsd.json.total_expense > 0 && inUsd.json.total_expense < inArs.json.total_expense / 100,
        inUsd.text
      );

      // Direct bank sync only where it works
      ok("a new account is not offered direct bank sync", !(await bankSyncOffered(ua.id)));
      ok("the allowlisted account is", await bankSyncOffered(testUserId));
      const plainNames = await a.names();
      ok(
        "without bank sync the tool list has no bank tool, ZenMoney stays",
        !plainNames.includes("bank") && !plainNames.includes("connect_bank") && plainNames.includes("zenmoney"),
        JSON.stringify(plainNames)
      );
      const hiddenBank = await a.tool("connect_bank", { action: "status" });
      ok("the old bank tool is not callable without bank sync either", hiddenBank.isError && /not found/.test(hiddenBank.text), hiddenBank.text);
      const ub = await fresh();
      const bank = await inProcess(ub.id, true);
      ok("with bank sync the merged bank tool is listed", (await bank.names()).includes("bank"));
      const none = await bank.tool("bank", { action: "list_banks", country: "FI", search: "zzz-no-such-bank" });
      ok(
        "a bank search with no match points to the statement import, never to start",
        none.json?.total === 0 && /import_transactions/.test(none.json?.instead ?? "") && none.json?.next === undefined,
        none.text
      );
      const notFound = await bank.tool("connect_bank", { action: "start", country: "FI", bank_name: "No Such Bank" });
      ok("start for an unlisted bank offers the statement import", notFound.isError && /import_transactions/.test(notFound.text), notFound.text);
      const empty = await bank.tool("connect_bank", { action: "start", country: "FI", bank_name: "Empty Mock Bank" });
      const emptyPage = await fetch(empty.json.authorize_url);
      const emptyCookie = emptyPage.headers.getSetCookie().find((x) => x.startsWith("mf_bank="))?.split(";")[0] ?? "";
      const emptyConfirm = await fetch(`${BASE}/connect/enablebanking/confirm`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: emptyCookie },
        body: new URLSearchParams({ state: new URL(empty.json.authorize_url).searchParams.get("state") ?? "", decision: "connect" }),
      });
      const emptyHtml = await emptyConfirm.text();
      const emptyRow = await cdb.bankConnection.findFirst({ where: { userId: ub.id, provider: "enablebanking" } });
      ok(
        "a bank that shares no account is reported as such, not as connected",
        emptyHtml.includes("No accounts were shared") && !emptyHtml.includes("Bank connected") && emptyRow?.status === "error",
        emptyHtml.slice(0, 300)
      );
      ok("a consent that ended in error does not keep bank sync offered", !(await bankSyncOffered(ub.id)));
      let limited = "";
      for (let i = 0; i < 21 && !limited; i++) {
        const r = await bank.tool("connect_bank", { action: "list_banks", country: "FI" });
        if (r.isError) limited = r.text;
      }
      ok("bank searches are limited per hour, with the statement path offered", /Too many bank searches/.test(limited) && /import_transactions/.test(limited), limited);

      // Telemetry: bank calls record their action and country; one client_init a day per client
      await mcpCall(tokens.access_token, {
        jsonrpc: "2.0",
        id: 901,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "gate-a-e2e", version: "1.0.0" } },
      });
      await Bun.sleep(200);
      const inits = await cdb.event.count({
        where: { type: "client_init", userId: testUserId, meta: { path: ["client"], equals: "gate-a-e2e" } },
      });
      ok("client_init is recorded once a day per client", inits === 1, `found ${inits}`);
      const bankEvent = await cdb.event.findFirst({
        where: { type: "tool_call", userId: testUserId, meta: { path: ["tool"], equals: "connect_bank" } },
        orderBy: { createdAt: "asc" },
      });
      const bankMeta = (bankEvent?.meta ?? {}) as Record<string, unknown>;
      ok("connect_bank calls record action and country", bankMeta.a_action === "list_banks" && bankMeta.a_country === "FI", JSON.stringify(bankMeta));

      // Email summaries: opt-in, a confirmation, then one per period from 08:00 local
      const tz = "America/Argentina/Buenos_Aires";
      const ud = await fresh({ timezone: tz, baseCurrency: "ARS", currencySetAt: new Date() });
      const d = await inProcess(ud.id);
      ok("email_digest starts as not_chosen", (await d.tool("get_settings")).json.email_digest === "not_chosen");
      const localToday = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
      const [ly, lm] = localToday.split("-").map(Number) as [number, number];
      const prevMonthDay = new Date(Date.UTC(ly, lm - 2, 10)).toISOString().slice(0, 10);
      await d.tool("log_expense", { amount: 40000, category: "groceries", merchant: "Coto", date: prevMonthDay });
      await d.tool("log_expense", { amount: 52000, category: "groceries", merchant: "Coto" });
      await d.tool("log_expense", { amount: 18000, category: "entertainment", merchant: "Cine" });
      await d.tool("set_budget", { amount: 15000, category: "entertainment" });
      const mailsBefore = sentMail.length;
      const on = await d.tool("update_settings", { email_digest: "monthly" });
      const welcome = sentMail.slice(mailsBefore).find((m) => m.to === ud.email);
      ok(
        "turning the summary on sends a confirmation with the month so far and a one-click unsubscribe",
        on.json.email_digest === "monthly" && /sent to/.test(on.json.confirmation_email ?? "") && !!welcome &&
          /so far/.test(welcome.subject) && welcome.text.includes("Groceries") && welcome.text.includes("ARS") &&
          welcome.headers?.["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" &&
          (welcome.headers?.["List-Unsubscribe"] ?? "").includes(`${BASE}/digest/unsubscribe?u=${ud.id}`),
        JSON.stringify({ on: on.json, welcome })
      );
      // 1st of next month in Buenos Aires (UTC-3): 07:00 local is too early, 09:00 is due
      const nextFirst = (hourUtc: number) => new Date(Date.UTC(lm === 12 ? ly + 1 : ly, lm === 12 ? 0 : lm, 1, hourUtc));
      const early = await runDigests(nextFirst(10), ud.id);
      ok("no summary before 08:00 local on the 1st", early.sent === 0 && early.due === 0, JSON.stringify(early));
      const mailsBeforeMonthly = sentMail.length;
      const due = await runDigests(nextFirst(12), ud.id);
      const monthly = sentMail.slice(mailsBeforeMonthly).find((m) => m.to === ud.email);
      ok(
        "the monthly summary covers the month just ended, with budgets and the change vs the month before",
        due.sent === 1 && !!monthly && /^Your .* with MyFinance: .* spent$/.test(monthly.subject) &&
          monthly.text.includes("vs the period before") && monthly.text.includes("Entertainment: 18,000 ARS of 15,000 ARS, over by 3,000 ARS"),
        JSON.stringify({ due, monthly })
      );
      const again = await runDigests(nextFirst(13), ud.id);
      ok("a period is sent once", again.sent === 0 && again.due === 0, JSON.stringify(again));
      const mailsBeforeSwitch = sentMail.length;
      await d.tool("update_settings", { email_digest: "weekly" });
      await d.tool("update_settings", { email_digest: "monthly" });
      ok("changing the schedule sends no second confirmation", sentMail.slice(mailsBeforeSwitch).every((m) => m.to !== ud.email));
      const uw = await fresh({ currencySetAt: new Date() });
      const w = await inProcess(uw.id);
      await w.tool("update_settings", { email_digest: "weekly" });
      const quiet = await runDigests(new Date(Date.now() + 8 * 86_400_000), uw.id);
      ok("a week with no records sends nothing", quiet.sent === 0 && quiet.skipped === 1, JSON.stringify(quiet));
      const uw2 = await fresh({ currencySetAt: new Date() });
      const w2 = await inProcess(uw2.id);
      await w2.tool("update_settings", { email_digest: "weekly" });
      await w2.tool("log_expense", { amount: 30, category: "groceries", merchant: "Lidl" });
      const nowUtc = new Date();
      const nextMonday = new Date(
        Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + (((8 - nowUtc.getUTCDay()) % 7) || 7), 12)
      );
      const mailsBeforeWeekly = sentMail.length;
      const weekly = await runDigests(nextMonday, uw2.id);
      const weeklyMail = sentMail.slice(mailsBeforeWeekly).find((m) => m.to === uw2.email);
      ok(
        "the weekly summary reads 'Your week of ...' and covers the week just ended",
        weekly.sent === 1 && !!weeklyMail && /^Your week of [A-Z][a-z]{2} \d{1,2} with MyFinance: 30 EUR spent$/.test(weeklyMail.subject) &&
          weeklyMail.text.startsWith("Your summary for the week of"),
        JSON.stringify({ weekly, weeklyMail })
      );
      await w2.close();

      // Unsubscribe: GET only asks, POST (the button or the mail client's one-click) stops
      const unsubUrl = (welcome?.headers?.["List-Unsubscribe"] ?? "").replace(/^<|>$/g, "");
      const ask = await fetch(unsubUrl);
      ok(
        "the unsubscribe link asks first and changes nothing on GET",
        ask.status === 200 && (await ask.text()).includes("Stop the emails") &&
          (await cdb.user.findUniqueOrThrow({ where: { id: ud.id } })).digest === "monthly"
      );
      const forged = await fetch(unsubUrl.replace(/t=[^&]+/, "t=forged"), { method: "POST", body: "List-Unsubscribe=One-Click" });
      ok("a forged unsubscribe token -> 400", forged.status === 400);
      const oneClick = await fetch(unsubUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      });
      ok(
        "one-click POST unsubscribes",
        oneClick.status === 200 && (await cdb.user.findUniqueOrThrow({ where: { id: ud.id } })).digest === "off"
      );

      // 0.20.0: an empty account leads to its first record (8 of 18 sign-ups
      // never saved one; the client toured empty lists instead).
      const ue = await fresh();
      const em = await inProcess(ue.id);
      const eSettings = await em.tool("get_settings");
      ok(
        "get_settings of an empty account asks for the settings and then a first record, with its currency",
        /log_expense/.test(eSettings.json.next ?? "") &&
          /import_transactions/.test(eSettings.json.next ?? "") &&
          /in which currency/.test(eSettings.json.next ?? "") &&
          /which currency they think in and where they live/.test(eSettings.json.hint ?? ""),
        eSettings.text
      );
      const readNames = ["get_accounts", "get_summary", "get_transactions", "get_budget_progress", "get_recurring"];
      const eReads = await Promise.all([...readNames.map((n) => em.tool(n)), em.tool("get_summary", { trend_months: 6 })]);
      ok(
        "every read tool of an empty account carries the first-record next",
        eReads.every((r) => !r.isError && /Do not list features/.test(r.json?.next ?? "")),
        eReads.map((r, i) => `${readNames[i] ?? "trend"}: ${r.text.slice(0, 160)}`).join(" | ")
      );
      const eExport = await em.tool("export_data", { what: "profile" });
      const ePing = await em.tool("ping");
      ok(
        "an export and ping carry only their own content, never the first-record next",
        !eExport.isError && !eExport.json?.next && !ePing.isError && !ePing.json?.next,
        `${eExport.text.slice(0, 160)} | ${ePing.text.slice(0, 160)}`
      );
      ok(
        "get_budget_progress of an empty account steers to the first record, not to a budget",
        !/set_budget/.test(eReads[3]!.json.hint ?? "") && /log_expense/.test(eReads[3]!.json.next ?? ""),
        eReads[3]!.text
      );
      ok(
        "get_recurring of an empty account steers to the first record, not to set_recurring",
        !/set_recurring/.test(eReads[4]!.json.hint ?? "") && /log_expense/.test(eReads[4]!.json.next ?? ""),
        eReads[4]!.text
      );
      const eUpd = await em.tool("update_settings", { timezone: "America/Bogota" });
      ok("update_settings on an empty account points to the first record", /log_expense/.test(eUpd.json.next ?? ""), eUpd.text);
      const eFirst = await em.tool("log_expense", { amount: 12000, currency: "COP", category: "restaurants", merchant: "Juan Valdez" });
      ok("the first record's currency becomes the base", /Base currency set to COP/.test(eFirst.json.setup ?? ""), eFirst.text);
      const eAfter = await Promise.all(["get_settings", ...readNames, "update_settings"].map((n) => em.tool(n)));
      ok(
        "after the first record no tool says the account is empty, and settings ask nothing",
        eAfter.every((r) => !r.isError && !r.json?.next) && !eAfter[0]!.json.hint,
        eAfter.map((r) => r.text.slice(0, 120)).join(" | ")
      );
      await em.close();
      // A bank link that is bringing records is not an empty account.
      const uLinked = await fresh();
      await cdb.bankConnection.create({ data: { userId: uLinked.id, provider: "zenmoney", status: "active", tokenEnc: "e2e" } });
      const linkedSession = await inProcess(uLinked.id);
      ok("an account with an active bank link gets no first-record next", !(await linkedSession.tool("get_accounts")).json.next);
      await linkedSession.close();
      // A budget is data: the account is not empty.
      const uBudget = await fresh();
      const ob = await inProcess(uBudget.id);
      await ob.tool("set_budget", { amount: 300, category: "groceries" });
      ok("an account holding only a budget gets no first-record next", !(await ob.tool("get_settings")).json.next && !(await ob.tool("get_accounts")).json.next);
      await ob.close();
      // A bank approval in progress is about to bring records; an abandoned one (past its 30-minute link) is not.
      const uPending = await fresh();
      const pend = await cdb.bankConnection.create({
        data: { userId: uPending.id, provider: "enablebanking", status: "pending", meta: { state: "e2e", startedAt: Date.now() } },
      });
      const op = await inProcess(uPending.id);
      ok("a bank approval in progress gets no first-record next", !(await op.tool("get_accounts")).json.next);
      // The approval link was opened two hours ago: abandoned (bankNotice reads startedAt the same way).
      await cdb.bankConnection.update({ where: { id: pend.id }, data: { meta: { state: "e2e", startedAt: Date.now() - 2 * 3_600_000 } } });
      ok("an abandoned bank approval leaves the account empty", /log_expense/.test((await op.tool("get_accounts")).json.next ?? ""));
      await op.close();

      // 0.20.0: the email summary is offered once, by the write that reaches 10 records.
      const uo = await fresh({ timezone: "Europe/Madrid", currencySetAt: new Date() });
      const o = await inProcess(uo.id);
      const offeredOn: number[] = [];
      for (let i = 1; i <= 11; i++) {
        const r = await (i === 5 ? o.tool("log_income", { amount: 900, category: "salary" }) : o.tool("log_expense", { amount: 3 + i, category: "groceries", merchant: `Shop ${i}` }));
        if (r.json?.offer) offeredOn.push(i);
        if (i === 10) ok("the offer names both schedules and asks for a clear yes", /email_digest=weekly or monthly/.test(r.json?.offer ?? "") && /clear yes/.test(r.json?.offer ?? ""), r.text);
      }
      ok("the email summary is offered once, on the 10th record", offeredOn.length === 1 && offeredOn[0] === 10, JSON.stringify(offeredOn));
      ok("the offer is recorded on the account", !!(await cdb.user.findUniqueOrThrow({ where: { id: uo.id } })).digestOfferedAt);
      const bigPage = await o.tool("get_transactions", { limit: 200 });
      ok(
        "get_transactions serves a limit over 100 as one page, not a validation error, and notes nothing when all rows fit",
        !bigPage.isError && bigPage.json.count === 11 && !bigPage.json.note,
        bigPage.text.slice(0, 300)
      );
      // 105 rows: a limit of 200 serves 100 and says to page on.
      const filler = await o.tool("import_transactions", {
        transactions: Array.from({ length: 94 }, (_, i) => ({
          date: `2026-01-${String(1 + (i % 28)).padStart(2, "0")}`,
          amount: -(1 + i),
          category: "groceries",
          merchant: `Filler ${i}`,
          external_id: `e2e-020-filler-${i}`,
        })),
      });
      const cappedPage = await o.tool("get_transactions", { limit: 200 });
      ok(
        "a limit over 100 on more rows serves 100 and says to page on",
        filler.json?.imported === 94 && cappedPage.json.count === 100 && cappedPage.json.has_more === true && /At most 100 rows/.test(cappedPage.json.note ?? ""),
        `${filler.text.slice(0, 120)} | ${cappedPage.text.slice(0, 200)}`
      );
      // Records that came by sync never pass a write tool: get_summary carries the offer for them.
      await cdb.user.update({ where: { id: uo.id }, data: { digestOfferedAt: null } });
      const syncedSummary = await o.tool("get_summary");
      ok(
        "get_summary offers the email summary once to an account with records and no offer yet",
        /email_digest=weekly or monthly/.test(syncedSummary.json.offer ?? "") && !(await o.tool("get_summary")).json.offer,
        syncedSummary.text.slice(0, 300)
      );
      const longTrend = await o.tool("get_summary", { trend_months: 36 });
      ok(
        "get_summary trend_months over 24 gives the 24-month trend and says so, not a validation error",
        !longTrend.isError && longTrend.json.months?.length === 24 && /At most 24 months/.test(longTrend.json.note ?? ""),
        longTrend.text.slice(0, 300)
      );
      await o.close();
      const uChosen = await fresh({ digest: "off", currencySetAt: new Date() });
      const oc = await inProcess(uChosen.id);
      let chosenOffers = 0;
      for (let i = 1; i <= 10; i++) if ((await oc.tool("log_expense", { amount: i, category: "groceries" })).json?.offer) chosenOffers++;
      ok("a user who chose (even off) is never offered the email summary", chosenOffers === 0);
      await oc.close();
      const uIncome = await fresh({ currencySetAt: new Date() });
      const oi = await inProcess(uIncome.id);
      const incomeImp = await oi.tool("import_transactions", {
        transactions: [{ date: today, amount: 2500, category: "salary", merchant: "Employer" }],
      });
      ok("an import with no spending carries the offer as its own field", /email_digest/.test(incomeImp.json.offer ?? ""), incomeImp.text);
      await oi.close();
      const uDry = await fresh({ currencySetAt: new Date() });
      const od = await inProcess(uDry.id);
      const dryImp = await od.tool("import_transactions", {
        dry_run: true,
        transactions: [{ date: today, amount: -40, category: "groceries", merchant: "Lidl" }],
      });
      ok(
        "a dry run never spends the offer",
        !/email_digest/.test(dryImp.json.next ?? "") && !dryImp.json.offer && !(await cdb.user.findUniqueOrThrow({ where: { id: uDry.id } })).digestOfferedAt,
        dryImp.text
      );
      await od.close();

      // 0.21.0: spending stuck in other is sorted by merchant in one call (October 2026:
      // 90% of Alex's Revolut spending was other, the bank sends no category).
      const uCat = await fresh({ currencySetAt: new Date(), timezone: "Europe/Rome" });
      const oc2 = await inProcess(uCat.id);
      for (const [merchant, amount] of [["Bistrot Nona", 30], ["Bistrot Nona", 22], ["Wizz Air    0000000suuy4r", 81], ["Carrefour Oradea Selfchec", 45], ["Carrefour Oradea Selfchec", 12], ["", 60]] as const) {
        await oc2.tool("log_expense", { amount, ...(merchant ? { merchant } : {}) });
      }
      await oc2.tool("log_income", { amount: 12, merchant: "Bistrot Nona" }); // a refund: other on the income side
      const chosen = await oc2.tool("log_expense", { amount: 9, merchant: "Bistrot Nona", category: "groceries" }); // the user's own choice
      await oc2.tool("set_budget", { amount: 40, category: "restaurants" });
      const monthNow = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(new Date()).slice(0, 7);
      const before = await oc2.tool("get_summary", { period: monthNow });
      ok(
        "get_summary says sort_other when most of the spending sits in other, with the listing for the same period",
        /categorize ONCE/.test(before.json.sort_other ?? "") && new RegExp(`group_by=merchant period=${monthNow}`).test(before.json.sort_other ?? ""),
        before.text.slice(0, 500)
      );
      const wizzBefore = await cdb.transaction.findFirstOrThrow({ where: { userId: uCat.id, merchant: { startsWith: "Wizz" } } });
      const cat = await oc2.tool("categorize", {
        rules: [
          { merchant: "bistrot nona", category: "restaurants" },
          { merchant: "Wizz Air    0000000suuy4r", category: "travel" },
          { merchant: "Nobody Shop", category: "groceries" },
          { merchant: "(no merchant)", category: "groceries" },
        ],
        period: monthNow,
      });
      const nona = (cat.json?.merchants ?? []).find((m: { merchant: string }) => m.merchant === "bistrot nona");
      ok(
        "categorize sorts every other expense of a merchant in one call, any case, lists what is left of the period and what it could not use",
        !cat.isError &&
          cat.json.updated === 3 &&
          nona?.updated === 2 &&
          cat.json.not_found?.join() === "Nobody Shop" &&
          cat.json.skipped?.[0]?.merchant === "(no merchant)" &&
          cat.json.still_in_other_period === monthNow &&
          cat.json.still_in_other?.[0]?.merchant === "Carrefour Oradea Selfchec" &&
          cat.json.still_in_other?.[0]?.records === 2 &&
          cat.json.other_without_merchant === 1,
        cat.text
      );
      ok("moving spending into a budget over its cap says so", cat.json.budget_alerts?.[0]?.budget === "restaurants", cat.text);
      const wizzAfter = await cdb.transaction.findFirstOrThrow({ where: { id: wizzBefore.id } });
      ok(
        "a sorted row keeps its updatedAt, so the syncs still treat it as the bank's",
        wizzAfter.categoryKey === "travel" && wizzAfter.updatedAt.getTime() === wizzBefore.updatedAt.getTime(),
        `${wizzBefore.updatedAt.toISOString()} -> ${wizzAfter.updatedAt.toISOString()}`
      );
      const nonaRows = await cdb.transaction.findMany({ where: { userId: uCat.id, merchant: "Bistrot Nona" }, select: { id: true, type: true, categoryKey: true } });
      ok(
        "the user's own category and the income-side refund stay as they were",
        nonaRows.find((t) => t.id === chosen.json.id)?.categoryKey === "groceries" && nonaRows.find((t) => t.type === "income")?.categoryKey === "other",
        JSON.stringify(nonaRows)
      );
      const toOther = await oc2.tool("categorize", {
        rules: [
          { merchant: "Carrefour Oradea Selfchec", category: "other" },
          { merchant: "Carrefour Oradea Selfchec", category: "salary" },
          { merchant: "Wizz Air    0000000suuy4r", category: "travel" },
        ],
      });
      ok(
        "a rule that cannot apply is answered on its own, the batch still runs, and an already sorted merchant is no not_found",
        !toOther.isError &&
          toOther.json.skipped?.length === 2 &&
          /other is not a target/.test(toOther.json.skipped[0].reason) &&
          !toOther.json.not_found &&
          toOther.json.merchants?.[0]?.updated === 0,
        toOther.text
      );
      const chosenBefore = await cdb.transaction.findFirstOrThrow({ where: { id: chosen.json.id } });
      await Bun.sleep(5); // a later updatedAt must be visible
      const all = await oc2.tool("categorize", { rules: [{ merchant: "Bistrot Nona", category: "restaurants" }], scope: "all" });
      const chosenAfter = await cdb.transaction.findFirstOrThrow({ where: { id: chosen.json.id } });
      ok(
        "scope=all re-sorts a category the user chose as the user's edit (its updatedAt moves), the ones already there untouched",
        all.json.updated === 1 && chosenAfter.categoryKey === "restaurants" && chosenAfter.updatedAt > chosenBefore.updatedAt,
        all.text
      );
      const remembered = await oc2.tool("import_transactions", {
        transactions: [{ date: today, amount: -18, merchant: "BISTROT NONA", external_id: "e2e-021-1" }],
      });
      const rememberedRow = await cdb.transaction.findFirst({ where: { userId: uCat.id, externalId: "e2e-021-1" } });
      ok("an import of a sorted merchant takes its category", rememberedRow?.categoryKey === "restaurants", remembered.text.slice(0, 300));
      ok("sort_other goes away once little is left in other", !(await oc2.tool("get_summary")).json.sort_other);
      await oc2.close();
      // Five sortable records, but a small share of the spending: no hint.
      const uFew = await fresh({ currencySetAt: new Date() });
      const of = await inProcess(uFew.id);
      for (let i = 1; i <= 5; i++) await of.tool("log_expense", { amount: 1, merchant: `Kiosk ${i}` });
      await of.tool("log_expense", { amount: 100, category: "groceries", merchant: "Lidl" });
      ok("five records in other that are a small share of the spending raise no sort_other", !(await of.tool("get_summary")).json.sort_other);
      await of.close();

      // 0.20.0: a span of days is cached from ONE request per source (a first
      // ZenMoney sync of ten years asked 1,260 single days, and one failure stopped it).
      // These checks talk to the live sources; an outage skips them instead of blocking a deploy.
      const { prefetchRates } = await import("../src/fx");
      const at = (d: string) => new Date(`${d}T00:00:00.000Z`);
      const live = async (url: string) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`${url} -> ${res.status}`);
        return res.json();
      };
      const ecbSat = "https://api.frankfurter.dev/v1/2012-03-03?base=EUR";
      const nbuSat = "https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=EUR&date=20120603&json";
      const fbSat = "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@2025-01-04/v1/currencies/eur.min.json";
      const sources = await Promise.all([live(ecbSat), live(nbuSat), live(fbSat)]).catch((e: unknown) => e as Error);
      if (sources instanceof Error) {
        console.log(`  skip FX prefetch checks: a rate source is unreachable (${sources.message})`);
      } else {
        const [ecbSingle, nbuSingle, fbSingle] = sources as [{ rates: { USD: number } }, Array<{ rate: number }>, { eur: Record<string, number> }];
        const week = (first: string) => Array.from({ length: 7 }, (_, i) => new Date(Date.parse(`${first}T00:00:00.000Z`) + i * 86_400_000));
        const rateOn = async (days: Date[], quote: string) =>
          new Map((await cdb.fxRate.findMany({ where: { date: { in: days }, quote } })).map((r) => [r.date.toISOString().slice(0, 10), Number(r.rate)]));

        const ecbWeek = week("2012-03-01");
        await cdb.fxRate.deleteMany({ where: { date: { in: ecbWeek } } });
        await prefetchRates(ecbWeek.map((date) => ({ currency: "USD", date })), "EUR");
        const usdOn = await rateOn(ecbWeek, "USD");
        const perDay = await cdb.fxRate.groupBy({ by: ["date"], where: { date: { in: ecbWeek } }, _count: { _all: true } });
        ok(
          "one ECB series caches every day of a span, a weekend at the business day before it, as the single-day answer",
          usdOn.size === 7 &&
            perDay.length === 7 &&
            perDay.every((g) => g._count._all >= 30) &&
            usdOn.get("2012-03-03") === usdOn.get("2012-03-02") &&
            usdOn.get("2012-03-04") === usdOn.get("2012-03-02") &&
            usdOn.get("2012-03-05") !== usdOn.get("2012-03-02") &&
            Math.abs(ecbSingle.rates.USD - usdOn.get("2012-03-03")!) < 1e-9,
          JSON.stringify([...usdOn])
        );

        const uahWeek = week("2012-06-01");
        await cdb.fxRate.deleteMany({ where: { date: { in: uahWeek } } });
        await prefetchRates(uahWeek.map((date) => ({ currency: "UAH", date })), "EUR");
        const uahOn = await rateOn(uahWeek, "UAH");
        ok(
          "one NBU range caches UAH for every day of a span, as the single-day answer, and fetches no ECB set for UAH-only rows",
          uahOn.size === 7 && Math.abs(nbuSingle[0]!.rate - uahOn.get("2012-06-03")!) < 1e-9 && (await rateOn(uahWeek, "USD")).size === 0,
          JSON.stringify([...uahOn])
        );

        const kztWeek = week("2025-01-01");
        await cdb.fxRate.deleteMany({ where: { date: { in: kztWeek } } });
        await prefetchRates(kztWeek.map((date) => ({ currency: "KZT", date })), "EUR");
        const kztOn = await rateOn(kztWeek, "KZT");
        ok(
          "a currency ECB lacks comes from the fallback's day files, after the day's ECB set, as the per-day path stores it",
          kztOn.size === 7 && (await rateOn(kztWeek, "USD")).size === 7 && Math.abs(fbSingle.eur.kzt! - kztOn.get("2025-01-04")!) < 1e-9,
          JSON.stringify([...kztOn])
        );

        const fewDays = [at("2012-04-02"), at("2012-04-03")];
        const sparse = ["2011-05-02", "2013-05-02", "2015-05-04", "2017-05-02", "2019-05-02"].map(at);
        const baseOnly = week("2012-05-01");
        await cdb.fxRate.deleteMany({ where: { date: { in: [...fewDays, ...sparse, ...baseOnly] } } });
        await prefetchRates(fewDays.map((date) => ({ currency: "USD", date })), "EUR");
        await prefetchRates(sparse.map((date) => ({ currency: "USD", date })), "EUR");
        await prefetchRates(baseOnly.map((date) => ({ currency: "EUR", date })), "EUR");
        ok(
          "a couple of days, days scattered over years and rows in the base currency are left to the per-day path",
          (await cdb.fxRate.count({ where: { date: { in: [...fewDays, ...sparse, ...baseOnly] } } })) === 0
        );
      }

      // 0.20.0: /admin counts users' own erasures, not test runs, and activation per client.
      const { computeAdminStats } = await import("../src/admin/stats");
      // uo (a test domain) and realGpt (a real-looking address) both come from ChatGPT; only realGpt counts.
      await cdb.event.create({ data: { type: "client_init", userId: uo.id, meta: { client: "openai-mcp", version: "e2e" } } });
      const deletedBefore = (await computeAdminStats()).totals.deletedAccounts;
      const realEmails = [`e2e-${randomBytes(4).toString("hex")}@mailbox.org`, `e2e-${randomBytes(4).toString("hex")}@mailbox.org`];
      const realIds: string[] = [];
      try {
        const realish = await fresh({ email: realEmails[0] });
        const realGpt = await fresh({ email: realEmails[1], currencySetAt: new Date() });
        realIds.push(realish.id, realGpt.id);
        const g = await inProcess(realGpt.id);
        await g.tool("log_expense", { amount: 5, category: "groceries" });
        await g.close();
        await cdb.event.create({ data: { type: "client_init", userId: realGpt.id, meta: { client: "openai-mcp", version: "e2e" } } });
        const testish = await fresh();
        const delStart = new Date();
        for (const victim of [realish, testish]) {
          const v = await inProcess(victim.id);
          await v.tool("delete_all_data", { confirm: "DELETE" });
          await v.close();
        }
        // logEvent is fire-and-forget: wait for both rows (up to 10 s), never a fixed sleep.
        let delEvents: Array<{ meta: unknown }> = [];
        for (let waited = 0; waited < 10_000; waited += 100) {
          delEvents = await cdb.event.findMany({ where: { type: "account_deleted", createdAt: { gte: delStart } }, select: { meta: true } });
          if (delEvents.length >= 2) break;
          await Bun.sleep(100);
        }
        ok(
          "an erasure records whose it was: a real address by=user, a test domain by=test, never the address",
          delEvents.length === 2 &&
            delEvents.some((e) => (e.meta as Record<string, unknown>)?.by === "user") &&
            delEvents.some((e) => (e.meta as Record<string, unknown>)?.by === "test") &&
            !JSON.stringify(delEvents).includes("mailbox.org"),
          JSON.stringify(delEvents)
        );
        const adminAfter = await computeAdminStats();
        ok("/admin counts users' own erasures and leaves test runs out", adminAfter.totals.deletedAccounts === deletedBefore + 1, `${deletedBefore} -> ${adminAfter.totals.deletedAccounts}`);
        const gpt = adminAfter.clients.find((c) => c.family === "ChatGPT / Codex");
        ok(
          "/admin activation per client: users, saved and came back, each a subset of the one before",
          !!gpt && gpt.users >= 1 && gpt.saved >= 1 && adminAfter.clients.every((c) => c.saved <= c.users && c.cameBack <= c.saved),
          JSON.stringify(adminAfter.clients)
        );
        ok(
          "/admin lists a test-domain account as test and leaves it out of the totals",
          adminAfter.users.find((u) => u.email === uo.email)?.kind === "test" &&
            adminAfter.users.find((u) => u.email === realGpt.email)?.kind === "user" &&
            adminAfter.totals.users === adminAfter.users.filter((u) => u.kind === "user").length,
          JSON.stringify(adminAfter.totals)
        );
      } finally {
        // Their addresses are not on the test domain the final cleanup sweeps: a failed run must leave
        // neither them nor their events behind (events carry the id without a relation).
        await cdb.user.deleteMany({ where: { email: { in: realEmails } } });
        if (realIds.length) await cdb.event.deleteMany({ where: { userId: { in: realIds } } });
      }

      // Boot marks pre-0.16 accounts that chose a currency or hold records
      const { markSettledCurrencies } = await import("../src/users");
      const chosenUah = await fresh({ baseCurrency: "UAH" });
      const untouched = await fresh();
      await markSettledCurrencies();
      ok(
        "boot marks a chosen non-default base as settled, and leaves an untouched new account alone",
        !!(await cdb.user.findUniqueOrThrow({ where: { id: chosenUah.id } })).currencySetAt &&
          (await cdb.user.findUniqueOrThrow({ where: { id: untouched.id } })).currencySetAt === null
      );

      // 13d. Recurring payments (0.18.0): found in imported rows, saved,
      // auto-logged on their date, in the email summary.
      const rec = await import("../src/recurring");
      ok(
        "monthly dates keep their day, clamped in short months",
        rec.nextCharge("2026-01-31", "monthly", 31) === "2026-02-28" &&
          rec.nextCharge("2026-02-28", "monthly", 31) === "2026-03-31" &&
          rec.nextCharge("2026-11-15", "quarterly", 15) === "2027-02-15" &&
          rec.nextCharge("2026-10-10", "weekly", 10) === "2026-10-17"
      );
      ok("merchant keys drop references and dates", rec.merchantKey("SPOTIFY P1234567 12/10") === "spotify p", rec.merchantKey("SPOTIFY P1234567 12/10"));
      const ur = await fresh({ currencySetAt: new Date(), timezone: "Europe/Madrid" });
      const r = await inProcess(ur.id);
      const madridToday = rec.localToday("Europe/Madrid");
      const ago = (n: number) => new Date(Date.parse(`${madridToday}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
      const series = (merchant: string, amounts: number[], offsets: number[], category: string) =>
        offsets.map((o, i) => ({ date: ago(o), amount: -amounts[i % amounts.length]!, merchant, category, currency: "EUR" }));
      const statement = [
        ...series("Netflix", [12.99], [100, 70, 40, 10], "subscriptions"),
        ...series("Landlord rent", [800], [102, 72, 42, 12], "housing"),
        ...series("Iberdrola", [60, 72, 55], [75, 45, 15], "utilities"),
        ...series("Lidl", [30], [28, 21, 14, 7], "groceries"),
        ...series("APPLE.COM/BILL", [2.99, 9.99], [68, 68, 38, 38, 8, 8], "subscriptions"),
        ...series("Old Magazine", [5], [200, 170, 140], "subscriptions"),
        ...series("Gym yearly", [300], [370, 5], "health"),
        { date: ago(20), amount: -10.99, merchant: "SPOTIFY P1234567", category: "other", currency: "EUR" },
        ...series("DEEZER", [10.99], [72, 42, 12], "subscriptions"),
        ...series("YouTube Premium", [11.99, 11.99, 11.99, 13.99, 13.99], [130, 100, 70, 40, 10], "subscriptions"),
        // Not recurring payments, whatever their rhythm or name:
        ...series("Bolt", [8.4, 8.9], [16, 9], "transport"),
        ...series("Cinesa", [9.5], [44, 14], "entertainment"),
        { date: ago(6), amount: -69.99, merchant: "PlayStation Store", category: "entertainment", currency: "EUR" },
        { date: ago(4), amount: -23.5, merchant: "De Wijnwinkel", category: "other", currency: "EUR" },
        { date: ago(3), amount: -4, merchant: "CIVIC parking", category: "other", currency: "EUR" },
        ...series("Amazon Marketplace", [19.99, 34.2, 19.99], [61, 45, 31], "other"),
      ];
      const recImport = await r.tool("import_transactions", { transactions: statement });
      ok(
        "an import names the recurring payments it found, with a monthly total",
        !recImport.isError && recImport.json.recurring_found?.count >= 6 && recImport.json.recurring_found.monthly_total > 800 && /recurring/.test(recImport.json.next),
        recImport.text.slice(0, 600)
      );
      const list = await r.tool("get_recurring");
      const byName = (n: string) => list.json.found.find((f: any) => f.name === n);
      const apple = list.json.found.filter((f: any) => f.name === "APPLE.COM/BILL");
      ok(
        "found: monthly subscription, rent, a varying bill, a yearly fee, each Apple price, a single Spotify charge",
        byName("Netflix")?.cadence === "monthly" && byName("Netflix")?.next_date === rec.nextCharge(ago(10), "monthly", Number(ago(10).slice(8))) &&
          byName("Landlord rent")?.amount === 800 &&
          byName("Iberdrola")?.amount_varies === true &&
          byName("Gym yearly")?.cadence === "yearly" &&
          apple.length === 2 &&
          byName("SPOTIFY P1234567")?.evidence === "seen_once" && byName("SPOTIFY P1234567")?.next_date === undefined &&
          byName("YouTube Premium")?.amount === 13.99 && byName("DEEZER")?.amount === 10.99,
        JSON.stringify(list.json.found.map((f: any) => [f.name, f.cadence, f.amount, f.evidence]))
      );
      ok(
        "not listed: everyday spending, a stopped subscription, two rides or two films, a game, shop names that merely contain a service's name, a shop's repeated price",
        ["Lidl", "Old Magazine", "Bolt", "Cinesa", "PlayStation Store", "De Wijnwinkel", "CIVIC parking", "Amazon Marketplace"].every((n) => !byName(n)),
        JSON.stringify(list.json.found.map((f: any) => f.name))
      );
      const withStopped = await r.tool("get_recurring", { include_stopped: true });
      ok(
        "include_stopped lists the stopped one as stopped",
        withStopped.json.found.find((f: any) => f.name === "Old Magazine")?.status === "stopped"
      );
      ok(
        "monthly total: rent + Netflix + Apple + bill + a twelfth of the gym; the once-seen Spotify waits for its cadence",
        Math.abs(list.json.monthly_total - (800 + 12.99 + 2.99 + 9.99 + 60 + 25 + 10.99 + 13.99)) < 0.02 && Math.abs(list.json.yearly_total - list.json.monthly_total * 12) < 0.02,
        String(list.json.monthly_total)
      );
      ok("upcoming lists what is due in 30 days", list.json.upcoming.some((u: any) => u.name === "Netflix" && !u.saved));
      const tools = await r.names();
      ok("get_recurring and set_recurring are offered", tools.includes("get_recurring") && tools.includes("set_recurring"));

      // Saving one takes it out of the suggestions
      const save = await r.tool("set_recurring", { name: "Netflix", amount: 12.99, currency: "EUR", cadence: "monthly", next_date: byName("Netflix").next_date });
      const afterSave = await r.tool("get_recurring");
      ok(
        "a saved payment moves from found to saved",
        save.json.saved === true && afterSave.json.saved.some((x: any) => x.name === "Netflix" && x.monthly_base === 12.99) && !afterSave.json.found.some((f: any) => f.name === "Netflix"),
        save.text
      );
      const past = await r.tool("set_recurring", { name: "Rent", amount: 800, cadence: "monthly", next_date: ago(12), category: "housing" });
      ok(
        "a past next_date rolls forward and says nothing was logged",
        past.json.next_date >= madridToday && /Nothing was logged/.test(past.json.note ?? ""),
        past.text
      );
      const incomplete = await r.tool("set_recurring", { name: "Mystery", amount: 5 });
      ok("a new one without cadence and next_date is refused", incomplete.isError && /cadence and next_date/.test(incomplete.text));

      // Auto-log writes the expense on its date, once
      await r.tool("set_recurring", { name: "Phone plan", amount: 20, cadence: "monthly", next_date: madridToday, category: "utilities", auto_log: true });
      // Two ticks at once (two instances, or a slow one): one writes.
      const [tickA, tickB] = await Promise.all([rec.runRecurring(new Date(), ur.id), rec.runRecurring(new Date(), ur.id)]);
      const first1 = { logged: tickA.logged + tickB.logged };
      const second1 = await rec.runRecurring(new Date(), ur.id);
      const phoneRows = await cdb.transaction.findMany({ where: { userId: ur.id, merchant: "Phone plan" } });
      const phoneSaved = await cdb.recurringPayment.findFirstOrThrow({ where: { userId: ur.id, name: "Phone plan" } });
      ok(
        "auto_log writes the expense on its date once and moves the date a month on",
        first1.logged === 1 && second1.logged === 0 && phoneRows.length === 1 && phoneRows[0]!.note === rec.AUTO_LOG_NOTE &&
          phoneRows[0]!.source === "manual" && phoneRows[0]!.externalId === null &&
          phoneSaved.nextDate.toISOString().slice(0, 10) === rec.nextCharge(madridToday, "monthly", Number(madridToday.slice(8))),
        JSON.stringify({ first1, second1, rows: phoneRows.length })
      );
      // The bank's row for it, under the bank's name, merges on import
      const phoneImport = await r.tool("import_transactions", {
        transactions: [{ date: madridToday, amount: -20, merchant: "VODAFONE ESPANA SAU", currency: "EUR" }],
      });
      const phoneAfter = await cdb.transaction.count({ where: { userId: ur.id, amount: 20 } });
      ok(
        "a statement row for an auto-logged payment merges with it, whatever the bank calls it",
        phoneImport.json?.manual_twins_merged === 1 && phoneImport.json?.imported === 0 && phoneAfter === 1,
        phoneImport.text.slice(0, 300)
      );
      // A charge already in the books only moves the date
      await r.tool("log_expense", { amount: 30, merchant: "Internet provider", category: "utilities" });
      await r.tool("set_recurring", { name: "Internet", amount: 30, cadence: "monthly", next_date: madridToday, category: "utilities", auto_log: true });
      const third1 = await rec.runRecurring(new Date(), ur.id);
      const internetRows = await cdb.transaction.count({ where: { userId: ur.id, amount: 30, merchant: { startsWith: "Internet" } } });
      ok("a charge already logged by hand is not logged twice", third1.matched === 1 && third1.logged === 0 && internetRows === 1, JSON.stringify(third1));
      // An update without next_date keeps a date still waiting to be logged
      await cdb.recurringPayment.updateMany({ where: { userId: ur.id, name: "Phone plan" }, data: { nextDate: new Date(Date.parse(`${ago(10)}T00:00:00Z`)) } });
      await r.tool("set_recurring", { name: "Phone plan", category: "utilities" });
      const caughtUp = await rec.runRecurring(new Date(), ur.id);
      ok("changing a payment keeps its pending date: the missed charge is still logged", caughtUp.logged === 1, JSON.stringify(caughtUp));
      // Switching auto_log on later starts from today, without the past
      await r.tool("set_recurring", { name: "Water", amount: 15, cadence: "monthly", next_date: ago(40), category: "utilities" });
      await cdb.recurringPayment.updateMany({ where: { userId: ur.id, name: "Water" }, data: { nextDate: new Date(Date.parse(`${ago(40)}T00:00:00Z`)) } });
      const waterOn = await r.tool("set_recurring", { name: "Water", auto_log: true });
      const waterRun = await rec.runRecurring(new Date(), ur.id);
      ok(
        "auto_log switched on later logs nothing from before",
        waterOn.json.next_date >= madridToday && (await cdb.transaction.count({ where: { userId: ur.id, merchant: "Water" } })) === (waterOn.json.next_date === madridToday ? 1 : 0),
        `${waterOn.text} ${JSON.stringify(waterRun)}`
      );
      // Saved under the user's own name, linked or not, a found payment is not suggested again
      await r.tool("set_recurring", { name: "Electricity", amount: 55, cadence: "monthly", next_date: byName("Iberdrola").next_date, category: "utilities" });
      await r.tool("set_recurring", { name: "Spotify", amount: 10.99, cadence: "monthly", next_date: madridToday });
      await r.tool("set_recurring", { name: "iCloud", merchant: "APPLE.COM/BILL", amount: 2.99, cadence: "monthly", next_date: madridToday });
      const linked = await r.tool("get_recurring");
      ok(
        "a payment saved under another name (a varying bill, a month's amount) is not suggested again",
        !linked.json.found.some((f: any) => f.name === "Iberdrola"),
        JSON.stringify(linked.json.found.map((f: any) => [f.name, f.amount]))
      );
      ok(
        "each saved payment hides one series: Deezer at Spotify's price stays, the other Apple price stays",
        linked.json.found.some((f: any) => f.name === "DEEZER") &&
          linked.json.found.filter((f: any) => f.name === "APPLE.COM/BILL").map((f: any) => f.amount).join() === "9.99" &&
          !linked.json.found.some((f: any) => f.name === "SPOTIFY P1234567"),
        JSON.stringify(linked.json.found.map((f: any) => [f.name, f.amount]))
      );
      // A stored date of a payment that is not auto-logged moves on when it is changed
      await cdb.recurringPayment.updateMany({ where: { userId: ur.id, name: "Electricity" }, data: { nextDate: new Date(Date.parse(`${ago(50)}T00:00:00Z`)) } });
      const elec = await r.tool("set_recurring", { name: "Electricity", amount: 56 });
      ok("changing a payment that is not auto-logged moves its old date to today or later", elec.json.next_date >= madridToday && elec.json.note === undefined, elec.text);
      // A cadence change takes the day from the stored date
      const cleaner = await r.tool("set_recurring", { name: "Cleaner", amount: 30, cadence: "weekly", next_date: ago(-2), category: "family" });
      const cleanerMonthly = await r.tool("set_recurring", { name: "Cleaner", cadence: "monthly" });
      ok(
        "weekly to monthly keeps the stored date and its day of the month",
        cleanerMonthly.json.next_date === cleaner.json.next_date &&
          (await cdb.recurringPayment.findFirstOrThrow({ where: { userId: ur.id, name: "Cleaner" } })).anchorDay === Number(cleaner.json.next_date.slice(8)),
        cleanerMonthly.text
      );
      // A sync connected after saving: the scheduler moves the date and writes nothing
      const later = await fresh({ currencySetAt: new Date(), timezone: "Europe/Madrid" });
      const lr = await inProcess(later.id);
      await lr.tool("set_recurring", { name: "Gym", amount: 40, cadence: "monthly", next_date: madridToday, category: "health", auto_log: true });
      await cdb.bankConnection.create({ data: { userId: later.id, provider: "zenmoney", status: "error" } });
      const laterRun = await rec.runRecurring(new Date(), later.id);
      ok(
        "a sync connected after saving stops the auto-log (the sync brings the charge)",
        laterRun.synced === 1 && laterRun.logged === 0 && (await cdb.transaction.count({ where: { userId: later.id } })) === 0,
        JSON.stringify(laterRun)
      );
      const gymEdit = await lr.tool("set_recurring", { name: "Gym", amount: 45 });
      const gymList = await lr.tool("get_recurring");
      ok(
        "a payment can still be changed once a sync is linked; its auto_log goes off and says so",
        !gymEdit.isError && gymEdit.json.auto_log === false && /now off/.test(gymEdit.json.auto_log_note ?? "") &&
          gymList.json.saved.find((x: any) => x.name === "Gym")?.auto_log === false,
        gymEdit.text
      );
      await lr.close();
      // A new account's first saved payment sets the base, like a first entry
      const newbie = await fresh();
      const nr = await inProcess(newbie.id);
      const firstSave = await nr.tool("set_recurring", { name: "Rent", amount: 15000, currency: "UAH", cadence: "monthly", next_date: madridToday });
      ok(
        "a new account's first saved payment in UAH makes UAH the base",
        (await cdb.user.findUniqueOrThrow({ where: { id: newbie.id } })).baseCurrency === "UAH" && /Base currency set to UAH/.test(firstSave.json.setup ?? ""),
        firstSave.text
      );
      await nr.close();
      const euroFirst = await fresh();
      const er = await inProcess(euroFirst.id);
      await er.tool("set_recurring", { name: "Netflix", amount: 12.99, currency: "EUR", cadence: "monthly", next_date: madridToday });
      await er.tool("set_recurring", { name: "Kyivstar", amount: 300, currency: "UAH", cadence: "monthly", next_date: madridToday });
      const euroAfter = await cdb.user.findUniqueOrThrow({ where: { id: euroFirst.id } });
      ok("a first payment in the default currency settles it: a later one in UAH does not switch the base", euroAfter.baseCurrency === "EUR" && !!euroAfter.currencySetAt);
      await er.close();
      // A one-month statement: subscriptions seen once are named after the import
      const oneMonth = await fresh({ currencySetAt: new Date(), timezone: "Europe/Madrid" });
      const om = await inProcess(oneMonth.id);
      const omImport = await om.tool("import_transactions", {
        transactions: [
          { date: ago(12), amount: -12.99, merchant: "NETFLIX.COM", currency: "EUR" },
          { date: ago(9), amount: -45.1, merchant: "Mercadona", category: "groceries", currency: "EUR" },
        ],
      });
      ok(
        "a one-month import names a subscription seen once",
        omImport.json?.recurring_found?.count === 0 && omImport.json.recurring_found.seen_once?.[0]?.name === "NETFLIX.COM" && /ask how often/.test(omImport.json.next),
        omImport.text.slice(0, 500)
      );
      await om.close();
      // Not with a bank or ZenMoney sync connected
      const synced = await fresh({ currencySetAt: new Date() });
      await cdb.bankConnection.create({ data: { userId: synced.id, provider: "zenmoney", status: "active" } });
      const sr = await inProcess(synced.id);
      const refused = await sr.tool("set_recurring", { name: "Rent", amount: 500, cadence: "monthly", next_date: madridToday, auto_log: true });
      ok("auto_log is refused while a sync is connected", refused.isError && /sync/.test(refused.text), refused.text);
      await sr.close();

      // The email summary looks ahead
      const { buildDigest } = await import("../src/digest");
      const mail = await buildDigest(
        { id: ur.id, email: ur.email, baseCurrency: "EUR", timezone: "Europe/Madrid" },
        "welcome",
        { start: new Date(Date.parse(`${madridToday.slice(0, 7)}-01T00:00:00Z`)), end: new Date(Date.parse(`${madridToday}T00:00:00Z`) + 86_400_000), label: "this month" },
        null,
        new Date()
      );
      ok(
        "the email summary lists what is coming up and the recurring total",
        !!mail && /Coming up in the next 30 days:/.test(mail.text) && /- Netflix: 12\.99 EUR on /.test(mail.text) && /Recurring payments, saved and found/.test(mail.text),
        mail?.text.slice(0, 900)
      );
      const profile = await r.tool("export_profile");
      ok(
        "export_profile carries the saved recurring payments, merchant links included",
        profile.json.recurring_payments?.length === (await cdb.recurringPayment.count({ where: { userId: ur.id } })) &&
          profile.json.recurring_payments.find((x: any) => x.name === "iCloud")?.merchant === "APPLE.COM/BILL",
        JSON.stringify(profile.json.recurring_payments?.map((x: any) => x.name))
      );
      const removed = await r.tool("set_recurring", { name: "netflix", remove: true });
      const notThere = await r.tool("set_recurring", { name: "Nothing like it", remove: true });
      ok(
        "remove deletes by name, case-insensitively, and an unknown name is refused with the list",
        removed.json.removed === true && removed.json.name === "Netflix" && notThere.isError && /Saved: /.test(notThere.text),
        removed.text
      );
      await r.close();

      // 13e. Merged tools (0.18.0): each action runs the original tool
      const um = await fresh({ currencySetAt: new Date(), timezone: "Europe/Madrid" });
      const m = await inProcess(um.id);
      const mCreate = await m.tool("manage_account", { action: "create", name: "Wise", type: "bank", currency: "EUR" });
      const mCreate2 = await m.tool("manage_account", { action: "create", name: "Wise old", type: "bank", currency: "EUR" });
      const mBad = await m.tool("manage_account", { action: "create", name: "No type" });
      ok(
        "manage_account create runs create_account; a missing field is named",
        mCreate.json?.ok === true && mCreate2.json?.ok === true && mBad.isError && /Invalid arguments: type/.test(mBad.text),
        `${mCreate.text} | ${mBad.text}`
      );
      const mUpd = await m.tool("manage_account", { action: "update", account: "Wise old", new_name: "Wise legacy" });
      const mBal = await m.tool("manage_account", { action: "set_balance", account: "Wise", amount: 1500 });
      await m.tool("log_expense", { amount: 20, account: "Wise legacy", merchant: "Shop", category: "groceries" });
      await m.tool("set_recurring", { name: "Card fee", amount: 3, cadence: "monthly", next_date: rec.localToday("Europe/Madrid"), category: "fees", account: "Wise legacy" });
      const mMergeDry = await m.tool("manage_account", { action: "merge", source: "Wise legacy", target: "Wise", dry_run: true });
      const mMerge = await m.tool("manage_account", { action: "merge", source: "Wise legacy", target: "Wise" });
      const mAccounts = await m.tool("get_accounts");
      const wiseId = (await cdb.account.findFirstOrThrow({ where: { userId: um.id, name: "Wise" } })).id;
      ok(
        "a merge moves saved recurring payments to the target account",
        (await cdb.recurringPayment.findFirstOrThrow({ where: { userId: um.id, name: "Card fee" } })).accountId === wiseId
      );
      ok(
        "manage_account update, set_balance and merge reach their tools",
        !mUpd.isError && !mBal.isError && !mMergeDry.isError && !mMerge.isError &&
          !mAccounts.text.includes("Wise legacy") && mAccounts.text.includes("Wise"),
        `${mUpd.text} | ${mBal.text} | ${mMerge.text}`
      );
      await m.tool("manage_account", { action: "create", name: "Cash box", type: "cash", currency: "EUR" });
      const mDel = await m.tool("manage_account", { action: "delete", account: "Cash box" });
      ok("manage_account delete reaches delete_account", !mDel.isError && !(await m.tool("get_accounts")).text.includes("Cash box"), mDel.text);
      const mProfile = await m.tool("export_data", { what: "profile" });
      const mCsv = await m.tool("export_data", { what: "transactions" });
      ok(
        "export_data profile and transactions",
        Array.isArray(mProfile.json?.accounts) && /Shop/.test(mCsv.text),
        `${mProfile.text.slice(0, 120)} | ${mCsv.text.slice(0, 120)}`
      );
      const mTrend = await m.tool("get_summary", { trend_months: 3 });
      ok("get_summary trend_months runs the monthly trend", !mTrend.isError && Array.isArray(mTrend.json?.months) && mTrend.json.months.length === 3, mTrend.text.slice(0, 300));
      const mZen = await m.tool("zenmoney", { action: "status" });
      ok("zenmoney status reaches connect_zenmoney", mZen.json?.connected === false && /paste_token/.test(mZen.json?.hint ?? ""), mZen.text.slice(0, 200));
      const mZenSync = await m.tool("zenmoney", { action: "sync" });
      ok("zenmoney sync reaches sync_zenmoney (not connected: says how to connect)", mZenSync.isError && /zenmoney action=paste_token/.test(mZenSync.text), mZenSync.text.slice(0, 200));
      const mSettings = await m.tool("get_settings");
      ok("get_settings names the account and the server version (ping's job)", mSettings.json?.email === um.email && typeof mSettings.json?.server_version === "string");
      const shopRow = (await cdb.transaction.findFirstOrThrow({ where: { userId: um.id, merchant: "Shop" } })).id;
      const mDelTx = await m.tool("delete_transactions", { ids: [shopRow] });
      ok("delete_transactions takes a single id", mDelTx.json?.deleted === 1, mDelTx.text);
      await m.close();

      for (const s of [a, b, c, bank, d, w]) await s.close();

      // 13f. Directory reviewers' account (src/review.ts): written through the
      // tools, recreated after an erase (at sign-in), rewritten when a week
      // old, never put on a real account, retired when no longer configured.
      {
        const { ensureReviewAccount, REVIEW_SAMPLE_MAX_AGE_MS } = await import("../src/review");
        const { config: cfg } = await import("../src/config");
        const { verifyLogin } = await import("../src/users");
        const saved = { email: cfg.reviewEmail, hash: cfg.reviewPasswordHash };
        const rvEmail = `review-${randomBytes(4).toString("hex")}@test.local`;
        const rvEmail2 = `review-${randomBytes(4).toString("hex")}@test.local`;
        createdUserEmails.push(rvEmail, rvEmail2);
        cfg.reviewEmail = rvEmail;
        cfg.reviewPasswordHash = await Bun.password.hash("review-e2e-pw");
        // One clock for the first write and the rewrite, so a run across
        // midnight compares the same sample.
        const rvNow = new Date();
        try {
          await ensureReviewAccount({ now: rvNow });
          const rv = await cdb.user.findUniqueOrThrow({ where: { email: rvEmail } });
          const records = await cdb.transaction.count({ where: { userId: rv.id } });
          const r = await inProcess(rv.id);
          const rAcc = await r.tool("get_accounts");
          const rSum = await r.tool("get_summary");
          const rRec = await r.tool("get_recurring");
          const rBud = await r.tool("get_budget_progress");
          await r.close();
          ok(
            "review account: sample written through the tools (USD, 3 accounts, budgets, marked and dated)",
            rv.reviewAccount && !!rv.reviewSeededAt && rv.baseCurrency === "USD" && records > 100 &&
              (rAcc.json?.accounts ?? []).length >= 3 && /groceries/.test(rBud.text),
            `${records} | ${rAcc.text.slice(0, 200)} | ${rBud.text.slice(0, 200)}`
          );
          const card = (rAcc.json?.accounts ?? []).find((a: any) => a.name === "Credit card");
          ok(
            "review account: summary, recurring bills and a card that gets paid off",
            !rSum.isError && Number(rSum.json?.total_expense) > 0 && /Netflix|Spotify/i.test(rRec.text) && card && Math.abs(Number(card.balance ?? 0)) < 3000,
            `${rSum.text.slice(0, 160)} | ${JSON.stringify(card)} | ${rRec.text.slice(0, 200)}`
          );
          ok("review account: password sign-in works", (await verifyLogin(rvEmail, "review-e2e-pw"))?.id === rv.id);

          await ensureReviewAccount({ now: rvNow });
          const again = await cdb.user.findUniqueOrThrow({ where: { email: rvEmail } });
          ok("review account: a fresh sample is left alone", again.reviewSeededAt?.getTime() === rv.reviewSeededAt?.getTime());

          await cdb.user.update({ where: { id: rv.id }, data: { reviewSeededAt: new Date(rvNow.getTime() - REVIEW_SAMPLE_MAX_AGE_MS - 60_000), baseCurrency: "EUR" } });
          await ensureReviewAccount({ now: rvNow });
          const rewritten = await cdb.user.findUniqueOrThrow({ where: { id: rv.id } });
          const recordsAfter = await cdb.transaction.count({ where: { userId: rv.id } });
          ok(
            "review account: a week-old sample is rewritten, settings back to USD, nothing doubled",
            // EUR -> USD shows the rewrite ran; the same clock gives the same sample.
            rewritten.reviewSeededAt?.getTime() === rvNow.getTime() && rewritten.baseCurrency === "USD" && recordsAfter === records,
            `${records} -> ${recordsAfter}, ${rewritten.baseCurrency}`
          );

          // A rotated password ends the sessions the old one opened.
          await cdb.oauthAccessToken.create({
            data: { token: randomBytes(16).toString("hex"), clientId: "e2e-review", scopes: [], userId: rv.id, expiresAt: new Date(Date.now() + 3_600_000) },
          });
          cfg.reviewPasswordHash = await Bun.password.hash("review-e2e-pw-2");
          await ensureReviewAccount({ now: rvNow });
          ok(
            "review account: a new password signs in, the old one and its sessions do not",
            (await cdb.oauthAccessToken.count({ where: { userId: rv.id } })) === 0 &&
              (await verifyLogin(rvEmail, "review-e2e-pw")) === null &&
              (await verifyLogin(rvEmail, "review-e2e-pw-2"))?.id === rv.id
          );
          cfg.reviewPasswordHash = await Bun.password.hash("review-e2e-pw");
          await ensureReviewAccount({ now: rvNow });

          await cdb.user.delete({ where: { id: rv.id } }); // what delete_all_data leaves behind
          ok("review account: a wrong password never recreates it", (await verifyLogin(rvEmail, "nope")) === null && !(await cdb.user.findUnique({ where: { email: rvEmail } })));
          const back = await verifyLogin(rvEmail, "review-e2e-pw");
          const backRecords = back ? await cdb.transaction.count({ where: { userId: back.id } }) : 0;
          ok("review account: erased by a reviewer, back with its sample at the next sign-in", !!back && backRecords > 100, `${backRecords}`);

          const real = await fresh();
          cfg.reviewEmail = real.email;
          await ensureReviewAccount();
          const untouched = await cdb.user.findUniqueOrThrow({ where: { id: real.id } });
          const goneOld = await cdb.user.findUnique({ where: { email: rvEmail } });
          ok(
            "review account: a real account's address is never taken over; the previous review account is retired",
            !untouched.passwordHash && !untouched.reviewAccount && !goneOld,
            `${!!untouched.passwordHash} ${untouched.reviewAccount} ${!!goneOld}`
          );

          cfg.reviewEmail = rvEmail2;
          await ensureReviewAccount();
          cfg.reviewEmail = "";
          await ensureReviewAccount();
          ok("review account: unset REVIEW_EMAIL retires it", !(await cdb.user.findUnique({ where: { email: rvEmail2 } })));
        } finally {
          cfg.reviewEmail = saved.email;
          cfg.reviewPasswordHash = saved.hash;
        }
      }
    }
    const challenge = await fetch(`${BASE}/.well-known/openai-apps-challenge`);
    const challengeBody = await challenge.text();
    ok(
      "openai-apps-challenge: the configured token, plain text",
      challenge.status === 200 && challengeBody === "e2e-challenge-token" && /text\/plain/.test(challenge.headers.get("content-type") ?? ""),
      `${challenge.status} ${challengeBody.slice(0, 40)}`
    );
  } else {
    const settings = await mcpCall(tokens.access_token, {
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: { name: "get_settings", arguments: {} },
    });
    const s = JSON.parse(settings.json?.result?.content?.[0]?.text ?? "{}");
    ok("get_settings (read-only prod smoke)", !!s.base_currency, JSON.stringify(s));
  }

  // 13. Refresh token rotation. A refresh never widens the grant (unknown
  // scopes grant nothing). The rotated token survives a short grace window,
  // so parallel refreshes by one client all succeed.
  const refreshGrant = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id };
  const widenRes = await tokenPost({ ...refreshGrant, scope: "admin finance:write" });
  const widened = (await widenRes.json()) as { scope?: string };
  ok(
    "refresh never widens the grant",
    widenRes.status === 200 && !String(widened.scope ?? "").includes("admin"),
    JSON.stringify({ status: widenRes.status, scope: widened.scope })
  );
  // offline_access widens nothing: a grant made without it may name it on
  // refresh, and naming only it keeps the grant's own scopes
  const offlineRes = await tokenPost({ ...refreshGrant, scope: "finance offline_access" });
  const offlineJson = (await offlineRes.json()) as { scope?: string };
  ok(
    "refresh naming offline_access on a grant made without it -> 200, and the token does not claim it",
    offlineRes.status === 200 && !String(offlineJson.scope ?? "").includes("offline_access"),
    JSON.stringify({ status: offlineRes.status, scope: offlineJson.scope })
  );
  const onlyOfflineRes = await tokenPost({ ...refreshGrant, scope: "offline_access" });
  const onlyOffline = (await onlyOfflineRes.json()) as { scope?: string };
  ok(
    "refresh naming only offline_access keeps the grant's scopes (this grant was made without any)",
    onlyOfflineRes.status === 200 && onlyOffline.scope === undefined,
    JSON.stringify({ status: onlyOfflineRes.status, scope: onlyOffline.scope })
  );
  // (After the grace window a reuse revokes the whole grant: section 2b.)
  const refreshRes = await tokenPost(refreshGrant);
  const refreshed: any = await refreshRes.json();
  ok("rotated refresh token works inside the grace window", refreshRes.status === 200 && !!refreshed.access_token);
  const pingNew = await mcpCall(refreshed.access_token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "ping", arguments: {} },
  });
  ok("new access token works", pingNew.status === 200);

  // Prod smoke signs in as a REAL account: revoke what it was issued instead
  // of leaving a live 60-day refresh token behind.
  if (externalBase) {
    await form(asMeta.revocation_endpoint, { token: refreshed.refresh_token, client_id: client.client_id });
    await form(asMeta.revocation_endpoint, { token: refreshed.access_token, client_id: client.client_id });
    const afterRevoke = await tokenPost({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token, client_id: client.client_id });
    ok("prod smoke revokes its own tokens", afterRevoke.status === 400);
  }

  // 13b. Operator overview (/admin): Google sign-in for ADMIN_EMAILS only,
  // never creates an account, counts only. Spawn mode: needs the Google stub.
  if (!externalBase) {
    const get = (path: string, cookie = "", ip = "") =>
      fetch(`${BASE}${path}`, {
        redirect: "manual",
        headers: { ...(cookie ? { cookie } : {}), ...(ip ? { "x-forwarded-for": ip } : {}) },
      });
    const setCookie = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? "";
    // The state cookie's name carries the head of its nonce (one per sign-in).
    const stateCookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith("mf_admin_st_")) ?? "";
    const pair = (raw: string) => raw.split(";")[0] ?? "";
    // One admin sign-in attempt: start, then Google's redirect back with `code`.
    const adminSignIn = async (code: string, opts: { withBrowser?: boolean; ip?: string } = {}) => {
      const start = await get("/admin/login", "", opts.ip);
      const state = new URL(start.headers.get("location") ?? "http://invalid/").searchParams.get("state") ?? "";
      const browser = pair(stateCookieOf(start));
      const url = `/auth/google/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`;
      const back = await get(url, opts.withBrowser === false ? "" : browser, opts.ip);
      return { start, state, browser, url, back, html: await back.text() };
    };

    const anon = await get("/admin");
    const anonHtml = await anon.text();
    ok("admin without a session -> 401 sign-in page", anon.status === 401 && anonHtml.includes(`href="/admin/login"`));
    ok(
      "admin pages are never cached, framed or scripted",
      anon.headers.get("cache-control") === "no-store" &&
        anon.headers.get("x-frame-options") === "DENY" &&
        (anon.headers.get("content-security-policy") ?? "").includes("default-src 'none'") &&
        !anonHtml.includes("<script")
    );

    const first = await adminSignIn(`e2e-email:${ADMIN_EMAIL}#first`, { withBrowser: false });
    ok(
      "admin login -> 302 to Google with an adm. state, browser cookie scoped to the callback",
      first.start.status === 302 &&
        (first.start.headers.get("location") ?? "").startsWith("https://accounts.google.com/o/oauth2/v2/auth") &&
        first.state.startsWith("adm.") &&
        /Path=\/auth\/google\/callback/i.test(stateCookieOf(first.start)) &&
        /HttpOnly/i.test(stateCookieOf(first.start))
    );
    ok(
      "admin callback from another browser -> 400, no session",
      first.back.status === 400 && first.html.includes("different browser") && !setCookie(first.back, "mf_admin")
    );
    const nonce = randomBytes(32).toString("base64url");
    const stale = await get(
      `/auth/google/callback?state=adm.${(Date.now() - 11 * 60 * 1000).toString(36)}.${nonce}&code=e2e-email:${ADMIN_EMAIL}%23stale`,
      `mf_admin_st_${nonce.slice(0, 12)}=${nonce}`
    );
    const staleHtml = await stale.text();
    ok(
      "an expired admin state gets the admin page's own answer, not the connector's",
      stale.status === 400 && staleHtml.includes("MyFinance Admin") && staleHtml.includes("expired") && !setCookie(stale, "mf_admin")
    );

    const stranger = `stranger-${randomBytes(4).toString("hex")}@test.local`;
    createdUserEmails.push(stranger);
    const refused = await adminSignIn(`e2e-email:${stranger}`);
    const { db: adb } = await import("../src/db");
    ok(
      "a Google account outside ADMIN_EMAILS -> 403, no session, no MyFinance account created",
      refused.back.status === 403 &&
        !setCookie(refused.back, "mf_admin") &&
        (await adb.user.count({ where: { email: stranger } })) === 0
    );
    const bad = await adminSignIn("not-a-google-code");
    ok("a code Google refuses -> 401, no session", bad.back.status === 401 && !setCookie(bad.back, "mf_admin"));

    // Google returns the address as the account has it: the allowlist ignores case.
    const admitted = await adminSignIn(`e2e-email:${ADMIN_EMAIL.toUpperCase()}`);
    const sessionRaw = setCookie(admitted.back, "mf_admin");
    ok(
      "allowed admin -> 303 to /admin with an HttpOnly, Lax session cookie scoped to /admin",
      admitted.back.status === 303 &&
        admitted.back.headers.get("location") === "/admin" &&
        /Path=\/admin/i.test(sessionRaw) &&
        /HttpOnly/i.test(sessionRaw) &&
        /SameSite=Lax/i.test(sessionRaw),
      `${admitted.back.status} ${sessionRaw}`
    );
    ok("admin sign-in creates no MyFinance account", (await adb.user.count({ where: { email: ADMIN_EMAIL } })) === 0);
    // Two sign-ins in flight in one browser (two tabs): each finds its own cookie.
    const tabA = await get("/admin/login");
    const tabB = await get("/admin/login");
    const cookiesAB = `${pair(stateCookieOf(tabA))}; ${pair(stateCookieOf(tabB))}`;
    const stateA = new URL(tabA.headers.get("location") ?? "http://invalid/").searchParams.get("state") ?? "";
    const backA = await get(`/auth/google/callback?state=${encodeURIComponent(stateA)}&code=e2e-email:${ADMIN_EMAIL}%23tabA`, cookiesAB);
    ok("an admin sign-in still completes after a second one started in another tab", backA.status === 303 && !!setCookie(backA, "mf_admin"));
    const replay = await get(admitted.url, admitted.browser);
    ok("a replayed admin callback gets no session (the Google code is spent)", replay.status === 401 && !setCookie(replay, "mf_admin"));
    const session = pair(sessionRaw);

    const dash = await get("/admin", session);
    const dashHtml = await dash.text();
    ok("admin dashboard renders for the session", dash.status === 200 && dashHtml.includes("MyFinance Admin") && dashHtml.includes("Funnel"));
    ok(
      "operator account listed and marked; external users listed",
      dashHtml.includes(EMAIL) &&
        dashHtml.includes(`<span class="chip">operator</span>`) &&
        createdUserEmails.some((addr) => addr !== stranger && dashHtml.includes(addr))
    );
    ok("admin dashboard shows counts, never merchants", !dashHtml.includes("Silpo") && !dashHtml.includes("<script"));

    // Five failed sign-ins from one address shut it out for 15 minutes; others are untouched.
    const noisy = "198.51.100.77";
    for (let i = 0; i < 5; i++) await adminSignIn(`not-a-google-code-${i}`, { ip: noisy });
    ok("five failed admin sign-ins from one address -> 429 there", (await get("/admin/login", "", noisy)).status === 429);
    ok("another address can still start an admin sign-in", (await get("/admin/login")).status === 302);

    const foreign = await fetch(`${BASE}/admin/logout`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: session, origin: "https://evil.example" },
    });
    ok("admin logout from a foreign origin -> 403", foreign.status === 403);
    ok("the session survives a refused logout", (await get("/admin", session)).status === 200);
    // A browser sends the page's own origin with the Sign out form (Referrer-Policy same-origin).
    ok("admin pages set Referrer-Policy same-origin", anon.headers.get("referrer-policy") === "same-origin");
    const logout = await fetch(`${BASE}/admin/logout`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: session, origin: new URL(BASE).origin },
    });
    ok("admin logout -> 303 /admin, cookie cleared", logout.status === 303 && /mf_admin=;/.test(setCookie(logout, "mf_admin")));
    ok("a signed-out session no longer opens /admin", (await get("/admin", session)).status === 401);
  }

  // 14. GDPR wipe (spawn mode only) - last, since it also revokes all tokens
  if (!externalBase) {
    const wipeRes = await mcpCall(refreshed.access_token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "delete_all_data", arguments: { confirm: "DELETE" } },
    });
    const wipe = JSON.parse(wipeRes.json?.result?.content?.[0]?.text ?? "{}");
    ok("delete_all_data wipes test user", wipe.deleted === true, JSON.stringify(wipeRes.json));
    const afterWipe = await mcpCall(refreshed.access_token, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "ping", arguments: {} } });
    ok("wiped user token rejected", afterWipe.status === 401);
    // Events have no relation to users, so nothing cascades: the wipe deletes
    // them itself, and its own tool_call is logged without the user id.
    const { db: wdb } = await import("../src/db");
    let leftover = -1;
    for (let i = 0; i < 10 && leftover !== 0; i++) {
      await Bun.sleep(100);
      leftover = await wdb.event.count({ where: { userId: testUserId } });
    }
    ok("delete_all_data leaves no events of the user", !!testUserId && leftover === 0, `found ${leftover}`);
  }

  console.log(`\ne2e PASSED: ${passed} checks green.`);
}

try {
  await main();
} finally {
  // Users created by the email sign-in checks (all @test.local).
  if (!externalBase && createdUserEmails.length) {
    try {
      const { db } = await import("../src/db");
      const users = await db.user.findMany({ where: { email: { in: createdUserEmails.filter((e) => e.endsWith("@test.local")) } } });
      const ids = users.map((u) => u.id);
      await db.oauthAccessToken.deleteMany({ where: { userId: { in: ids } } });
      await db.oauthRefreshToken.deleteMany({ where: { userId: { in: ids } } });
      await db.oauthCode.deleteMany({ where: { userId: { in: ids } } });
      await db.event.deleteMany({ where: { userId: { in: ids } } });
      await db.user.deleteMany({ where: { id: { in: ids } } });
      // The /admin checks' sign-in events carry no user id.
      await db.event.deleteMany({ where: { type: "admin_signin", createdAt: { gte: runStartedAt } } });
    } catch (e) {
      console.error("WARN: e2e user cleanup failed:", e instanceof Error ? e.message : String(e));
    }
  }
  // Never leave the run's OAuth clients behind (a confidential one holds a
  // secret that never expires), whether the run passed or failed. External
  // mode has no DB access.
  if (!externalBase && createdClients.length) {
    try {
      const { db } = await import("../src/db");
      const where = { clientId: { in: createdClients } };
      await db.oauthCode.deleteMany({ where });
      await db.oauthAccessToken.deleteMany({ where });
      await db.oauthRefreshToken.deleteMany({ where });
      await db.oauthClient.deleteMany({ where });
      await db.event.deleteMany({
        where: {
          type: { in: ["oauth_error", "oauth_refresh_replay"] },
          OR: createdClients.map((id) => ({ meta: { path: ["client_id"], equals: id } })),
        },
      });
      await db.$disconnect();
    } catch (e) {
      console.error("WARN: e2e OAuth client cleanup failed:", e instanceof Error ? e.message : String(e));
    }
  }
  (serverProc as Subprocess | null)?.kill();
  // The Zen stub's listener would otherwise keep the Bun event loop alive
  // forever after main() returns - the script must exit for the deploy gate.
  (zenStub as { stop: (closeActiveConnections?: boolean) => void } | null)?.stop(true);
  (ebStub as { stop: (closeActiveConnections?: boolean) => void } | null)?.stop(true);
  (mailStub as { stop: (closeActiveConnections?: boolean) => void } | null)?.stop(true);
  (googleStub as { stop: (closeActiveConnections?: boolean) => void } | null)?.stop(true);
  (cimdStub as { stop: (closeActiveConnections?: boolean) => void } | null)?.stop(true);
}
