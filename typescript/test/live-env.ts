// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Setup for the live tests: the same variables as the Python smoke tiers
 * (smoke/README.md), from the shell or examples/ace_agent.env (shell wins).
 * Live tests run only with SMOKE_LIVE=1.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { ContextAuth } from '../src/index.ts';

const ENV_FILE = new URL('../../examples/ace_agent.env', import.meta.url);

function loadEnv(): Record<string, string | undefined> {
  const file: Record<string, string> = {};
  try {
    for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) file[m[1]!] = m[2]!.replace(/^['"]|['"]$/g, '');
    }
  } catch {
    // no env file: the shell must carry everything
  }
  return { ...file, ...process.env };
}

export const env = loadEnv();

const ORG = ['SF_PRIVATE_KEY_PATH', 'SF_CONSUMER_KEY', 'SF_SUBJECT', 'SF_LOGIN_URL', 'BEACON_AGENT_ID', 'BEACON_OWNER_ID'] as const;

/** Whether a live test with these extra variables can run. */
export const liveEnabled = (...extra: string[]) => env.SMOKE_LIVE === '1' && [...ORG, ...extra].every((k) => env[k]);

/** Service-account auth for the configured owner (`xid = BEACON_OWNER_ID`). */
export function liveAuth(): ContextAuth {
  return new ContextAuth({
    privateKey: readFileSync(env.SF_PRIVATE_KEY_PATH!.replace(/^~/, homedir()), 'utf8'),
    consumerKey: env.SF_CONSUMER_KEY!,
    subject: env.SF_SUBJECT!,
    loginUrl: env.SF_LOGIN_URL!,
    aid: env.BEACON_AGENT_ID!,
    xid: env.BEACON_OWNER_ID!,
  });
}
