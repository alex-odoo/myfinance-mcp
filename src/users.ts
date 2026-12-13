import { db } from "./db";
import { config } from "./config";
import { notifySignup } from "./notify";

export interface SessionUser {
  id: string;
  email: string;
}

/**
 * The operator's own addresses (the env account and ADMIN_EMAILS), plus-aliases
 * included (alex+probe@...: the operator's test sign-ups): left out of every
 * usage total.
 */
export function isOperatorEmail(email: string): boolean {
  const e = email.toLowerCase();
  const own = (a: string) => !!a && (a === config.userEmail || config.adminEmails.includes(a));
  return own(e) || own(e.replace(/\+[^@]*@/, "@"));
}

/**
 * Who an account belongs to, for usage counts: the operator, a test account
 * (a reserved test domain, RFC 2606/6761: the e2e suite and probes use them),
 * or a real user. account_deleted carries it, so /admin counts users' own
 * erasures and not the test runs (125 of the first 126 were ours).
 */
export function accountKind(email: string, reviewAccount = false): "operator" | "test" | "user" {
  if (isOperatorEmail(email)) return "operator";
  if (reviewAccount) return "test"; // the directory reviewers' sample account (src/review.ts)
  return /[@.](local|localhost|test|invalid|example)$|[@.]example\.(com|net|org)$/i.test(email) ? "test" : "user";
}

/**
 * The env-configured operator account (email + password), upserted at boot.
 * The directory reviewers' account (src/review.ts) is the only other one with
 * a password; everyone else signs up with Google or a one-time code by email.
 */
export async function bootstrapUser(): Promise<void> {
  await db.user.upsert({
    where: { email: config.userEmail },
    update: { passwordHash: config.passwordHash },
    create: {
      email: config.userEmail,
      passwordHash: config.passwordHash,
      baseCurrency: "EUR",
      timezone: "Europe/Kyiv",
      currencySetAt: new Date(), // configured on purpose: never adopted from a first entry
    },
  });
}

/**
 * currencySetAt (0.16.0) marks a base currency the user chose. Accounts from
 * before it read as "never chosen", so a chosen UAH could be replaced by the
 * first entry's currency and every write asked again. A base other than the
 * EUR default, or any stored record or budget, means it was chosen (or lived
 * with): mark those. Idempotent, runs at boot.
 */
export async function markSettledCurrencies(): Promise<number> {
  const { count } = await db.user.updateMany({
    where: {
      currencySetAt: null,
      OR: [{ baseCurrency: { not: "EUR" } }, { transactions: { some: {} } }, { budgets: { some: {} } }],
    },
    data: { currencySetAt: new Date() },
  });
  return count;
}

/** The verified email belongs to an account already linked to another Google identity. */
export class GoogleAccountConflictError extends Error {
  constructor() {
    super("email is linked to a different Google account");
  }
}

/**
 * Google sign-in provisioning. Identity anchor is Google's stable `sub`. An
 * account without a Google identity yet (created with a password, like the
 * bootstrapped operator) is linked on its first Google sign-in with the same
 * verified email. An account linked to a different sub is refused, never
 * re-linked: a reassigned Workspace mailbox or a re-registered domain hands
 * the same address to another person.
 */
/** `client` names the AI client of the sign-in, kept on a new account as its signup source. */
export async function findOrCreateGoogleUser(email: string, sub: string, client?: string): Promise<SessionUser> {
  const bySub = await db.user.findUnique({ where: { googleSub: sub } });
  if (bySub) return { id: bySub.id, email: bySub.email };

  const normalized = email.trim().toLowerCase();
  const byEmail = await db.user.findUnique({ where: { email: normalized } });
  if (byEmail) {
    // Conditional write: links only while no Google identity is set, so two
    // first sign-ins racing cannot both claim the account.
    const { count } = await db.user.updateMany({
      where: { id: byEmail.id, googleSub: null },
      data: { googleSub: sub },
    });
    if (count !== 1) {
      // A concurrent first sign-in by the same Google identity (double submit,
      // two tabs) may have linked it a moment ago: same person, no conflict.
      const linked = await db.user.findUnique({ where: { id: byEmail.id }, select: { googleSub: true } });
      if (linked?.googleSub !== sub) throw new GoogleAccountConflictError();
    }
    return { id: byEmail.id, email: byEmail.email };
  }

  const created = await db.user.create({
    data: { email: normalized, googleSub: sub, baseCurrency: "EUR", timezone: "UTC", signupClient: client?.slice(0, 120) },
  });
  notifySignup(created.email, "google", client);
  return { id: created.id, email: created.email };
}

