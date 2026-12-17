// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Fin (Intercom's AI agent) adapter. TypeScript only for now. The mapping is
 * pinned to test/fixtures/frameworks/fin_conversation.json.
 *
 * Intercom runs Fin, so there is no in-process loop to hook. Your service
 * exposes two endpoints and the adapter does the rest:
 *
 *   const ace = new FinAdapter({ agentId: 'support-bot', intercom: intercomClient({ token: INTERCOM_TOKEN }) });
 *
 *   // 1. Read: a Fin data connector POSTs {conversation_id, topic} here.
 *   //    Configure it with the header `Authorization: Bearer <CONNECTOR_TOKEN>`
 *   //    and a body that templates `{{conversation.id}}`.
 *   app.post('/fin/context', express.json(), async (req, res) => {
 *     if (!verifyConnectorToken(req.get('Authorization'), CONNECTOR_TOKEN)) return res.sendStatus(401);
 *     res.json(await ace.handleConnector(req.body, { auth: authFor(req.body.user_id) }));
 *   });
 *
 *   // 2. Write: the Intercom app's webhook (conversation.user.created,
 *   //    conversation.user.replied, conversation.operator.replied, ...).
 *   app.post('/intercom/webhook', express.raw({ type: '*\/*' }), async (req, res) => {
 *     try {
 *       await ace.handleWebhook(req.body, req.get('X-Hub-Signature'), CLIENT_SECRET, {
 *         auth: (conversation) => authFor(contactExternalId(conversation)),
 *       });
 *       res.sendStatus(200);
 *     } catch (e) {
 *       res.sendStatus(e instanceof WebhookVerificationError ? 401 : 500);
 *     }
 *   });
 *
 * Every webhook re-reads the whole conversation; parts already sent are
 * skipped, so each reply reaches Agent Memory once, while the conversation is
 * still going. The Agent Memory session id is `intercom-<conversation id>`,
 * the same on both sides, so the connector reads the conversation the webhook
 * writes. Only the customer's messages and Fin's replies are kept: teammate
 * replies, internal notes and system parts (assignments, open/close) are not
 * Fin's conversation with the customer.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AceRecord } from '../models.ts';
import { RuntimeAdapter, type AdapterOptions, type CallOptions, type RecallResult } from '../runtime.ts';

export class WebhookVerificationError extends Error {
  override name = 'WebhookVerificationError';
}

type RawBody = string | Uint8Array;
type Obj = Record<string, any>;

const SESSION_PREFIX = 'intercom-';
const CUSTOMER_AUTHORS = new Set(['user', 'lead', 'contact']);
// Webhook topics whose item is a conversation worth (re)reading.
const CONVERSATION_TOPIC = /^conversation\./;

/** The Agent Memory session id for an Intercom conversation. */
export const sessionIdFor = (conversationId: string | number): string => `${SESSION_PREFIX}${conversationId}`;

const toBuffer = (raw: RawBody) => (typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw));

/** Check `X-Hub-Signature: sha1=<hex>` (HMAC-SHA1 of the raw body, keyed with the Intercom app's client secret). Throws `WebhookVerificationError`. */
export function verifySignature(rawBody: RawBody, signatureHeader: string | null | undefined, clientSecret: string): void {
  if (!signatureHeader) throw new WebhookVerificationError('missing X-Hub-Signature header');
  const match = /^sha1=([0-9a-f]{40})$/i.exec(signatureHeader.trim());
  if (!match) throw new WebhookVerificationError('malformed X-Hub-Signature header');
  const expected = createHmac('sha1', clientSecret).update(toBuffer(rawBody)).digest();
  const given = Buffer.from(match[1]!, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new WebhookVerificationError('signature mismatch');
  }
}

