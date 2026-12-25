// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Vercel AI SDK adapter (`ai` >= 5; verified against 7.x). TypeScript only:
 * the Python SDK has no counterpart.
 *
 * Works with every provider the AI SDK supports, without wrapping the model.
 * Holds no credentials: each turn passes the end user's `auth`.
 *
 *   const adapter = new VercelAiAdapter({ agentId: 'support-bot' });
 *   // Every turn: the AI SDK keeps no system prompt between calls.
 *   const system = BASE_PROMPT + (await adapter.seedContext(sessionId, { auth }));
 *   await generateText({
 *     model, system, prompt,
 *     tools: { ...myTools, ...adapter.tools(sessionId, { auth }) },
 *     onFinish: adapter.onFinish({ sessionId, auth, userMessage: prompt }),
 *   });
 *   await adapter.release(auth); // when that user is done
 *   await adapter.close();       // on shutdown
 *
 * One `ingest()` per turn: the user message plus every step's reasoning, tool
 * calls, tool results and text.
 */
import { jsonSchema, tool, type StepResult, type ToolSet } from 'ai';
import { toText } from '../mappers/responses-items.ts';
import type { AceRecord } from '../models.ts';
import {
  RuntimeAdapter,
  defaultContextFormatter,
  newTurnId,
  type AdapterOptions,
  type CallOptions,
  type ContextFormatter,
  type ContextPackToolOptions,
} from '../runtime.ts';
import {
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_TOOL_PARAMETERS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
} from '../tool-specs.ts';

export interface RecordsFromStepsInput {
  steps: ReadonlyArray<StepResult<ToolSet>>;
  sessionId: string;
  agentId: string;
  ownerId: string;
  /** The user's text for this turn. Omit when the turn has no new user message. */
  userMessage?: string;
  /** Stable per-turn id; becomes interactionId and the id prefix. */
  turnId: string;
  /** When the user message was received. Defaults to the first step's response time. */
  startedAt?: Date;
}

/**
 * Pure mapping from AI SDK steps to Records. Usable on its own for snapshot
 * ingestion. Participants are the plain `ownerId` and `agentId`, as the
 * lifecycle registers them.
 */
export function recordsFromSteps(input: RecordsFromStepsInput): AceRecord[] {
  const { steps, sessionId, agentId, ownerId, userMessage, turnId } = input;
  const base = { session_id: sessionId, agent_id: agentId, interaction_id: turnId };
  const agent = { ...base, participant_id: agentId };
  const records: AceRecord[] = [];

  if (userMessage !== undefined) {
    records.push({
      ...base,
      event_id: `${turnId}-user`,
      event_type: 'user_message',
      participant_id: ownerId,
      content: userMessage,
      timestamp: input.startedAt ?? steps[0]?.response.timestamp ?? new Date(),
    });
  }

  steps.forEach((step, i) => {
    const ts = step.response.timestamp ?? new Date();
    const stepId = `${turnId}-s${i}`;

    if (step.reasoningText) {
      records.push({
        ...agent,
        event_id: `${stepId}-reasoning`,
        event_type: 'agent_reasoning',
        category: 'Trace',
        variable: { OutputValueText: step.reasoningText },
        timestamp: ts,
      });
    }
    for (const call of step.toolCalls) {
      records.push({
        ...agent,
        event_id: call.toolCallId,
        event_type: 'tool_call',
        category: 'Trace',
        variable: { Name: call.toolName, InputValueText: toText(call.input) },
        timestamp: ts,
      });
    }
    for (const result of step.toolResults) {
      records.push({
        ...agent,
        event_id: `${result.toolCallId}-result`,
        event_type: 'tool_result',
        category: 'Trace',
        variable: { Name: result.toolName, OutputValueText: toText(result.output) },
        timestamp: ts,
      });
    }
    if (step.text) {
      records.push({
        ...agent,
        event_id: `${stepId}-response`,
        event_type: 'agent_response',
        content: step.text,
        timestamp: ts,
      });
    }
  });
  return records;
}

export interface TurnOptions extends CallOptions {
  /** Conversation id. Reuse it across turns to keep one conversation. */
  sessionId: string;
  userMessage?: string;
  turnId?: string;
}

