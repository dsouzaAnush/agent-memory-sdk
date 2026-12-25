// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { createHash } from 'node:crypto';
import type { ContextResponse, OwnerType } from './api-types.ts';
import { UserContextAuth } from './auth.ts';
import type { ContextClient } from './client.ts';
import { AdapterConnections, checkOwnerId, checkSessionOwner, knownOwner, requireAuth, userOwner, type Connection, type PerCallAuth } from './connections.ts';
import { toEntries, type AceRecord } from './models.ts';
import { PackCatalog } from './retrieval.ts';
import { SessionManager, type IngestionCallbacks } from './session.ts';
import {
  CONTEXT_PACK_INSTRUCTION,
  CONTEXT_PACK_LIST_MARKER,
  CONTEXT_PACK_TIMEOUT_MS,
  CONTEXT_PACK_TOOL_NAME,
  RECALL_TOOL_NAME,
  contextPackParams,
  memorySystemPromptGuidance,
  packRemovedResult,
  resolvePackVersion,
  versionMismatchEntry,
} from './tool-specs.ts';
import { isPackRemovedError } from './retry.ts';

/** The catalog block before any pack is known. */
const EMPTY_PACK_LIST = `${CONTEXT_PACK_LIST_MARKER}\n{}`;

export type ContextMode = 'auto' | 'manual';
export type ContextFormatter = (context: ContextResponse) => string;

/**
 * Agent settings every adapter accepts. An adapter holds no credentials: every
 * Beacon call takes its own `auth` (see `CallOptions`).
 */
export interface AdapterOptions {
  agentId: string;
  /** Beacon dataspace. Default: `CDP_DATASPACE`, else "default". */
  dataspace?: string;
  /** Overrides each auth's owner type ("individual" for ContextAuth / ApiKeyAuth, "employee" for UserContextAuth). */
  ownerType?: OwnerType;
  /** "auto" seeds context at conversation open; "manual" never injects (the recall tool still works). */
  contextMode?: ContextMode;
  /** Full override of Beacon's AiAgentParticipant label. Default: the adapter's framework label and `agentId`. */
  agentParticipantVariable?: Record<string, unknown>;
  callbacks?: IngestionCallbacks;
  timeoutMs?: number;
  fetch?: typeof fetch;
  logger?: Pick<Console, 'info' | 'warn'>;
  /**
   * Milliseconds the context-pack catalog is reused before a mid-session
   * refetch. Unset (default): fetched only when a session opens; `0`: every
   * turn. Python's `context_pack_catalog_ttl_s`.
   */
  contextPackCatalogTtlMs?: number;
}

/**
 * Who a call is for. `auth` is required on every Beacon call: a signed-in
 * user's `UserContextAuth` (owner = `auth.userId`; an `ownerId` passed too
 * must match), or a `ContextAuth` / `ApiKeyAuth` for one end user (owner =
 * `auth.xid`; `ownerId` is ignored).
 */
export interface CallOptions {
  auth?: PerCallAuth;
  ownerId?: string;
}

export interface ContextPackToolOptions {
  /** Pack ids this agent advertises: the catalog until the server's pack list replaces it. */
  validPackIds: string[];
  /** Fixed pack params merged into every call; the model's values override. */
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
}

export type ContextPackResult =
  | { status: 'ok'; context_pack_id: string; context_pack_version?: number; context: Record<string, unknown> }
  | { status: 'pack_removed'; context_pack_id: string; valid_pack_ids: string[]; message: string }
  | { status: 'invalid_pack'; context_pack_id: string; valid_pack_ids: string[]; message: string }
  | { status: 'invalid_version'; context_pack_id: string; message: string }
  | {
      status: 'version_expired';
      context_pack_id: string;
      requested_version: number | null;
      latest_version: number | null;
      latest: unknown;
      message: string;
    }
  | { status: 'not_ready'; context_pack_id: string; message: string; detail: string };

export type RecallResult = ContextResponse | { status: 'not_ready'; message: string };

/** Where a call goes: its session (if any), owner and connection. */
export interface Resolved {
  sessionId: string | undefined;
  owner: string;
  conn: Connection;
}

/**
 * Records sent per conversation. Entries carry no id on the wire, so Beacon
 * can't dedupe a re-send: the runtime skips records it already sent. Past this
 * many it keeps only the latest call's records.
 */
const MAX_SENT_PER_CONVERSATION = 20_000;

/**
 * Each record's identity for skipping re-sends: its id plus the entry it puts
 * on the wire, minus the timestamp (a re-mapped history is stamped again).
 */
function sentKeys(records: readonly AceRecord[]): string[] {
  return toEntries(records, '').map((entry, i) =>
    createHash('sha1')
      .update(records[i]!.event_id)
      .update(JSON.stringify({ ...entry, timestamp: undefined }))
      .digest('base64'),
  );
}

