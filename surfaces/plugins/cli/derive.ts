// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Derives the sf ace operation table from the Forge model plus x-agent-memory-cli hints.
// Pure: no Forge runtime import, so the shapes are testable outside the sandbox.
import type { Field, Forge, Method, Type } from '@cloudflare/forge/plugin';
import { auth, BINDING, BOUNDS, hint, READ_ONLY, type Bounds } from '../shared/facts.js';
import { enumValues, objectOf, resolve } from '../shared/types.js';

export const HINT = 'x-agent-memory-cli';

type Location = 'path' | 'query' | 'header' | 'body';
export type Parameter = {
  name: string;
  location: Location;
  wire: string;
  required: boolean;
  options?: string[];
  kind?: 'integer' | 'multiple' | 'boolean' | 'map';
  min?: number;
  max?: number;
  also?: Array<{ location: Location; wire: string }>;
};
type PageStyle = { style: 'offset'; items: string; max: number } | { style: 'page'; items: string };
export type Operation = {
  command: string;
  surface: 'configuration' | 'runtime';
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  parameters: Parameter[];
  body?: string;
  readOnly?: boolean;
  paginated?: boolean;
  pageStyle?: PageStyle;
  requires?: Array<[string, string]>;
  warning?: string;
};
/** One generated command, with the Forge method it comes from (for docs text). */
export type Command = { operation: Operation; method: Method };

type OperationHint = {
  command?: string;
  body?: string;
  pageStyle?: PageStyle;
  /** Flag pairs that go together: each requires the other. */
  together?: Array<[string, string]>;
  /** One-way: the first flag requires the second. */
  requires?: Array<[string, string]>;
  warning?: string;
  order?: string[];
  skip?: boolean;
};
type ParameterHint = {
  hide?: boolean;
  /** No flag of its own: sent with the value of the flag bound to the same identity (x-agent-memory-binding). */
  alias?: boolean;
  flag?: string;
  wire?: string;
  required?: boolean;
  options?: string[];
  kind?: Parameter['kind'];
  min?: number;
  max?: number;
  also?: Parameter['also'];
};
export type RootHint = { package: string; topic: string; bases: { runtime: string; configuration: string } };

const OPERATION_KEYS = ['command', 'body', 'pageStyle', 'together', 'requires', 'warning', 'order', 'skip'];
const PARAMETER_KEYS = ['hide', 'alias', 'flag', 'wire', 'required', 'options', 'kind', 'min', 'max', 'also'];
const SURFACE = { beacon: 'runtime', instance: 'configuration' } as const;

export function rootHint(forge: Forge): RootHint {
  const root = hint<RootHint>(forge.extension(HINT), ['package', 'topic', 'bases'], `document ${HINT}`);
  if (!root?.package || !root.topic || !root.bases) throw new Error(`the document root needs ${HINT} {package, topic, bases}`);
  return root;
}

function operationHints(method: Method, where: string): OperationHint[] {
  const raw = method.extension(HINT);
  if (raw === undefined) return [{}];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item, index) => hint<OperationHint>(item, OPERATION_KEYS, `${where} ${HINT}[${index}]`) ?? {});
}

function kindOf(type: Type): Parameter['kind'] {
  const resolved = resolve(type);
  if (resolved.kind === 'array') return 'multiple';
  // An open object takes repeated key=value pairs, whatever fields it also names.
  if (resolved.kind === 'object' && resolved.extra) return 'map';
  if (resolved.kind === 'scalar' && resolved.scalar === 'boolean') return 'boolean';
  if (resolved.kind === 'scalar' && resolved.scalar === 'number' && /^u?int/.test(resolved.number)) return 'integer';
  return undefined;
}

type Located = { parameter: Parameter; binding?: string; alias: boolean };

function parameterFor(field: Field, location: Location, where: string): Located | undefined {
  const h = hint<ParameterHint>(field.extension(HINT), PARAMETER_KEYS, `${where} ${field.wireName} ${HINT}`) ?? {};
  if (h.hide) return undefined;
  const bounds = (field.extension(BOUNDS) ?? {}) as Bounds;
  // Built in the table's key order, so the literal reads like the hand-written one.
  const parameter: Parameter = {
    name: h.flag ?? field.name.kebab(),
    location,
    wire: h.wire ?? field.wireName,
    required: h.required ?? field.required,
    options: h.options ?? enumValues(field.type),
    kind: h.kind ?? kindOf(field.type),
    min: h.min ?? bounds.minimum,
    max: h.max ?? bounds.maximum,
    also: h.also,
  };
  for (const key of Object.keys(parameter) as (keyof Parameter)[]) if (parameter[key] === undefined) delete parameter[key];
  const binding = field.extension(BINDING);
  return { parameter, binding: typeof binding === 'string' ? binding : undefined, alias: h.alias === true };
}

