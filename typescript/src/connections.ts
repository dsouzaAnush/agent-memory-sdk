// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Per-call connections inside one adapter. Internal (not exported from the
 * package root); the TypeScript counterpart of src/agentic_context/_connections.py.
 *
 * One adapter instance serves every user, and it holds no credentials: every
 * Beacon call passes its own `auth`, and the adapter sends that call through
 * that auth's own connection. The call's owner comes from the auth:
 *
 * - a signed-in user's `UserContextAuth`: `auth.userId` (an `ownerId` passed
 *   alongside must equal it);
 * - a `ContextAuth` / `ApiKeyAuth` acting for one end user: `auth.xid` (an
 *   `ownerId` passed alongside is ignored).
 *
 * `AdapterConnections` keeps those connections, keyed by the auth object. The
 * app owns each auth's lifetime: once `release(auth)` ran, that auth object is
 * done for the adapter (hooks and tools built with it included); the user's
 * next visit brings a new auth object.
 *
 * One session serves one owner: each adapter binds a `sessionId` to the owner
 * of its first call and refuses another owner on it (`checkSessionOwner`);
 * `endSession` frees the id.
 */

import { ApiKeyAuth, ContextAuth, UserContextAuth } from './auth.ts';
import { ContextClient } from './client.ts';
import type { OwnerType } from './api-types.ts';

/** What a call may pass as `auth`. */
export type PerCallAuth = UserContextAuth | ContextAuth | ApiKeyAuth;

export function isPerCallAuth(auth: unknown): auth is PerCallAuth {
  return auth instanceof UserContextAuth || auth instanceof ContextAuth || auth instanceof ApiKeyAuth;
}

/** Validate a call's `auth`; throws when it is missing or of another type. */
export function requireAuth(auth: unknown, adapter: string): PerCallAuth {
  if (auth === undefined || auth === null) {
    throw new Error(
      `${adapter}: auth is required: pass the signed-in user's UserContextAuth, ` +
        "or a ContextAuth / ApiKeyAuth with the end user's xid, on this call.",
    );
  }
  if (!isPerCallAuth(auth)) {
    const name = (auth as object)?.constructor?.name ?? typeof auth;
    throw new Error(
      `${adapter}: auth takes a UserContextAuth (a signed-in user), or a ContextAuth / ApiKeyAuth for one end user, got ${name}.`,
    );
  }
  return auth;
}

/** The auth's owner without any network call: `xid`, or the user's id (`undefined` until its first exchange). */
export function knownOwner(auth: PerCallAuth): string | undefined {
  if (auth instanceof UserContextAuth) return auth.userId || undefined;
  return auth.xid;
}

/**
 * The owner of a call made with `auth`. A `ContextAuth` / `ApiKeyAuth`: its
 * `xid`; `ownerId` is ignored. A `UserContextAuth`: the signed-in user (runs
 * the token exchange if needed), and `ownerId` must equal it.
 */
export async function userOwner(auth: PerCallAuth, ownerId: string | undefined, adapter: string): Promise<string> {
  if (!(auth instanceof UserContextAuth)) return auth.xid;
  await auth.getToken();
  const owner = auth.userId;
  if (!owner) throw new Error(`${adapter}: the token exchange returned no user id`);
  checkOwnerId(ownerId, owner, adapter);
  return owner;
}

/** A call with a `UserContextAuth` posts as the signed-in user; any other `ownerId` throws. */
export function checkOwnerId(ownerId: string | undefined, userId: string, adapter: string): void {
  if (ownerId !== undefined && ownerId !== userId) {
    throw new Error(
      `${adapter}: ownerId doesn't match the signed-in user: with a UserContextAuth the owner is auth.userId; ` +
        'drop ownerId or pass that exact id',
    );
  }
}

/** One session belongs to one owner; the same owner with a new auth (re-sign-in) is fine. */
export function checkSessionOwner(sessionId: string, boundOwner: string | undefined, owner: string, adapter: string): void {
  if (boundOwner !== undefined && boundOwner !== owner) {
    throw new Error(
      `${adapter}: session ${JSON.stringify(sessionId)} belongs to another owner: one session serves one owner; ` +
        'use a new sessionId for this user',
    );
  }
}

/** One auth's connection: its client and the owner type its calls use. */
export interface Connection {
  /** Stable id for maps keyed by connection (never the auth or its token). */
  readonly key: string;
  readonly client: ContextClient;
  readonly ownerType: OwnerType;
  closed: boolean;
}

export interface AdapterConnectionsOptions {
  dataspace?: string;
  /** Overrides each auth's default owner type. */
  ownerType?: OwnerType;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Runs when a connection is released or the adapter closes, before it is dropped. */
  onClose?: (conn: Connection) => Promise<void>;
}

/** The connections of one adapter, one per auth object, opened on first use. */
export class AdapterConnections {
  private readonly name: string;
  private readonly opts: AdapterConnectionsOptions;
  private readonly conns = new Map<PerCallAuth, Connection>();
  private readonly releasedAuths = new WeakSet<object>();
  private isClosed = false;
  private next = 0;

  constructor(name: string, opts: AdapterConnectionsOptions = {}) {
    this.name = name;
    this.opts = opts;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /** Throws if the adapter is closed or `auth` was released. */
  checkUsable(auth: unknown): void {
    if (this.isClosed) throw new Error(`${this.name}: the adapter is closed`);
    if (auth && typeof auth === 'object' && this.releasedAuths.has(auth)) {
      throw new Error(`${this.name}: this auth was released; build a new one for the user's next visit`);
    }
  }

  /** True if `auth` can no longer be used (released, or the adapter closed). */
  gone(auth: unknown): boolean {
    return this.isClosed || (!!auth && typeof auth === 'object' && this.releasedAuths.has(auth));
  }

  /** `auth`'s connection, opened on first use. */
  connection(auth: PerCallAuth): Connection {
    this.checkUsable(auth);
    let conn = this.conns.get(auth);
    if (!conn) {
      conn = {
        key: `conn-${++this.next}`,
        client: new ContextClient({
          auth,
          // Explicit option, else CDP_DATASPACE, else "default"; empty strings count as missing.
          dataspace: this.opts.dataspace || (typeof process !== 'undefined' ? process.env.CDP_DATASPACE : undefined) || 'default',
          timeoutMs: this.opts.timeoutMs,
          fetch: this.opts.fetch,
        }),
        ownerType: this.opts.ownerType ?? auth.defaultOwnerType,
        closed: false,
      };
      this.conns.set(auth, conn);
    }
    return conn;
  }

  /** Every open connection. */
  live(): Connection[] {
    return [...this.conns.values()];
  }

  /** Close `auth`'s connection. Final: the auth (and hooks or tools built with it) can't be used afterwards. */
  async release(auth: unknown): Promise<void> {
    if (auth && typeof auth === 'object') this.releasedAuths.add(auth);
    const conn = this.conns.get(auth as PerCallAuth);
    if (!conn) return;
    this.conns.delete(auth as PerCallAuth);
    await this.closeConnection(conn);
  }

  /** Close every connection; the adapter can't be used afterwards. */
  async close(): Promise<void> {
    this.isClosed = true;
    const conns = [...this.conns.values()];
    this.conns.clear();
    await Promise.all(conns.map((conn) => this.closeConnection(conn)));
  }

  private async closeConnection(conn: Connection): Promise<void> {
    conn.closed = true;
    await this.opts.onClose?.(conn);
  }
}