/**
 * Framework-neutral plumbing shared by every adapter: per-call connections,
 * one `SessionManager` per (session, connection), one owner per session, the
 * owner's last-written session as the fallback for calls without a session,
 * the context and pack reads, the per-agent pack catalog, and shutdown.
 */
/** At most this many orgs' catalogs are kept; the least recently used is dropped and fetched again. */
const MAX_CATALOGS = 1_000;

/** While no catalog has loaded, how often a turn tries the fetch again. */
const CATALOG_RETRY_MS = 30_000;

/** `contextPackCatalogTtlMs` as given, or `null` (no mid-session refresh); a bad value throws. */
function validateCatalogTtl(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`contextPackCatalogTtlMs must be a finite number >= 0, got ${String(value)}`);
  }
  return value;
}

export class ContextRuntime {
  readonly agentId: string;
  readonly connections: AdapterConnections;
  readonly log: Pick<Console, 'info' | 'warn'>;
  private readonly name: string;
  private readonly callbacks?: IngestionCallbacks;
  private readonly agentParticipantVariable: Record<string, unknown>;
  private mode: ContextMode;
  private readonly managers = new Map<string, SessionManager>();
  /** One session serves one owner: the owner each session was first written for. */
  private readonly sessionOwners = new Map<string, string>();
  /** Each owner's most recently written session: where a call without a session goes. */
  private readonly lastSessions = new Map<string, string>();
  private readonly opened = new Set<string>();
  private readonly catalogFetched = new Set<string>();
  /** Context-pack catalogs, one per org (Context Service URL), least recently used first. */
  private readonly catalogs = new Map<string, PackCatalog>();
  private pinnedPackIds: string[] = [];
  private readonly catalogTtlMs: number | null;
  private readonly seeds = new Map<string, Promise<string>>();
  /** The payload a session's auto-seed read, served once to the first recall (keyed by session and connection). */
  private readonly seededPayloads = new Map<string, ContextResponse>();
  /** Turns being ingested in the background (a streamed run's, after `completed`). */
  private readonly pendingTurns = new Set<Promise<unknown>>();
  private readonly sent = new Map<string, Set<string>>();

  /** `agentType` labels the agent in Beacon analytics (AiAgentType), e.g. "OpenAI". */
  constructor(name: string, agentType: string, opts: AdapterOptions) {
    this.name = name;
    this.agentId = opts.agentId;
    this.mode = normalizeContextMode(opts.contextMode ?? 'auto');
    this.callbacks = opts.callbacks;
    this.log = opts.logger ?? console;
    this.agentParticipantVariable = opts.agentParticipantVariable ?? {
      AiAgentType: agentType,
      AiAgentApiName: opts.agentId,
      AiAgentVersionApiName: 'v1',
      AiAgentTemplateApiName: 'default',
    };
    this.catalogTtlMs = validateCatalogTtl(opts.contextPackCatalogTtlMs);
    this.connections = new AdapterConnections(name, {
      dataspace: opts.dataspace,
      ownerType: opts.ownerType,
      timeoutMs: opts.timeoutMs,
      fetch: opts.fetch,
      onClose: (conn) => this.closeConnection(conn),
    });
  }

  // ── Calls ──

  /**
   * Validate a hook's or tool's `auth` when it is built, so a bad call fails
   * at construction: a missing or released auth, or a known owner that
   * doesn't own `sessionId`. Returns the auth.
   */
  bindAuth(auth: unknown, sessionId?: string, ownerId?: string): PerCallAuth {
    const user = requireAuth(auth, this.name);
    this.connections.checkUsable(user);
    const owner = knownOwner(user);
    if (owner && user instanceof UserContextAuth) checkOwnerId(ownerId, owner, this.name);
    if (owner && sessionId) checkSessionOwner(sessionId, this.sessionOwners.get(sessionId), owner, this.name);
    return user;
  }

  /**
   * Resolve a call: its owner (from `auth`), connection, and session. Without
   * `sessionId` the call goes to the owner's last-written session (never
   * another owner's), or none. Throws for a missing or released auth and for a
   * session that belongs to another owner.
   */
  async resolve(sessionId: string | undefined, call: CallOptions, fallback = true): Promise<Resolved> {
    const auth = requireAuth(call.auth, this.name);
    this.connections.checkUsable(auth);
    const owner = await userOwner(auth, call.ownerId, this.name);
    const conn = this.connections.connection(auth);
    const sid = sessionId ?? (fallback ? this.lastSessions.get(owner) : undefined);
    if (sid !== undefined) checkSessionOwner(sid, this.sessionOwners.get(sid), owner, this.name);
    return { sessionId: sid, owner, conn };
  }

