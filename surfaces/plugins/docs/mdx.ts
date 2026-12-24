// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// MDX text helpers. Spec prose goes into MDX, where `{` starts an expression
// and `<` a tag, so both are escaped outside inline code.

/** Escapes MDX syntax in prose, leaving `code spans` alone. */
export function prose(text: string): string {
  return text
    .trim()
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/[{}<>]/g, (c) => '\\' + c)))
    .join('');
}

/** A JSX attribute value: double quotes and braces would end or open an expression. */
export function attr(text: string): string {
  return text.replace(/"/g, "'").replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

/** A frontmatter string, on one line. */
export function yamlString(text: string): string {
  return JSON.stringify(text.replace(/\s+/g, ' ').trim().replace(/"/g, "'"));
}

/** The first sentence of `text`, or all of it. */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(flat);
  return m ? m[1] : flat;
}

export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const capital = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capital) ? capital : capital + '.';
}

const STATUS: Record<string, string> = {
  '200': 'OK',
  '201': 'Created',
  '202': 'Accepted',
  '204': 'No Content',
  '400': 'Bad request',
  '401': 'Unauthorized',
  '403': 'Forbidden',
  '404': 'Not found',
  '409': 'Conflict',
  '410': 'Gone',
  '500': 'Internal server error',
};

export function statusText(status: string): string {
  return STATUS[status] ? `${status} ${STATUS[status]}` : status;
}
