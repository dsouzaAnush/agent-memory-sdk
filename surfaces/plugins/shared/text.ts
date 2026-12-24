// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Text helpers the CLI help and the reference pages share. Pure: no Forge runtime import.

/** Text inside a double-quoted shell word: `"`, `\`, `$` and backquote escaped. */
export const shellEscape = (text: string) => text.replace(/["\\$`]/g, '\\$&');

/** A value as one shell word: as is when it holds only plain characters, double-quoted otherwise. */
export const shellWord = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `"${shellEscape(value)}"`);

/** `text` trimmed, capitalized and ending in a full stop (or the `!`/`?` it has). */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const capital = t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capital) ? capital : capital + '.';
}
