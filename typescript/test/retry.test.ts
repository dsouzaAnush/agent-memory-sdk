// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { IngestionError, MAX_RETRIES, backoffMs, isRetryable, parseRetryAfter, retryDelayMs } from '../src/retry.ts';

// Shared with tests/test_retry_conformance.py.
const POLICY: {
  max_retries: number;
  status_codes: { retryable: number[]; not_retryable: number[] };
  backoff_window_seconds: Array<{ attempt: number; window: number }>;
  retry_after: Array<{ header: string; retry_after: number | null; delay_seconds: number }>;
} = JSON.parse(readFileSync(new URL('./fixtures/retry_policy.json', import.meta.url), 'utf8'));

describe('conformance: retry_policy.json', () => {
  it('max retries', () => expect(MAX_RETRIES).toBe(POLICY.max_retries));
  it.each(POLICY.status_codes.retryable)('%i retries', (s) => expect(isRetryable(new IngestionError(s, 'x'))).toBe(true));
  it.each(POLICY.status_codes.not_retryable)('%i does not retry', (s) => expect(isRetryable(new IngestionError(s, 'x'))).toBe(false));
  it.each(POLICY.backoff_window_seconds)('attempt $attempt waits at most $window s', ({ attempt, window }) => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    expect(backoffMs(attempt)).toBeCloseTo(window * 1000);
    random.mockRestore();
  });

  it.each(POLICY.retry_after)('Retry-After $header', ({ header, retry_after, delay_seconds }) => {
    const parsed = parseRetryAfter(header);
    expect(parsed ?? null).toBe(retry_after);
    // Without a Retry-After the delay is backoff(0); jitter pinned to the window's top, as the fixture is.
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    expect(retryDelayMs(0, new IngestionError(503, 'x', { retryAfter: parsed }))).toBeCloseTo(delay_seconds * 1000);
    random.mockRestore();
  });
});
