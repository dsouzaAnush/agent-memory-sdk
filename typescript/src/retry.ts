// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { pyStrip } from './py-json.ts';

// Same fixed policy as src/agentic_context/_retry.py. Not configurable.
export const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const RETRYABLE_CODES = new Set([408, 429, 500, 502, 503, 504]);

export class IngestionError extends Error {
  /** The response's `Retry-After` in seconds, when it sent an integer one (Python `IngestionError.retry_after`). */
  readonly retryAfter: number | undefined;

  constructor(
    readonly statusCode: number,
    readonly body: string,
    opts: { retryAfter?: number } = {},
  ) {
    super(`Context Service returned ${statusCode}: ${body.slice(0, 500)}`);
    this.name = 'IngestionError';
    this.retryAfter = opts.retryAfter;
  }
}

/**
 * Port of Python `_parse_retry_after`: an integer `Retry-After` header as
 * non-negative seconds. The HTTP-date form is deliberately not parsed (rare;
 * such a value falls back to the normal backoff).
 */
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  const text = pyStrip(value ?? '');
  // Python int(): optional sign, digits, and underscores between digits.
  if (!/^[+-]?\d+(_\d+)*$/.test(text)) return undefined;
  return Math.max(Number(text.replaceAll('_', '')), 0);
}

/** An `IngestionError` for a non-2xx `Response`, carrying its `Retry-After`. */
export function statusError(res: Response, body: string): IngestionError {
  return new IngestionError(res.status, body, { retryAfter: parseRetryAfter(res.headers.get('retry-after')) });
}

/** True when a pack read failed because the pack is gone (404 / 410). */
export function isPackRemovedError(error: unknown): boolean {
  return error instanceof IngestionError && (error.statusCode === 404 || error.statusCode === 410);
}

/** The request was sent but no answer came within its timeout (`AbortSignal.timeout`). */
export function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof IngestionError) return RETRYABLE_CODES.has(error.statusCode);
  // fetch() rejects with TypeError on network failure; AbortSignal.timeout with TimeoutError.
  return error instanceof TypeError || isTimeout(error);
}

/** Exponential backoff with full jitter: uniform(0, min(base * 2^attempt, 30 s)). */
export function backoffMs(attempt: number): number {
  return Math.random() * Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}

/**
 * Port of Python `_retry.retry_delay`: the server's `Retry-After` when the
 * error carries one (clamped to the 30 s ceiling, so a mis-set value can't
 * stall a short-lived process), else {@link backoffMs}.
 */
export function retryDelayMs(attempt: number, error?: unknown): number {
  const retryAfter = error instanceof IngestionError ? error.retryAfter : undefined;
  if (retryAfter !== undefined) return Math.min(retryAfter * 1_000, BACKOFF_MAX_MS);
  return backoffMs(attempt);
}
