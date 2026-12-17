// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Repo rules no stock ESLint rule covers.
 *
 * - `copyright-header`: every source file opens with the Salesforce header
 *   (autofix adds it).
 * - `no-secret-in-log`: nothing named like a credential (token, secret,
 *   password, private key, API key, authorization, cookie) reaches a log call.
 *   The SDK holds every user's credentials; a log line is the easiest leak.
 */
const HEADER = ['// Copyright (c) 2026, Salesforce, Inc.,', '// All rights reserved.', '// For full license text, see the LICENSE.txt file'];

const SECRET = /(token|secret|password|passwd|private_?key|api_?key|authorization|cookie|credential)/i;
// Names that only describe a secret (its type or count), never hold it.
const SAFE = /(type|kind|name|count|length|ttl|expir|url|path|env|header_?name)s?$/i;
const LOG_METHODS = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace']);
// Functions that make a secret safe to log (a masked hint, a hash, an error's description).
const SANITIZERS = /^(keyHint|hint|mask\w*|redact\w*|hash\w*|describe)$/;

/** The method called, for `console.x(...)`, `log.x(...)`, `logger.x(...)`, `this.runtime.log.x(...)`. */
function isLogCall(node) {
  const callee = node.callee;
  if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier' || !LOG_METHODS.has(callee.property.name)) return false;
  const object = callee.object;
  const name =
    object.type === 'Identifier' ? object.name : object.type === 'MemberExpression' && object.property.type === 'Identifier' ? object.property.name : '';
  return /^(console|log|logger)$/.test(name);
}

const copyrightHeader = {
  meta: { type: 'problem', fixable: 'code', messages: { missing: 'Start the file with the Salesforce copyright header.' }, schema: [] },
  create(context) {
    return {
      Program(node) {
        const text = context.sourceCode.getText();
        const lines = text.replace(/^#![^\n]*\n/, '').split('\n', 3);
        if (HEADER.every((line, i) => lines[i] === line)) return;
        context.report({ node, messageId: 'missing', fix: (fixer) => fixer.insertTextBeforeRange([0, 0], `${HEADER.join('\n')}\n\n`) });
      },
    };
  },
};

const noSecretInLog = {
  meta: { type: 'problem', messages: { secret: '`{{name}}` looks like a credential; keep it out of log calls.' }, schema: [] },
  create(context) {
    const check = (node) => {
      const name =
        node.type === 'Identifier'
          ? node.name
          : node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier'
            ? node.property.name
            : undefined;
      if (name && SECRET.test(name) && !SAFE.test(name)) context.report({ node, messageId: 'secret', data: { name } });
    };
    const walk = (node) => {
      if (!node || typeof node.type !== 'string') return;
      if (node.type === 'Identifier' || node.type === 'MemberExpression') check(node);
      if (node.type === 'MemberExpression') return walk(node.object);
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && SANITIZERS.test(node.callee.name)) return;
      for (const key of Object.keys(node)) {
        if (key === 'parent') continue;
        const child = node[key];
        if (Array.isArray(child)) child.forEach(walk);
        else if (child && typeof child.type === 'string') walk(child);
      }
    };
    return {
      CallExpression(node) {
        if (isLogCall(node)) node.arguments.forEach(walk);
      },
    };
  },
};

export default { meta: { name: 'agent-memory-local' }, rules: { 'copyright-header': copyrightHeader, 'no-secret-in-log': noSecretInLog } };