/** How an account that may not use email codes signs in instead. */
export type OtherSignIn = "google" | "password";

/** The account signs in another way; an emailed code would bypass what guards it. */
export class NoEmailSignInError extends Error {
  constructor(readonly method: OtherSignIn) {
    super(`account signs in with ${method}`);
  }
}

/** How an account signs in when it is not by email code; null for an email-code account. */
export const otherSignIn = (u: { googleSub: string | null; passwordHash: string | null }): OtherSignIn | null =>
  u.googleSub ? "google" : u.passwordHash ? "password" : null;

/**
 * Email-code sign-in: the code proved control of the mailbox, which is the
 * whole identity of an email account (created here on first sign-in). An
 * account with a stronger guard is refused: a mailbox can change hands (a
 * reassigned Workspace address), and Google's stable sub or the operator's
 * password is what protects that account, so the mailbox alone must not
 * open it.
 */
export async function findOrCreateEmailUser(email: string, client?: string): Promise<SessionUser> {
  const normalized = email.trim().toLowerCase();
  const existing = await db.user.findUnique({ where: { email: normalized } });
  if (existing) {
    const other = otherSignIn(existing);
    if (other) throw new NoEmailSignInError(other);
    return { id: existing.id, email: existing.email };
  }
  try {
    const created = await db.user.create({
      data: { email: normalized, baseCurrency: "EUR", timezone: "UTC", signupClient: client?.slice(0, 120) },
    });
    notifySignup(created.email, "email", client);
    return { id: created.id, email: created.email };
  } catch (e) {
    // Two first sign-ins of the same address raced: the other one created it.
    const raced = await db.user.findUnique({ where: { email: normalized } });
    if (!raced) throw e;
    const other = otherSignIn(raced);
    if (other) throw new NoEmailSignInError(other);
    return { id: raced.id, email: raced.email };
  }
}

/** The way this address signs in instead of an email code, if any (for the email's wording). */
export async function emailSignInBlocked(email: string): Promise<OtherSignIn | null> {
  const user = await db.user.findUnique({
    where: { email: email.trim().toLowerCase() },
    select: { googleSub: true, passwordHash: true },
  });
  return user ? otherSignIn(user) : null;
}

export async function verifyLogin(email: string, password: string): Promise<SessionUser | null> {
  const address = email.trim().toLowerCase();
  let user = await db.user.findUnique({ where: { email: address } });
  // A reviewer who erased the review account (delete_all_data) gets it back
  // at the next sign-in, sample included, instead of "wrong password".
  // The password is checked first: the address is shared with reviewers, so
  // a wrong password must not start a seed.
  if (!user && config.reviewEmail && address === config.reviewEmail) {
    if (!(await Bun.password.verify(password, config.reviewPasswordHash).catch(() => false))) return null;
    const { ensureReviewAccount } = await import("./review"); // review imports the tools, which import this file
    await ensureReviewAccount().catch((err) => console.error("[review] sign-in check failed:", err instanceof Error ? err.message : err));
    user = await db.user.findUnique({ where: { email: address } });
  }
  if (!user?.passwordHash) return null;
  const ok = await Bun.password.verify(password, user.passwordHash).catch(() => false);
  return ok ? { id: user.id, email: user.email } : null;
}
