// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Pluggable storage for the backend-hosted user-login flow. Port of the Python
// `stores.py`:
//
// - `LoginStateStore`: the in-flight login between /login and /callback
//   (state + PKCE verifier + redirect URI). `consume` hands a login back at
//   most once and only while unexpired: the CSRF and replay guard.
// - `RefreshTokenStore`: each user's refresh token, keyed by (orgId, userId).
//   `UserContextAuth.fromStore` wires one in.
//
// The built-in stores suit tests, demos and a single process. A backend with
// several replicas implements the same few methods over its own database. The
// file stores keep secrets in plaintext (mode 0600): not for production tokens.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { AuthorizationRequest } from './pkce.ts';

/** Seconds a started login stays redeemable. */
export const DEFAULT_STATE_TTL_S = 300;

type MaybePromise<T> = T | Promise<T>;

export interface LoginStateStore {
  /** Remember `request` (keyed by `request.state`) until it expires. */
  save(request: AuthorizationRequest): MaybePromise<void>;
  /** Return and forget the login for `state`; `undefined` if unknown, expired or already consumed. At most one caller wins. */
  consume(state: string): MaybePromise<AuthorizationRequest | undefined>;
}

export interface RefreshTokenStore {
  load(orgId: string, userId: string): MaybePromise<string | undefined>;
  /** Store (replace) the token. Must be durable when it resolves. */
  save(orgId: string, userId: string, refreshToken: string): MaybePromise<void>;
  /**
   * Forget the token. With `ifToken`, delete only if the stored value still
   * equals it (an atomic compare-and-delete), so a fresh login saved meanwhile
   * is never wiped. No error if absent.
   */
  delete(orgId: string, userId: string, opts?: { ifToken?: string }): MaybePromise<void>;
}

/** Where token-delete audit records go. Never receives the token. Default `console`. */
export type StoreLogger = Pick<Console, 'info' | 'warn'>;

function auditDelete(logger: StoreLogger, store: string, orgId: string, userId: string, outcome: string, conditional: boolean) {
  logger.info(
    `audit: refresh_token delete store=${store} org_id=${orgId} user_id=${userId} token_type=refresh_token conditional=${conditional} outcome=${outcome}`,
  );
}

function requireKey(orgId: string, userId: string) {
  if (!orgId || !userId) throw new Error('orgId and userId must both be non-empty');
}

// ── In-memory ──

/** Process-local `LoginStateStore`. Lost on restart; not shared across replicas. */
export class InMemoryLoginStateStore implements LoginStateStore {
  private items = new Map<string, { request: AuthorizationRequest; expiresAt: number }>();
  private readonly ttlMs: number;

  constructor(opts: { expirationSeconds?: number } = {}) {
    this.ttlMs = (opts.expirationSeconds ?? DEFAULT_STATE_TTL_S) * 1000;
  }

  save(request: AuthorizationRequest): void {
    const now = Date.now();
    for (const [state, item] of this.items) if (item.expiresAt <= now) this.items.delete(state);
    this.items.set(request.state, { request, expiresAt: now + this.ttlMs });
  }

  consume(state: string): AuthorizationRequest | undefined {
    const item = this.items.get(state);
    this.items.delete(state);
    return item && item.expiresAt > Date.now() ? item.request : undefined;
  }
}

/** Process-local `RefreshTokenStore`. Lost on restart; not shared across replicas. */
export class InMemoryRefreshTokenStore implements RefreshTokenStore {
  private items = new Map<string, string>();

  constructor(private readonly logger: StoreLogger = console) {}

  load(orgId: string, userId: string): string | undefined {
    requireKey(orgId, userId);
    return this.items.get(`${orgId}\0${userId}`);
  }

  save(orgId: string, userId: string, refreshToken: string): void {
    requireKey(orgId, userId);
    if (!refreshToken) throw new Error('refreshToken must be non-empty');
    this.items.set(`${orgId}\0${userId}`, refreshToken);
  }

  delete(orgId: string, userId: string, opts: { ifToken?: string } = {}): void {
    requireKey(orgId, userId);
    const key = `${orgId}\0${userId}`;
    const current = this.items.get(key);
    let outcome: string;
    if (current === undefined) outcome = 'absent';
    else if (opts.ifToken === undefined || current === opts.ifToken) {
      this.items.delete(key);
      outcome = 'deleted';
    } else outcome = 'skipped_token_changed';
    auditDelete(this.logger, 'memory', orgId, userId, outcome, opts.ifToken !== undefined);
  }
}

// ── File ──

function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

