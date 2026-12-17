// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Fin + Agent Memory, through the SDK: one small server with two endpoints.
 *
 *   POST /fin/context       Fin data connector → what Agent Memory knows about the customer
 *   POST /intercom/webhook  Intercom webhook   → the conversation into Agent Memory
 *
 * Environment:
 *   SF_PRIVATE_KEY_PATH, SF_CONSUMER_KEY, SF_SUBJECT, SF_LOGIN_URL   connected app (JWT bearer)
 *   BEACON_AGENT_ID          the Agent Memory agent registered for Fin
 *   FIN_CONNECTOR_TOKEN      a long random string; the data connector sends it as a Bearer token
 *   INTERCOM_CLIENT_SECRET   the Intercom app's client secret (signs webhooks)
 *   INTERCOM_TOKEN           optional; an access token with "Read conversations", so each
 *                            webhook reads the whole conversation instead of the webhook's copy
 *
 * Posted parts are remembered in process. In production pass `store` (a
 * `SavedParts` backed by your database) so a restart doesn't post them again.
 *   PORT                     default 3000
 *
 * Customers are matched by their Intercom `external_id` (set it to the
 * Data 360 Individual id when you identify users in the Messenger).
 *
 * In Intercom:
 *   1. Fin → Data connectors → New, POST https://<host>/fin/context, header
 *      `Authorization: Bearer <FIN_CONNECTOR_TOKEN>`, body
 *      `{"conversation_id": "{{conversation.id}}", "user_id": "{{user.user_id}}"}`.
 *   2. Developer Hub → your app → Webhooks: https://<host>/intercom/webhook, topics
 *      conversation.user.created, conversation.user.replied, conversation.operator.replied.
 *
 * Run: npx tsx examples/fin-server.ts
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { FinAdapter, WebhookVerificationError, verifyConnectorToken } from '../src/fin/index.ts';
import { ContextAuth } from '../src/index.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}

const agentId = required('BEACON_AGENT_ID');
const connectorToken = required('FIN_CONNECTOR_TOKEN');
const clientSecret = required('INTERCOM_CLIENT_SECRET');
const privateKey = readFileSync(required('SF_PRIVATE_KEY_PATH'), 'utf8');

const fin = new FinAdapter({ agentId });

/** One auth per customer; the SDK reuses its connection. */
const auths = new Map<string, ContextAuth>();
function authFor(externalId: string | undefined): ContextAuth | undefined {
  if (!externalId) return undefined;
  let auth = auths.get(externalId);
  if (!auth) {
    auth = new ContextAuth({
      privateKey,
      consumerKey: required('SF_CONSUMER_KEY'),
      subject: required('SF_SUBJECT'),
      loginUrl: required('SF_LOGIN_URL'),
      aid: agentId,
      xid: externalId,
    });
    auths.set(externalId, auth);
  }
  return auth;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (req.method === 'POST' && req.url === '/fin/context') {
      if (!verifyConnectorToken(req.headers.authorization, connectorToken)) return send(res, 401);
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const auth = authFor(body.user_id);
      if (!auth) return send(res, 200, { status: 'no_context' });
      return send(res, 200, await fin.context(body.conversation_id, { auth }));
    }
    if (req.method === 'POST' && req.url === '/intercom/webhook') {
      const raw = await readBody(req);
      const posted = await fin.handleWebhook(raw, req.headers['x-hub-signature'] as string | undefined, clientSecret, {
        accessToken: process.env.INTERCOM_TOKEN,
        auth: (conversation) => authFor(FinAdapter.customerId(conversation)),
      });
      return send(res, 200, { posted });
    }
    send(res, 404);
  } catch (error) {
    if (error instanceof WebhookVerificationError) return send(res, 401);
    console.error(error);
    send(res, 500);
  }
}

const server = createServer((req, res) => void handle(req, res));

server.listen(Number(process.env.PORT ?? 3000), () => console.info(`fin-server on :${process.env.PORT ?? 3000}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => void fin.close().then(() => process.exit(0))));
}
