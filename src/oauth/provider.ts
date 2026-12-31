import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Router, urlencoded, type Request, type Response } from "express";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  CustomOAuthError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  OAuthError,
  TooManyRequestsError,
  UnsupportedResponseTypeError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthStore, secretKey, type IssuedTokens } from "./store";
import { isCimdClientId, keepCimdClient } from "./cimd";
import { MAX_CLIENT_BYTES, MAX_CLIENT_NAME, MAX_FIELD_LENGTH, MAX_LIST_ENTRIES, REGISTRATIONS_PER_DAY } from "./limits";
import { codePage, destinationLabel, loginPage, type LoginClient, type Notice } from "./login";
import { GOOGLE_CALLBACK_PATH, googleConsentUrl, googleIdentityFromCode } from "./google";
import { pruneMap, readCookie, sha256 } from "../httpUtil";
import {
  verifyLogin,
  findOrCreateGoogleUser,
  findOrCreateEmailUser,
  emailSignInBlocked,
  GoogleAccountConflictError,
  NoEmailSignInError,
  type SessionUser,
} from "../users";
import { config } from "../config";
import { mailConfigured, sendMail } from "../mail";

const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
// Sliding: each refresh starts a new 60 days, so a connector in use never
// signs out, one left alone for two months does.
const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000;
// Absolute: a grant cannot be refreshed past a year after its sign-in, so a
// stolen refresh token kept alive quietly dies too. Once a year the user
// signs in again from the AI client.
const GRANT_MAX_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
const AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

// Email sign-in: an 8-digit code, 5 tries, 10 minutes. Sends are capped per
// address (nobody's inbox becomes a target) and per IP (the Resend quota).
// Wrong codes are also budgeted per address across codes and sign-ins, so a
// resend buys no fresh guesses for attackers on many IPs: 10 an hour is
// 1 in 400,000 a day at 8 digits. The window is short on purpose: anyone who
// knows an address can spend its budget, and that locks the owner out of
// email sign-in for at most an hour.
const EMAIL_CODE_DIGITS = 8;
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const WRONG_CODES_PER_ADDRESS = 10;
const WRONG_CODES_WINDOW_MS = 60 * 60 * 1000;
const ADDRESS_LOCKED = "Too many wrong codes for this address. Try again in an hour, or continue with Google.";
const SENDS_PER_ADDRESS = 3;
const SENDS_PER_ADDRESS_WINDOW_MS = 15 * 60 * 1000;
const SENDS_PER_IP = 10;
const SENDS_PER_IP_WINDOW_MS = 60 * 60 * 1000;
/** A send for the same address this soon after the last one is a repeat of it. */
const SEND_REPEAT_MS = 5000;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const SUPPORTED_SCOPES = ["finance"];
/**
 * The OpenID way to ask for a refresh token. Every grant here gets one
 * anyway; the authorization server metadata lists it because ChatGPT and
 * Claude look for it there before they count on refreshing, and a grant that
 * asked for it gets it back in `scope`.
 */
export const OFFLINE_ACCESS = "offline_access";
const GRANTABLE_SCOPES = [...SUPPORTED_SCOPES, OFFLINE_ACCESS];
const resourceScope = (scope: string) => scope !== OFFLINE_ACCESS;

/**
 * This server's issuer identifier, spelled exactly as the metadata's
 * `issuer` (the SDK writes URL.href, with the trailing slash). Every
 * authorization response carries it as `iss` (RFC 9207), and clients compare
 * the two as plain strings.
 */
export const ISSUER = new URL(config.baseUrl).href;

// /authorize is unauthenticated and parks each request in memory until
// sign-in, so what one request may hold is capped.
const PENDING_MAX = 5000;
const MAX_STATE_LENGTH = 1024;
const MAX_SCOPE_LENGTH = 256;
// S256 challenge = base64url(sha256(verifier)) without padding: 43 chars.
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

// Browser binding. /authorize gives the browser one random id (shared by
// parallel sign-ins) and the pending request keeps its hash; the login POST
// and both Google legs must present it. Without it, a Google link minted for
// someone else's pending request signs in whoever clicks it, and the code
// goes to the link minter's redirect_uri.
const BROWSER_COOKIE = "mf_bid";
const BROWSER_COOKIE_MAX_AGE_MS = 30 * 60 * 1000;
const BROWSER_ID = /^[A-Za-z0-9_-]{43}$/;

const EXPIRED = "Sign-in request expired. Retry from your AI client.";
const DIFFERENT_BROWSER = "This sign-in was started in a different browser. Retry from your AI client.";
const ALREADY_FINISHED = "This sign-in has already finished. Return to your AI client; if it is not connected there, retry from it.";

interface PendingAuthRequest {
  clientId: string;
  client: LoginClient;
  params: AuthorizationParams;
  browserHash: Buffer;
  expiresAt: number;
  /** The last code emailed for this sign-in; a new send replaces it. */
  emailCode?: { email: string; hash: Buffer; sentAt: number; expiresAt: number; attempts: number };
}

/** The step that finished a sign-in. A repeat must come through the same one. */
type SignInMethod = "password" | "email" | "google";

/**
 * A sign-in that already got its answer. The form can arrive twice (a second
 * tap while the redirect is loading, a reload), and the repeat from the same
 * browser is told how the first one ended instead of "expired". A repeat
 * never sends a code.
 */
