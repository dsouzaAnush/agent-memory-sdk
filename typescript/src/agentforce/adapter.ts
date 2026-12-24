// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Agentforce adapter (Salesforce Agent API, `einstein/ai-agent/v1`). Port of
 * `agentic_context_agentforce`: `send` per turn, `start` / `end` for the Agent
 * API session, `pushMessages` for exchanges you ran yourself. The record
 * mapping is pinned to test/fixtures/frameworks/agentforce.json.
 *
 * Agentforce runs the agent server-side; your backend drives it over HTTP. The
 * adapter starts the session with Agent Memory context in a context variable,
 * sends each user message, returns the agent's reply and delivers the turn to
 * Agent Memory in the background:
 *
 *   const ace = new AgentforceAdapter({ agentId: 'support-bot', agentforceAgentId: '0Xx...' });
 *   const turn = await ace.send('Where is my order?', { sessionId: 'conv-123', auth });
 *   console.log(turn.text);
 *   await ace.end('conv-123', { auth });
 *   await ace.release(auth); // when this user is done
 *   await ace.close(); // on shutdown: ends live Agentforce sessions, drains delivery
 *
 * As in Python, Agent API sessions are keyed by (Agent Memory session id, auth
 * object). `openSession` / `sendMessage` are the handle-based form of the same
 * calls, kept for callers that hold the session handle themselves.
 *
 * Context: in "auto" mode `openSession` reads the owner's FAST context and sends
 * it as the Text context variable `contextVariable` (default `customer_context`),
 * which the agent must declare as an external Text context variable. Agentforce
 * runs its actions server-side, so the recall tool cannot be answered from here;
 * "manual" mode sends no context.
 *
 * Ids: the Agent Memory session id is the caller's `sessionId`, defaulting to the
 * Agentforce `sessionId`. Event ids are the Agentforce message ids and
 * `{agentforce sessionId}-seq-{sequenceId}-user`, so re-sending a turn with the
 * same `sequenceId` delivers nothing new. The greeting is delivered with the first turn. One
 * POST per turn.
 *
 * Agent API token: by default the Salesforce core token and org instance URL
 * from the session's `auth.getCoreCreds()` (`ContextAuth`, `UserContextAuth`,
 * `ApiKeyAuth`), re-fetched after one 401. The connected app then needs the Agent API scopes
 * `api`, `chatbot_api` and `sfap_api`. Pass `accessToken` (a string or a
 * function returning one) and `instanceUrl` to use other credentials.
 */
import type { CoreCredentials, CoreCredentialsProvider } from '../auth.ts';
import type { AceRecord } from '../models.ts';
// Python re-exports these from agentic_context.
export { CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_TIMEOUT_MS } from '../tool-specs.ts';
import { RuntimeAdapter, defaultContextFormatter, type AdapterOptions, type CallOptions, type ContextFormatter } from '../runtime.ts';

/** The Agent API base URL (formerly `AGENT_API_BASE_URL`). */
export const AGENT_API = 'https://api.salesforce.com/einstein/ai-agent/v1';
/** The agent's Text context variable for Agent Memory context (formerly `DEFAULT_CONTEXT_VARIABLE`). */
export const CONTEXT_VARIABLE = 'customer_context';
/**
 * Message types whose `message` is text the agent said to the user: every
 * response type whose schema has a `message` string in the Agent API spec
 * (developer.salesforce.com/static/genai/agentforce/agent-api/agents.yaml).
 * Escalate has none. The same set as Python's adapter.
 */
export const AGENT_TEXT_TYPES: ReadonlySet<string> = new Set(['Inform', 'Inquire', 'Confirm', 'Failure']);

type Obj = Record<string, any>;

/** An Agent API start-session / send-message / end-session response body. */
export interface AgentApiResponse {
  sessionId?: string;
  messages?: Obj[];
  [key: string]: unknown;
}

export type AgentApiVariable = { name: string; type: string; value: unknown };
export type AgentApiVariables = Record<string, string | number | boolean> | AgentApiVariable[];

