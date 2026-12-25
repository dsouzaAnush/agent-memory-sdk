// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * eve adapter (Vercel's agent framework, `eve` >= 1.11). TypeScript only: the
 * Python SDK has no counterpart.
 *
 * Agent Memory plugs into eve as a memory provider: eve calls it at fixed
 * points in each turn, so the agent's code does not change.
 *
 *   // agent/lib/memory.ts: one adapter per process.
 *   export const adapter = new EveAdapter({ agentId: 'support-bot' });
 *
 *   // agent/memory/agent_memory.ts
 *   export default defineMemory({
 *     description: 'What this customer told us in earlier conversations.',
 *     provider: adapter.memoryProvider({
 *       // The end user's Agent Memory auth, from the session's signed-in caller.
 *       auth: ({ session }) => authFor(session.auth.current?.principalId),
 *       validPackIds: ['PlanRules'],
 *     }),
 *     scope: byPrincipal,
 *   });
 *
 * - `recall["turn.started"]`: the owner's context ("auto" mode, once per
 *   session) and the context-pack instruction plus catalog, as keyed recall
 *   messages, so later turns update them instead of piling up copies.
 * - `capture["turn.completed"]`: the turn's messages (user input, reasoning,
 *   tool calls and results, reply) in one POST, under the turn's id.
 * - `tools()`: `recall_customer_context` and `get_context_pack`, bound to the
 *   session and its caller; eve names them `<slot>__<tool>`.
 *
 * The eve session id is the Beacon conversation id unless `sessionId` maps it.
 * A session whose `auth` resolves to nothing gets no memory: recall adds
 * nothing, capture sends nothing and the slot has no tools.
 */
import { defineMemoryProvider, type MemoryProvider, type MemoryToolSet } from 'eve/memory';
import { defineTool } from 'eve/tools';
import type { PerCallAuth } from '../connections.ts';
import { recordsFromMessages } from '../mappers/messages.ts';
import type { AceRecord } from '../models.ts';
import { RuntimeAdapter, defaultContextFormatter, type AdapterOptions, type CallOptions, type ContextFormatter } from '../runtime.ts';
import {
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_TOOL_PARAMETERS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
} from '../tool-specs.ts';

const NAME = 'EveAdapter';
/** Recall message ids: keyed, so a later recall replaces the earlier copy. */
export const CONTEXT_RECALL_ID = 'agent-memory-context';
export const CONTEXT_PACKS_RECALL_ID = 'agent-memory-context-packs';

/** The session fields every eve memory handler receives. */
export interface EveSession {
  readonly session: { readonly id: string; readonly auth: unknown };
}

export interface EveMemoryOptions {
  /**
   * The end user's Agent Memory auth for this eve session: a `UserContextAuth`,
   * or a `ContextAuth` / `ApiKeyAuth` with that user's `xid`. Resolve it from
   * the session's trusted auth (`session.auth.current`), never from model
   * input. `undefined` turns memory off for the session.
   */
  auth: (ctx: EveSession) => PerCallAuth | undefined | Promise<PerCallAuth | undefined>;
  /** The Beacon conversation id for an eve session. Default: the eve session id. */
  sessionId?: (ctx: EveSession) => string;
  /** Advertised context-pack ids: the catalog until the server's loads. */
  validPackIds?: string[];
  /** Offer `get_context_pack` and recall the pack catalog each turn. Default true, as on the official adapters. */
  contextPackTool?: boolean;
  paramDefaults?: Record<string, unknown>;
  timeoutMs?: number;
  formatter?: ContextFormatter;
}

/** Index where the turn's input starts in the finished history; -1 when it can't be found. */
function turnStart(messages: readonly unknown[], input: readonly unknown[]): number {
  if (!input.length) return -1;
  const first = JSON.stringify(input[0]);
  for (let i = messages.length - 1; i >= 0; i--) if (JSON.stringify(messages[i]) === first) return i;
  return -1;
}

/** Accepts every `AdapterOptions` field (agentId, contextMode, callbacks, ...). */
export class EveAdapter extends RuntimeAdapter {
  constructor(opts: AdapterOptions) {
    super(NAME, 'Eve', opts);
  }

