// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Same fixed policy as src/agentic_context/_retry.py. Not configurable.
export const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const RETRYABLE_CODES = new Set([408, 429, 500, 502, 503, 504]);

export class IngestionError extends Error {
  constructor(
    readonly statusCode: number,
    readonly body: string,
  ) {
    super(`Context Service returned ${statusCode}: ${body.slice(0, 500)}`);
    this.name = 'IngestionError';
  }
}

/** True when a pack read failed because the pack is gone (404 / 410). */
export function isPackRemovedError(error: unknown): boolean {
  return error instanceof IngestionError && (error.statusCode === 404 || error.statusCode === 410);
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof IngestionError) return RETRYABLE_CODES.has(error.statusCode);
  // fetch() rejects with TypeError on network failure; AbortSignal.timeout with TimeoutError.
  return error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
}

/** Exponential backoff with full jitter: uniform(0, min(base * 2^attempt, 30 s)). */
export function backoffMs(attempt: number): number {
  return Math.random() * Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}