export class AgentforceError extends Error {
  override name = 'AgentforceError';
  constructor(
    readonly statusCode: number,
    readonly body: string,
    operation = '',
  ) {
    super(`${operation ? `Agentforce ${operation} failed` : 'Agentforce request failed'}: HTTP ${statusCode}: ${body.slice(0, 500)}`);
  }
}

// ── Pure mapping ──

const isAgentText = (m: unknown): m is Obj =>
  !!m &&
  typeof m === 'object' &&
  AGENT_TEXT_TYPES.has((m as Obj).type) &&
  typeof (m as Obj).message === 'string' &&
  (m as Obj).message !== '' &&
  (m as Obj).isContentSafe !== false;

/** The messages of a response that carry the agent's text, in order. `isContentSafe: false` ones are left out. */
export function agentMessages(response: AgentApiResponse | null | undefined): Obj[] {
  return (response?.messages ?? []).filter(isAgentText);
}

/** The agent's reply in a response: its text messages joined by newlines. */
export function replyText(response: AgentApiResponse | null | undefined): string {
  return agentMessages(response)
    .map((m) => m.message as string)
    .join('\n');
}

export interface RecordsFromAgentApiInput {
  /** Agent Memory session id. */
  sessionId: string;
  /** Agent Memory agent id. */
  agentId: string;
  agentforceSessionId: string;
  ownerId?: string | null;
  /** The user's message; omit for a start-session response (the greeting). */
  userText?: string | null;
  /** 0 for the greeting. */
  sequenceId?: number;
  /** Stamp of the user record. Defaults to now. */
  sentAt?: Date | string;
  /** Stamp of the agent records. Defaults to `sentAt`, never earlier. */
  receivedAt?: Date | string | null;
}

/**
 * Pure mapping of one Agent API exchange to records: one turn, interaction
 * `{agentforceSessionId}-seq-{n}`, the user record (`...-seq-{n}-user`) at
 * `sentAt`, each agent text message (id: its Agentforce id) at `receivedAt`.
 * Progress, chunk, end-of-session, failure and unsafe messages are skipped.
 */
export function recordsFromAgentApi(response: AgentApiResponse | null | undefined, input: RecordsFromAgentApiInput): AceRecord[] {
  const sequenceId = input.sequenceId ?? 0;
  const sent = new Date(input.sentAt ?? Date.now());
  const received = new Date(Math.max(sent.getTime(), input.receivedAt ? new Date(input.receivedAt).getTime() : 0));
  const turn = `${input.agentforceSessionId}-seq-${sequenceId}`;
  const base = {
    session_id: input.sessionId,
    agent_id: input.agentId,
    interaction_id: turn,
    metadata: { agentforce_session_id: input.agentforceSessionId },
  };
  const records: AceRecord[] = [];
  if (input.userText) {
    records.push({
      ...base,
      event_id: `${turn}-user`,
      event_type: 'user_message',
      participant_id: input.ownerId || 'default',
      content: input.userText,
      timestamp: sent,
    });
  }
  (response?.messages ?? []).forEach((message, i) => {
    if (!isAgentText(message)) return;
    records.push({
      ...base,
      // A message without an id is named by its position in the response.
      event_id: message.id || `${turn}-agent-${i}`,
      event_type: 'agent_response',
      participant_id: input.agentId,
      content: message.message,
      timestamp: received,
    });
  });
  return records;
}

// ── Session handle and reply ──

/** A live Agentforce session and the Agent Memory conversation it writes to. */
export interface AgentforceSession {
  agentforceSessionId: string;
  /** Agent Memory session id. */
  sessionId: string;
  /** The end user's auth and owner, as `openSession` got them. */
  call: CallOptions;
  /** The owner's participant id. */
  ownerId: string;
  externalSessionKey: string;
  /** The agent's opening text ("" when it sent none). */
  greeting: string;
  /** The context sent in the context variable ("" when none was sent). */
  context: string;
  nextSequenceId: number;
  /** Greeting records, delivered with the first turn. */
  pending: AceRecord[];
}

