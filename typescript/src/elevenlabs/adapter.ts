// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * ElevenLabs Agents (Conversational AI) adapter. TypeScript only: the Python
 * SDK has no counterpart. The mapping is pinned to
 * test/fixtures/frameworks/elevenlabs_transcript.json.
 *
 * ElevenLabs runs the agent, so there is no in-process loop to hook:
 *
 *   const ace = new ElevenLabsAdapter({ agentId: 'support-bot' });
 *
 *   // Post-call webhook: verify, map, ingest. One POST per call, after it ends.
 *   app.post('/elevenlabs/webhook', express.raw({ type: '*\/*' }), async (req, res) => {
 *     try {
 *       // The caller's auth, from your own mapping of the call to an end user.
 *       await ace.handleWebhook(req.body, req.get('ElevenLabs-Signature'), WEBHOOK_SECRET, { auth });
 *       res.sendStatus(200);
 *     } catch (e) {
 *       res.sendStatus(e instanceof WebhookVerificationError ? 401 : 500);
 *     }
 *   });
 *
 *   // Backfill / replay through your ElevenLabs client.
 *   const ace = new ElevenLabsAdapter({ agentId, client: new ElevenLabsClient({ apiKey }) });
 *   await ace.ingestConversation(conversationId, { auth });
 *   await ace.close(); // on shutdown
 *
 * Both normalize the same transcript (`recordsFromConversation`, pure, no
 * credentials), so ids are identical either way. The
 * Agent Memory session id is the ElevenLabs conversation id. Payloads are accepted in
 * snake_case (webhook, REST) or camelCase (`@elevenlabs/elevenlabs-js`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { toText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import { RuntimeAdapter, type AdapterOptions, type CallOptions } from '../runtime.ts';

const SIGNATURE_TOLERANCE_S = 30 * 60;

export class WebhookVerificationError extends Error {
  override name = 'WebhookVerificationError';
}

type RawBody = string | Uint8Array;
type Obj = Record<string, any>;

/** Check `ElevenLabs-Signature: t=<unix>,v0=<hex>` (HMAC-SHA256 of `${t}.${rawBody}`). Throws `WebhookVerificationError`. */
export function verifySignature(
  rawBody: RawBody,
  signatureHeader: string | null | undefined,
  secret: string,
  { nowMs = Date.now() }: { nowMs?: number } = {},
): void {
  if (!signatureHeader) throw new WebhookVerificationError('missing ElevenLabs-Signature header');
  const parts = new Map(
    signatureHeader
      .split(',')
      .filter((p) => p.includes('='))
      .map((p) => {
        const at = p.indexOf('=');
        return [p.slice(0, at).trim(), p.slice(at + 1)] as const;
      }),
  );
  const ts = parts.get('t');
  const sig = parts.get('v0');
  if (!ts || !sig || !/^\d+$/.test(ts)) throw new WebhookVerificationError('malformed ElevenLabs-Signature header');
  if (Math.abs(nowMs / 1000 - Number(ts)) > SIGNATURE_TOLERANCE_S) {
    throw new WebhookVerificationError('webhook timestamp outside tolerance');
  }
  const expected = createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest();
  const given = Buffer.from(sig, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new WebhookVerificationError('signature mismatch');
  }
}

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** A field by its snake_case name, or its camelCase twin (elevenlabs-js). */
function get(obj: Obj | null | undefined, snake: string): any {
  return obj?.[snake] ?? obj?.[camel(snake)];
}

/**
 * Pure mapping from a conversation object (webhook `data` or GET body). Port
 * of the Python `records_from_conversation`. `agentId` is the ACE agent id
 * (the ElevenLabs one is kept in `metadata`). Participants are
 * the plain `ownerId` (`default` without an owner, so caller speech is
 * never attributed to the agent) and `agentId`, the ids the
 * lifecycle registers. A turn starts at each user entry that follows an agent
 * entry (the greeting is its own turn) and shares one interaction id.
 */
export function recordsFromConversation(data: Obj, { agentId, ownerId }: { agentId: string; ownerId?: string }): AceRecord[] {
  const cid: string = get(data, 'conversation_id');
  const startS = get(get(data, 'metadata'), 'start_time_unix_secs');
  if (startS == null) throw new Error(`conversation ${cid} has no metadata.start_time_unix_secs`);
  const ownerParticipantId = ownerId || 'default';
  const metadata = { elevenlabs_agent_id: get(data, 'agent_id') ?? null };
  const agent = { participant_id: agentId };

  const records: AceRecord[] = [];
  let turn = 0;
  let prevRole: string | undefined;
  (get(data, 'transcript') ?? []).forEach((entry: Obj, i: number) => {
    const role = entry.role;
    if (role === 'user' && prevRole !== undefined && prevRole !== 'user') turn++;
    prevRole = role;
    const base = {
      session_id: cid,
      agent_id: agentId,
      interaction_id: `${cid}-turn-${turn}`,
      timestamp: new Date((startS + (get(entry, 'time_in_call_secs') || 0)) * 1000),
      metadata,
    };
    const add = (event_id: string, event_type: AceRecord['event_type'], fields: Partial<AceRecord>) =>
      records.push({ ...base, event_id, event_type, ...fields });

    const summaries = ((entry.reasoning ?? []) as Obj[]).map((r) => r.summary).filter(Boolean);
    if (summaries.length) {
      add(`${cid}-${i}-reasoning`, 'agent_reasoning', { ...agent, category: 'Trace', variable: { OutputValueText: summaries.join('\n') } });
    }
    if (entry.message) {
      if (role === 'user') add(`${cid}-${i}-user`, 'user_message', { participant_id: ownerParticipantId, content: entry.message });
      else add(`${cid}-${i}-agent`, 'agent_response', { ...agent, content: entry.message });
    }
    for (const call of (get(entry, 'tool_calls') ?? []) as Obj[]) {
      add(`${cid}-${get(call, 'request_id')}`, 'tool_call', {
        ...agent,
        category: 'Trace',
        variable: { Name: get(call, 'tool_name') || '', InputValueText: get(call, 'params_as_json') || '{}' },
      });
    }
    for (const result of (get(entry, 'tool_results') ?? []) as Obj[]) {
      add(`${cid}-${get(result, 'request_id')}-result`, 'tool_result', {
        ...agent,
        category: 'Trace',
        variable: { Name: get(result, 'tool_name') || '', OutputValueText: toText(get(result, 'result_value')) },
      });
    }
  });
  return records;
}

/** The slice of `ElevenLabsClient` this adapter uses. */
export interface ElevenLabsConversationsClient {
  conversationalAi: { conversations: { get(conversationId: string): PromiseLike<unknown> } };
}

export interface ElevenLabsAdapterOptions extends AdapterOptions {
  /** Needed only to pull conversations (`snapshot` / `ingestConversation`). */
  client?: ElevenLabsConversationsClient;
}

export class ElevenLabsAdapter extends RuntimeAdapter {
  private readonly client?: ElevenLabsConversationsClient;

  constructor({ client, ...opts }: ElevenLabsAdapterOptions) {
    super('ElevenLabsAdapter', 'ElevenLabs', opts);
    this.client = client;
  }

  // ── Mapping ──

  /** Map a conversation object; `ownerId` is the caller's participant id (default "default"). */
  recordsFromConversation(data: Obj, { ownerId }: { ownerId?: string } = {}): AceRecord[] {
    return recordsFromConversation(data, { agentId: this.agentId, ownerId });
  }

  /** Verify a webhook delivery and map it. Non-transcript events yield `[]`. */
  recordsFromWebhook(rawBody: RawBody, signatureHeader: string | null | undefined, secret: string, { ownerId }: { ownerId?: string } = {}): AceRecord[] {
    verifySignature(rawBody, signatureHeader, secret);
    const payload = JSON.parse(typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8'));
    if (payload?.type !== 'post_call_transcription') return [];
    return this.recordsFromConversation(payload.data, { ownerId });
  }

  // ── Ingestion ──

  /**
   * Verify, map and ingest a webhook delivery for `call`'s end user
   * (non-blocking delivery). Throws `WebhookVerificationError` on a bad
   * signature — answer 401.
   */
  async handleWebhook(rawBody: RawBody, signatureHeader: string | null | undefined, secret: string, call: CallOptions): Promise<AceRecord[]> {
    const unowned = this.recordsFromWebhook(rawBody, signatureHeader, secret);
    if (!unowned.length) return [];
    const sessionId = unowned[0]!.session_id;
    const { owner } = await this.runtime.resolve(sessionId, call);
    const records = this.recordsFromWebhook(rawBody, signatureHeader, secret, { ownerId: owner });
    await this.runtime.ingest(sessionId, records, call);
    return records;
  }

  /** Fetch one conversation by its ElevenLabs conversation id and map it. */
  async snapshot(conversationId: string, ownerId?: string): Promise<AceRecord[]> {
    if (!this.client) {
      throw new Error(
        'snapshot() needs an ElevenLabs client: new ElevenLabsAdapter({ ..., client: new ElevenLabsClient({ apiKey }) }) — npm install @elevenlabs/elevenlabs-js',
      );
    }
    const data = (await this.client.conversationalAi.conversations.get(conversationId)) as Obj;
    return this.recordsFromConversation(data, { ownerId });
  }

  /** Fetch one conversation and ingest it for `call`'s end user. */
  async ingestConversation(conversationId: string, call: CallOptions): Promise<AceRecord[]> {
    const { owner } = await this.runtime.resolve(conversationId, call);
    const records = await this.snapshot(conversationId, owner);
    await this.runtime.ingest(conversationId, records, call);
    return records;
  }
}