  /** Record `owner` as `sessionId`'s owner (a session serves one owner); throws if another owns it. */
  claimSession(sessionId: string, owner: string): void {
    checkSessionOwner(sessionId, this.sessionOwners.get(sessionId), owner, this.name);
    if (!this.sessionOwners.has(sessionId)) this.sessionOwners.set(sessionId, owner);
  }

  /** The resolved session, or a throw when the owner has none yet. */
  requireSession({ sessionId }: Resolved): string {
    if (sessionId === undefined) {
      throw new Error(`${this.name}: no sessionId given and this owner has no session yet; pass sessionId`);
    }
    return sessionId;
  }

  /** The session's manager on `conn`, created on first use; writing to it makes it the owner's last session. */
  manager(sessionId: string, owner: string, conn: Connection): SessionManager {
    if (conn.closed) throw new Error(`${this.name}: this connection was released or the adapter closed`);
    const key = `${sessionId}\u0000${conn.key}`;
    let manager = this.managers.get(key);
    if (!manager) {
      manager = new SessionManager({
        client: conn.client,
        agentId: this.agentId,
        ownerId: owner,
        ownerType: conn.ownerType,
        sessionId,
        callbacks: this.callbacks,
        agentParticipantVariable: this.agentParticipantVariable,
      });
      if (!this.sessionOwners.has(sessionId)) this.sessionOwners.set(sessionId, owner);
      this.managers.set(key, manager);
    }
    this.lastSessions.delete(owner); // re-insert: newest last
    this.lastSessions.set(owner, sessionId);
    return manager;
  }

  /**
   * Schedule delivery (non-blocking) of the records this conversation hasn't
   * sent yet, and return them. User records without a participant are the
   * owner's. Lifecycle is created lazily.
   */
  async ingest(sessionId: string | undefined, records: AceRecord[], call: CallOptions): Promise<AceRecord[]> {
    if (!records.length) return [];
    const resolved = await this.resolve(sessionId, call);
    const sid = this.requireSession(resolved);
    return this.deliver(sid, records, resolved);
  }

  /** `ingest` for an already-resolved call. */
  deliver(sessionId: string, records: AceRecord[], { owner, conn }: Resolved): AceRecord[] {
    const owned = records.map((r) => (r.event_type === 'user_message' && !r.participant_id ? { ...r, participant_id: owner } : r));
    const keys = sentKeys(owned);
    let sent = this.sent.get(sessionId);
    if (!sent) this.sent.set(sessionId, (sent = new Set()));
    const fresh = new Map<string, AceRecord>();
    owned.forEach((record, i) => {
      if (!sent.has(keys[i]!) && !fresh.has(keys[i]!)) fresh.set(keys[i]!, record);
    });
    if (fresh.size) this.manager(sessionId, owner, conn).ingest([...fresh.values()]);
    // Marked only once delivery is scheduled, so a failed call is retried by the next re-send.
    for (const key of fresh.keys()) sent.add(key);
    if (sent.size > MAX_SENT_PER_CONVERSATION) {
      sent.clear();
      for (const key of keys) sent.add(key);
    }
    return [...fresh.values()];
  }

  /** Keep `work` (a turn ingested in the background) for `release`/`close` to wait on. */
  track<T>(work: Promise<T>): Promise<T> {
    this.pendingTurns.add(work);
    work.then(
      () => this.pendingTurns.delete(work),
      () => this.pendingTurns.delete(work),
    );
    return work;
  }

  /** Wait for turns being ingested in the background. */
  settle(): Promise<void> {
    return this.settleTurns();
  }

  private async settleTurns(): Promise<void> {
    await Promise.allSettled([...this.pendingTurns]);
  }

  /**
   * Map and ingest one finished turn without ever throwing: the turn already
   * succeeded, so a mapping, auth or delivery problem is logged (and reported
   * to `callbacks.onError`) instead of failing it. `build` gets the owner.
   */
  async ingestTurn(sessionId: string | undefined, build: (owner: string) => AceRecord[], call: CallOptions): Promise<AceRecord[]> {
    try {
      const resolved = await this.resolve(sessionId, call);
      const records = build(resolved.owner);
      if (records.length) this.deliver(this.requireSession(resolved), records, resolved);
      return records;
    } catch (error) {
      this.log.warn(`[${this.name}] ingesting a turn failed; the turn is unaffected: ${describe(error)}`);
      try {
        this.callbacks?.onError?.([], error, 0);
      } catch {
        // A bad hook must not break the turn.
      }
      return [];
    }
  }

  // ── Sessions ──

  /** Eagerly create the conversation (409 = already exists = success). Lifecycle is otherwise lazy. */
  async startSession(sessionId: string | undefined, call: CallOptions): Promise<{ conversationId: string; sessionId: string }> {
    const resolved = await this.resolve(sessionId, call);
    const sid = this.requireSession(resolved);
    await this.manager(sid, resolved.owner, resolved.conn).start();
    return { conversationId: sid, sessionId: sid };
  }

