// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import type {
  AddEntriesRequest,
  ContextResponse,
  CreateConversationRequest,
  CreateSessionRequest,
  GetConversationRequest,
  MemoryEntry,
  MemoryWriteResponse,
  OwnerType,
  Participant,
  SessionSummary,
} from './api-types.ts';
import type { TokenProvider } from './auth.ts';
import { ApiError, type Operation, type RequestOptions, Transport } from './generated/_/index.ts';
import { bind, type Client } from './generated/client.ts';
import { IngestionError, MAX_RETRIES, isRetryable, isTimeout, retryDelayMs, statusError } from './retry.ts';

/** A bearer token: a fixed string or a provider (e.g. `ContextAuth`) that can refresh after a 401. */
export type AceAuth = string | TokenProvider;

export interface ContextClientOptions {
  auth: AceAuth;
  /** Beacon base URL. Optional with `ContextAuth`, which discovers it during the exchange. */
  baseUrl?: string;
  dataspace?: string;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Ingestion-side identity headers. */
export interface Caller {
  ownerId: string;
  agentId: string;
}

/** Filters shared by the paginated conversation and session lists. */
export interface ListFilters {
  /** Sent on every list call (the docs require it with owner_id). Default "individual". */
  ownerType?: OwnerType;
  status?: string;
  /** Free-form; the service does not publish the grammar. */
  timeRange?: string;
  /** Projected fields, sent as repeated `fields=` params. */
  fields?: string[];
  participantId?: string;
  /** Upper bound on pages followed via `nextPageToken`. Default 100. */
  maxPages?: number;
}

export interface GetConversationOptions {
  /** Sent only when given (optional on this endpoint). */
  ownerType?: OwnerType;
  sessionId?: string;
  participantId?: string;
  /** The previous response's `nextPageToken`. */
  pageToken?: string;
}

/** Profile partition for the memory endpoints. `Caller.ownerId` travels as `profile_id`. */
export interface MemoryScope {
  /** Sent as `profile_type`. Default "individual". */
  ownerType?: OwnerType;
  /** Default "PROFILE_FACT". */
  category?: string;
}

export interface ListMemoryOptions extends MemoryScope {
  pageSize?: number;
  isUnified?: boolean;
  includeMetadata?: boolean;
  /** Upper bound on pages followed via `nextPageToken`. Default 100. */
  maxPages?: number;
}

export interface MemoryUpdate {
  memoryId: string;
  content: string;
}

/** `GET /context` query in wire names, as the Python SDK sends it. */
export interface ContextQuery {
  conversation_id: string;
  agent_id: string;
  owner_id?: string;
  owner_type?: OwnerType;
  mode?: 'fast' | 'deep';
  query?: string;
  latency_sensitivity?: 'low' | 'medium' | 'high';
  token_budget?: number;
}

/** `POST /context` (context pack) body in wire names. */
export interface ContextPackBody {
  agent_id: string;
  conversation_id: string;
  owner_id: string;
  owner_type?: OwnerType;
  context_pack: string;
  params?: Record<string, unknown>;
  /** Pins the read to this pack revision; see `versionMismatchEntry` for the answer when it is stale. */
  context_pack_version?: number | null;
}

/** Statuses that mean the server has no such prompt (until a redeploy): not published, or the endpoint is gone. */
const PROMPT_MISS_STATUSES = new Set([404, 410]);

const MAX_PAGES = 100;

/**
 * Hand-written edge around the generated client: auth, base-URL discovery,
 * one re-auth on 401, timeouts, and non-2xx → `IngestionError`. Counterpart of
 * the Python `AsyncIngestionClient` + `AsyncRetrievalClient` pair; one instance
 * is shared by every conversation an adapter handles.
 */
export class ContextClient {
  readonly dataspace: string;
  private readonly auth: AceAuth;
  private readonly timeoutMs: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly baseUrl?: string;
  private resolvedBaseUrl?: Promise<string>;
  private discoveredBaseUrl?: string;

  constructor(opts: ContextClientOptions) {
    if (opts.baseUrl !== undefined && !/^https?:\/\//.test(opts.baseUrl)) {
      throw new Error(`baseUrl must start with 'https://' or 'http://'; got ${opts.baseUrl}`);
    }
    if (opts.baseUrl === undefined && !hasBaseUrl(opts.auth)) {
      throw new Error('baseUrl is required unless auth is a ContextAuth (which discovers it)');
    }
    this.auth = opts.auth;
    this.baseUrl = opts.baseUrl?.replace(/\/+$/, '');
    this.dataspace = opts.dataspace ?? 'default';
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetch;
  }