interface FinishedAuthRequest {
  browserHash: Buffer;
  /** The code's own expiry: before it, a code row that is gone was redeemed (or erased with its account). */
  expiresAt: number;
  userId: string;
  method: SignInMethod;
  /** The Google state that finished it (method "google"). */
  googleState?: string;
  /** The emailed code that finished it, by hash (method "email"). */
  emailCodeHash?: Buffer;
  /** The code that went to the client, by its stored key: the row goes when the client redeems it. */
  codeKey: string;
  issuedAt: number;
  verdict?: Promise<boolean>;
}

/** Which step a repeat came through, and what that step must check. */
type RepeatContext =
  /** The resubmitted password form must still sign in as the same account; returns the refusal, if any. */
  | { step: "password"; sameAccount: (userId: string) => Promise<string | undefined> }
  /** The resubmitted code form must carry the code that finished the sign-in. */
  | { step: "email"; codeHash: Buffer }
  /** Only the Google sign-in that finished the request is answered. */
  | { step: "google"; state: string };

const REDEMPTION_POLL_MS = 250;

/** "Claude @ claude.ai": the client's self-chosen name and where its code goes. */
function signupClientLabel(client?: LoginClient): string | undefined {
  if (!client) return undefined;
  const where = destinationLabel(client);
  return `${client.name ?? "unnamed client"}${where ? ` @ ${where}` : ""}`;
}

function newSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** An error for the log: its class and code, never its message (a query error can quote an address). */
function errorLabel(err: unknown): string {
  if (!(err instanceof Error)) return "error";
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? `${err.name} ${code}` : err.name;
}


/** Origin + path without trailing slash; undefined for anything that is not a plain URL. */
function canonicalResource(value: string | URL): string | undefined {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

// RFC 8707 audiences that mean this server: the canonical and legacy origins,
// bare (users paste the bare domain) or with /mcp.
const ALLOWED_RESOURCES = new Set(
  [config.baseUrl, ...config.legacyBaseUrls]
    .flatMap((base) => [base, `${base}/mcp`])
    .map((url) => canonicalResource(url))
    .filter((url): url is string => url !== undefined)
);

function isAllowedResource(value: string | URL): boolean {
  const canonical = canonicalResource(value);
  return canonical !== undefined && ALLOWED_RESOURCES.has(canonical);
}

/** Scopes this server knows; anything else is dropped, never stored. */
function knownScopes(scopes: string[] | undefined): string[] {
  return [...new Set(scopes ?? [])].filter((s) => GRANTABLE_SCOPES.includes(s));
}

/**
 * Size and audience limits on an authorization request. Shared by
 * authorize() and the /authorize pre-check in index.ts (via
 * authorizeRequestProblem), which reports a failure as a 400 page instead of
 * the SDK's redirect to the client.
 */
function checkAuthorizationParams(p: {
  codeChallenge: string;
  state?: string;
  scope?: string;
  resource?: string;
}): void {
  if (!S256_CHALLENGE.test(p.codeChallenge)) {
    throw new InvalidRequestError("code_challenge must be an S256 PKCE challenge");
  }
  if ((p.state?.length ?? 0) > MAX_STATE_LENGTH) {
    throw new InvalidRequestError(`state is longer than ${MAX_STATE_LENGTH} characters`);
  }
  if ((p.scope?.length ?? 0) > MAX_SCOPE_LENGTH) {
    throw new InvalidRequestError(`scope is longer than ${MAX_SCOPE_LENGTH} characters`);
  }
  if (p.resource !== undefined && !isAllowedResource(p.resource)) {
    throw new InvalidTargetError("resource is not this server");
  }
}

/** The SDK's second-phase /authorize checks on the raw query or form, plus ours. */
export function authorizeRequestProblem(q: Record<string, unknown>): OAuthError | undefined {
  const keys = ["response_type", "code_challenge", "code_challenge_method", "scope", "state", "resource"];
  const repeated = keys.find((key) => q[key] !== undefined && typeof q[key] !== "string");
  if (repeated) return new InvalidRequestError(`${repeated} must be a single value`);
  const str = (key: string) => q[key] as string | undefined;
  if (str("response_type") !== "code") return new UnsupportedResponseTypeError("response_type must be code");
  if (str("code_challenge_method") !== "S256") return new InvalidRequestError("code_challenge_method must be S256");
  try {
    checkAuthorizationParams({
      codeChallenge: str("code_challenge") ?? "",
      state: str("state"),
      scope: str("scope"),
      resource: str("resource"),
    });
  } catch (e) {
    if (e instanceof OAuthError) return e;
    throw e;
  }
  return undefined;
}

type RegisteredClient = Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">;

/** Hosts of the user's own device, for a registration. No client has ever sent an IPv6 one. */
const DEVICE_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/**
 * Where a registered client may have its codes sent: an https address, or
 * plain http to an app on the user's own device. Anyone can register, so no
 * other host over http, no file: address and no scheme of an app's own.
 */
function registrableRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash) return false; // RFC 6749 3.1.2
  return url.protocol === "https:" || (url.protocol === "http:" && DEVICE_HOSTS.has(url.hostname));
}

/**
 * What one anonymous registration may store: capped, without key material,
 * and with only the redirect addresses it may use. An address outside the
 * rule is left out and the answer lists the ones that were kept (RFC 7591
 * 3.2.1): Cursor sends its cursor:// address together with an https and a
 * localhost one, and signs in through those.
 */