export interface AgentforceReply {
  /** Text messages joined by newlines; "" when the agent sent none. */
  text: string;
  /** Every message of the response, as the Agent API sent them. */
  messages: Obj[];
  /** Records handed to Agent Memory for this turn (empty if mapping failed). */
  records: AceRecord[];
  sequenceId: number;
}

/**
 * One Agent API exchange from `send`: the reply text, the raw `messages` and
 * the Agent API session it ran in. `ended` is set when Agentforce closed the
 * session (a `SessionEnded` message); `escalated` when it handed off
 * (an `Escalate` message). Python's `AgentforceTurn`.
 */
export interface AgentforceTurn {
  text: string;
  sessionId: string;
  agentforceSessionId: string;
  messages: Obj[];
  ended: boolean;
  escalated: boolean;
  /** Records handed to Agent Memory for this turn. */
  records: AceRecord[];
}

/** Per-call Agent API options for `start` / `send` / `end`. */
export interface AgentApiCallOptions extends CallOptions {
  /** Agent API bearer token for this call (Python's `agentforce_token`). Default: the adapter's `accessToken`, else the auth's core token. */
  agentforceToken?: string;
}

export interface StartOptions extends AgentApiCallOptions {
  /** Extra context variables for the session start. */
  variables?: AgentApiVariables;
  /** Override the adapter's Agentforce agent id for this session. */
  agentforceAgentId?: string;
  formatter?: ContextFormatter;
}

export interface SendOptions extends StartOptions {
  /** Agent Memory session id (the conversation). */
  sessionId: string;
}

export interface OpenSessionOptions extends CallOptions {
  /** Agent Memory session id. Default: the Agentforce `sessionId`. */
  sessionId?: string;
  /** Extra context variables: `{ name: value }` or Agent API `{ name, type, value }` items. */
  variables?: AgentApiVariables;
  externalSessionKey?: string;
  formatter?: ContextFormatter;
  /** Override the adapter's Agentforce agent id for this session. */
  agentforceAgentId?: string;
  /** Agent API bearer token for this call. */
  agentforceToken?: string;
}

export type AccessTokenSource = string | (() => string | Promise<string>);

export interface AgentforceAdapterOptions extends AdapterOptions {
  /** The Agentforce agent id (`0Xx...`). */
  agentforceAgentId: string;
  /** The org's My Domain origin (`instanceConfig.endpoint`). Default: from the session auth's `getCoreCreds()`. */
  instanceUrl?: string;
  /** Agent API bearer token, or a function called before every request. Default: the core token from the session's auth. */
  accessToken?: AccessTokenSource;
  /** External Text context variable that receives Agent Memory context; `null` never sends context. */
  contextVariable?: string | null;
  /** Agent API `bypassUser`. Default true. */
  bypassUser?: boolean;
  agentApiBaseUrl?: string;
  /** Agent API request timeout. Default 120 s (agent turns can be slow). */
  agentApiTimeoutMs?: number;
}

function variables(values: AgentApiVariables | undefined): AgentApiVariable[] {
  if (!values) return [];
  if (Array.isArray(values)) return values.map((v) => ({ ...v }));
  return Object.entries(values).map(([name, value]) => ({
    name,
    type: typeof value === 'boolean' ? 'Boolean' : typeof value === 'number' ? 'Number' : 'Text',
    value,
  }));
}

/** `https://{host}` only: no http, userinfo, path, query or fragment. */
function httpsOrigin(value: string, what: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} must be an absolute https:// URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname.replace(/\//g, '') || url.search || url.hash) {
    throw new Error(`${what} must be an https:// origin with no credentials, path, query or fragment`);
  }
  return url.origin;
}

function isCoreProvider(auth: unknown): auth is CoreCredentialsProvider {
  return !!auth && typeof auth === 'object' && typeof (auth as CoreCredentialsProvider).getCoreCreds === 'function';
}