  // ── Ingestion (no retry here; SessionManager owns the write retry policy) ──

  createConversation(caller: Caller, body: CreateConversationRequest) {
    return this.write(this.writeHeaders(caller), (api, o) => api.conversations.create(body, o));
  }

  createSession(caller: Caller, conversationId: string, body: CreateSessionRequest) {
    return this.write(this.writeHeaders(caller), (api, o) => api.sessions.create({ conversationId, ...body }, o));
  }

  addParticipants(caller: Caller, conversationId: string, sessionId: string, participants: Participant[]) {
    return this.write(this.writeHeaders(caller), (api, o) => api.sessions.addParticipants({ conversationId, sessionId, participants }, o));
  }

  addEntries(caller: Caller, conversationId: string, body: AddEntriesRequest) {
    return this.write(this.writeHeaders(caller), (api, o) => api.conversations.addEntries({ conversationId, ...body }, o));
  }

  /** Close one session. Extraction may follow (202); the call does not wait for it. */
  closeSession(caller: Caller, conversationId: string, sessionId: string) {
    return this.write(this.writeHeaders(caller), (api, o) => api.sessions.close({ conversationId, sessionId }, o));
  }

  /** Close a conversation and its remaining sessions. */
  closeConversation(caller: Caller, conversationId: string) {
    return this.write(this.writeHeaders(caller), (api, o) => api.conversations.close({ conversationId }, o));
  }

  // ── Memory writes ──
  // Not retried: a create replayed after an ambiguous failure (timeout, 5xx)
  // can add a duplicate, and an update returns a NEW id, so a replay targets an
  // id that may already be gone. Only the unambiguous 401 is re-sent once, by
  // `call`. Reconcile with `listMemory` before retrying yourself.

  /** Add memories to the owner's profile. An empty list is a no-op. */
  async createMemories(caller: Caller, contents: string[], scope: MemoryScope = {}): Promise<MemoryWriteResponse> {
    if (!contents.length) return { memories: [] };
    return this.writeMemories(
      caller,
      contents.map((content) => ({ content })),
      scope,
    );
  }

  /**
   * Replace memories by id. Each returned `memoryId` is NEW and supersedes the
   * one sent; store it for later calls. An empty list is a no-op.
   */
  async updateMemories(caller: Caller, updates: MemoryUpdate[], scope: MemoryScope = {}): Promise<MemoryWriteResponse> {
    if (!updates.length) return { memories: [] };
    // Without an id the same body shape is a create, which would duplicate the memory.
    if (updates.some((u) => !u.memoryId)) throw new Error('updateMemories: every update needs a memoryId');
    return this.writeMemories(
      caller,
      updates.map(({ memoryId, content }) => ({ memoryId, content })),
      scope,
    );
  }

  /**
   * Delete memories by id (enumerate with `listMemory`; there is no wildcard).
   * An empty list is a no-op. Retried like the reads, as the Python SDK does:
   * deleting the same ids twice leaves the same tombstones.
   */
  async deleteMemory(caller: Caller, memoryIds: string[], scope: MemoryScope = {}): Promise<MemoryWriteResponse> {
    if (!memoryIds.length) return { statusCode: 'deleted', memories: [] };
    const data = await this.read({ agent_id: caller.agentId }, (api, o) =>
      api.memory.delete({ ...this.profile(caller, scope), memories: memoryIds.map((memoryId) => ({ memoryId })) }, o),
    );
    return data ?? {};
  }

  // ── Reads (transient failures retried with the shared backoff) ──

  /**
   * The conversation's live context. `POST /context` with the four identifier
   * fields, as the Python SDK sends it (`GetContextRequest`). The published
   * `GET /context` takes the optional `mode`, `query`, `latency_sensitivity`
   * and `token_budget`, which the POST body does not allow, so a query that
   * sets any of them is sent as that GET.
   */
  async getContext(query: ContextQuery): Promise<ContextResponse> {
    const published = [query.mode, query.query, query.latency_sensitivity, query.token_budget].some((v) => v !== undefined);
    const data = await this.read(this.contextHeaders(query.agent_id), (api, o, transport) =>
      published
        ? api.context.get(
            {
              conversationId: query.conversation_id,
              agentId: query.agent_id,
              ownerId: query.owner_id,
              ownerType: query.owner_type,
              mode: query.mode,
              query: query.query,
              latencySensitivity: query.latency_sensitivity,
              tokenBudget: query.token_budget,
            },
            o,
          )
        : transport.send<ContextResponse>(
            CONTEXT_POST,
            {
              conversation_id: query.conversation_id,
              owner_id: query.owner_id,
              agent_id: query.agent_id,
              owner_type: query.owner_type ?? 'individual',
            },
            o,
          ),
    );
    return data ?? {};
  }