function storableClientMetadata(client: RegisteredClient): RegisteredClient {
  const { jwks: _jwks, jwks_uri: _jwksUri, software_statement: _statement, contacts: _contacts, ...kept } = client;
  if ((kept.client_name?.length ?? 0) > MAX_CLIENT_NAME) {
    throw new InvalidClientMetadataError(`client_name is longer than ${MAX_CLIENT_NAME} characters`);
  }
  for (const [key, value] of Object.entries(kept)) {
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (values.length > MAX_LIST_ENTRIES) {
      throw new InvalidClientMetadataError(`${key} has more than ${MAX_LIST_ENTRIES} entries`);
    }
    if (values.some((v) => typeof v === "string" && v.length > MAX_FIELD_LENGTH)) {
      throw new InvalidClientMetadataError(`${key} is longer than ${MAX_FIELD_LENGTH} characters`);
    }
  }
  if (Buffer.byteLength(JSON.stringify(kept)) > MAX_CLIENT_BYTES) {
    throw new InvalidClientMetadataError(`the client metadata is larger than ${MAX_CLIENT_BYTES} bytes`);
  }
  const redirects = kept.redirect_uris.filter(registrableRedirect);
  if (!redirects.length) {
    throw new CustomOAuthError(
      "invalid_redirect_uri",
      "redirect_uris needs an https address, or http://localhost or http://127.0.0.1"
    );
  }
  return { ...kept, redirect_uris: redirects };
}

/**
 * OAuth 2.1 provider. Sign-in is Google or a one-time code sent by email (an
 * account is created on the first sign-in of either), or email + password
 * (only the env-bootstrapped operator account and the directory reviewers'
 * account have one). Pending auth requests and login rate limits are in-memory
 * (single instance, short TTL); everything durable lives in Supabase via
 * OAuthStore.
 */