  /** The conversation's stored record (best-effort: `undefined` on failure or with no session). */
  async getSession(sessionId: string | undefined, call: CallOptions): Promise<Record<string, unknown> | undefined> {
    const { sessionId: sid, owner, conn } = await this.resolve(sessionId, call);
    if (!sid) return undefined;
    try {
      return await conn.client.getConversation(sid, { ownerId: owner, agentId: this.agentId }, 'all', { ownerType: conn.ownerType });
    } catch (error) {
      this.log.warn(`[${this.name}] get_session failed (best-effort): ${describe(error)}`);
      return undefined;
    }
  }

  /** The owner's conversations with this agent (best-effort: `[]` on failure). */
  async listSessions(call: CallOptions): Promise<Record<string, unknown>[]> {
    const { owner, conn } = await this.resolve(undefined, call, false);
    try {
      return await conn.client.listConversations({ ownerId: owner, agentId: this.agentId }, { ownerType: conn.ownerType });
    } catch (error) {
      this.log.warn(`[${this.name}] list_sessions failed for owner=${owner} (best-effort, returning []): ${describe(error)}`);
      return [];
    }
  }

  /** Forget the session's local state and drain its deliveries. Frees the id for another owner. Beacon sessions are never closed. */
  async endSession(sessionId: string): Promise<void> {
    const managers = [...this.managers].filter(([key]) => key.startsWith(`${sessionId}\u0000`));
    for (const [key] of managers) this.managers.delete(key);
    this.sessionOwners.delete(sessionId);
    for (const [owner, sid] of this.lastSessions) if (sid === sessionId) this.lastSessions.delete(owner);
    this.opened.delete(sessionId);
    this.catalogFetched.delete(sessionId);
    for (const map of [this.seeds, this.seededPayloads]) {
      for (const key of [...map.keys()]) if (key.startsWith(`${sessionId}\u0000`)) map.delete(key);
    }
    this.sent.delete(sessionId);
    for (const catalog of this.catalogs.values()) catalog.prompt.forget(sessionId);
    await Promise.all(managers.map(([, manager]) => manager.close()));
  }

  /** Close `auth`'s connection, draining its deliveries. Final: the auth, and hooks or tools built with it, stop working. */
  async release(auth: PerCallAuth): Promise<void> {
    await this.settleTurns();
    await this.connections.release(auth);
  }

  /** Drain every delivery and close every connection. Call on shutdown. */
  async close(): Promise<void> {
    await this.settleTurns();
    await this.connections.close();
    for (const catalog of this.catalogs.values()) catalog.prompt.clear();
  }

  private async closeConnection(conn: Connection): Promise<void> {
    const suffix = `\u0000${conn.key}`;
    const managers = [...this.managers].filter(([key]) => key.endsWith(suffix));
    for (const [key] of managers) this.managers.delete(key);
    for (const map of [this.seeds, this.seededPayloads]) {
      for (const key of [...map.keys()]) if (key.endsWith(suffix)) map.delete(key);
    }
    await Promise.all(managers.map(([, manager]) => manager.close()));
  }

  // ── Context mode ──

  get contextMode(): ContextMode {
    return this.mode;
  }

  setContextMode(mode: ContextMode): void {
    const next = normalizeContextMode(mode);
    if (next !== this.mode) this.log.info(`[${this.name}] context_mode: ${this.mode} → ${next} (runtime toggle)`);
    this.mode = next;
  }

  /** Claim the conversation's first-turn slot; true when this is that turn and the mode is "auto". */
  shouldSeed(sessionId: string): boolean {
    const isOpen = !this.opened.has(sessionId);
    this.opened.add(sessionId);
    return isOpen && this.mode === 'auto';
  }

  /**
   * On a session's first turn in "auto" mode, read its context and keep it
   * for the turn's first recall call (one Beacon round-trip saved).
   * Best-effort; claims the slot either way.
   */
  async seedForRecall(resolved: Resolved): Promise<void> {
    if (!resolved.sessionId || !this.shouldSeed(resolved.sessionId)) return;
    const context = await this.read(resolved);
    if (context) this.seededPayloads.set(`${resolved.sessionId}\u0000${resolved.conn.key}`, context);
  }

  /** Context for the conversation's first turn in "auto" mode, else "". Claims the slot either way. */
  async seedContext(resolved: Resolved, formatter: ContextFormatter = defaultContextFormatter): Promise<string> {
    if (!resolved.sessionId || !this.shouldSeed(resolved.sessionId)) return '';
    const context = await this.read(resolved);
    return context ? formatter(context) : '';
  }