  /** PREVIEW pack read. A deep fan-out, so callers pass a longer `timeoutMs`. */
  async getContextPack(body: ContextPackBody, timeoutMs?: number): Promise<Record<string, unknown>> {
    // owner_id is a trust boundary: always bound from the request's owner, never
    // from caller-supplied params (which may come from the model).
    const data = await this.read(
      this.contextHeaders(body.agent_id),
      (api, o) =>
        api.context.getPack(
          {
            agentId: body.agent_id,
            conversationId: body.conversation_id,
            ownerId: body.owner_id,
            ownerType: body.owner_type,
            contextPack: body.context_pack,
            params: { ...body.params, owner_id: body.owner_id },
            ...(Number.isInteger(body.context_pack_version) ? { contextPackVersion: body.context_pack_version! } : {}),
          },
          o,
        ),
      timeoutMs,
      { retryTimeout: false },
    );
    return data ?? {};
  }

  /**
   * GET /api/v1/agentic/prompts/system/{promptType}: the plain-text prompt the
   * server publishes for `promptType` (e.g. `SYSTEM_PROMPT_TYPE_CONTEXT_PACK`).
   * `undefined` when the server definitively has none (404, 410); throws for
   * anything else after the shared retry budget, including a 200 that is an
   * HTML page (a gateway's login page, not a prompt). Tenant-neutral: the call
   * carries only `Authorization`. Hand-written: Forge skips text/plain responses.
   */
  async getSystemPrompt(promptType: string): Promise<string | undefined> {
    const baseUrl = await this.baseUrlOnce();
    const url = `${baseUrl}/api/v1/agentic/prompts/system/${encodeURIComponent(promptType)}`;
    const fetchImpl = this.fetchImpl ?? fetch;
    let refreshed = false;
    for (let attempt = 0; ;) {
      try {
        const token = typeof this.auth === 'string' ? this.auth : await this.auth.getToken();
        const res = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (PROMPT_MISS_STATUSES.has(res.status)) return undefined;
        // A 401 gets one token refresh that does not use up a retry.
        if (res.status === 401 && !refreshed && typeof this.auth !== 'string' && this.auth.invalidate) {
          refreshed = true;
          this.auth.invalidate();
          continue;
        }
        const text = await res.text();
        if (!res.ok) throw statusError(res, text);
        if ((res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
          throw new IngestionError(502, 'system prompt endpoint returned an HTML page');
        }
        return text || undefined;
      } catch (error) {
        // 400/403/405/415 are transient here too: misrouted traffic, deploy skew, policy propagation.
        const transient = error instanceof IngestionError && [400, 403, 405, 415].includes(error.statusCode);
        if ((!transient && !isRetryable(error)) || attempt >= MAX_RETRIES) throw error;
        await new Promise((r) => setTimeout(r, retryDelayMs(attempt, error)));
        attempt++;
      }
    }
  }

  /**
   * PREVIEW. Every context pack the agent may use, following `hasMore` page by
   * page. Each pack has `contextPackId` and `description` (to choose one), plus
   * version, status and `dataNeeds`. An unknown agent gets an empty list.
   */
  async getContextPackList(
    agentId: string,
    opts: { pageSize?: number; page?: number; maxPages?: number } = {},
  ): Promise<{ contextPacks: Record<string, unknown>[] }> {
    const contextPacks: Record<string, unknown>[] = [];
    let page = opts.page ?? 1;
    for (let n = 0; n < (opts.maxPages ?? MAX_PAGES); n++, page++) {
      const data = await this.read(this.contextHeaders(agentId), (api, o) =>
        api.context.listPacks({ agentApiName: agentId, pageSize: opts.pageSize ?? 10, page }, o),
      );
      contextPacks.push(...((data?.contextPacks ?? []) as Record<string, unknown>[]));
      if (!data?.hasMore) break;
    }
    return { contextPacks };
  }

  /** One page of the conversation graph; follow `nextPageToken` with `opts.pageToken`. */
  async getConversation(
    conversationId: string,
    caller: Caller,
    scope: NonNullable<GetConversationRequest['scope']> = 'all',
    opts: GetConversationOptions = {},
  ) {
    const data = await this.read(this.readHeaders(caller), (api, o) =>
      api.conversations.get(
        {
          conversationId,
          ownerId: caller.ownerId,
          ownerType: opts.ownerType,
          scope,
          sessionId: opts.sessionId,
          participantId: opts.participantId,
          pageToken: opts.pageToken,
        },
        o,
      ),
    );
    return (data ?? {}) as Record<string, unknown>;
  }

  /**
   * Every conversation for the owner, following `nextPageToken`. The service
   * has answered with a bare list, `{conversations}` and `{data}`; all are
   * flattened, as in the Python SDK.
   */
  async listConversations(caller: Caller, filters: ListFilters = {}): Promise<Record<string, unknown>[]> {
    return this.pages(filters.maxPages, async (pageToken) => {
      const data = await this.read(this.readHeaders(caller), (api, o) => api.conversations.list(this.listQuery(caller, filters, pageToken), o));
      return { items: normalizeList(data), next: nextToken(data) };
    });
  }

  /**
   * Every session summary of a conversation, following `nextPageToken`. Some
   * orgs leave CLOSED sessions out of this index; `getConversation` has them.
   */
  async listSessions(conversationId: string, caller: Caller, filters: ListFilters = {}): Promise<SessionSummary[]> {
    return this.pages(filters.maxPages, async (pageToken) => {
      const data = await this.read(this.readHeaders(caller), (api, o) =>
        api.sessions.list({ conversationId, ...this.listQuery(caller, filters, pageToken) }, o),
      );
      return { items: data?.sessions ?? [], next: nextToken(data) };
    });
  }

  /** Every stored memory for the owner's profile and category, following `nextPageToken`. */
  async listMemory(caller: Caller, opts: ListMemoryOptions = {}): Promise<MemoryEntry[]> {
    return this.pages(opts.maxPages, async (pageToken) => {
      const data = await this.read(this.readHeaders(caller), (api, o) =>
        api.memory.list(
          {
            ...this.profile(caller, opts),
            pageSize: opts.pageSize ?? 200,
            isUnified: opts.isUnified ?? false,
            includeMetadata: opts.includeMetadata ?? false,
            pageToken,
          },
          o,
        ),
      );
      return { items: data?.memories ?? [], next: nextToken(data) };
    });
  }

  // ── internals ──

  private writeHeaders(caller: Caller): Headers {
    return { dataspace: this.dataspace, owner_id: caller.ownerId, agent_id: caller.agentId };
  }

  /** Context reads carry `agent_id` as a header too, for parity with ingestion (Beacon authz + telemetry). */
  private contextHeaders(agentId: string): Headers {
    return { 'ctx-dataspace-ds_name': this.dataspace, agent_id: agentId };
  }

  private readHeaders(caller: Caller): Headers {
    return { 'x-sfdc-dataspace': this.dataspace, agent_id: caller.agentId };
  }

  private listQuery(caller: Caller, filters: ListFilters, pageToken: string | undefined) {
    return {
      ownerId: caller.ownerId,
      ownerType: filters.ownerType ?? 'individual',
      status: filters.status,
      timeRange: filters.timeRange,
      fields: filters.fields?.length ? filters.fields : undefined,
      participantId: filters.participantId,
      pageToken,
    };
  }

  private profile(caller: Caller, scope: MemoryScope) {
    return {
      profileId: caller.ownerId,
      profileType: scope.ownerType ?? 'individual',
      category: scope.category ?? 'PROFILE_FACT',
    };
  }

  private async writeMemories(caller: Caller, memories: Array<{ memoryId?: string; content: string }>, scope: MemoryScope) {
    const data = await this.call({ agent_id: caller.agentId }, (api, o) => api.memory.write({ ...this.profile(caller, scope), memories }, o));
    return data ?? {};
  }

  /** Follow `nextPageToken` until it runs out or `maxPages` is reached (a guard against a mis-paginating server). */
  private async pages<T>(maxPages = MAX_PAGES, fetchPage: (pageToken: string | undefined) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await fetchPage(pageToken);
      items.push(...result.items);
      pageToken = result.next;
      if (!pageToken) break;
    }
    return items;
  }