/** Agentforce adapter — one instance per Agentforce agent, many sessions. */
export class AgentforceAdapter extends RuntimeAdapter {
  readonly agentforceAgentId: string;
  readonly instanceUrl?: string;
  readonly contextVariable: string | null;
  readonly bypassUser: boolean;
  readonly agentApiBaseUrl: string;
  private readonly accessToken?: AccessTokenSource;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly live = new Map<string, AgentforceSession>();
  // Python's `_open`: Agent Memory session id -> auth object -> live session.
  private readonly open = new Map<string, Map<unknown, AgentforceSession>>();

  constructor({
    agentforceAgentId,
    instanceUrl,
    accessToken,
    contextVariable = CONTEXT_VARIABLE,
    bypassUser = true,
    agentApiBaseUrl = AGENT_API,
    agentApiTimeoutMs = 120_000,
    ...opts
  }: AgentforceAdapterOptions) {
    if (!agentforceAgentId) throw new Error('agentforceAgentId must be non-empty');
    super('AgentforceAdapter', 'Agentforce', opts);
    this.agentforceAgentId = agentforceAgentId;
    this.instanceUrl = instanceUrl ? httpsOrigin(instanceUrl, 'instanceUrl') : undefined;
    const base = new URL(agentApiBaseUrl);
    if (base.protocol !== 'https:' || base.username || base.password) throw new Error('agentApiBaseUrl must be an https:// URL with no credentials');
    this.agentApiBaseUrl = agentApiBaseUrl.replace(/\/+$/, '');
    this.accessToken = accessToken;
    this.contextVariable = contextVariable;
    this.bypassUser = bypassUser;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = agentApiTimeoutMs;
  }

  /** Map one exchange with this adapter's agent id (see `recordsFromAgentApi`). */
  recordsFromAgentApi(response: AgentApiResponse, input: Omit<RecordsFromAgentApiInput, 'agentId'>): AceRecord[] {
    return recordsFromAgentApi(response, { ...input, agentId: this.agentId });
  }

  /**
   * Start an Agentforce session for `auth`'s end user, seeded with their
   * Agent Memory context. The context read is best-effort. Throws
   * `AgentforceError` if the Agent API refuses.
   */
  async openSession(opts: OpenSessionOptions): Promise<AgentforceSession> {
    const key = opts.externalSessionKey ?? crypto.randomUUID();
    const call: CallOptions = { auth: opts.auth, ownerId: opts.ownerId };
    const { owner } = await this.runtime.resolve(opts.sessionId ?? key, call, false);
    const context = await this.context(opts.sessionId ?? key, call, opts.formatter);
    let vars = variables(opts.variables);
    if (context && this.contextVariable) {
      vars = vars.filter((v) => v.name !== this.contextVariable);
      vars.push({ name: this.contextVariable, type: 'Text', value: context });
    }
    const creds = await this.credentials(call, opts.agentforceToken);
    const agent = opts.agentforceAgentId || this.agentforceAgentId;
    const body: Obj = {
      externalSessionKey: key,
      instanceConfig: { endpoint: creds.instanceUrl },
      bypassUser: this.bypassUser,
      streamingCapabilities: { chunkTypes: ['Text'] },
    };
    if (vars.length) body.variables = vars;
    const sentAt = new Date();
    const data = await this.call('POST', `/agents/${encodeURIComponent(agent)}/sessions`, 'start session', {
      body,
      creds,
      call,
      token: opts.agentforceToken,
    });
    const afId = data.sessionId;
    if (typeof afId !== 'string' || !afId) throw new AgentforceError(200, 'start-session response has no sessionId', 'start session');
    const sessionId = opts.sessionId ?? afId;
    const session: AgentforceSession = {
      agentforceSessionId: afId,
      sessionId,
      call,
      ownerId: owner,
      externalSessionKey: key,
      greeting: replyText(data),
      context,
      nextSequenceId: 1,
      pending: [],
    };
    try {
      session.pending = this.recordsFromAgentApi(data, {
        sessionId,
        agentforceSessionId: afId,
        ownerId: owner,
        sequenceId: 0,
        sentAt,
        receivedAt: new Date(),
      });
    } catch (error) {
      this.runtime.log.warn(`[AgentforceAdapter] mapping the greeting failed; the session is unaffected: ${String(error)}`);
    }
    this.live.set(afId, session);
    return session;
  }