  /** An eve memory provider backed by Agent Memory; bind it to a slot with `defineMemory`. */
  memoryProvider(opts: EveMemoryOptions): MemoryProvider {
    const runtime = this.runtime;
    const { formatter = defaultContextFormatter } = opts;
    if (opts.validPackIds?.length) runtime.pinPacks(opts.validPackIds, NAME);
    const sessionOf = (ctx: EveSession) => opts.sessionId?.(ctx) ?? ctx.session.id;
    const callOf = async (ctx: EveSession): Promise<CallOptions | undefined> => {
      const auth = await opts.auth(ctx);
      return auth ? { auth } : undefined;
    };

    return defineMemoryProvider({
      recall: {
        'turn.started': async (ctx) => {
          const call = await callOf(ctx);
          if (!call) return null;
          const resolved = await runtime.resolve(sessionOf(ctx), call);
          // Opens the conversation once and pins its owner: another caller can't read or write it.
          await runtime.startSession(resolved.sessionId, call);
          const messages: Array<{ id: string; content: string }> = [];
          // The pack instruction and catalog ride along every turn, in either context mode;
          // the context read and the catalog fetch run together.
          const withPacks = opts.contextPackTool ?? true;
          const [seeded, packs] = await Promise.all([runtime.seedContext(resolved, formatter), withPacks ? runtime.contextPackBlock(resolved) : '']);
          if (seeded) messages.push({ id: CONTEXT_RECALL_ID, content: seeded });
          if (withPacks) messages.push({ id: CONTEXT_PACKS_RECALL_ID, content: packs });
          return messages.length ? { messages } : null;
        },
      },
      capture: {
        'turn.completed': async (ctx) => {
          const call = await callOf(ctx);
          if (!call) return;
          const sessionId = sessionOf(ctx);
          const start = turnStart(ctx.messages, ctx.turn.input);
          const offset = Math.max(start, 0);
          const records = await runtime.ingestTurn(
            sessionId,
            (owner) =>
              recordsFromMessages(
                ctx.messages.slice(offset) as object[],
                {
                  sessionId,
                  agentId: this.agentId,
                  ownerParticipantId: owner,
                  agentParticipantId: this.agentId,
                  interactionId: ctx.turn.id,
                  timestamp: new Date(),
                  idPrefix: sessionId,
                  offset,
                },
                'vercel',
              ),
            call,
          );
          // eve awaits capture: return once the turn is delivered, not merely scheduled.
          if (records.length) {
            const resolved = await runtime.resolve(sessionId, call);
            await runtime.manager(sessionId, resolved.owner, resolved.conn).flush();
          }
        },
      },
      tools: async (ctx): Promise<MemoryToolSet | null> => {
        const call = await callOf(ctx);
        if (!call) return null;
        const sessionId = sessionOf(ctx);
        const tools: Record<string, ReturnType<typeof defineTool>> = {
          [RECALL_TOOL_NAME]: defineTool({
            description: RECALL_TOOL_DESCRIPTION,
            inputSchema: RECALL_TOOL_PARAMETERS as unknown as Record<string, unknown>,
            execute: async (input: Record<string, unknown>) => (await runtime.callTool(RECALL_TOOL_NAME, input, sessionId, call))!,
          } as never),
        };
        if (opts.contextPackTool ?? true) {
          tools[CONTEXT_PACK_TOOL_NAME] = defineTool({
            description: CONTEXT_PACK_TOOL_DESCRIPTION,
            inputSchema: CONTEXT_PACK_TOOL_PARAMETERS as unknown as Record<string, unknown>,
            execute: async (input: Record<string, unknown>) =>
              (await runtime.callTool(CONTEXT_PACK_TOOL_NAME, input, sessionId, call, {
                validPackIds: opts.validPackIds ?? [],
                paramDefaults: opts.paramDefaults,
                timeoutMs: opts.timeoutMs,
              }))!,
          } as never);
        }
        return tools;
      },
    });
  }

  /** Send records you built yourself for one end user. */
  ingest(sessionId: string, records: AceRecord[], call: CallOptions): Promise<AceRecord[]> {
    return this.runtime.ingest(sessionId, records, call);
  }
}