/** Write JSON (mode 0600) so readers see the old or the new file, never a partial one. */
function writeAtomic(path: string, payload: Record<string, unknown>): void {
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(payload));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** File name for `parts`: an unsalted SHA-256 for path safety only (no traversal); the 0700 directory is the protection. */
const hashedName = (...parts: string[]) => `${createHash('sha256').update(parts.join('\0')).digest('hex')}.json`;

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data && typeof data === 'object' ? data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `LoginStateStore` over one 0600 JSON file per login. Works across processes
 * sharing the directory: `consume` claims the file with an atomic rename, so
 * only one caller wins. Secrets are stored in plaintext.
 */
export class FileLoginStateStore implements LoginStateStore {
  private readonly dir: string;
  private readonly ttlMs: number;

  constructor(directory: string, opts: { expirationSeconds?: number } = {}) {
    this.dir = privateDir(directory);
    this.ttlMs = (opts.expirationSeconds ?? DEFAULT_STATE_TTL_S) * 1000;
  }

  save(request: AuthorizationRequest): void {
    this.purgeExpired();
    writeAtomic(join(this.dir, hashedName(request.state)), {
      url: request.url,
      state: request.state,
      code_verifier: request.codeVerifier,
      redirect_uri: request.redirectUri,
      expires_at: (Date.now() + this.ttlMs) / 1000,
    });
  }

  consume(state: string): AuthorizationRequest | undefined {
    const path = join(this.dir, hashedName(state));
    const claimed = `${path}.claimed-${randomUUID()}`;
    try {
      renameSync(path, claimed); // atomic: exactly one caller can win
    } catch {
      return undefined;
    }
    const data = readJson(claimed);
    rmSync(claimed, { force: true });
    if (!data || Number(data.expires_at ?? 0) * 1000 <= Date.now()) return undefined;
    return {
      url: String(data.url),
      state: String(data.state),
      codeVerifier: String(data.code_verifier),
      redirectUri: String(data.redirect_uri),
    };
  }

  private purgeExpired(): void {
    const now = Date.now();
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const data = readJson(join(this.dir, name));
      if (data && Number(data.expires_at ?? 0) * 1000 <= now) rmSync(join(this.dir, name), { force: true });
    }
  }
}

/** `RefreshTokenStore` over one 0600 JSON file per user. Plaintext: for local development and demos only. */
export class FileRefreshTokenStore implements RefreshTokenStore {
  private readonly dir: string;

  constructor(
    directory: string,
    private readonly logger: StoreLogger = console,
  ) {
    this.dir = privateDir(directory);
  }

  load(orgId: string, userId: string): string | undefined {
    const path = this.path(orgId, userId);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      text = '';
    }
    const data = (() => {
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })();
    // A corrupt file reads as "no token", so the caller gets ReauthRequired rather than a crash.
    if (!data || typeof data !== 'object') {
      this.logger.warn(`refresh-token file unreadable or corrupt; treating as absent: ${path.split('/').pop()}`);
      return undefined;
    }
    return typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined;
  }

  async save(orgId: string, userId: string, refreshToken: string): Promise<void> {
    if (!refreshToken) throw new Error('refreshToken must be non-empty');
    const path = this.path(orgId, userId);
    await this.locked(() => writeAtomic(path, { org_id: orgId, user_id: userId, refresh_token: refreshToken }));
  }

  async delete(orgId: string, userId: string, opts: { ifToken?: string } = {}): Promise<void> {
    const path = this.path(orgId, userId);
    let outcome: string;
    if (opts.ifToken === undefined) {
      outcome = existsSync(path) ? 'deleted' : 'absent';
      rmSync(path, { force: true });
    } else {
      outcome = await this.locked(() => {
        const current = this.load(orgId, userId);
        if (current === undefined) return 'absent';
        if (current !== opts.ifToken) return 'skipped_token_changed';
        rmSync(path, { force: true });
        return 'deleted';
      });
    }
    auditDelete(this.logger, 'file', orgId, userId, outcome, opts.ifToken !== undefined);
  }

  private path(orgId: string, userId: string): string {
    requireKey(orgId, userId);
    return join(this.dir, hashedName(orgId, userId));
  }

  /**
   * Serialise save and compare-and-delete across processes with an exclusive
   * lock file (Node has no flock). A lock older than 30 s is treated as stale.
   */
  private async locked<T>(fn: () => T): Promise<T> {
    const lock = join(this.dir, '.lock');
    for (let attempt = 0; ; attempt++) {
      try {
        closeSync(openSync(lock, 'wx', 0o600));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const age = Date.now() - (statMtime(lock) ?? Date.now());
        if (age > 30_000) unlinkLoose(lock);
        else if (attempt > 500) throw new Error(`timed out waiting for ${lock}`);
        else await new Promise((r) => setTimeout(r, 10));
      }
    }
    try {
      return fn();
    } finally {
      unlinkLoose(lock);
    }
  }
}

function unlinkLoose(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
}

function statMtime(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}
