// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Intercom Fin adapter, ported from `agentic_context_fin` (Python). Records
 * match the Python adapter's (test/fixtures/fin_adapter.json is generated
 * from it).
 *
 * Fin runs in Intercom, so this adapter serves the two calls Intercom makes
 * to your backend:
 *
 * - **Data connector**: Fin asks for the verified customer's context:
 *   `await fin.context(conversationId, { auth })` (or with `contextPack` for a
 *   named pack).
 * - **Webhook**: Intercom reports a conversation change. `handleWebhook`
 *   verifies it, reads the conversation and posts its new customer and Fin
 *   messages (or do the steps yourself: `FinAdapter.verifySignature`,
 *   `fetchConversation`, `pushConversation`).
 *
 *   const fin = new FinAdapter({ agentId: 'support-bot' });
 *
 *   app.post('/fin/context', express.json(), async (req, res) => {
 *     if (!verifyConnectorToken(req.get('Authorization'), CONNECTOR_TOKEN)) return res.sendStatus(401);
 *     const auth = authFor(verifiedCustomer(req.body.user_id));   // your identity lookup
 *     res.json(await fin.context(req.body.conversation_id, { auth }));
 *   });
 *
 *   app.post('/intercom/webhook', express.raw({ type: '*\/*' }), async (req, res) => {
 *     try {
 *       await fin.handleWebhook(req.body, req.get('X-Hub-Signature'), CLIENT_SECRET, {
 *         accessToken: INTERCOM_TOKEN,
 *         auth: (conversation) => authFor(FinAdapter.customerId(conversation)),
 *       });
 *       res.sendStatus(200);
 *     } catch (e) {
 *       res.sendStatus(e instanceof WebhookVerificationError ? 401 : 500);
 *     }
 *   });
 *
 * The Intercom conversation maps to the Agent Memory conversation
 * `intercom-<id>`. Intercom resends whole conversations, so the adapter posts
 * only parts it has not posted before; pass `store` (see `SavedParts`) to
 * keep that record across restarts and workers. Internal notes are never
 * posted.
 *
 * The adapter holds no credentials: Agent Memory calls take the end user's
 * `auth`; Intercom calls take `accessToken`.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AceRecord } from '../models.ts';
import { RecordTransformer } from '../openai/transformer.ts';
import { pyJsonDumps } from '../py-json.ts';
import { RuntimeAdapter, defaultContextFormatter, describe, type AdapterOptions, type CallOptions, type ContextFormatter } from '../runtime.ts';
import { CONTEXT_PACK_TIMEOUT_MS } from '../tool-specs.ts';

export { CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_TIMEOUT_MS } from '../tool-specs.ts';

type Obj = Record<string, any>;
type RawBody = string | Uint8Array;
type Item = Record<string, unknown>;

/** The data connector is Fin's tool call; each lookup is saved under this name. */
export const LOOKUP_TOOL = 'fin_data_connector';

const INTERCOM_API = 'https://api.intercom.io';
const INTERCOM_VERSION = '2.14';
const CUSTOMER_AUTHORS = new Set(['user', 'lead', 'contact']);
const FIN_AUTHORS = new Set(['bot']);
const TEAMMATE_AUTHORS = new Set(['admin']);
// Part types that carry a message to or from the customer (notes are internal).
const MESSAGE_PARTS = new Set(['comment', 'open']);
// Webhook topics whose item is a conversation worth (re)reading.
const CONVERSATION_TOPIC = /^conversation\./;

export class WebhookVerificationError extends Error {
  override name = 'WebhookVerificationError';
}

// ── Saved parts ──

/**
 * Which Intercom parts have been posted, per conversation (sync or async
 * methods). Back it with your database to share it across workers and keep
 * it across restarts; the default lives in the process.
 */
export interface SavedParts {
  /** The ids in `partIds` not posted yet (Python: `new`). */
  unsent(sessionId: string, partIds: string[]): string[] | PromiseLike<string[]>;
  add(sessionId: string, partIds: string[]): void | PromiseLike<void>;
  forget?(sessionId: string): void | PromiseLike<void>;
}

/** In-process `SavedParts` (the default). */
export class MemorySavedParts implements SavedParts {
  private readonly saved = new Map<string, Set<string>>();