export class FinanceOAuthProvider implements OAuthServerProvider {
  private readonly pending = new Map<string, PendingAuthRequest>();
  private readonly finished = new Map<string, FinishedAuthRequest>();
  private readonly loginAttempts = new Map<string, { count: number; resetAt: number }>();
  /** Email code sends ("a:<address>", "i:<ip>"), wrong codes ("w:<address>") and registrations ("registrations"). */
  private readonly codeSends = new Map<string, { count: number; resetAt: number }>();
  /** Google OIDC state -> our pending auth request (CSRF binding). Kept after use so a reload of the callback is recognised. */
  private readonly googleStates = new Map<string, { requestId: string; expiresAt: number; used?: boolean }>();
  /** One step at a time per pending sign-in request: a double tap waits for the first one's outcome. */
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly store: OAuthStore) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.store.getClient(clientId),
      registerClient: async (client) => {
        const kept = storableClientMetadata(client);
        // Last, so only a registration that will be stored counts. The share
        // of one address is the SDK's own limit (authOptions in index.ts).
        if (!this.takeSend("registrations", REGISTRATIONS_PER_DAY, DAY_MS)) {
          throw new TooManyRequestsError("Too many new clients registered today. Try again tomorrow.");
        }
        const full: OAuthClientInformationFull = {
          ...kept,
          client_id: newSecret(16),
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        await this.store.saveClient(full);
        return full;
      },
    };
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    checkAuthorizationParams({
      codeChallenge: params.codeChallenge,
      state: params.state,
      scope: params.scopes?.join(" "),
      resource: params.resource?.href,
    });
    // Rows from before the metadata caps can hold huge values, and rows from
    // before the redirect rule any address; none of them reaches memory or the
    // page. A 400 here, not a redirect to that URI. A published client's
    // addresses were judged with its document (cimd.ts).
    if (
      params.redirectUri.length > MAX_FIELD_LENGTH ||
      !(isCimdClientId(client.client_id) || registrableRedirect(params.redirectUri))
    ) {
      res
        .status(400)
        .type("html")
        .send(loginPage("", undefined, "This client's registration is invalid. Reconnect from your AI client."));
      return;
    }

    const existing = readCookie(res.req, BROWSER_COOKIE);
    const browserId = existing && BROWSER_ID.test(existing) ? existing : newSecret();
    res.cookie(BROWSER_COOKIE, browserId, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: BROWSER_COOKIE_MAX_AGE_MS,
      secure: config.baseUrl.startsWith("https"),
    });

    const requestId = newSecret(16);
    const loginClient: LoginClient = {
      name: client.client_name?.slice(0, MAX_CLIENT_NAME),
      redirectUri: params.redirectUri,
    };
    pruneMap(this.pending, PENDING_MAX);
    this.pending.set(requestId, {
      clientId: client.client_id,
      client: loginClient,
      // Unknown scopes are dropped rather than refused: clients send odd ones.
      params: { ...params, scopes: knownScopes(params.scopes) },
      browserHash: sha256(browserId),
      expiresAt: Date.now() + AUTH_REQUEST_TTL_MS,
    });
    res.status(200).type("html").send(loginPage(requestId, loginClient));
  }

  /** Express router with the login form POST target. Mount at app root. */
  loginRouter(): Router {
    const router = Router();
    router.post("/login", urlencoded({ extended: false }), async (req, res) => {
      const ip = req.ip ?? "unknown";
      if (this.isRateLimited(ip)) {
        res.status(429).type("html").send(loginPage("", undefined, "Too many attempts. Try again later."));
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const field = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : "");
      const requestId = field("request_id");
      const signIn = async () => {
        const user = await verifyLogin(field("email"), field("password"));
        if (!user) this.recordFailedLogin(ip);
        return user;
      };
      await this.signInStep(
        req,
        res,
        requestId,
        async (pendingReq) => {
          const user = await signIn();
          if (!user) {
            res.status(401).type("html").send(loginPage(requestId, pendingReq.client, "Wrong email or password."));
            return;
          }

          await this.finishLogin(requestId, pendingReq, user.id, res, { method: "password" });
        },
        {
          step: "password",
          sameAccount: async (userId) => {
            const user = await signIn();
            if (!user) return "Wrong email or password, and this sign-in has already finished. Retry from your AI client.";
            return user.id === userId ? undefined : "This sign-in already finished for another account. Retry from your AI client.";
          },
        }
      );
    });

    // Back to the first sign-in step (the code page's "use a different email").
    router.get("/login", (req, res) => {
      const requestId = String(req.query.request_id ?? "");
      const pendingReq = this.livePending(requestId);
      if (!pendingReq) {
        this.expiredOrFinished(req, requestId, res);
        return;
      }
      if (!this.sameBrowser(req, pendingReq)) {
        res.status(400).type("html").send(loginPage("", undefined, DIFFERENT_BROWSER));
        return;
      }
      res.status(200).type("html").send(loginPage(requestId, pendingReq.client));
    });

    router.post("/login/email", urlencoded({ extended: false }), async (req, res) => {
      if (!mailConfigured()) {
        res.status(404).send("Email sign-in is not configured");
        return;
      }
      const ip = req.ip ?? "unknown";
      if (this.isRateLimited(ip)) {
        res.status(429).type("html").send(loginPage("", undefined, "Too many attempts. Try again later."));
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      // In line with the other steps: of two quick sends, the code page shown
      // is the one whose code is stored. After the sign-in, a send has nothing
      // to repeat: its browser hears that the sign-in finished.
      await this.signInStep(req, res, requestId, async (pendingReq) => {
        const email = (typeof body.email === "string" ? body.email : "").trim().toLowerCase();
        if (email.length > 254 || !EMAIL_SHAPE.test(email)) {
          res.status(400).type("html").send(loginPage(requestId, pendingReq.client, "Enter a valid email address."));
          return;
        }
        if (this.spent(`w:${email}`, WRONG_CODES_PER_ADDRESS)) {
          res.status(429).type("html").send(loginPage(requestId, pendingReq.client, ADDRESS_LOCKED));
          return;
        }
        const last = pendingReq.emailCode;
        const liveCode = !!last && last.email === email && last.expiresAt >= Date.now();
        // A second tap or a resubmit right after a send: the code just sent is
        // the one to type, so its page comes back without another email (which
        // would void that code and use up the address's sends). A clock, not a
        // form token: later, a resend is what the button asks for.
        if (liveCode && Date.now() - last.sentAt < SEND_REPEAT_MS) {
          res.status(200).type("html").send(codePage(requestId, pendingReq.client, email));
          return;
        }
        // No new code. While the last one for this address still works, its
        // page stays, so there is somewhere to type it.
        const noNewCode = (status: number, withoutCode: string, withCode: string) => {
          res
            .status(status)
            .type("html")
            .send(liveCode ? codePage(requestId, pendingReq.client, email, withCode) : loginPage(requestId, pendingReq.client, withoutCode));
        };
        const capped = () =>
          noNewCode(
            429,
            "Too many codes requested. Wait a few minutes, or continue with Google.",
            "No new code: too many were requested. The last code we sent still works."
          );
        // The IP is charged first: a request its own cap refuses must not use
        // up the address's quota (that would lock the owner out for free).
        if (!this.takeSend(`i:${ip}`, SENDS_PER_IP, SENDS_PER_IP_WINDOW_MS)) {
          capped();
          return;
        }
        if (!this.takeSend(`a:${email}`, SENDS_PER_ADDRESS, SENDS_PER_ADDRESS_WINDOW_MS)) {
          this.refundSend(`i:${ip}`);
          capped();
          return;
        }
        // An account that signs in another way gets a pointer to it instead
        // of a code. The page reads the same either way, so it does not tell
        // anyone which addresses have accounts.
        const code = String(randomInt(0, 10 ** EMAIL_CODE_DIGITS)).padStart(EMAIL_CODE_DIGITS, "0");
        let sent: boolean;
        try {
          const other = await emailSignInBlocked(email);
          sent = other
            ? await sendMail(
                email,
                other === "google" ? "Sign in to MyFinance with Google" : "Sign in to MyFinance with your password",
                "Someone asked for a MyFinance MCP sign-in code for this address.\n\n" +
                  (other === "google"
                    ? "Your account signs in with Google: on the sign-in page, choose Continue with Google."
                    : "Your account signs in with its password: on the sign-in page, open Sign in with a password.") +
                  " No code was issued.\n\nIf this was not you, ignore this email.\n\nMyFinance MCP - https://myfinance-mcp.com\n"
              )
            : await sendMail(
                email,
                `${code} is your MyFinance sign-in code`,
                `Your MyFinance MCP sign-in code:\n\n    ${code}\n\n` +
                  `It expires in 10 minutes and connects MyFinance to ${destinationLabel(pendingReq.client) ?? "your AI client"}.\n\n` +
                  "If you did not ask for it, ignore this email: nobody can sign in without the code.\n\n" +
                  "MyFinance MCP - https://myfinance-mcp.com\n"
              );
        } catch (err) {
          this.refundSend(`i:${ip}`);
          this.refundSend(`a:${email}`);
          throw err;
        }
        if (!sent) {
          // Nothing reached the inbox: the attempt costs neither quota.
          this.refundSend(`i:${ip}`);
          this.refundSend(`a:${email}`);
          noNewCode(
            502,
            "Could not send the email. Try again in a minute, or continue with Google.",
            "Could not send a new code. The last code we sent still works."
          );
          return;
        }
        const now = Date.now();
        pendingReq.emailCode = { email, hash: sha256(code), sentAt: now, expiresAt: now + EMAIL_CODE_TTL_MS, attempts: 0 };
        res.status(200).type("html").send(codePage(requestId, pendingReq.client, email));
      });
    });

    router.post("/login/email/verify", urlencoded({ extended: false }), async (req, res) => {
      const ip = req.ip ?? "unknown";
      if (this.isRateLimited(ip)) {
        res.status(429).type("html").send(loginPage("", undefined, "Too many attempts. Try again later."));
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      const code = (typeof body.code === "string" ? body.code : "").trim();
      await this.signInStep(
        req,
        res,
        requestId,
        async (pendingReq) => {
          const sentCode = pendingReq.emailCode;
          if (!sentCode || sentCode.expiresAt < Date.now()) {
            pendingReq.emailCode = undefined;
            res.status(400).type("html").send(loginPage(requestId, pendingReq.client, "The code expired. Request a new one."));
            return;
          }
          // A spent address budget voids every outstanding code for it, the
          // right one included: checked before the compare.
          if (this.spent(`w:${sentCode.email}`, WRONG_CODES_PER_ADDRESS)) {
            pendingReq.emailCode = undefined;
            res.status(429).type("html").send(loginPage(requestId, pendingReq.client, ADDRESS_LOCKED));
            return;
          }
          if (!timingSafeEqual(sha256(code), sentCode.hash)) {
            this.recordFailedLogin(ip);
            this.takeSend(`w:${sentCode.email}`, WRONG_CODES_PER_ADDRESS, WRONG_CODES_WINDOW_MS);
            if (this.spent(`w:${sentCode.email}`, WRONG_CODES_PER_ADDRESS)) {
              pendingReq.emailCode = undefined;
              res.status(401).type("html").send(loginPage(requestId, pendingReq.client, ADDRESS_LOCKED));
              return;
            }
            if (++sentCode.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
              pendingReq.emailCode = undefined;
              res.status(401).type("html").send(loginPage(requestId, pendingReq.client, "Too many wrong codes. Request a new one."));
              return;
            }
            res
              .status(401)
              .type("html")
              .send(codePage(requestId, pendingReq.client, sentCode.email, "Wrong code. Check the latest email and try again."));
            return;
          }
          // The code stays valid until the sign-in is stored, so a failed write
          // can be retried with it, and the page asks for it again; a second
          // tap meanwhile waits in line, and finishLogin consumes the request
          // with its code.
          try {
            const user = await findOrCreateEmailUser(sentCode.email, signupClientLabel(pendingReq.client));
            await this.finishLogin(requestId, pendingReq, user.id, res, { method: "email", emailCodeHash: sentCode.hash });
          } catch (err) {
            if (err instanceof NoEmailSignInError) {
              pendingReq.emailCode = undefined;
              const how = err.method === "google" ? "Google. Use Continue with Google." : "its password. Use Sign in with a password.";
              res.status(409).type("html").send(loginPage(requestId, pendingReq.client, `This account signs in with ${how}`));
              return;
            }
            if (res.headersSent) throw err;
            console.error("[oauth] email sign-in could not finish:", errorLabel(err));
            res
              .status(503)
              .type("html")
              .send(codePage(requestId, pendingReq.client, sentCode.email, "Could not finish the sign-in. Enter the code again."));
          }
        },
        { step: "email", codeHash: sha256(code) }
      );
    });

    router.get("/auth/google", (req, res) => {
      if (!config.googleClientId || !config.googleClientSecret) {
        res.status(404).send("Google sign-in is not configured");
        return;
      }
      const requestId = String(req.query.request_id ?? "");
      const pendingReq = this.livePending(requestId);
      if (!pendingReq) {
        this.expiredOrFinished(req, requestId, res);
        return;
      }
      if (!this.sameBrowser(req, pendingReq)) {
        res.status(400).type("html").send(loginPage("", undefined, DIFFERENT_BROWSER));
        return;
      }
      pruneMap(this.googleStates, PENDING_MAX);
      const state = newSecret();
      this.googleStates.set(state, { requestId, expiresAt: Date.now() + AUTH_REQUEST_TTL_MS });
      res.redirect(302, googleConsentUrl(state));
    });

    router.get(GOOGLE_CALLBACK_PATH, async (req, res) => {
      if (!config.googleClientId || !config.googleClientSecret) {
        res.status(404).send("Google sign-in is not configured");
        return;
      }
      const state = String(req.query.state ?? "");
      const stateRec = state ? this.googleStates.get(state) : undefined;
      if (!stateRec || stateRec.expiresAt < Date.now()) {
        res.status(400).type("html").send(loginPage("", undefined, EXPIRED));
        return;
      }
      const requestId = stateRec.requestId;
      // Single use, spent by whoever presents it first, before the browser
      // check on purpose: a callback opened elsewhere carries a live Google
      // code and must not stay replayable. The real browser then restarts.
      // (Google's redirect back is a top-level GET, so the SameSite=Lax cookie
      // arrives only in the browser that started this sign-in.)
      const reload = stateRec.used === true;
      stateRec.used = true;
      await this.signInStep(
        req,
        res,
        requestId,
        async (pendingReq) => {
          if (reload) {
            // The state is single use, and its first hit did not finish the sign-in.
            res.status(400).type("html").send(loginPage(requestId, pendingReq.client, "This Google sign-in did not complete. Try again."));
            return;
          }
          const code = String(req.query.code ?? "");
          if (!code) {
            res.status(400).type("html").send(loginPage(requestId, pendingReq.client, "Google sign-in was cancelled."));
            return;
          }
          try {
            const user = await this.googleUserFromCode(code, signupClientLabel(pendingReq.client));
            await this.finishLogin(requestId, pendingReq, user.id, res, { method: "google", googleState: state });
          } catch (err) {
            console.error("google sign-in failed:", err instanceof Error ? err.message : String(err));
            this.recordFailedLogin(req.ip ?? "unknown");
            if (err instanceof GoogleAccountConflictError) {
              res.status(409).type("html").send(
                loginPage(requestId, pendingReq.client, "This email is already linked to a different Google account.")
              );
              return;
            }
            res.status(401).type("html").send(
              loginPage(requestId, pendingReq.client, "Google sign-in failed. Try again or use email and password.")
            );
          }
        },
        { step: "google", state }
      );
    });

    return router;
  }

  /** Exchange the Google authorization code and provision/find the user. */
  private async googleUserFromCode(code: string, client?: string): Promise<SessionUser> {
    const { email, sub } = await googleIdentityFromCode(code);
    return findOrCreateGoogleUser(email, sub, client);
  }

  /**
   * Consume the pending auth request: issue our code and send the user back to
   * the MCP client. The request is consumed only once the code is stored, so a
   * failed write can be retried (steps of one request run one at a time), and
   * then remembered as finished, so a repeat of the step is told how it ended.
   */
  private async finishLogin(
    requestId: string,
    pendingReq: PendingAuthRequest,
    userId: string,
    res: Response,
    how: { method: SignInMethod; googleState?: string; emailCodeHash?: Buffer }
  ): Promise<void> {
    const code = newSecret();
    const expiresAt = Date.now() + CODE_TTL_MS;
    await this.store.saveCode(code, {
      clientId: pendingReq.clientId,
      codeChallenge: pendingReq.params.codeChallenge,
      redirectUri: pendingReq.params.redirectUri,
      scopes: pendingReq.params.scopes ?? [],
      resource: pendingReq.params.resource?.href,
      userId,
      expiresAt,
    });

    const redirect = new URL(pendingReq.params.redirectUri);
    redirect.searchParams.set("code", code);
    if (pendingReq.params.state) redirect.searchParams.set("state", pendingReq.params.state);
    redirect.searchParams.set("iss", ISSUER);
    this.pending.delete(requestId);
    pruneMap(this.finished, PENDING_MAX);
    this.finished.set(requestId, {
      browserHash: pendingReq.browserHash,
      expiresAt,
      userId,
      ...how,
      codeKey: secretKey(code),
      issuedAt: Date.now(),
    });
    res.redirect(302, redirect.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const record = await this.store.getCode(authorizationCode);
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    return record.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    const record = await this.store.getCode(authorizationCode);
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    if (redirectUri && redirectUri !== record.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match authorization request");
    }
    const tokens = this.newTokens(
      client.client_id,
      record.userId,
      record.scopes,
      record.scopes,
      bindResource(record.resource, resource),
      { id: randomUUID(), issuedAt: Date.now() }
    );
    await this.store.redeemCode(authorizationCode, client.client_id, tokens);
    keepPublishedClient(client);
    return tokenResponse(tokens);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const record = await this.store.getRefreshToken(refreshToken);
    if (!record || record.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid refresh token");
    }
    // A grant from before grants existed starts its lifetime at this refresh.
    const grant = record.grantId
      ? { id: record.grantId, issuedAt: record.grantIssuedAt ?? Date.now() }
      : { id: randomUUID(), issuedAt: Date.now() };
    if (Date.now() >= grant.issuedAt + GRANT_MAX_LIFETIME_MS) {
      throw new InvalidGrantError("This sign-in is over a year old. Sign in again from your AI client.");
    }
    // RFC 6749 section 6: a refresh may narrow the grant, never widen it.
    // Scopes this server does not know grant nothing and are ignored, as at
    // /authorize (a client may repeat the odd scope it asked for there).
    // A grant stored without scopes predates scope checks and meant all of
    // this server (prod holds such grants); refusing "finance" on it would
    // drop those connectors on their next refresh.
    // offline_access is checked apart: it names no part of this server, and
    // every grant refreshes. A grant without it may still name it here (a
    // client asks for it once the metadata lists it) and is not refused for
    // that, but the token does not claim it either.
    const requested = knownScopes(scopes).filter(resourceScope);
    const grantedResource = record.scopes.filter(resourceScope);
    const granted = grantedResource.length ? grantedResource : SUPPORTED_SCOPES;
    if (requested.some((s) => !granted.includes(s))) {
      throw new InvalidScopeError("Requested scope exceeds the original grant");
    }
    // A narrower request applies to the access token; the refresh token keeps
    // the original grant (RFC 6749 section 6).
    const offline = record.scopes.includes(OFFLINE_ACCESS) ? [OFFLINE_ACCESS] : [];
    const tokens = this.newTokens(
      client.client_id,
      record.userId,
      requested.length ? [...requested, ...offline] : record.scopes,
      record.scopes,
      bindResource(record.resource, resource),
      grant
    );
    await this.store.rotateRefreshToken(refreshToken, client.client_id, tokens, config.refreshReuseGraceMs);
    keepPublishedClient(client);
    void this.store.pruneExpired().catch((e: unknown) => {
      console.error("[oauth] prune failed:", e instanceof Error ? e.message : String(e));
    });
    return tokenResponse(tokens);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = await this.store.getToken(token);
    if (!record) throw new InvalidTokenError("Invalid or expired access token");
    // RFC 8707 audience check: a token minted for another server is not
    // accepted here (confused deputy). Tokens issued without one still work.
    if (record.resource && !isAllowedResource(record.resource)) {
      throw new InvalidTokenError("Access token was issued for a different resource");
    }
    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt / 1000),
      resource: record.resource ? new URL(record.resource) : undefined,
      extra: { userId: record.userId },
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    const access = await this.store.getToken(request.token);
    if (access && access.clientId === client.client_id) await this.store.deleteToken(request.token);
    // RFC 7009 2.1: revoking a refresh token ends the grant, its access
    // tokens included.
    const refresh = await this.store.getRefreshToken(request.token);
    if (refresh && refresh.clientId === client.client_id) await this.store.revokeGrant(refresh.grantId, request.token);
  }

  private newTokens(
    clientId: string,
    userId: string,
    scopes: string[],
    refreshScopes: string[],
    resource: string | undefined,
    grant: { id: string; issuedAt: number }
  ): IssuedTokens {
    const now = Date.now();
    const grantEnd = grant.issuedAt + GRANT_MAX_LIFETIME_MS;
    return {
      accessToken: newSecret(),
      refreshToken: newSecret(),
      access: {
        clientId, scopes, userId, resource,
        expiresAt: Math.min(now + ACCESS_TOKEN_TTL_MS, grantEnd),
        grantId: grant.id,
      },
      refresh: {
        clientId, scopes: refreshScopes, userId, resource,
        expiresAt: Math.min(now + REFRESH_TOKEN_TTL_MS, grantEnd),
        grantId: grant.id,
        grantIssuedAt: grant.issuedAt,
      },
    };
  }

  private livePending(requestId: string): PendingAuthRequest | undefined {
    const pendingReq = requestId ? this.pending.get(requestId) : undefined;
    return pendingReq && pendingReq.expiresAt >= Date.now() ? pendingReq : undefined;
  }

  /** Constant-time check that this request comes from the browser that started the sign-in. */
  private sameBrowser(req: Request, started: { browserHash: Buffer }): boolean {
    const browserId = readCookie(req, BROWSER_COOKIE);
    return !!browserId && timingSafeEqual(sha256(browserId), started.browserHash);
  }

  /**
   * One step of a sign-in (a form POST or the Google callback), run one at a
   * time per pending request and only from the browser that started it. A
   * step whose request already finished is a repeat (a second tap, a reload)
   * and is told how the first one ended; a step with nothing to repeat (no
   * `repeat`) is told that the sign-in finished, or that it expired.
   */
  private async signInStep(
    req: Request,
    res: Response,
    requestId: string,
    handle: (pendingReq: PendingAuthRequest) => Promise<void>,
    repeat?: RepeatContext
  ): Promise<void> {
    const handled = await this.oneAtATime(requestId, async () => {
      const pendingReq = this.livePending(requestId);
      if (!pendingReq) return false;
      if (!this.sameBrowser(req, pendingReq)) {
        res.status(400).type("html").send(loginPage("", undefined, DIFFERENT_BROWSER));
      } else {
        await handle(pendingReq);
      }
      return true;
    });
    if (handled) return;
    // Outside the queue: a repeat may wait for the client.
    if (repeat) await this.answerRepeat(req, requestId, res, repeat);
    else this.expiredOrFinished(req, requestId, res);
  }

  /**
   * The page for a step that finds no pending request and has nothing to
   * repeat (another button on a page left open): a sign-in that finished says
   * so to its own browser, without a code or a wait; anything else expired.
   */
  private expiredOrFinished(req: Request, requestId: string, res: Response): void {
    const done = requestId ? this.finished.get(requestId) : undefined;
    if (done && done.expiresAt >= Date.now() && this.sameBrowser(req, done)) {
      res.status(200).type("html").send(loginPage("", undefined, undefined, { tone: "info", text: ALREADY_FINISHED }));
      return;
    }
    res.status(400).type("html").send(loginPage("", undefined, EXPIRED));
  }

  /**
   * Tells a repeat how the first submission ended. Only the browser that
   * signed in hears it, only through the step that finished the sign-in, and
   * only about its own account. The code is never sent again: a repeat can
   * reach a client still busy redeeming the first one. When the second tap
   * cancelled the redirect before the client saw it, the page says to retry
   * from there.
   */
  private async answerRepeat(req: Request, requestId: string, res: Response, repeat: RepeatContext): Promise<void> {
    const page = (status: number, error?: string, notice?: Notice) =>
      res.status(status).type("html").send(loginPage("", undefined, error, notice));
    const done = requestId ? this.finished.get(requestId) : undefined;
    if (!done || done.expiresAt < Date.now() || !this.sameBrowser(req, done)) {
      page(400, EXPIRED);
      return;
    }
    const finished = () => page(200, undefined, { tone: "info", text: ALREADY_FINISHED });
    // Another step of a finished sign-in (a code typed after Google finished
    // it, a second Google tab): it is told the sign-in finished, as GET /login
    // tells that browser, but not how, since this step did not finish it.
    if (repeat.step !== done.method || (repeat.step === "google" && repeat.state !== done.googleState)) {
      finished();
      return;
    }
    if (repeat.step === "password") {
      let refusal: string | undefined;
      try {
        refusal = await repeat.sameAccount(done.userId);
      } catch (err) {
        // The account could not be checked: no outcome, only that it finished.
        console.error("[oauth] sign-in repeat check failed:", errorLabel(err));
        finished();
        return;
      }
      if (refusal) {
        page(400, refusal);
        return;
      }
    }
    if (repeat.step === "email" && !(done.emailCodeHash && timingSafeEqual(repeat.codeHash, done.emailCodeHash))) {
      this.recordFailedLogin(req.ip ?? "unknown");
      page(400, "Wrong code, and this sign-in has already finished. Retry from your AI client.");
      return;
    }
    let redeemed = false;
    try {
      redeemed = await this.untilRedeemed(done);
    } catch (err) {
      // The sign-in itself went through; only this check failed.
      console.error("[oauth] sign-in repeat check failed:", errorLabel(err));
    }
    if (redeemed) {
      page(200, undefined, { tone: "ok", text: "Connected. You can close this tab and return to your AI client." });
    } else {
      page(200, undefined, {
        tone: "info",
        text: "This sign-in was already sent to your AI client, which has not picked it up yet. If the connection does not appear there, retry from it.",
      });
    }
  }

  /**
   * Whether the client redeemed the code (the database row is gone), waiting
   * for it until signInRepeatWaitMs after the code was issued: the redirect
   * is usually still loading when a second tap lands.
   */
  private untilRedeemed(done: FinishedAuthRequest): Promise<boolean> {
    // Concurrent repeats of one sign-in share one poll.
    done.verdict ??= (async () => {
      for (;;) {
        // Past the code's expiry a missing row proves nothing.
        if (!(await this.store.codeOutstanding(done.codeKey))) return Date.now() <= done.expiresAt;
        const left = done.issuedAt + config.signInRepeatWaitMs - Date.now();
        if (left <= 0) return false;
        await sleep(Math.min(left, REDEMPTION_POLL_MS));
      }
    })().finally(() => {
      done.verdict = undefined;
    });
    return done.verdict;
  }

  /**
   * Runs the steps of one sign-in request one after another, so a double tap
   * sees the first one's outcome. A step that never returns holds only the
   * later steps of its own request; their pages time out, and a retry from
   * the AI client opens a new request.
   */
  private async oneAtATime<T>(requestId: string, handle: () => Promise<T>): Promise<T> {
    const known = this.pending.has(requestId) || this.inFlight.has(requestId);
    if (!requestId || !known) return handle();
    const run = (this.inFlight.get(requestId) ?? Promise.resolve()).then(handle);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.inFlight.set(requestId, settled);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(requestId) === settled) this.inFlight.delete(requestId);
    }
  }

  private isRateLimited(ip: string): boolean {
    const entry = this.loginAttempts.get(ip);
    if (!entry || entry.resetAt < Date.now()) return false;
    return entry.count >= LOGIN_MAX_ATTEMPTS;
  }

  /** Is the window of `key` used up (without counting anything)? */
  private spent(key: string, max: number): boolean {
    const entry = this.codeSends.get(key);
    return !!entry && entry.resetAt >= Date.now() && entry.count >= max;
  }

  private refundSend(key: string): void {
    const entry = this.codeSends.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }

  /** Client ids with a sign-in in progress (no code row yet): never pruned. */
  pendingClientIds(): Set<string> {
    const now = Date.now();
    return new Set([...this.pending.values()].filter((p) => p.expiresAt >= now).map((p) => p.clientId));
  }

  /** Counts one code send against `key`; false once its window is used up. */
  private takeSend(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    if (this.codeSends.size >= PENDING_MAX) {
      for (const [k, v] of this.codeSends) if (v.resetAt < now) this.codeSends.delete(k);
    }
    const entry = this.codeSends.get(key);
    if (!entry || entry.resetAt < now) {
      this.codeSends.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= max) return false;
    entry.count += 1;
    return true;
  }

  private recordFailedLogin(ip: string): void {
    const entry = this.loginAttempts.get(ip);
    if (!entry || entry.resetAt < Date.now()) {
      this.loginAttempts.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
    } else {
      entry.count += 1;
    }
  }
}

