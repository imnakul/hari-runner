import type { ErrorCode } from "../errors.js";

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503 | 504;

export const STATUS_BY_CODE: Record<ErrorCode, ErrorStatus> = {
  invalid_request: 400,
  not_installed: 503,
  login_required: 503,
  limit_reached: 429,
  billing_mismatch: 503,
  model_unavailable: 422,
  tool_blocked: 502,
  agent_stopped: 422,
  refused: 422,
  invalid_output: 502,
  timeout: 504,
  provider_error: 502,
  cancelled: 409,
  missed: 503,
};

/** Seconds until `resetAt`, for a `Retry-After` header. */
export function retryAfter(resetAt: Date): string {
  return String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000)));
}
