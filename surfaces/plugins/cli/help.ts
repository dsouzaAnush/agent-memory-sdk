// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// The messages/<command>.md help of one command: summary, description and examples.
// Pure: no Forge runtime import.
//
// Description, in order (each paragraph only when its fact holds):
//   METHOD route (the surface base + the table's path, as the CLI names its placeholders)
//   read-only    a non-GET the spec marks x-agent-memory-read-only     READ_ONLY
//   write        any other non-GET                                     WRITE
//   body         the command takes --body-file (x-agent-memory-cli.body) BODY
//   the spec description (or the `description` hint)
//   tips         x-agent-memory-cli.tips, one paragraph each
//   paging       paginated; page-style (page/hasMore) adds PAGE_STYLE   PAGE_STYLE, CONTINUATION
// Example lines: --target-org, then in flag order every required flag, both flags of each
// `together` pair, and any flag an `examples` entry names; its `extra` flags; then --body-file, --dry-run (writes), --json.
import { isWrite } from '../shared/facts.js';
import { sentence, shellWord } from '../shared/text.js';
import type { Command, Example, Operation, Parameter } from './derive.js';

export const READ_ONLY = 'Read-only: needs no write approval.';
export const WRITE =
  'Writes default to disabled. Review --dry-run before enabling --allow-write. Interactive execution asks for confirmation; automation requires --no-prompt --confirm FINGERPRINT. Read affected state before retrying an uncertain outcome.';
export const BODY = 'Supply the published JSON body using --body-file. Identifiers in flags are placed in their published header, query, or path locations.';
export const PAGE_STYLE = 'Pages start at 1; continue while hasMore is true.';
export const CONTINUATION = 'To read the next page, run the command in result.continuation.';

export function summary({ method, help }: Command): string {
  return sentence(help.summary ?? method.summary);
}

export function description({ operation: o, method, help }: Command): string {
  const paragraphs = [`${o.method} ${help.route}`];
  if (o.readOnly) paragraphs.push(READ_ONLY);
  else if (isWrite(method)) paragraphs.push(WRITE);
  if (o.body) paragraphs.push(BODY);
  paragraphs.push((help.description ?? method.description).trim(), ...help.tips.map((tip) => tip.trim()));
  if (o.paginated) paragraphs.push(...(o.pageStyle?.style === 'page' ? [PAGE_STYLE] : []), CONTINUATION);
  return paragraphs.filter(Boolean).join('\n\n');
}

/** Flags of the `together` pairs: those `requires` holds both ways round. */
function paired(o: Operation): Set<string> {
  const requires = o.requires ?? [];
  return new Set(requires.filter(([a, b]) => requires.some(([c, d]) => c === b && d === a)).flat());
}

/** A flag's example value: the entry's, the flag's (hint, placeholder, spec example), its first option, its minimum, or EXAMPLE_ID. */
function valueOf(p: Parameter, command: Command, entry: Example): string | undefined {
  const given = entry.values?.[p.name];
  if (p.kind === 'boolean') return given === false ? undefined : '';
  if (given !== undefined) return String(given);
  return command.help.values[p.name] ?? p.options?.[0] ?? (p.kind === 'integer' ? String(p.min ?? 1) : p.kind === 'map' ? 'key=EXAMPLE_ID' : 'EXAMPLE_ID');
}

function exampleLine(command: Command, entry: Example): string {
  const { operation: o, method, help } = command;
  const together = paired(o);
  const named = new Set([...(entry.with ?? []), ...Object.keys(entry.values ?? {})]);
  const flags = ['--target-org my-org'];
  for (const p of o.parameters) {
    if (!p.required && !together.has(p.name) && !named.has(p.name)) continue;
    const value = valueOf(p, command, entry);
    if (value === undefined) continue;
    flags.push(value === '' ? `--${p.name}` : `--${p.name} ${shellWord(value)}`);
  }
  for (const [name, value] of Object.entries(entry.extra ?? {})) flags.push(value === true ? `--${name}` : `--${name} ${shellWord(String(value))}`);
  if (o.body) flags.push(`--body-file ${help.bodyFile}`);
  if (isWrite(method)) flags.push('--dry-run');
  flags.push('--json');
  const line = `<%= config.bin %> <%= command.id %> ${flags.join(' ')}`;
  return entry.summary ? `- ${entry.summary.trim()}\n  ${line}` : `- ${line}`;
}

export function examples(command: Command): string {
  return command.help.examples.map((entry) => exampleLine(command, entry)).join('\n\n');
}