  unsent(sessionId: string, partIds: string[]): string[] {
    const saved = this.saved.get(sessionId);
    return saved ? partIds.filter((id) => !saved.has(id)) : [...partIds];
  }

  add(sessionId: string, partIds: string[]): void {
    let saved = this.saved.get(sessionId);
    if (!saved) this.saved.set(sessionId, (saved = new Set()));
    for (const id of partIds) saved.add(id);
  }

  forget(sessionId: string): void {
    this.saved.delete(sessionId);
  }
}

// ── Conversation → items ──

// Python's html.unescape, over the named entities Intercom bodies use (Latin-1
// and typographic punctuation; any other name is left as written, as an
// unknown one is in Python). Names, numeric references, invalid code points and
// the no-semicolon legacy forms follow html.unescape exactly; the differential
// test compares the two on generated bodies.
const LATIN1 =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para ' +
  'middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute ' +
  'Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute ' +
  'THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ' +
  'ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
/** HTML's legacy names, which also decode without the semicolon (and as a prefix: `&ampx` is `&x`). */
const LEGACY: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  AMP: '&',
  LT: '<',
  GT: '>',
  QUOT: '"',
  COPY: '©',
  REG: '®',
  ...Object.fromEntries(LATIN1.split(' ').map((name, i) => [name, String.fromCodePoint(160 + i)])),
};
/** Names that decode only with the semicolon. */
const SEMICOLON_ONLY: Record<string, string> = {
  apos: "'",
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  euro: '€',
  trade: '™',
};
const ENTITY = new Map<string, string>([
  ...Object.entries(LEGACY).flatMap(([name, text]) => [[`${name};`, text] as const, [name, text] as const]),
  ...Object.entries(SEMICOLON_ONLY).map(([name, text]) => [`${name};`, text] as const),
]);
// html.unescape's _invalid_charrefs: NUL, CR and the C1 range read as Windows-1252.
const C1 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
const INVALID_CHARREF = new Map<number, string>([[0x00, '�'], [0x0d, '\r'], ...[...C1].map((c, i) => [0x80 + i, c] as const)]);
/** Code points html.unescape drops: C0/C1 controls (bar tab, LF, FF, CR), and the non-characters. */
function droppedCodePoint(n: number): boolean {
  return (
    (n >= 0x01 && n <= 0x08) || n === 0x0b || (n >= 0x0e && n <= 0x1f) || (n >= 0x7f && n <= 0x9f) || (n >= 0xfdd0 && n <= 0xfdef) || (n & 0xfffe) === 0xfffe
  );
}

function decodeCharref(_match: string, ref: string): string {
  if (ref[0] === '#') {
    const digits = ref.replace(/;$/, '');
    const n = digits[1] === 'x' || digits[1] === 'X' ? Number.parseInt(digits.slice(2), 16) : Number(digits.slice(1));
    const invalid = INVALID_CHARREF.get(n);
    if (invalid !== undefined) return invalid;
    if ((n >= 0xd800 && n <= 0xdfff) || n > 0x10ffff) return '�';
    return droppedCodePoint(n) ? '' : String.fromCodePoint(n);
  }
  const exact = ENTITY.get(ref);
  if (exact !== undefined) return exact;
  // The longest legacy name the reference starts with.
  for (let x = ref.length - 1; x > 1; x--) {
    const prefix = ENTITY.get(ref.slice(0, x));
    if (prefix !== undefined) return prefix + ref.slice(x);
  }
  return `&${ref}`;
}

/** Python's str.strip(): its whitespace set has \x1c-\x1f and \x85, and not ﻿. */
function pyStrip(text: string): string {
  const ws = '[\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
  return text.replace(new RegExp(`^${ws}+|${ws}+$`, 'g'), '');
}

/** Intercom part body as text (it is HTML unless fetched as plaintext). */
export function plainText(body: string | null | undefined): string {
  if (!body) return '';
  return pyStrip(
    body
      .replace(/<\s*(br|\/p|\/li|\/div)\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/g, decodeCharref),
  );
}

/** The opening message, then every conversation part, in order. */
export function conversationParts(conversation: Obj): Obj[] {
  const source = conversation.source ?? {};
  return [
    {
      id: `source-${conversation.id}`,
      part_type: 'comment',
      author: source.author ?? {},
      body: source.body,
      created_at: conversation.created_at,
    },
    ...(conversation.conversation_parts?.conversation_parts ?? []),
  ];
}