/** Constant-time check of a data connector's `Authorization: Bearer <token>` header. */
export function verifyConnectorToken(authorizationHeader: string | null | undefined, token: string): boolean {
  const given = Buffer.from((authorizationHeader ?? '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
};

function decodeEntity(match: string, name: string): string {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  }
  return ENTITIES[name] ?? match;
}

/** Intercom bodies are HTML unless fetched with `display_as=plaintext`; this keeps the text and line breaks. */
export function toPlainText(body: string | null | undefined): string {
  if (!body) return '';
  return body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, decodeEntity)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The conversation's customer: the first contact's `external_id` (your id for them), else undefined. */
export function contactExternalId(conversation: Obj): string | undefined {
  const contact = conversation?.contacts?.contacts?.[0];
  return contact?.external_id || undefined;
}

type Speaker = 'customer' | 'fin';

/** Who wrote a part, or undefined for parts that are not Fin's conversation with the customer. */
function speaker(author: Obj | undefined): Speaker | undefined {
  if (!author) return undefined;
  if (author.from_ai_agent === true || author.is_ai_answer === true) return 'fin';
  if (author.type === 'bot') return 'fin';
  if (CUSTOMER_AUTHORS.has(author.type)) return 'customer';
  return undefined; // admin (teammate), team
}

/**
 * Pure mapping from an Intercom conversation object (webhook `data.item` or
 * `GET /conversations/{id}`). `agentId` is the Agent Memory agent id. The
 * customer's participant is `ownerId` (`default` without one, so customer
 * text is never attributed to the agent). A turn starts at each customer
 * message that follows a Fin reply and shares one interaction id. Event ids
 * are Intercom's own part ids, so re-reads map to the same records.
 */
export function recordsFromConversation(conversation: Obj, { agentId, ownerId }: { agentId: string; ownerId?: string }): AceRecord[] {
  const cid = String(conversation.id);
  const sessionId = sessionIdFor(cid);
  const customer = ownerId || 'default';
  const metadata = { intercom_conversation_id: cid };

  const messages: Array<{ id: string; who: Speaker; text: string; at: number }> = [];
  const source = conversation.source;
  const sourceWho = speaker(source?.author);
  if (source && sourceWho && !source.redacted) {
    messages.push({ id: `source-${source.id ?? cid}`, who: sourceWho, text: toPlainText(source.body), at: conversation.created_at });
  }
  for (const part of conversation.conversation_parts?.conversation_parts ?? []) {
    const who = speaker(part.author);
    if (part.part_type !== 'comment' || !who || part.redacted) continue;
    messages.push({ id: String(part.id), who, text: toPlainText(part.body), at: part.created_at });
  }

  const records: AceRecord[] = [];
  let turn = 0;
  let prev: Speaker | undefined;
  for (const m of messages) {
    if (!m.text) continue;
    if (m.who === 'customer' && prev === 'fin') turn++;
    prev = m.who;
    records.push({
      event_id: `${SESSION_PREFIX}${m.id}`,
      session_id: sessionId,
      agent_id: agentId,
      event_type: m.who === 'customer' ? 'user_message' : 'agent_response',
      participant_id: m.who === 'customer' ? customer : agentId,
      content: m.text,
      interaction_id: `${sessionId}-turn-${turn}`,
      timestamp: new Date(m.at * 1000),
      metadata,
    });
  }
  return records;
}

/** The slice of an Intercom client this adapter uses. */
export interface IntercomConversations {
  getConversation(conversationId: string): PromiseLike<Obj>;
}

/**
 * A minimal Intercom REST client: `GET /conversations/{id}?display_as=plaintext`.
 * `token` is an Intercom access token with "Read conversations".
 */
export function intercomClient({
  token,
  baseUrl = 'https://api.intercom.io',
  version = '2.11',
  fetch: fetchImpl = fetch,
}: { token: string; baseUrl?: string; version?: string; fetch?: typeof fetch }): IntercomConversations {
  return {
    async getConversation(conversationId) {
      const url = `${baseUrl.replace(/\/+$/, '')}/conversations/${encodeURIComponent(conversationId)}?display_as=plaintext`;
      const res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Intercom-Version': version },
      });
      if (!res.ok) throw new Error(`Intercom GET /conversations/${conversationId} → ${res.status}`);
      return (await res.json()) as Obj;
    },
  };
}

