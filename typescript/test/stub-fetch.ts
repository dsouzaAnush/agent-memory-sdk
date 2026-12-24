// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

import { checkContract } from './contract.ts';

export interface Sent {
  method: string;
  url: URL;
  headers: Headers;
  body: any;
  redirect: RequestRedirect;
}

export type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;

/**
 * In-process `fetch` double: records every request (generated client or raw
 * `fetch(url, init)`) and answers from `route`. Default reply: 200 `{}`.
 */
export function stubFetch(route: (req: Sent, n: number) => Reply | Promise<Reply> = () => undefined) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const raw = await req.text();
    let body: unknown = raw || undefined;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      // form bodies stay as text
    }
    const entry: Sent = { method: req.method, url: new URL(req.url), headers: req.headers, body, redirect: req.redirect };
    sent.push(entry);
    checkContract(entry.method, entry.url.pathname);
    const reply = (await route(entry, sent.length - 1)) ?? {};
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  }) as typeof fetch;
  return { fetchImpl, sent };
}
