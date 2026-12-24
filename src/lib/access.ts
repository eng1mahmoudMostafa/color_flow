import "server-only";
import { createHmac, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import { stableHash } from "@/lib/session";
import { logEvent } from "@/lib/events";

export const ACCESS_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours — server clock only.

/** Signed, HTTP-only cookie that carries the 24-hour copy grant. */
export const ACCESS_COOKIE = "cf_access";

const SECRET =
  process.env.AUTH_SECRET ?? "colorflow-dev-secret-do-not-use-in-production";

export type AccessState = {
  unlocked: boolean;
  source: "user" | "guest" | null;
  grantedAt: string | null;
  expiresAt: string | null;
  remainingMs: number;
};

function sign(payload: string): string {
  return createHmac("sha256", SECRET).update(payload).digest("hex").slice(0, 32);
}

/** `<expiresAtMs>.<guestHash>.<hmac>` — every part is verified on read. */
function buildToken(expiresAtMs: number, sessionToken: string): string {
  const payload = `${expiresAtMs}.${stableHash(sessionToken)}`;
  return `${payload}.${sign(payload)}`;
}

function readToken(
  token: string,
  sessionToken: string
): { expiresAt: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [exp, guestHash, signature] = parts;
  const expected = sign(`${exp}.${guestHash}`);
  if (signature.length !== expected.length) return null;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  // The grant only counts for the guest session that earned it.
  if (guestHash !== stableHash(sessionToken)) return null;
  const expiresAt = Number(exp);
  if (!Number.isFinite(expiresAt)) return null;
  return { expiresAt };
}

function toState(
  expiresAtMs: number,
  source: "user" | "guest",
  now: number
): AccessState {
  return {
    unlocked: true,
    source,
    grantedAt: new Date(expiresAtMs - ACCESS_DURATION_MS).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    remainingMs: Math.max(0, expiresAtMs - now),
  };
}

const LOCKED: AccessState = {
  unlocked: false,
  source: null,
  grantedAt: null,
  expiresAt: null,
  remainingMs: 0,
};

/**
 * Server-side source of truth for copy access.
 *
 * The grant lives in an HMAC-signed, HTTP-only cookie instead of a database
 * row: the signature is computed with the server secret, so a visitor cannot
 * forge or extend it, and the expiry is always compared against the server
 * clock. This keeps the 24-hour unlock working even when the database is
 * unreachable.
 */
export async function getAccessState(params: {
  sessionToken: string | null;
  userId?: string | null;
}): Promise<AccessState> {
  if (!params.sessionToken) return LOCKED;

  const store = await cookies();
  const raw = store.get(ACCESS_COOKIE)?.value;
  if (!raw) return LOCKED;

  const parsed = readToken(raw, params.sessionToken);
  if (!parsed) return LOCKED;

  const now = Date.now();
  if (parsed.expiresAt <= now) return LOCKED;

  return toState(parsed.expiresAt, params.userId ? "user" : "guest", now);
}

/**
 * Grants 24-hour copy access: `expiresAt = server now + 24h`, signed into the
 * access cookie. Callable only from a Route Handler (it writes a cookie).
 */
export async function grantAccess(params: {
  sessionToken: string;
  userId?: string | null;
}): Promise<AccessState> {
  const now = Date.now();
  const expiresAt = now + ACCESS_DURATION_MS;

  const store = await cookies();
  store.set(ACCESS_COOKIE, buildToken(expiresAt, params.sessionToken), {
    httpOnly: true,
    sameSite: "lax",
    secure:
      process.env.COOKIE_SECURE === "true" ||
      (process.env.COOKIE_SECURE !== "false" && process.env.NODE_ENV === "production"),
    maxAge: Math.floor(ACCESS_DURATION_MS / 1000),
    path: "/",
  });

  await logEvent("access_granted", { source: params.userId ? "user" : "guest" });

  return toState(expiresAt, params.userId ? "user" : "guest", now);
}