export interface VercelToolOptions extends CallOptions, Partial<ContextPackToolOptions> {
  /** Offer `get_context_pack`. Default true, as on the official adapters. */
  contextPackTool?: boolean;
}

/** Accepts every `AdapterOptions` field (agentId, contextMode, callbacks, ...). */
export class VercelAiAdapter extends RuntimeAdapter {
  constructor(opts: AdapterOptions) {
    super('VercelAiAdapter', 'VercelAI', opts);
  }

  /**
   * Text to append to `system`: the FAST context ("auto" mode), then the
   * context-pack instruction and `[Available context packs]` catalog (either
   * mode, as on the official adapters; `contextPackTool: false` leaves them
   * out). The AI SDK keeps no prompt between calls, so call it every turn: the
   * conversation's one context read is cached and the catalog refreshes as
   * the official adapters' does.
   */
  async seedContext(
    sessionId: string,
    {
      auth,
      ownerId,
      formatter = defaultContextFormatter,
      contextPackTool = true,
    }: CallOptions & { formatter?: ContextFormatter; contextPackTool?: boolean } = {},
  ): Promise<string> {
    const resolved = await this.runtime.resolve(sessionId, { auth, ownerId }, false);
    const seeded = this.runtime.seededContext(resolved, formatter);
    if (!contextPackTool) return seeded;
    // The context read and the catalog fetch run together.
    return (await Promise.all([seeded, this.runtime.contextPackBlock(resolved)])).filter(Boolean).join('\n\n');
  }

  /**
   * The recall tool and the context-pack tool (unless `contextPackTool: false`),
   * bound to one conversation and its end user, so the model never supplies an
   * owner. `validPackIds` stand in for the catalog until the server's loads.
   */
  tools(sessionId: string, { auth, ownerId, validPackIds, paramDefaults, timeoutMs, contextPackTool = true }: VercelToolOptions = {}): ToolSet {
    const runtime = this.runtime;
    const call = { auth, ownerId };
    // Pinned so the prompt's catalog (`seedContext`) lists the same fallback ids the tool accepts.
    if (contextPackTool && validPackIds?.length) runtime.pinPacks(validPackIds, 'VercelAiAdapter');
    const tools: ToolSet = {
      [RECALL_TOOL_NAME]: tool({
        description: RECALL_TOOL_DESCRIPTION,
        inputSchema: jsonSchema<{ topic: string }>(RECALL_TOOL_PARAMETERS),
        execute: (args) => runtime.callTool(RECALL_TOOL_NAME, args, sessionId, call),
      }),
    };
    if (contextPackTool) {
      tools[CONTEXT_PACK_TOOL_NAME] = tool({
        description: CONTEXT_PACK_TOOL_DESCRIPTION,
        inputSchema: jsonSchema<{ context_pack_id: string; params: string; context_pack_version?: number | null }>(CONTEXT_PACK_TOOL_PARAMETERS),
        execute: (args) => runtime.callTool(CONTEXT_PACK_TOOL_NAME, args, sessionId, call, { validPackIds: validPackIds ?? [], paramDefaults, timeoutMs }),
      });
    }
    return tools;
  }

  /**
   * `onFinish` handler for one turn. Create it when the user message arrives.
   * Ingestion is best-effort: a mapping or delivery problem never fails the turn.
   */
  onFinish({ sessionId, auth, ownerId, userMessage, turnId = newTurnId() }: TurnOptions) {
    const startedAt = new Date();
    return (event: { steps: ReadonlyArray<StepResult<ToolSet>> }) => {
      void this.runtime.track(
        this.runtime.ingestTurn(
          sessionId,
          (owner) => recordsFromSteps({ steps: event.steps, sessionId, agentId: this.agentId, ownerId: owner, userMessage, turnId, startedAt }),
          { auth, ownerId },
        ),
      );
    };
  }

  /** Send records you built (e.g. with `recordsFromSteps`) for one end user. */
  ingest(sessionId: string, records: AceRecord[], call: CallOptions): Promise<AceRecord[]> {
    return this.runtime.ingest(sessionId, records, call);
  }
}
