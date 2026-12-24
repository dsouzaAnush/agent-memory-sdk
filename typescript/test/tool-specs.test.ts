// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The fixtures are generated from the Python SDK (scripts/build_fixtures.py):
// the model sees the same tools, text and catalog from either language.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_PACK_INSTRUCTION,
  CONTEXT_PACK_LIST_MARKER,
  CONTEXT_PACK_TIMEOUT_MS,
  CONTEXT_PACK_TOOL_DESCRIPTION,
  CONTEXT_PACK_TOOL_NAME,
  CONTEXT_PACK_TOOL_PARAMETERS,
  CONTEXT_PACK_VERSION_GUIDANCE,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
  SYSTEM_PROMPT_TYPE_CONTEXT_PACK,
  contextPackParams,
  memorySystemPromptGuidance,
  patchPackVersionInCatalog,
  versionMismatchEntry,
} from '../src/index.ts';

const load = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

describe('tool contract', () => {
  const contract = load('tool_contract.json');

  it('recall tool', () => {
    expect({ name: RECALL_TOOL_NAME, description: RECALL_TOOL_DESCRIPTION, parameters: RECALL_TOOL_PARAMETERS }).toEqual(contract.recall);
  });

  it('context-pack tool', () => {
    expect({
      name: CONTEXT_PACK_TOOL_NAME,
      description: CONTEXT_PACK_TOOL_DESCRIPTION,
      parameters: CONTEXT_PACK_TOOL_PARAMETERS,
      timeout_s: CONTEXT_PACK_TIMEOUT_MS / 1000,
    }).toEqual(contract.context_pack);
  });

  it('prompt text', () => {
    expect(memorySystemPromptGuidance()).toBe(contract.context_system_prompt_guidance);
    expect(CONTEXT_PACK_INSTRUCTION).toBe(contract.context_pack_instruction);
    expect(CONTEXT_PACK_VERSION_GUIDANCE).toBe(contract.context_pack_version_guidance);
    expect(CONTEXT_PACK_LIST_MARKER).toBe(contract.context_pack_list_marker);
    expect(SYSTEM_PROMPT_TYPE_CONTEXT_PACK).toBe(contract.system_prompt_type_context_pack);
  });

  // Values are sent as Python str() gives them: nested dicts and lists as their repr.
  it.each(
    contract.context_pack_params as Array<{
      name: string;
      raw_params: unknown;
      query: string;
      defaults: Record<string, unknown>;
      expected: Record<string, string>;
    }>,
  )('contextPackParams: $name', ({ raw_params, query, defaults, expected }) => {
    expect(contextPackParams(raw_params, query, defaults)).toEqual(expected);
  });
});

describe('context-pack versions', () => {
  const fixture = load('pack_versions.json');

  it.each(fixture.version_mismatch_entry as Array<{ name: string; payload: unknown; expected: unknown }>)(
    'versionMismatchEntry: $name',
    ({ payload, expected }) => {
      expect(versionMismatchEntry(payload)).toEqual(expected);
    },
  );

  it.each(fixture.patch_pack_version_in_catalog as Array<{ name: string; catalog: string; pack_id: string; new_version: number | null; expected: string }>)(
    'patchPackVersionInCatalog: $name',
    ({ catalog, pack_id, new_version, expected }) => {
      expect(patchPackVersionInCatalog(catalog, pack_id, new_version)).toBe(expected);
    },
  );
});