  /**
   * Send one user message and resolve to the agent's reply. The turn (with the
   * greeting, on the first one) is delivered to Agent Memory in the background and never
   * fails the turn. Pass a previous `sequenceId` to re-send that turn (same event
   * ids, so it isn't delivered again). Throws `AgentforceError` if the Agent API refuses; nothing is ingested then.
   */
  async sendMessage(
    session: AgentforceSession | string,
    text: string,
    opts: { variables?: AgentApiVariables; sequenceId?: number; agentforceToken?: string } = {},
  ): Promise<AgentforceReply> {
    const live = this.session(session);
    const sequenceId = opts.sequenceId ?? live.nextSequenceId;
    live.nextSequenceId = Math.max(live.nextSequenceId, sequenceId + 1);
    const body: Obj = { message: { sequenceId, type: 'Text', text } };
    if (opts.variables) body.variables = variables(opts.variables);
    const sentAt = new Date();
    const data = await this.call('POST', `/sessions/${encodeURIComponent(live.agentforceSessionId)}/messages`, 'send message', {
      body,
      call: live.call,
      token: opts.agentforceToken,
    });
    const receivedAt = new Date();
    const pending = live.pending;
    live.pending = [];
    const records = await this.runtime.track(
      this.runtime.ingestTurn(
        live.sessionId,
        (owner) => [
          ...pending,
          ...this.recordsFromAgentApi(data, {
            sessionId: live.sessionId,
            agentforceSessionId: live.agentforceSessionId,
            ownerId: owner,
            userText: text,
            sequenceId,
            sentAt,
            receivedAt,
          }),
        ],
        live.call,
      ),
    );
    const messages = (data.messages ?? []).filter((m): m is Obj => !!m && typeof m === 'object');
    return { text: replyText(data), messages, records, sequenceId };
  }

  /**
   * End an Agentforce session (`DELETE`, reason `UserRequest`) and drain its
   * Agent Memory deliveries. Takes the handle or its Agentforce `sessionId`;
   * given an Agent Memory session id ends every live session writing to it.
   * Agent Memory state is dropped once no live session uses it. Throws `AgentforceError` if
   * the end is refused; local state is cleaned up either way.
   */
  override async endSession(session: AgentforceSession | string): Promise<void> {
    let targets: AgentforceSession[];
    let aceId: string;
    if (typeof session !== 'string') {
      targets = this.live.has(session.agentforceSessionId) ? [session] : [];
      aceId = session.sessionId;
    } else if (this.live.has(session)) {
      targets = [this.live.get(session)!];
      aceId = targets[0]!.sessionId;
    } else {
      aceId = session;
      targets = [...this.live.values()].filter((s) => s.sessionId === aceId);
    }
    const errors: unknown[] = [];
    for (const target of targets) {
      try {
        await this.deleteSession(target, 'UserRequest');
      } catch (error) {
        errors.push(error);
      }
    }
    if (![...this.live.values()].some((s) => s.sessionId === aceId)) await super.endSession(aceId);
    if (errors.length) throw errors[0];
  }

  // ── Python-shaped turns: sessions keyed by (Agent Memory session id, auth) ──

  /**
   * Open the Agent API session for this conversation and user, with the
   * context in the agent's variable. `send` calls this for you. Returns the
   * Agent API session id; an already open one is reused.
   */
  async start(sessionId: string, opts: StartOptions = {}): Promise<string> {
    const existing = this.open.get(sessionId)?.get(opts.auth);
    if (existing) return existing.agentforceSessionId;
    const session = await this.openSession({ ...opts, sessionId });
    if (!this.open.has(sessionId)) this.open.set(sessionId, new Map());
    this.open.get(sessionId)!.set(opts.auth, session);
    return session.agentforceSessionId;
  }