  /** A lifecycle write: one attempt (plus the 401 re-auth), with the HTTP status for callbacks. */
  private async write<T>(headers: Headers, fn: Call<T>): Promise<WriteResult<T>> {
    let status = 0;
    const data = await this.call(headers, (api, o, transport) => fn(api, { ...o, onResponse: (r) => (status = r.status) }, transport));
    return { data, status };
  }

  /**
   * A read with the shared retry policy. `retryTimeout: false` (the deep pack
   * read, as Python's `retry_read_timeout=False`): a request that timed out
   * waiting for the answer is not retried, since a retry would wait the whole
   * long timeout again; other transient failures still are.
   */
  private async read<T>(headers: Headers, fn: Call<T>, timeoutMs?: number, opts: { retryTimeout?: boolean } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.call(headers, fn, timeoutMs);
      } catch (error) {
        if (!isRetryable(error) || attempt >= MAX_RETRIES) throw error;
        if (opts.retryTimeout === false && isTimeout(error)) throw error;
        await new Promise((r) => setTimeout(r, retryDelayMs(attempt, error)));
      }
    }
  }

  /** Run one generated-client call; non-2xx → `IngestionError`; one re-auth on 401. */
  async call<T>(headers: Headers, fn: Call<T>, timeoutMs = this.timeoutMs): Promise<T> {
    const baseUrl = await this.baseUrlOnce();
    for (let attempt = 0; ; attempt++) {
      const token = typeof this.auth === 'string' ? this.auth : await this.auth.getToken();
      const transport = new Transport({ baseUrl, token, fetch: this.fetchImpl });
      try {
        return await fn(bind(transport), { headers, signal: AbortSignal.timeout(timeoutMs) }, transport);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error; // network failure / timeout
        if (error.status === 401 && attempt === 0 && typeof this.auth !== 'string' && this.auth.invalidate) {
          this.auth.invalidate();
          continue;
        }
        throw toIngestionError(error);
      }
    }
  }

  /** The Context Service URL: the one given, else the one the auth's token exchange discovered. */
  getBaseUrl(): Promise<string> {
    return this.baseUrlOnce();
  }

  /** The Context Service URL if it is already known (given, or discovered by an earlier call); never starts discovery. */
  knownBaseUrl(): string | undefined {
    return this.baseUrl ?? this.discoveredBaseUrl;
  }

  private baseUrlOnce(): Promise<string> {
    this.resolvedBaseUrl ??= (async () => {
      if (this.baseUrl) return this.baseUrl;
      return (this.discoveredBaseUrl = await (this.auth as TokenProvider & { getBaseUrl(): Promise<string> }).getBaseUrl());
    })().catch((error) => {
      this.resolvedBaseUrl = undefined; // a failed discovery is retried on the next call, not cached
      throw error;
    });
    return this.resolvedBaseUrl;
  }
}