  /**
   * Context for every turn of the conversation in "auto" mode, for frameworks
   * that rebuild the prompt each call and keep nothing: one read per
   * (session, connection), cached, shared by concurrent callers.
   */
  seededContext(resolved: Resolved, formatter: ContextFormatter = defaultContextFormatter): Promise<string> {
    if (this.mode !== 'auto' || !resolved.sessionId) return Promise.resolve('');
    const key = `${resolved.sessionId}\u0000${resolved.conn.key}`;
    let seed = this.seeds.get(key);
    if (!seed) {
      seed = this.read(resolved).then((context) => (context ? formatter(context) : ''));
      this.seeds.set(key, seed);
    }
    return seed;
  }

  /**
   * {@link seededContext} and, unless `withPacks` is false, {@link contextPackBlock},
   * read together: they are independent, so a first turn waits for the slowest read, not their sum.
   */
  seededWithPacks(resolved: Resolved, formatter: ContextFormatter, withPacks = true): Promise<[string, string]> {
    return Promise.all([this.seededContext(resolved, formatter), withPacks ? this.contextPackBlock(resolved) : '']);
  }

  // ── Reads ──

  /** The conversation's context (best-effort: `undefined` on failure or with no session). */
  async getContext(sessionId: string | undefined, call: CallOptions): Promise<ContextResponse | undefined> {
    return this.read(await this.resolve(sessionId, call));
  }

  /** `getContext` for an already-resolved call. */
  async read({ sessionId, owner, conn }: Resolved): Promise<ContextResponse | undefined> {
    if (!sessionId) return undefined;
    try {
      return await conn.client.getContext({
        conversation_id: sessionId,
        owner_id: owner,
        agent_id: this.agentId,
        owner_type: conn.ownerType,
      });
    } catch (error) {
      this.log.warn(`[${this.name}] get_context failed (best-effort): ${describe(error)}`);
      return undefined;
    }
  }

  /**
   * Body of the recall tool. Never throws: a released auth, another owner's
   * session or no session yet answer "not_ready".
   */
  async recall(
    sessionId: string | undefined,
    call: CallOptions,
    topic = '',
    { onMiss = 'not_ready' }: { onMiss?: 'not_ready' | 'empty' } = {},
  ): Promise<RecallResult> {
    // Without an owner, connection or conversation: a "not_ready" status, or (Claude) an empty context.
    const miss = (message: string): RecallResult => (onMiss === 'empty' ? { userContext: [] } : { status: 'not_ready', message });
    let resolved: Resolved;
    try {
      resolved = await this.resolve(sessionId, call);
    } catch (error) {
      this.log.info(`[${this.name}] ${RECALL_TOOL_NAME}: topic=${JSON.stringify(topic)} → not_ready (${describe(error)})`);
      return miss('Context recall is not available for this turn — no owner or open connection.');
    }
    if (!resolved.sessionId) {
      return miss('Context recall is not available for this turn — there is no conversation yet.');
    }
    // The turn's first recall serves what the auto-seed read; later recalls read live.
    const seededKey = `${resolved.sessionId}\u0000${resolved.conn.key}`;
    const seeded = this.seededPayloads.get(seededKey);
    this.seededPayloads.delete(seededKey);
    const context = seeded ?? (await this.read(resolved));
    // Audit actor + target + outcome only — never the payload.
    this.log.info(
      `[${this.name}] ${RECALL_TOOL_NAME}: owner=${resolved.owner} session_id=${resolved.sessionId} topic=${JSON.stringify(topic)} → has_context=${hasContext(context)}`,
    );
    return context ?? { userContext: [] };
  }

