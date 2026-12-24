// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/** AgentContextClient model tool schemas (Design.md §8). Used by `toolSpecs` / `callTool`. */

export interface ToolSpec {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
}

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'ace_get_context',
    description:
      'Retrieve the latest customer memory (profile, prior ' +
      'summaries, cross-session facts). Use to ' +
      'refresh memory seeded at session open. For structured pack ' +
      'data use ace_get_context_pack. conversation_id optional when ' +
      'bound.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Omit when the conversation is already bound',
        },
      },
      required: [],
    },
  },
  {
    name: 'ace_get_context_pack',
    description:
      'Fetch one context pack. Pass context_pack_id from ' +
      "[Available context packs] and that pack's declared params only. " +
      'Returns status ok | invalid_pack | pack_removed | version_expired ' +
      '| not_ready. conversation_id optional when bound.',
    parameters: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Omit when the conversation is already bound',
        },
        context_pack_id: {
          type: 'string',
          description: 'Pack id from the available-packs catalog',
        },
        params: {
          type: 'object',
          description: 'Declared pack parameters only',
          additionalProperties: true,
        },
        context_pack_version: {
          type: 'integer',
          description: "The pack's catalog `version`, when the entry has one",
        },
      },
      required: ['context_pack_id'],
    },
  },
];