/**
 * Per-call auth, or a function from the conversation to it (e.g. by
 * `contactExternalId`). A function that returns undefined skips the
 * conversation (an anonymous visitor).
 */
export type WebhookCall = Omit<CallOptions, 'auth'> & { auth?: CallOptions['auth'] | ((conversation: Obj) => CallOptions['auth']) };

export interface FinAdapterOptions extends AdapterOptions {
  /** Reads the full conversation on each webhook. Without it, the webhook's own copy is used (Intercom may trim long ones). */
  intercom?: IntercomConversations;
}

export interface ConnectorRequest {
  /** `{{conversation.id}}` in the data connector body. */
  conversation_id?: string | number;
  /** What Fin is looking for, if the connector passes it. */
  topic?: string;
}

export class FinAdapter extends RuntimeAdapter {
  private readonly intercom?: IntercomConversations;

  constructor({ intercom, ...opts }: FinAdapterOptions) {
    super('FinAdapter', 'Fin', opts);
    this.intercom = intercom;
  }

  /** Map a conversation object; `ownerId` is the customer's participant id. */
  recordsFromConversation(conversation: Obj, { ownerId }: { ownerId?: string } = {}): AceRecord[] {
    return recordsFromConversation(conversation, { agentId: this.agentId, ownerId });
  }

  // ── Read: the data connector ──

  /**
   * Answer a Fin data connector call with what Agent Memory knows about the
   * customer, for `call`'s end user. Never throws on a miss: a conversation
   * not yet written answers `{ status: "not_ready" }` or an empty context.
   */
  async handleConnector(body: ConnectorRequest, call: CallOptions): Promise<RecallResult> {
    const sessionId = body?.conversation_id != null && body.conversation_id !== '' ? sessionIdFor(body.conversation_id) : undefined;
    return this.runtime.recall(sessionId, call, body?.topic ?? '');
  }

  // ── Write: the Intercom webhook ──

  /**
   * Verify an Intercom webhook, read the conversation, and ingest the parts
   * not sent yet (non-blocking delivery). Non-conversation topics yield `[]`.
   * Throws `WebhookVerificationError` on a bad signature — answer 401.
   */
  async handleWebhook(rawBody: RawBody, signatureHeader: string | null | undefined, clientSecret: string, call: WebhookCall): Promise<AceRecord[]> {
    verifySignature(rawBody, signatureHeader, clientSecret);
    const payload = JSON.parse(toBuffer(rawBody).toString('utf8'));
    const item = payload?.data?.item;
    if (!CONVERSATION_TOPIC.test(payload?.topic ?? '') || item?.type !== 'conversation' || item.id == null) return [];
    const conversation = this.intercom ? await this.intercom.getConversation(String(item.id)) : item;
    if (typeof call.auth !== 'function') return this.ingestConversation(conversation, call as CallOptions);
    const auth = call.auth(conversation);
    if (!auth) {
      // An anonymous visitor: nobody to attribute the conversation to.
      this.runtime.log.info(`[FinAdapter] conversation ${conversation.id}: no customer to attribute it to; skipped`);
      return [];
    }
    return this.ingestConversation(conversation, { ...call, auth });
  }

  /** Map and ingest a conversation object you already hold (backfill, replay). Parts already sent are skipped. */
  async ingestConversation(conversation: Obj, call: CallOptions): Promise<AceRecord[]> {
    const sessionId = sessionIdFor(conversation.id);
    const { owner } = await this.runtime.resolve(sessionId, call);
    return this.runtime.ingest(sessionId, this.recordsFromConversation(conversation, { ownerId: owner }), call);
  }
}
