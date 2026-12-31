import { logEvent } from "../db";
import { REFUSALS_TRACED_PER_HOUR } from "./limits";

/** A refused OAuth request. Error codes and client ids only, never secrets or tokens. */
export interface Refusal {
  endpoint: string;
  status: number;
  error: string;
  desc: string | null;
  client_id: string | null;
}

let hour = 0;
let traced = 0;

/**
 * Leaves a trace of a refusal: the SDK answers them itself, and in Sept 2026
 * every claude.ai connector got invalid_client for days while nothing on our
 * side showed it. Sending one costs nothing and each trace is a row, so past
 * REFUSALS_TRACED_PER_HOUR the answer goes out without one.
 */
export function traceRefusal(refusal: Refusal): void {
  const now = Math.floor(Date.now() / 3_600_000);
  if (now !== hour) {
    hour = now;
    traced = 0;
  }
  traced += 1;
  if (traced > REFUSALS_TRACED_PER_HOUR) {
    if (traced === REFUSALS_TRACED_PER_HOUR + 1) {
      console.error(`[oauth] more than ${REFUSALS_TRACED_PER_HOUR} refusals this hour, the next ones leave no trace`);
    }
    return;
  }
  logEvent("oauth_error", undefined, { ...refusal });
  // Routine churn (rotated or expired refresh tokens): telemetry only.
  if (refusal.error === "invalid_grant") return;
  console.error(
    `[oauth] ${refusal.endpoint} ${refusal.status} ${refusal.error}: ${refusal.desc ?? ""} (client ${refusal.client_id ?? "-"})`
  );
}