/**
 * RFC 8707 at the token endpoint: no resource keeps the authorized one; a
 * named one must be this server and match the authorization. A grant
 * authorized without one (older clients) may be bound to this server now.
 */
function bindResource(stored: string | undefined, requested: URL | undefined): string | undefined {
  if (!requested) return stored;
  if (!isAllowedResource(requested)) throw new InvalidTargetError("resource is not this server");
  if (stored && canonicalResource(stored) !== canonicalResource(requested)) {
    throw new InvalidTargetError("resource does not match the authorization");
  }
  return stored ?? requested.href;
}

/**
 * A published client (CIMD) keeps a copy of its document, for when the live
 * one cannot be used. Written at the code exchange and again at every
 * refresh, so a copy missed once (a database blip) is repaired the next day.
 * Not awaited: the tokens do not wait on it.
 */
function keepPublishedClient(client: OAuthClientInformationFull): void {
  if (!isCimdClientId(client.client_id)) return;
  void keepCimdClient(client.client_id).catch((e: unknown) => {
    console.error("[oauth] keeping the client metadata copy failed:", e instanceof Error ? e.message : String(e));
  });
}

/**
 * Every grant gets a refresh token, a published client's too, whatever its
 * document lists in grant_types: the MCP spec's own example document lists
 * only authorization_code, and its users would be signed out every 24 hours.
 * DCR clients have always been treated the same way. A client that does not
 * refresh ignores the token; it is bound to that client and rotates.
 */
function tokenResponse(t: IssuedTokens): OAuthTokens {
  return {
    access_token: t.accessToken,
    token_type: "Bearer",
    expires_in: Math.max(0, Math.floor((t.access.expiresAt - Date.now()) / 1000)),
    refresh_token: t.refreshToken,
    scope: t.access.scopes.join(" ") || undefined,
  };
}

/** A redirect to the client with `iss` added (RFC 9207); one to this server stays as it is. */
export function withIssuer(location: string): string {
  try {
    const url = new URL(location, config.baseUrl);
    if (url.origin === new URL(config.baseUrl).origin || url.searchParams.has("iss")) return location;
    url.searchParams.set("iss", ISSUER);
    return url.href;
  } catch {
    return location;
  }
}