  /**
   * Send one user message and post the turn (best-effort: a failed post is
   * logged, never thrown). Opens the Agent API session on the first turn;
   * `variables` pass through on this message. Throws `AgentforceError` if the
   * Agent API refuses.
   */
  async send(text: string, opts: SendOptions): Promise<AgentforceTurn> {
    if (!text || !text.trim()) throw new Error('AgentforceAdapter.send needs text');
    const { sessionId, variables: messageVariables, ...startOpts } = opts;
    await this.start(sessionId, startOpts);
    const session = this.open.get(sessionId)!.get(opts.auth)!;
    const reply = await this.sendMessage(session, text, { variables: messageVariables, agentforceToken: opts.agentforceToken });
    const ended = reply.messages.some((m) => m.type === 'SessionEnded');
    if (ended) this.forget(session);
    return {
      text: reply.text,
      sessionId,
      agentforceSessionId: session.agentforceSessionId,
      messages: reply.messages,
      ended,
      escalated: reply.messages.some((m) => m.type === 'Escalate'),
      records: reply.records,
    };
  }

  /**
   * End this user's Agent API session for the conversation (the Agent Memory
   * conversation stays open for later sessions). A no-op when none is open.
   */
  async end(sessionId: string, opts: AgentApiCallOptions & { reason?: string } = {}): Promise<void> {
    const session = this.open.get(sessionId)?.get(opts.auth);
    if (session) await this.deleteSession(session, opts.reason ?? 'UserRequest', opts.agentforceToken);
  }

  /** The Agent API session id open for this conversation and auth, if any. */
  agentforceSessionId(sessionId: string, { auth }: { auth?: CallOptions['auth'] } = {}): string | undefined {
    return this.open.get(sessionId)?.get(auth)?.agentforceSessionId;
  }

  /** Records for one Agent API exchange you ran yourself. Pure. */
  snapshot(
    sessionId: string,
    messages: Obj[] = [],
    { userText, turnId, ownerId }: { userText?: string | null; turnId?: string; ownerId?: string | null } = {},
  ): AceRecord[] {
    return this.recordsFromAgentApi(
      { messages },
      { sessionId, agentforceSessionId: turnId ?? crypto.randomUUID().replaceAll('-', ''), ownerId, userText, sequenceId: 0 },
    );
  }

  /** Post one Agent API exchange you ran yourself: the user's text and the response's `messages`. */
  async pushMessages(sessionId: string, messages: Obj[], opts: { userText?: string | null; turnId?: string } & CallOptions = {}): Promise<void> {
    const turnId = opts.turnId ?? crypto.randomUUID().replaceAll('-', '');
    const call: CallOptions = { auth: opts.auth, ownerId: opts.ownerId };
    await this.runtime.track(
      this.runtime.ingestTurn(
        sessionId,
        (owner) => this.recordsFromAgentApi({ messages }, { sessionId, agentforceSessionId: turnId, ownerId: owner, userText: opts.userText, sequenceId: 0 }),
        call,
      ),
    );
  }

  /** Forget this user's Agent API sessions, then release their Agent Memory state. */
  override async release(auth: NonNullable<CallOptions['auth']>): Promise<void> {
    for (const [sessionId, byAuth] of this.open) {
      const session = byAuth.get(auth);
      if (session) this.live.delete(session.agentforceSessionId);
      byAuth.delete(auth);
      if (!byAuth.size) this.open.delete(sessionId);
    }
    await super.release(auth);
  }

  /** Sessions started and not yet ended. */
  liveSessions(): AgentforceSession[] {
    return [...this.live.values()];
  }

  /** End every live Agentforce session, then drain Agent Memory delivery. */
  override async close(): Promise<void> {
    await Promise.allSettled([...this.live.values()].map((s) => this.endSession(s)));
    await super.close();
  }

