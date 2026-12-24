// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Context-pack catalog and server-published prompts: the per-agent state every
 * adapter shares between its users. Counterpart of `SessionPrompt` in
 * src/agentic_context/retrieval.py and the adapters' `_PackCatalog`.
 */

import type { ContextClient } from './client.ts';
import { pyJsonDumps } from './py-json.ts';
import {
  CONTEXT_PACK_INSTRUCTION,
  CONTEXT_PACK_LIST_MARKER,
  SYSTEM_PROMPT_TYPE_CONTEXT_PACK,
  packRepublishedNotice,
  patchPackVersionInCatalog,
  removePackFromCatalog,
} from './tool-specs.ts';

type Logger = Pick<Console, 'info' | 'warn'>;

/**
 * Server-published system prompt, fetched once per session and pinned, so the
 * prompt never changes mid-conversation. A miss or any fetch error pins the
 * bundled `fallback`; after an error, new sessions skip the fetch for
 * `FAILURE_COOLDOWN_MS` so an outage doesn't make every first turn wait out
 * the retry budget. At most `maxSessions` sessions are remembered (least
 * recently used first out).
 */
export class SessionPrompt {
  static readonly DEFAULT_MAX_SESSIONS = 10_000;
  static readonly FAILURE_COOLDOWN_MS = 10_000;
  private readonly fallback: string;
  private readonly promptType: string;
  private readonly maxSessions: number;
  private readonly bySession = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();
  private failedAt?: number;
  private readonly log: Logger;

  constructor(fallback: string, promptType: string = SYSTEM_PROMPT_TYPE_CONTEXT_PACK, opts: { maxSessions?: number; logger?: Logger } = {}) {
    this.fallback = fallback;
    this.promptType = promptType;
    this.maxSessions = opts.maxSessions ?? SessionPrompt.DEFAULT_MAX_SESSIONS;
    this.log = opts.logger ?? console;
  }

  /** True if `text` (or the bundled fallback) is already in `prompt`. */
  presentIn(prompt: string | undefined, text: string): boolean {
    return !!prompt && (prompt.includes(text) || prompt.includes(this.fallback));
  }

  forget(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  clear(): void {
    this.bySession.clear();
  }

  /** The session's prompt, fetched on its first turn. With no client, the fallback, unpinned. */
  get(sessionId: string, client: Pick<ContextClient, 'getSystemPrompt'> | undefined): Promise<string> {
    const pinned = this.bySession.get(sessionId);
    if (pinned !== undefined) {
      this.bySession.delete(sessionId);
      this.bySession.set(sessionId, pinned);
      return Promise.resolve(pinned);
    }
    if (!client) return Promise.resolve(this.fallback);
    if (this.failedAt !== undefined && Date.now() - this.failedAt < SessionPrompt.FAILURE_COOLDOWN_MS) {
      return Promise.resolve(this.pin(sessionId, undefined));
    }
    // Concurrent first turns of one session share the fetch, so they pin the same text.
    let fetching = this.inflight.get(sessionId);
    if (!fetching) {
      fetching = client
        .getSystemPrompt(this.promptType)
        .then(
          (text) => this.pin(sessionId, text),
          (error: unknown) => {
            this.failedAt = Date.now();
            this.log.warn(`server-side ${this.promptType} fetch failed; using bundled fallback for session ${sessionId.slice(0, 8)}: ${String(error)}`);
            return this.pin(sessionId, undefined);
          },
        )
        .finally(() => this.inflight.delete(sessionId));
      this.inflight.set(sessionId, fetching);
    }
    return fetching;
  }

  private pin(sessionId: string, text: string | undefined): string {
    const existing = this.bySession.get(sessionId);
    if (existing !== undefined) return existing;
    const value = text || this.fallback;
    this.bySession.set(sessionId, value);
    while (this.bySession.size > this.maxSessions) this.bySession.delete(this.bySession.keys().next().value!);
    return value;
  }
}

/** One pack in the catalog block the model sees. */
interface CatalogEntry {
  description: string;
  dataNeeds: Array<{ name: unknown; dataNeedDescription: string; parameters: unknown[] }>;
  version?: number;
  /** Set on a refresh that saw this pack's version go up; cleared by the next refresh. */
  notice?: string;
}

/**
 * An adapter's context-pack catalog: one per agent, shared by every user.
 * `allowedIds` is authoritative for the pack tool; `block` is the
 * "[Available context packs]\n<json>" text the model sees. Both are written
 * together (`publish`), so the model never sees an id the tool would reject
 * and vice versa. `versions` lets the tool fill in an omitted
 * `context_pack_version`; `prompt` pins the server's pack instruction per
 * session.
 */
export class PackCatalog {
  allowedIds = new Set<string>();
  block = '';
  versions = new Map<string, number>();
  /** Packs that were listed and then dropped, or answered 404/410: the tool says `pack_removed`. */
  removed = new Set<string>();
  /** A server fetch has listed packs: from then on the server is authoritative, never the pinned ids. */
  serverSeen = false;
  /** A fetch has completed (listed or empty). */
  loaded = false;
  /** `performance.now()` of the last fetch attempt (for the TTL refresh), or `null`. */
  fetchedAt: number | null = null;
  readonly prompt: SessionPrompt;
  /** Pack ids the integrator declared for the pack tool: the catalog when the server has none. */
  private pinned: string[] = [];