/** Required headers, path, query, body properties, optional headers; page size just before the page token. */
function defaultOrder(parameters: Parameter[]): Parameter[] {
  const size = parameters.findIndex((p) => p.location === 'query' && /^page_?size$/i.test(p.wire));
  const token = parameters.findIndex((p) => p.location === 'query' && p.wire === 'page_token');
  if (size < 0 || token < 0 || size < token) return parameters;
  const sizeParameter = parameters[size]!;
  const rest = parameters.filter((_, i) => i !== size);
  rest.splice(token, 0, sizeParameter);
  return rest;
}

const singular = (word: string) => (word.endsWith('ies') ? word.slice(0, -3) + 'y' : word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);

export function commandsFor(forge: Forge): Command[] {
  const root = rootHint(forge);
  const commands: Command[] = [];
  const seen = new Set<string>();
  for (const group of forge.groups) {
    for (const method of group.methods) {
      const where = [...group.path, method.name].map((name) => name.snake()).join('.');
      for (const h of operationHints(method, where)) {
        if (h.skip) continue;
        const surface = SURFACE[auth(method)];
        const base = root.bases[surface];
        if (!method.path.startsWith(base + '/') && method.path !== base) throw new Error(`${where}: ${method.path} is not under the ${surface} base ${base}`);
        let path = method.path.slice(base.length);

        const headers: Located[] = [];
        for (const field of method.headers?.fields ?? []) {
          const located = parameterFor(field, 'header', where);
          if (located) headers.push(located);
        }
        const located: Located[] = [];
        // A body that is itself an object puts its fields in the request too; only located ones are parameters.
        for (const field of objectOf(method.request)?.fields ?? []) {
          const location = method.location(field);
          if (!location) continue;
          // Path parameters that belong to the surface base, such as {version}, are not flags.
          if (location.in === 'path' && !path.includes(`{${field.wireName}}`)) continue;
          const item = parameterFor(field, location.in, where);
          if (!item) continue;
          if (location.in === 'path' && item.parameter.wire !== field.wireName) path = path.replace(`{${field.wireName}}`, `{${item.parameter.wire}}`);
          located.push(item);
        }
        const body: Located[] = [];
        // Without a --body-file schema, the JSON body's properties become flags.
        if (!h.body && method.body?.json) {
          const object = objectOf(method.body.json.type);
          if (!object) throw new Error(`${where}: a body without ${HINT}.body must be an object`);
          for (const field of object.fields) {
            const item = parameterFor(field, 'body', where);
            if (item) body.push(item);
          }
        }
        const all = [
          ...headers.filter((p) => p.parameter.required),
          ...located.filter((p) => p.parameter.location === 'path'),
          ...located.filter((p) => p.parameter.location === 'query'),
          ...body,
          ...headers.filter((p) => !p.parameter.required),
        ];
        // Aliases ride on the one flag bound to the same identity.
        for (const alias of all.filter((p) => p.alias)) {
          const owners = all.filter((p) => !p.alias && p.binding !== undefined && p.binding === alias.binding);
          if (owners.length !== 1)
            throw new Error(`${where}: alias ${alias.parameter.wire} needs exactly one flag bound to ${alias.binding ?? '(no binding)'}`);
          const owner = owners[0]!.parameter;
          owner.also = [...(owner.also ?? []), { location: alias.parameter.location, wire: alias.parameter.wire }];
        }
        let parameters = defaultOrder(all.filter((p) => !p.alias).map((p) => p.parameter));
        if (h.order) {
          const names = parameters.map((p) => p.name);
          const order = h.order;
          if (order.length !== names.length || !names.every((name) => order.includes(name)))
            throw new Error(`${where}: ${HINT}.order [${order.join(', ')}] is not a permutation of [${names.join(', ')}]`);
          parameters = order.map((name) => parameters.find((p) => p.name === name) as Parameter);
        }

        const command = h.command ?? [root.topic, ...group.path.map((name) => name.words.map(singular).join(' ')), method.name.words.join(' ')].join(' ');
        if (seen.has(command)) throw new Error(`two operations map to "${command}"`);
        seen.add(command);
        const operation: Operation = { command, surface, method: method.httpMethod.toUpperCase() as Operation['method'], path, parameters };
        if (h.body) operation.body = h.body;
        if (method.extension(READ_ONLY) === true) operation.readOnly = true;
        if (h.pageStyle || parameters.some((p) => p.location === 'query' && p.wire === 'page_token')) operation.paginated = true;
        if (h.pageStyle) operation.pageStyle = h.pageStyle;
        const requires = [
          ...(h.together ?? []).flatMap(([a, b]): Array<[string, string]> => [
            [a, b],
            [b, a],
          ]),
          ...(h.requires ?? []),
        ];
        if (requires.length) operation.requires = requires;
        if (h.warning) operation.warning = h.warning;
        commands.push({ operation, method });
      }
    }
  }
  return commands;
}