  /**
   * Body of the context-pack tool. Never throws; every outcome is a status.
   * The owner is bound here, never by the model. `params` is the model's
   * parameter object (or JSON object text); `version` the catalog version it
   * pinned, filled in from the catalog when omitted.
   */
  async getContextPack(
    sessionId: string | undefined,
    call: CallOptions,
    contextPackId: string,
    opts: {
      params?: unknown;
      version?: unknown;
      /** Free text sent as `params.query` when `params` does not set it. */
      query?: string;
      paramDefaults?: Record<string, unknown>;
      timeoutMs?: number;
      /** The ids the tool accepts while the agent has no fetched catalog (Google ADK). */
      fallbackIds?: readonly string[];
    } = {},
  ): Promise<ContextPackResult> {
    const notReady = (detail: string): ContextPackResult => {
      this.log.info(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: ${JSON.stringify(contextPackId)} → not_ready (${detail})`);
      return {
        status: 'not_ready',
        context_pack_id: contextPackId,
        message: 'Context pack retrieval is a preview capability and is not available in this environment yet. ' + 'Fall back to the context you already have.',
        detail,
      };
    };
    let version = opts.version ?? null;
    if (version !== null && !Number.isInteger(version)) {
      // A bad value must never pass as "omitted", which would bypass versioning.
      return {
        status: 'invalid_version',
        context_pack_id: contextPackId,
        message:
          "`context_pack_version` must be an integer from the catalog's `version` field. " +
          'Re-call with the integer value, or omit it if the catalog entry has no version.',
      };
    }
    let resolved: Resolved;
    try {
      resolved = await this.resolve(sessionId, call);
    } catch (error) {
      // The reason can name owners; keep it out of the model's view.
      this.log.info(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: no connection (${describe(error)})`);
      return notReady('no open connection for this turn');
    }
    if (!resolved.sessionId) return notReady('no session for this owner yet');
    const catalog = await this.catalogFor(resolved.conn);
    catalog.seedPinned();
    // The newest version the SDK knows wins over an omitted or older one.
    version = resolvePackVersion(version as number | null, catalog.versions.get(contextPackId));

    // Fallback ids stand in only until the server has listed packs; after that its list is authoritative, even when empty.
    const allowedIds = catalog.allowedIds.size || catalog.serverSeen ? catalog.allowedIds : new Set(opts.fallbackIds ?? []);
    if (catalog.removed.has(contextPackId)) {
      this.log.info(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: ${JSON.stringify(contextPackId)} was removed`);
      return packRemovedResult(
        contextPackId,
        [...allowedIds].filter((id) => !catalog.removed.has(id)),
      );
    }
    // No catalog has loaded and nothing is pinned: retrieval isn't ready, rather than the pack invalid.
    if (!allowedIds.size && !catalog.loaded) return notReady('context-pack catalog not loaded yet');
    const allowed = [...allowedIds].sort();
    if (!allowed.includes(contextPackId)) {
      this.log.info(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: invalid pack id ${JSON.stringify(contextPackId)}`);
      return {
        status: 'invalid_pack',
        context_pack_id: contextPackId,
        valid_pack_ids: allowed,
        message: `'${contextPackId}' is not an available context pack. Valid pack ids: ${allowed.join(', ')}.`,
      };
    }
    // Blank values are dropped so a data need that requires them is skipped, not queried empty.
    const sent = contextPackParams(opts.params, opts.query ?? '', opts.paramDefaults);
    let payload: Record<string, unknown>;
    try {
      payload = await resolved.conn.client.getContextPack(
        {
          conversation_id: resolved.sessionId,
          owner_id: resolved.owner,
          owner_type: resolved.conn.ownerType,
          agent_id: this.agentId,
          context_pack: contextPackId,
          params: sent,
          context_pack_version: version as number | null,
        },
        opts.timeoutMs ?? CONTEXT_PACK_TIMEOUT_MS,
      );
    } catch (error) {
      if (isPackRemovedError(error)) {
        this.log.info(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: ${JSON.stringify(contextPackId)} gone on the server`);
        catalog.forget(contextPackId);
        return packRemovedResult(
          contextPackId,
          [...catalog.allowedIds].filter((id) => !catalog.removed.has(id)),
        );
      }
      // Full error to the log; only its type reaches the model (messages can carry URLs or upstream text).
      this.log.warn(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: ${JSON.stringify(contextPackId)} request failed: ${describe(error)}`);
      return notReady(`request failed: ${error instanceof Error ? error.name : typeof error}`);
    }
    const mismatch = versionMismatchEntry(payload);
    if (mismatch) {
      this.log.info(
        `[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: ${JSON.stringify(contextPackId)} → version_expired (requested=${version}, latest=${mismatch.version})`,
      );
      // So the next call, and the next catalog block, carry the fresh version.
      catalog.patchVersion(contextPackId, mismatch.version);
      return {
        status: 'version_expired',
        context_pack_id: contextPackId,
        requested_version: version as number | null,
        latest_version: mismatch.version,
        latest: mismatch.entry,
        message:
          'The pack has been republished since this agent saw the catalog. Review the `latest` description, then ' +
          'retry get_context_pack with context_pack_version=latest_version if the new data needs still cover your plan.',
      };
    }
    this.log.info(`[${this.name}] ${CONTEXT_PACK_TOOL_NAME}: ${JSON.stringify(contextPackId)} → ok`);
    // The version stamp tells the model, from history alone, which revision this result holds.
    return version === null
      ? { status: 'ok', context_pack_id: contextPackId, context: payload }
      : { status: 'ok', context_pack_id: contextPackId, context_pack_version: version as number, context: payload };
  }

  /** The agent's pack list from Beacon (best-effort: `undefined` on failure). */
  /**
   * Run a memory tool by name, for frameworks that hand back raw tool calls
   * (TypeScript-only adapters; Python adapters build framework tools instead).
   * `args` is an object or JSON text. `undefined` when `name` is not a memory
   * tool. Never throws for a bad call: every outcome is a result or a status.
   */
  async callTool(
    name: string,
    args: Record<string, unknown> | string | undefined,
    sessionId: string | undefined,
    call: CallOptions,
    packs?: Partial<ContextPackToolOptions>,
  ): Promise<Record<string, unknown> | undefined> {
    if (name !== RECALL_TOOL_NAME && name !== CONTEXT_PACK_TOOL_NAME) return undefined;
    let input: Record<string, unknown> = {};
    try {
      const parsed: unknown = typeof args === 'string' ? JSON.parse(args || '{}') : (args ?? {});
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: no arguments.
    }
    if (name === RECALL_TOOL_NAME) {
      return await this.recall(sessionId, call, String(input.topic ?? ''), { onMiss: 'empty' });
    }
    return this.getContextPack(sessionId, call, String(input.context_pack_id ?? ''), {
      params: input.params,
      version: input.context_pack_version,
      paramDefaults: packs?.paramDefaults,
      timeoutMs: packs?.timeoutMs ?? CONTEXT_PACK_TIMEOUT_MS,
      fallbackIds: packs?.validPackIds,
    });
  }

  async getContextPackList(call: CallOptions): Promise<{ contextPacks: Record<string, unknown>[] } | undefined> {
    const { conn } = await this.resolve(undefined, call, false);
    try {
      return await conn.client.getContextPackList(this.agentId);
    } catch (error) {
      this.log.warn(`[${this.name}] get_context_pack_list failed (best-effort): ${describe(error)}`);
      return undefined;
    }
  }

  /**
   * Refresh the per-agent catalog from the server: on each session's first
   * turn, on any turn once it is older than `contextPackCatalogTtlMs` (when
   * set), and every `CATALOG_RETRY_MS` while no fetch has loaded. A failure
   * keeps the cached catalog (or the pinned ids) and waits for the next one.
   *
   * The session's pack instruction is read at the same time (as the official
   * adapters do) when packs are known or no catalog has loaded, so
   * `catalog.prompt.get` answers from the pinned text afterwards. A caller
   * that never shows the instruction passes `instruction: false`.
   */
  async refreshCatalog(resolved: Resolved, { instruction = true }: { instruction?: boolean } = {}): Promise<PackCatalog> {
    const catalog = await this.catalogFor(resolved.conn);
    const sid = resolved.sessionId;
    if (!sid) return catalog;
    const isOpen = !this.catalogFetched.has(sid);
    this.catalogFetched.add(sid);
    const missing = !catalog.loaded && (catalog.fetchedAt === null || performance.now() - catalog.fetchedAt >= CATALOG_RETRY_MS);
    const due = isOpen || missing || catalog.isStale(this.catalogTtlMs);
    const early = instruction && (catalog.allowedIds.size > 0 || (due && !catalog.loaded));
    await Promise.all([due && this.fetchCatalog(catalog, resolved.conn), early && catalog.prompt.get(sid, resolved.conn.client)]);
    return catalog;
  }

  private async fetchCatalog(catalog: PackCatalog, conn: Connection): Promise<void> {
    // Set before the fetch: a failed refresh waits a full TTL before the next.
    catalog.fetchedAt = performance.now();
    let list: Awaited<ReturnType<ContextClient['getContextPackList']>>;
    try {
      list = await conn.client.getContextPackList(this.agentId);
    } catch (error) {
      this.log.warn(`[${this.name}] context pack list fetch failed; keeping the current catalog: ${describe(error)}`);
      catalog.fetchFailed();
      return;
    }
    if (list) catalog.update(list);
    else catalog.fetchFailed();
  }

  /**
   * The context-pack catalog for `conn`'s org (keyed by its Context Service
   * URL; created on first use, starting from the pinned ids). One fetch
   * serves every user of that org. Without a connection, or before its URL
   * is known, the catalog keyed "".
   */
  async catalogFor(conn: Connection | undefined): Promise<PackCatalog> {
    let key = '';
    if (conn) {
      try {
        key = await conn.client.getBaseUrl();
      } catch {
        // The URL comes from the token exchange; a failed one keeps the shared catalog.
      }
    }
    let catalog = this.catalogs.get(key);
    if (catalog) {
      this.catalogs.delete(key);
    } else {
      catalog = new PackCatalog(this.log);
      if (this.pinnedPackIds.length) catalog.pin(this.pinnedPackIds, this.name);
      while (this.catalogs.size >= MAX_CATALOGS) this.catalogs.delete(this.catalogs.keys().next().value!);
    }
    this.catalogs.set(key, catalog);
    return catalog;
  }

  /**
   * The context-pack instruction (when the catalog lists a pack) and the
   * `[Available context packs]` block (`{}` when empty) for this turn's
   * instructions, as the official adapters add them in either context mode.
   * Refreshes the catalog on the session's first turn and once it is stale.
   */
  async contextPackBlock(resolved: Resolved): Promise<string> {
    const catalog = await this.refreshCatalog(resolved);
    const parts: string[] = [];
    if (catalog.allowedIds.size && resolved.sessionId) parts.push(await catalog.prompt.get(resolved.sessionId, resolved.conn.client));
    parts.push(catalog.block || EMPTY_PACK_LIST);
    return parts.join('\n\n');
  }

  /**
   * Declare the pack tool's ids for every org's catalog. One adapter has one
   * pinned set: a different second set throws (build a second adapter).
   */
  pinPacks(validPackIds: readonly string[], adapter: string): void {
    const next = [...validPackIds];
    // An empty set leaves the pins as they are (Python's pin_context_packs), so a
    // default pack tool built without ids never conflicts with a pinned one.
    if (!next.length) return;
    if (this.pinnedPackIds.length && JSON.stringify(this.pinnedPackIds) !== JSON.stringify(next)) {
      throw new Error(
        `${adapter}: the context-pack tool was already built with pinned ids ${JSON.stringify(this.pinnedPackIds)}; ` +
          `a second set ${JSON.stringify(next)} would change the catalog under the first tool. Build a second adapter for it.`,
      );
    }
    this.pinnedPackIds = next;
    for (const catalog of this.catalogs.values()) catalog.pin(next, adapter);
  }

  /**
   * The context-pack instruction pinned for `sessionId`: the server's copy,
   * fetched on the session's first call through `auth`'s connection, or the
   * bundled `CONTEXT_PACK_INSTRUCTION`. Without `auth`, the bundled text.
   */
  async getContextPackInstruction(sessionId: string, call: CallOptions = {}): Promise<string> {
    if (!call.auth) {
      if (this.connections.closed) throw new Error(`${this.name}: the adapter is closed`);
      return CONTEXT_PACK_INSTRUCTION;
    }
    const { conn } = await this.resolve(sessionId, call, false);
    return (await this.catalogFor(conn)).prompt.get(sessionId, conn.client);
  }
}

/**
 * Base for adapters built on `ContextRuntime`: the shared constructor and the
 * read / mode / lifecycle surface every adapter exposes.
 */
export abstract class RuntimeAdapter {
  readonly runtime: ContextRuntime;

