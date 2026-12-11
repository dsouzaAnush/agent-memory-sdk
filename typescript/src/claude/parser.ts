// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Incremental reader for Claude Agent SDK transcript JSONL files. Port of
 * adapters/claude/src/agentic_context_claude/parser.py.
 *
 * Adapted: Python keeps one offset and resets it whenever the path changes;
 * one Node process serves many conversations concurrently, so this keeps an
 * offset per transcript (the most recent `maxTranscripts`). A trailing line
 * still being written is left for the next read instead of being skipped.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

type Logger = { warn(message: string): void };

export class TranscriptParser {
  private readonly offsets = new Map<string, number>();

  constructor(
    private readonly logger: Logger = console,
    private readonly maxTranscripts = 1024,
  ) {}

  /** Lines added since the last call for `path`. Malformed JSON lines are skipped with a warning. */
  readIncremental(path: string): Array<Record<string, any>> {
    const start = this.offsets.get(path) ?? 0;
    const size = statSync(path).size;
    // A shorter file was rewritten: read it from the start.
    const from = start > size ? 0 : start;
    const buf = Buffer.alloc(size - from);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buf, 0, buf.length, from);
    } finally {
      closeSync(fd);
    }
    const end = buf.lastIndexOf(0x0a) + 1;
    this.offsets.delete(path);
    this.offsets.set(path, from + end);
    while (this.offsets.size > this.maxTranscripts) this.offsets.delete(this.offsets.keys().next().value!);
    return this.parse(buf.subarray(0, end).toString('utf8'), `at offset ${from}`);
  }

  /** The entire transcript. */
  readAll(path: string): Array<Record<string, any>> {
    return this.parse(readFileSync(path, 'utf8'), 'in transcript');
  }

  /** Forget every offset. */
  reset(): void {
    this.offsets.clear();
  }

  private parse(text: string, where: string): Array<Record<string, any>> {
    const entries: Array<Record<string, any>> = [];
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        this.logger.warn(`Skipping malformed line ${where}`);
      }
    }
    return entries;
  }
}
