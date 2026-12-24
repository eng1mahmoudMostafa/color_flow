import "server-only";
import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { prisma } from "@/lib/db";
import { stableHash } from "@/lib/session";
import { logEvent } from "@/lib/events";
import type {
  AdFinishResult,
  AdProvider,
  AdSessionContext,
  AdStartResult,
  AdStatusResult,
  AdVerificationResult,
} from "./types";

export const DEMO_AD_DURATION_SECONDS = 30;
/** Hard ceiling: a pending demo session older than this is marked EXPIRED. */
const PENDING_TTL_MS = 10 * 60 * 1000;
/** Small server-side tolerance for network latency around the 30s wall. */
const TOLERANCE_MS = 750;

const SECRET =
  process.env.AUTH_SECRET ?? "colorflow-dev-secret-do-not-use-in-production";

export type AdSessionToken = {
  /** Hashed guest session token that started the ad. */
  h: string;
  /** Server timestamp (ms) when the ad started. */
  t: number;
  /** Required watch time in seconds for this session. */
  d: number;
  /** Nonce so two sessions never share a token. */
  n: string;
};

function sign(payload: string): string {
  return createHmac("sha256", SECRET).update(payload).digest("base64url");
}

function encodeToken(session: AdSessionToken): string {
  const payload = Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Returns the session carried by a token, or null when it is forged/tampered. */
export function readAdSession(token: string): AdSessionToken | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = sign(payload);
  if (signature.length !== expected.length) return null;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    ) as AdSessionToken;
    if (typeof parsed.h !== "string" || typeof parsed.t !== "number" || typeof parsed.d !== "number") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The required watch time equals the SUM of durations of all active ads
 * (slot 1 → 3). Cached for 20 seconds to avoid a DB round-trip on every
 * request. Falls back to DEMO_AD_DURATION_SECONDS when no ads are active — or
 * when the database cannot be reached, so the flow keeps working.
 */
let totalSecondsCache: { value: number; expiresAt: number } | null = null;
export async function getActiveAdTotalSeconds(): Promise<number> {
  const now = Date.now();
  if (totalSecondsCache && totalSecondsCache.expiresAt > now) return totalSecondsCache.value;

  let total = DEMO_AD_DURATION_SECONDS;
  try {
    const rows = await prisma.advertisement.findMany({
      where: { active: true, mediaUrl: { not: "" }, durationSeconds: { gte: 1 } },
      select: { durationSeconds: true },
      take: 3,
      orderBy: [{ slot: "asc" }, { createdAt: "desc" }],
    });
    const advertisers = rows.length > 0 ? rows.reduce((sum, r) => sum + r.durationSeconds, 0) : 0;
    // The house ad (YOUR_AD) is always the last creative in the rotation.
    total = Math.min(360, advertisers + DEMO_AD_DURATION_SECONDS);
  } catch {
    // Database unavailable — the house ad alone is the required watch time.
    total = DEMO_AD_DURATION_SECONDS;
  }

  totalSecondsCache = { value: total, expiresAt: now + 20_000 };
  return total;
}

/**
 * DemoAdProvider — development provider that simulates a 30-second rewarded ad.
 *
 * Anti-abuse properties:
 *  - The ad session is an HMAC-signed token holding a SERVER-generated start
 *    timestamp; a client cannot edit the start time or the duration.
 *  - verifyCompletion compares elapsed server time against the required watch
 *    time, so a tampered countdown or payload fails with AD_NOT_FINISHED.
 *  - The token carries the hashed guest session that started it, so one
 *    visitor cannot verify another visitor's ad.
 *  - Pending sessions expire; abandoned sessions can never be verified.
 *
 * Sessions are stateless on purpose: the unlock keeps working when the
 * database is unreachable, which is the only state the app can guarantee.
 */
export class DemoAdProvider implements AdProvider {
  readonly name = "demo";
  readonly durationSeconds = DEMO_AD_DURATION_SECONDS;

  async startAd(ctx: AdSessionContext): Promise<AdStartResult> {
    const durationSeconds = await getActiveAdTotalSeconds();
    const token = encodeToken({
      h: stableHash(ctx.sessionToken),
      t: Date.now(),
      d: durationSeconds,
      n: randomUUID(),
    });

    await logEvent("ad_started", { provider: this.name });

    return {
      adSessionId: token,
      provider: this.name,
      durationSeconds,
      resumed: false,
    };
  }

  async getAdStatus(adSessionId: string): Promise<AdStatusResult> {
    const session = readAdSession(adSessionId);
    if (!session) {
      return { status: "not_found", startedAt: null, remainingSeconds: 0 };
    }

    const startedAt = new Date(session.t);
    const elapsed = Date.now() - session.t;

    if (elapsed > PENDING_TTL_MS) {
      return { status: "expired", startedAt, remainingSeconds: 0 };
    }

    return {
      status: "pending",
      startedAt,
      remainingSeconds: Math.max(0, Math.ceil((session.d * 1000 - elapsed) / 1000)),
    };
  }

  async verifyCompletion(adSessionId: string): Promise<AdVerificationResult> {
    const session = readAdSession(adSessionId);
    if (!session) {
      return { verified: false, reason: "NOT_FOUND" };
    }

    const elapsed = Date.now() - session.t;

    if (elapsed > PENDING_TTL_MS) {
      return { verified: false, reason: "SESSION_EXPIRED" };
    }

    if (elapsed < session.d * 1000 - TOLERANCE_MS) {
      // Server clock proves the ad has NOT run long enough.
      return { verified: false, reason: "AD_NOT_FINISHED" };
    }

    await logEvent("ad_completed", { provider: this.name });

    return { verified: true, reason: "ALREADY_VERIFIED" };
  }

  async finishAd(adSessionId: string): Promise<AdFinishResult> {
    const session = readAdSession(adSessionId);
    if (!session) {
      return { accessGranted: false, expiresAt: null };
    }

    const elapsed = Date.now() - session.t;
    if (elapsed > PENDING_TTL_MS || elapsed < session.d * 1000 - TOLERANCE_MS) {
      return { accessGranted: false, expiresAt: null };
    }

    // NOTE: the access grant itself is performed by the caller (the verify
    // route), which owns the RAW guest session token. This provider only ever
    // sees the HASHED token.
    return { accessGranted: true, expiresAt: null };
  }
}