  constructor(logger?: Logger) {
    this.prompt = new SessionPrompt(CONTEXT_PACK_INSTRUCTION, SYSTEM_PROMPT_TYPE_CONTEXT_PACK, { logger });
  }

  get pinnedIds(): readonly string[] {
    return this.pinned;
  }

  /**
   * Declare the pack tool's ids. One adapter has one pinned set: a different
   * second set throws (build a second adapter for a second agent).
   */
  pin(validPackIds: readonly string[], adapter: string): void {
    const next = [...validPackIds];
    if (this.pinned.length && JSON.stringify(this.pinned) !== JSON.stringify(next)) {
      throw new Error(
        `${adapter}: the context-pack tool was already built with pinned ids ${JSON.stringify(this.pinned)}; ` +
          `a second set ${JSON.stringify(next)} would change the catalog under the first tool. Build a second adapter for it.`,
      );
    }
    this.pinned = next;
    this.seedPinned();
  }

  /** Publish the pinned ids while nothing is published and the server has never listed packs. */
  seedPinned(): void {
    if (!this.serverSeen && !this.allowedIds.size) this.publish(this.pinnedCatalog());
  }

  /**
   * Replace the catalog with the server's pack list (`getContextPackList`).
   * An empty list falls back to the pinned ids only until the server has
   * listed packs; after that it means no packs. Packs dropped since the last
   * list answer `pack_removed`; a version bump puts a `notice` on its entry.
   */
  update(list: { contextPacks?: Array<Record<string, unknown>> }): void {
    const map: Record<string, CatalogEntry> = {};
    const versions = new Map<string, number>();
    for (const pack of list.contextPacks ?? []) {
      const id = String(pack.contextPackId);
      const entry: CatalogEntry = {
        description: typeof pack.description === 'string' ? pack.description : '',
        dataNeeds: ((pack.dataNeeds as Array<Record<string, unknown>> | undefined) ?? []).map((need) => ({
          name: need.name,
          dataNeedDescription: typeof need.description === 'string' ? need.description : '',
          parameters: (need.parameters as unknown[] | undefined) ?? [],
        })),
      };
      // Only integer versions reach the model (null means the server has no revision).
      if (Number.isInteger(pack.version)) {
        entry.version = pack.version as number;
        versions.set(id, pack.version as number);
        const notice = packRepublishedNotice(this.versions.get(id), entry.version);
        if (notice) entry.notice = notice;
      }
      map[id] = entry;
    }
    let next = map;
    if (Object.keys(map).length) this.serverSeen = true;
    else if (!this.serverSeen) next = this.pinnedCatalog();
    const ids = new Set(Object.keys(next));
    this.removed = new Set([...this.removed, ...[...this.allowedIds].filter((id) => !ids.has(id))].filter((id) => !ids.has(id)));
    this.publish(next, versions);
    this.loaded = true;
  }

  /** A failed or empty fetch: keep what is published, or publish the pinned ids if nothing is. */
  fetchFailed(): void {
    this.seedPinned();
  }

  /** Drop a pack the server answered 404/410 for. */
  forget(packId: string): void {
    this.allowedIds.delete(packId);
    this.versions.delete(packId);
    this.block = removePackFromCatalog(this.block, packId);
    this.removed.add(packId);
  }

  /** The catalog is older than `ttlMs` (never stale without a TTL). */
  isStale(ttlMs: number | null): boolean {
    return ttlMs !== null && (this.fetchedAt === null || performance.now() - this.fetchedAt >= ttlMs);
  }

  /** After a "version_expired": remember the pack's latest version (or drop it) in the map and the block. */
  patchVersion(packId: string, latest: number | null): void {
    if (Number.isInteger(latest)) this.versions.set(packId, latest!);
    else this.versions.delete(packId);
    this.block = patchPackVersionInCatalog(this.block, packId, latest);
  }

  private pinnedCatalog(): Record<string, CatalogEntry> {
    return Object.fromEntries(this.pinned.filter((id) => !this.removed.has(id)).map((id) => [id, { description: '', dataNeeds: [] }]));
  }

  private publish(map: Record<string, CatalogEntry>, versions = new Map<string, number>()): void {
    this.allowedIds = new Set(Object.keys(map));
    this.block = `${CONTEXT_PACK_LIST_MARKER}\n${pyJsonDumps(map)}`;
    this.versions = versions;
  }
}
