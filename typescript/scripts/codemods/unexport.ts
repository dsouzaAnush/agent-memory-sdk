// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Codemod: drop the `export` keyword from top-level declarations that only
 * their own file uses (what `npx knip` reports as unused exports). Edits come
 * from the TypeScript syntax tree, never text matching, so a name in a
 * comment, a string or another declaration is left alone.
 *
 *   node scripts/codemods/unexport.ts src/pkce.ts:codeChallenge,openInBrowser ...
 */
import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

function declaredNames(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : []));
  }
  const name = (statement as ts.DeclarationStatement).name;
  return name && ts.isIdentifier(name) ? [name.text] : [];
}

export function unexport(source: string, fileName: string, names: ReadonlySet<string>): { text: string; removed: string[] } {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const edits: Array<{ start: number; end: number }> = [];
  const removed: string[] = [];
  for (const statement of file.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const keyword = modifiers?.find((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!keyword || modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) continue;
    const declared = declaredNames(statement);
    if (!declared.length || !declared.every((n) => names.has(n))) continue;
    // The keyword and the whitespace after it.
    let end = keyword.end;
    while (/\s/.test(source[end] ?? '')) end++;
    edits.push({ start: keyword.getStart(file), end });
    removed.push(...declared);
  }
  let text = source;
  for (const { start, end } of edits.reverse()) text = text.slice(0, start) + text.slice(end);
  return { text, removed };
}

if (import.meta.main) {
  for (const arg of process.argv.slice(2)) {
    const [path, list] = arg.split(':');
    if (!path || !list) throw new Error(`expected <file>:<name>[,<name>...], got ${arg}`);
    const names = new Set(list.split(','));
    const { text, removed } = unexport(readFileSync(path, 'utf8'), path, names);
    const missing = [...names].filter((n) => !removed.includes(n));
    if (missing.length) throw new Error(`${path}: no exported top-level declaration for ${missing.join(', ')}`);
    writeFileSync(path, text);
    console.info(`${path}: unexported ${removed.join(', ')}`);
  }
}
