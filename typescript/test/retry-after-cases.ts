// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * `[status, Retry-After header, expected wait in ms]`: shared by the read
 * (client-api) and delivery (session) retry tests, so both paths are held to
 * the same cases.
 */
export const RETRY_AFTER_CASES: Array<[status: number, header: string, waitMs: number]> = [
  [429, '7', 7_000],
  [503, '120', 30_000], // clamped to the 30 s backoff ceiling
];