type Headers = Record<string, string>;

/** Result of a lifecycle write: the decoded body (if any) and the HTTP status. */
export interface WriteResult<T> {
  data: T;
  status: number;
}
/** One generated-client call; `transport` sends an operation the spec doesn't model (see {@link CONTEXT_POST}). */
type Call<T> = (api: Client, options: RequestOptions, transport: Transport) => Promise<T>;

/**
 * `POST /context` without a `context_pack`: the context read the Python SDK
 * sends. The spec's `context.getPack` is this same operation, but it requires
 * `owner_id` as Python's `get_context` does, while `ContextQuery` leaves the
 * owner optional (for the GET form), so the base read is declared here; the
 * body is already in wire names.
 */
const CONTEXT_POST: Operation = {
  method: 'POST',
  route: '/api/v1/agentic/context',
  body: 'flat',
  response: null,
  errors: { default: true },
};

/** Forge's `ApiError` → the SDK's `IngestionError(status, body text)`. */
function toIngestionError(error: ApiError): IngestionError {
  const { details } = error;
  return statusError(error.response, typeof details === 'string' ? details : JSON.stringify(details ?? ''));
}

function nextToken(data: unknown): string | undefined {
  const token = data && typeof data === 'object' && !Array.isArray(data) ? (data as { nextPageToken?: unknown }).nextPageToken : undefined;
  return typeof token === 'string' && token ? token : undefined;
}

/** Bare list, `{conversations}`, `{data}`, `{items}` or `{results}` → flat list (Python `_normalize_list_response`). */
function normalizeList(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[];
  if (data && typeof data === 'object') {
    for (const key of ['conversations', 'data', 'items', 'results']) {
      const value = (data as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value as Record<string, unknown>[];
    }
  }
  return [];
}

function hasBaseUrl(auth: AceAuth): boolean {
  return typeof auth === 'object' && typeof (auth as { getBaseUrl?: unknown }).getBaseUrl === 'function';
}