  protected constructor(name: string, agentType: string, opts: AdapterOptions) {
    this.runtime = new ContextRuntime(name, agentType, opts);
  }

  get agentId(): string {
    return this.runtime.agentId;
  }

  get contextMode(): ContextMode {
    return this.runtime.contextMode;
  }

  setContextMode(mode: ContextMode): void {
    this.runtime.setContextMode(mode);
  }

  /** The conversation's context. Without `sessionId`, the owner's last-written session. */
  getContext(sessionId: string | undefined, call: CallOptions): Promise<ContextResponse | undefined> {
    return this.runtime.getContext(sessionId, call);
  }

  /** The context-pack instruction pinned for the session (server copy, else bundled). */
  getContextPackInstruction(sessionId: string, call: CallOptions = {}): Promise<string> {
    return this.runtime.getContextPackInstruction(sessionId, call);
  }

  /** Opt-in system-prompt text teaching the agent when to reach for the recall tool. */
  contextSystemPromptGuidance(toolName: string = RECALL_TOOL_NAME): string {
    return memorySystemPromptGuidance(toolName);
  }

  /** Forget the session's local state and drain its deliveries; frees the id. */
  endSession(sessionId: string): Promise<void> {
    return this.runtime.endSession(sessionId);
  }

  /** Close `auth`'s connection. Final: the auth, and hooks or tools built with it, stop working. */
  release(auth: PerCallAuth): Promise<void> {
    return this.runtime.release(auth);
  }

  /** Drain pending deliveries and close every connection. Call on shutdown. */
  close(): Promise<void> {
    return this.runtime.close();
  }
}

export function normalizeContextMode(mode: string): ContextMode {
  const normalized = String(mode).trim().toLowerCase();
  if (normalized !== 'auto' && normalized !== 'manual') {
    throw new Error(`contextMode must be one of "auto", "manual"; got ${JSON.stringify(mode)}`);
  }
  return normalized;
}

/** Interaction id for one turn: `turn-` + 12 hex characters (both SDKs). */
export function newTurnId(): string {
  return `turn-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/** Render a GET /context payload as a prompt block (empty when there is none). */
export function defaultContextFormatter(context: ContextResponse): string {
  const entries = context.userContext ?? [];
  if (!entries.length) return '';
  const lines = ['[Context from prior conversations]'];
  for (const entry of entries) {
    const content = typeof entry.entry === 'object' ? JSON.stringify(entry.entry, null, 2) : String(entry.entry ?? '');
    lines.push(`- [${entry.sourceType ?? 'Unknown'}] ${content}`);
  }
  return lines.join('\n');
}

function hasContext(context: ContextResponse | undefined): boolean {
  return Array.isArray(context?.userContext) && context.userContext.length > 0;
}

export function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