  // ── internals ──

  /** Drop a live session from both indexes. */
  private forget(session: AgentforceSession): void {
    this.live.delete(session.agentforceSessionId);
    for (const [sessionId, byAuth] of this.open) {
      for (const [auth, s] of byAuth) if (s === session) byAuth.delete(auth);
      if (!byAuth.size) this.open.delete(sessionId);
    }
  }

  /** `DELETE` the Agent API session with `reason`; local state is dropped first, either way. */
  private async deleteSession(session: AgentforceSession, reason: string, token?: string): Promise<void> {
    this.forget(session);
    await this.call('DELETE', `/sessions/${encodeURIComponent(session.agentforceSessionId)}`, 'end session', {
      headers: { 'x-session-end-reason': reason },
      call: session.call,
      token,
    });
  }

  private session(session: AgentforceSession | string): AgentforceSession {
    const id = typeof session === 'string' ? session : session.agentforceSessionId;
    const live = this.live.get(id);
    if (!live) throw new Error(`no live Agentforce session ${JSON.stringify(id)}; openSession() first (or it was ended)`);
    return live;
  }

  private async context(readId: string, call: CallOptions, formatter?: ContextFormatter): Promise<string> {
    if (!this.contextVariable || this.contextMode !== 'auto') return '';
    const context = await this.runtime.read(await this.runtime.resolve(readId, call, false));
    if (!context) return '';
    try {
      return (formatter ?? defaultContextFormatter)(context);
    } catch (error) {
      this.runtime.log.warn(`[AgentforceAdapter] context formatter failed; starting without context: ${String(error)}`);
      return '';
    }
  }

  /** Token and instance URL for the next request: explicit values win over the session auth's core credentials. */
  private async credentials(call: CallOptions, explicitToken?: string): Promise<CoreCredentials> {
    let core: CoreCredentials | undefined;
    if ((explicitToken === undefined && this.accessToken === undefined) || !this.instanceUrl) {
      const coreAuth = isCoreProvider(call.auth) ? call.auth : undefined;
      if (!coreAuth) throw new Error('AgentforceAdapter: auth has no Salesforce core credentials; pass accessToken and instanceUrl');
      core = await coreAuth.getCoreCreds();
    }
    const token =
      explicitToken !== undefined
        ? explicitToken
        : this.accessToken === undefined
          ? core!.accessToken
          : typeof this.accessToken === 'string'
            ? this.accessToken
            : await this.accessToken();
    if (!token) throw new Error('AgentforceAdapter: the Agent API token is empty');
    return { accessToken: token, instanceUrl: this.instanceUrl ?? httpsOrigin(core!.instanceUrl, 'instanceUrl') };
  }

  /** One request, sent once (none is idempotent); a 401 on a token from `auth` is re-sent once after re-auth. */
  private async call(
    method: string,
    path: string,
    operation: string,
    opts: { body?: Obj; headers?: Record<string, string>; creds?: CoreCredentials; call: CallOptions; token?: string },
  ): Promise<AgentApiResponse> {
    let creds = opts.creds;
    const coreAuth = isCoreProvider(opts.call.auth) ? opts.call.auth : undefined;
    for (let reauthed = false; ; reauthed = true) {
      const { accessToken } = creds ?? (await this.credentials(opts.call, opts.token));
      const response = await this.fetchImpl(this.agentApiBaseUrl + path, {
        method,
        redirect: 'error', // never replay the token to another host
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
          ...opts.headers,
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      if (response.status === 401 && this.accessToken === undefined && opts.token === undefined && !reauthed && coreAuth?.invalidate) {
        coreAuth.invalidate();
        creds = undefined;
        continue;
      }
      const raw = await response.text();
      if (!response.ok) throw new AgentforceError(response.status, raw, operation);
      if (!raw) return {};
      try {
        const data = JSON.parse(raw);
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      } catch {
        return {};
      }
    }
  }
}