/** Epoch seconds as microseconds, or undefined. */
const micros = (value: unknown): number | undefined => (typeof value === 'number' && value > 0 ? Math.round(value * 1_000_000) : undefined);

/** Python `datetime.isoformat()` in UTC: `+00:00`, and six fraction digits unless they are all zero. */
function isoMicros(us: number): string {
  const ms = Math.floor(us / 1000);
  const fraction = (ms % 1000) * 1000 + (us - ms * 1000);
  const base = new Date(ms).toISOString().slice(0, 19);
  return `${base}${fraction ? `.${String(fraction).padStart(6, '0')}` : ''}+00:00`;
}

/**
 * Responses items for a conversation's customer and Fin messages (and
 * teammates' replies when `includeTeammates`). Item ids are Intercom part
 * ids; internal notes, events and empty parts are skipped.
 */
export function itemsFromConversation(conversation: Obj, { includeTeammates = true }: { includeTeammates?: boolean } = {}): Item[] {
  const items: Item[] = [];
  const parts = conversationParts(conversation);
  // A part without created_at takes the time of the part before it; the
  // first such part starts at the conversation's earliest known time (or now).
  const known = parts.map((part) => micros(part.created_at)).filter((us): us is number => us !== undefined);
  let last = (known.length ? Math.min(...known) : Date.now() * 1000) - 1;
  for (const part of parts) {
    if (!MESSAGE_PARTS.has(part.part_type)) continue;
    const text = plainText(part.body);
    const author = part.author?.type;
    const customer = CUSTOMER_AUTHORS.has(author);
    if (!text || !(customer || FIN_AUTHORS.has(author) || (includeTeammates && TEAMMATE_AUTHORS.has(author)))) continue;
    const when = Math.max(micros(part.created_at) ?? last, last + 1); // keep posted order
    last = when;
    items.push({ type: 'message', role: customer ? 'user' : 'assistant', content: text, id: String(part.id), timestamp: isoMicros(when) });
  }
  return items;
}

// ── Verification ──

const toBuffer = (raw: RawBody) => (typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw));

/** Constant-time check of a data connector's `Authorization: Bearer <token>` header. */
export function verifyConnectorToken(authorizationHeader: string | null | undefined, token: string): boolean {
  const given = Buffer.from((authorizationHeader ?? '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(token);
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

// ── Adapter ──

export interface FinAdapterOptions extends AdapterOptions {
  /** Which parts are already posted (default: in process). */
  store?: SavedParts;
  /** Also post human teammates' replies (default true). */
  includeTeammates?: boolean;
  /** Agent Memory conversation id prefix (default `intercom-`). */
  sessionPrefix?: string;
  /** Intercom's API base URL. */
  intercomApi?: string;
  /** `fetch` for Intercom calls (default: global `fetch`; `fetch` is for Agent Memory). */
  intercomFetch?: typeof fetch;
  /** Save each data connector lookup to the conversation as Fin's tool call and its result (default true). */
  recordLookups?: boolean;
  /** Formats `context()`'s memory text (default: the SDK's context block). */
  contextFormatter?: ContextFormatter;
}

export interface ContextOptions extends CallOptions {
  /** Answer with this named context pack instead of the memory text. */
  contextPack?: string;
  /** The pack's params. Bind them from the verified Intercom user, never from Fin's input. */
  params?: Record<string, unknown>;
  formatter?: ContextFormatter;
}

/** The data connector's response. */
export type ConnectorAnswer = { status: 'ok'; context: unknown } | { status: 'no_context' };

/**
 * Per-call auth, or a function from the conversation to it (e.g. by
 * `FinAdapter.customerId`). A function that returns undefined skips the
 * conversation (an anonymous visitor).
 */
export type WebhookCall = Omit<CallOptions, 'auth'> & {
  auth?: CallOptions['auth'] | ((conversation: Obj) => CallOptions['auth']);
  /** Intercom access token with "Read conversations": read the whole conversation instead of the webhook's copy (Intercom may trim long ones). */
  accessToken?: string;
};

/** Intercom Fin adapter: one instance per Fin agent, serving N customers. */
export class FinAdapter extends RuntimeAdapter {
  readonly store: SavedParts;
  readonly includeTeammates: boolean;
  readonly sessionPrefix: string;
  readonly intercomApi: string;
  readonly recordLookups: boolean;
  private readonly intercomFetch?: typeof fetch;
  private readonly formatter: ContextFormatter;

  constructor({
    store,
    includeTeammates = true,
    sessionPrefix = 'intercom-',
    intercomApi = INTERCOM_API,
    intercomFetch,
    recordLookups = true,
    contextFormatter = defaultContextFormatter,
    ...opts
  }: FinAdapterOptions) {
    super('FinAdapter', 'Fin', opts);
    this.store = store ?? new MemorySavedParts();
    this.includeTeammates = includeTeammates;
    this.sessionPrefix = sessionPrefix;
    this.intercomApi = intercomApi.replace(/\/+$/, '');
    this.intercomFetch = intercomFetch;
    this.recordLookups = recordLookups;
    this.formatter = contextFormatter;
  }

  sessionIdFor(conversationId: string | number | null | undefined): string {
    if (conversationId == null || conversationId === '') throw new Error('FinAdapter needs the Intercom conversation id');
    return `${this.sessionPrefix}${conversationId}`;
  }

  // ── Data connector ──

  /**
   * The data connector's response for this customer's conversation:
   * `{ status: "ok", context }` (formatted memory text, or the named pack's
   * payload), or `{ status: "no_context" }`.
   *
   * Bind `auth` and pack `params` from the verified Intercom user, never
   * from Fin's input.
   */
  async context(conversationId: string | number, { contextPack, params, formatter, ...call }: ContextOptions): Promise<ConnectorAnswer> {
    const sessionId = this.sessionIdFor(conversationId);
    await this.runtime.startSession(sessionId, call);
    let answer: ConnectorAnswer;
    if (contextPack) {
      const { owner, conn } = await this.runtime.resolve(sessionId, call, false);
      const pack = await conn.client.getContextPack(
        {
          conversation_id: sessionId,
          owner_id: owner,
          owner_type: conn.ownerType,
          agent_id: this.agentId,
          context_pack: contextPack,
          params: params ?? {},
          context_pack_version: null,
        },
        CONTEXT_PACK_TIMEOUT_MS,
      );
      answer = { status: 'ok', context: pack };
    } else {
      const payload = await this.runtime.getContext(sessionId, call);
      const text = payload ? (formatter ?? this.formatter)(payload) : '';
      answer = text ? { status: 'ok', context: text } : { status: 'no_context' };
    }
    if (this.recordLookups) {
      const lookup = contextPack ? { context_pack: contextPack, params: params ?? {} } : {};
      await this.pushLookup(sessionId, lookup, answer, call);
    }
    return answer;
  }

  /**
   * Save one data connector lookup as Fin's tool call and its result.
   * Best-effort: a failed save is logged and the lookup still answers.
   */
  async pushLookup(sessionId: string, lookup: Record<string, unknown>, answer: unknown, call: CallOptions): Promise<void> {
    const callId = `lookup-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const now = Date.now() * 1000;
    const items: Item[] = [
      { type: 'function_call', id: callId, call_id: callId, name: LOOKUP_TOOL, arguments: pyJsonDumps(lookup), timestamp: isoMicros(now) },
      { type: 'function_call_output', id: `${callId}-out`, call_id: callId, output: pyJsonDumps(answer), timestamp: isoMicros(now + 1) },
    ];
    try {
      await this.pushItems(sessionId, items, callId, call);
    } catch (error) {
      // Recording must not break Fin's answer.
      this.runtime.log.warn(`[FinAdapter] could not save the data connector lookup for ${sessionId}: ${describe(error)}`);
    }
  }

  // ── Webhook ──

  /** Check Intercom's `X-Hub-Signature` (`sha1=<hex>`, HMAC-SHA1 of the raw body keyed with the app's client secret). */
  static verifySignature(rawBody: RawBody, signature: string | null | undefined, clientSecret: string): boolean {
    if (!signature || !clientSecret) return false;
    // Exactly `sha1=` and 40 lowercase hex digits, as Intercom sends it (and as the Python adapter compares it).
    const match = /^sha1=([0-9a-f]{40})$/.exec(signature);
    if (!match) return false;
    const expected = createHmac('sha1', clientSecret).update(toBuffer(rawBody)).digest();
    return timingSafeEqual(Buffer.from(match[1]!, 'hex'), expected);
  }

  /** The conversation's one contact's `external_id` (your verified user id), or undefined when there isn't exactly one. */
  static customerId(conversation: Obj): string | undefined {
    const contacts = conversation?.contacts?.contacts ?? [];
    return contacts.length === 1 ? contacts[0]?.external_id || undefined : undefined;
  }

  /** `GET /conversations/{id}` as plain text. */
  async fetchConversation(conversationId: string | number, { accessToken }: { accessToken: string }): Promise<Obj> {
    if (!accessToken) throw new Error('FinAdapter.fetchConversation needs accessToken');
    const url = `${this.intercomApi}/conversations/${encodeURIComponent(String(conversationId))}?display_as=plaintext`;
    const res = await (this.intercomFetch ?? fetch)(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'Intercom-Version': INTERCOM_VERSION },
    });
    if (!res.ok) throw new Error(`Intercom conversation fetch failed with HTTP ${res.status}`);
    return (await res.json()) as Obj;
  }

  /**
   * Verify an Intercom webhook, read the conversation, and post its parts
   * not posted before; returns how many. Non-conversation topics, and
   * conversations `auth` cannot attribute, post nothing. Throws
   * `WebhookVerificationError` on a bad signature: answer 401.
   */
  async handleWebhook(
    rawBody: RawBody,
    signature: string | null | undefined,
    clientSecret: string,
    { auth, accessToken, ...call }: WebhookCall,
  ): Promise<number> {
    if (!FinAdapter.verifySignature(rawBody, signature, clientSecret)) throw new WebhookVerificationError('bad X-Hub-Signature');
    const payload = JSON.parse(toBuffer(rawBody).toString('utf8'));
    const item = payload?.data?.item;
    if (!CONVERSATION_TOPIC.test(payload?.topic ?? '') || item?.type !== 'conversation' || item.id == null) return 0;
    const conversation = accessToken ? await this.fetchConversation(item.id, { accessToken }) : item;
    const user = typeof auth === 'function' ? auth(conversation) : auth;
    if (!user) {
      this.runtime.log.info(`[FinAdapter] conversation ${conversation.id}: no customer to attribute it to; skipped`);
      return 0;
    }
    return this.pushConversation(conversation, { ...call, auth: user });
  }

  // ── Ingestion ──

  /** Records for a whole conversation. Pure (ignores `store`). */
  snapshot(conversation: Obj, { ownerId }: { ownerId?: string } = {}): AceRecord[] {
    const sessionId = this.sessionIdFor(conversation.id);
    const items = itemsFromConversation(conversation, { includeTeammates: this.includeTeammates });
    return new RecordTransformer(this.agentId).transform(items, sessionId, { ownerId, interactionId: sessionId });
  }

  /** Post the conversation's messages not posted before; returns how many. Safe to call on every webhook for the conversation. */
  async pushConversation(conversation: Obj, call: CallOptions): Promise<number> {
    const sessionId = this.sessionIdFor(conversation.id);
    await this.runtime.resolve(sessionId, call); // fail fast on a missing or released auth
    const items = itemsFromConversation(conversation, { includeTeammates: this.includeTeammates });
    const unsent = new Set(
      await this.store.unsent(
        sessionId,
        items.map((i) => i.id as string),
      ),
    );
    const fresh = items.filter((i) => unsent.has(i.id as string));
    if (!fresh.length) return 0;
    await this.pushItems(sessionId, fresh, fresh.at(-1)!.id as string, call);
    await this.store.add(
      sessionId,
      fresh.map((i) => i.id as string),
    );
    return fresh.length;
  }

  private async pushItems(sessionId: string, items: Item[], interactionId: string, call: CallOptions): Promise<void> {
    const resolved = await this.runtime.resolve(sessionId, call);
    const records = new RecordTransformer(this.agentId).transform(items, sessionId, { ownerId: resolved.owner, interactionId });
    this.runtime.deliver(sessionId, records, resolved);
  }

  override async endSession(sessionId: string): Promise<void> {
    await this.store.forget?.(sessionId);
    await super.endSession(sessionId);
  }
}
