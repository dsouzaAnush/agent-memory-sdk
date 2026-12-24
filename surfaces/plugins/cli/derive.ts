// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Derives the sf ace operation table from the Forge model plus x-agent-memory-cli hints.
// Pure: no Forge runtime import, so the shapes are testable outside the sandbox.
import type { Field, Forge, Json, Method, ObjectType, Type } from '@cloudflare/forge/plugin';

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
export type Command = { operation: Operation; method: Method; fullPath: string };

type OperationHint = {
  command?: string;
  body?: string;
  readOnly?: boolean;
  pageStyle?: PageStyle;
  requires?: Array<[string, string]>;
  warning?: string;
  order?: string[];
  skip?: boolean;
};
type ParameterHint = {
  hide?: boolean;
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

const OPERATION_KEYS = ['command', 'body', 'readOnly', 'pageStyle', 'requires', 'warning', 'order', 'skip'];
const PARAMETER_KEYS = ['hide', 'flag', 'wire', 'required', 'options', 'kind', 'min', 'max', 'also'];

/** Hints are plain JSON; reject unknown keys so a typo in an overlay fails loudly. */
function checked<T>(value: Json | undefined, keys: string[], where: string): T | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where}: ${HINT} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${where}: unknown ${HINT} key "${key}"`);
  return value as T;
}

export function rootHint(forge: Forge): RootHint {
  const hint = forge.extension(HINT) as RootHint | undefined;
  if (!hint?.package || !hint.topic || !hint.bases) throw new Error(`the document root needs ${HINT} {package, topic, bases}`);
  return hint;
}

function operationHints(method: Method, where: string): OperationHint[] {
  const raw = method.extension(HINT);
  if (raw === undefined) return [{}];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item, index) => checked<OperationHint>(item, OPERATION_KEYS, `${where}[${index}]`) ?? {});
}

/** Model references and nullable unions say nothing a flag needs: look through them. */
function resolve(type: Type): Type {
  if (type.kind === 'model') return resolve(type.model.type);
  if (type.kind === 'union') {
    const real = type.members.filter((member) => !(member.kind === 'scalar' && member.scalar === 'null'));
    if (real.length === 1 && real[0]) return resolve(real[0]);
  }
  return type;
}

function objectOf(type: Type | undefined): ObjectType | undefined {
  if (!type) return undefined;
  const resolved = resolve(type);
  if (resolved.kind === 'object') return resolved;
  if (resolved.kind === 'intersection' && resolved.members[0]?.kind === 'object') return resolved.members[0];
  return undefined;
}

function kindOf(type: Type): Parameter['kind'] {
  const resolved = resolve(type);
  if (resolved.kind === 'array') return 'multiple';
  if (resolved.kind === 'object' && resolved.fields.length === 0 && resolved.extra) return 'map';
  if (resolved.kind === 'scalar' && resolved.scalar === 'boolean') return 'boolean';
  if (resolved.kind === 'scalar' && resolved.scalar === 'number' && /^u?int/.test(resolved.number)) return 'integer';
  return undefined;
}

function optionsOf(type: Type): string[] | undefined {
  const resolved = resolve(type);
  return resolved.kind === 'enum' ? resolved.values.map(String) : undefined;
}

function parameterFor(field: Field, location: Location, where: string): Parameter | undefined {
  const hint = checked<ParameterHint>(field.extension(HINT), PARAMETER_KEYS, `${where} ${field.wireName}`) ?? {};
  if (hint.hide) return undefined;
  const parameter: Parameter = {
    name: hint.flag ?? field.name.kebab(),
    location,
    wire: hint.wire ?? field.wireName,
    required: hint.required ?? field.required,
  };
  const options = hint.options ?? optionsOf(field.type);
  if (options) parameter.options = options;
  const kind = hint.kind ?? kindOf(field.type);
  if (kind) parameter.kind = kind;
  if (hint.min !== undefined) parameter.min = hint.min;
  if (hint.max !== undefined) parameter.max = hint.max;
  if (hint.also) parameter.also = hint.also;
  return parameter;
}

const singular = (word: string) => (word.endsWith('ies') ? word.slice(0, -3) + 'y' : word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);

export function commandsFor(forge: Forge): Command[] {
  const root = rootHint(forge);
  const commands: Command[] = [];
  for (const group of forge.groups) {
    for (const method of group.methods) {
      const where = [...group.path, method.name].map((name) => name.snake()).join('.');
      const surface = method.path.startsWith(root.bases.configuration + '/')
        ? 'configuration'
        : method.path.startsWith(root.bases.runtime + '/') || method.path === root.bases.runtime
          ? 'runtime'
          : undefined;
      for (const hint of operationHints(method, where)) {
        if (hint.skip) continue;
        if (!surface) throw new Error(`${where}: ${method.path} is under neither surface base`);
        let path = method.path.slice(root.bases[surface].length);

        const headers: Parameter[] = [];
        for (const field of method.headers?.fields ?? []) {
          const parameter = parameterFor(field, 'header', where);
          if (parameter) headers.push(parameter);
        }
        const located: Parameter[] = [];
        const params = objectOf(method.request);
        // A body that is itself an object puts its fields in the request too; only located ones are parameters.
        for (const field of params?.fields ?? []) {
          const location = method.location(field);
          if (!location) continue;
          // Path parameters that belong to the surface base, such as {version}, are not flags.
          if (location.in === 'path' && !path.includes(`{${field.wireName}}`)) continue;
          const parameter = parameterFor(field, location.in, where);
          if (!parameter) continue;
          if (location.in === 'path' && parameter.wire !== field.wireName) path = path.replace(`{${field.wireName}}`, `{${parameter.wire}}`);
          located.push(parameter);
        }
        const body: Parameter[] = [];
        // Without a --body-file schema, the JSON body's properties become flags.
        if (!hint.body && method.body?.json) {
          const object = objectOf(method.body.json.type);
          if (!object) throw new Error(`${where}: a body without ${HINT}.body must be an object`);
          for (const field of object.fields) {
            const parameter = parameterFor(field, 'body', where);
            if (parameter) body.push(parameter);
          }
        }
        let parameters = [
          ...headers.filter((p) => p.required),
          ...located.filter((p) => p.location === 'path'),
          ...located.filter((p) => p.location === 'query'),
          ...body,
          ...headers.filter((p) => !p.required),
        ];
        if (hint.order) {
          const names = parameters.map((p) => p.name);
          const order = hint.order;
          if (order.length !== names.length || !names.every((name) => order.includes(name)))
            throw new Error(`${where}: ${HINT}.order [${order.join(', ')}] is not a permutation of [${names.join(', ')}]`);
          parameters = order.map((name) => parameters.find((p) => p.name === name) as Parameter);
        }

        const command = hint.command ?? [root.topic, ...group.path.map((name) => name.words.map(singular).join(' ')), method.name.words.join(' ')].join(' ');
        const operation: Operation = {
          command,
          surface,
          method: method.httpMethod.toUpperCase() as Operation['method'],
          path,
          parameters,
        };
        if (hint.body) operation.body = hint.body;
        if (hint.readOnly) operation.readOnly = true;
        if (hint.pageStyle || parameters.some((p) => p.location === 'query' && p.wire === 'page_token')) operation.paginated = true;
        if (hint.pageStyle) operation.pageStyle = hint.pageStyle;
        if (hint.requires) operation.requires = hint.requires;
        if (hint.warning) operation.warning = hint.warning;
        commands.push({ operation, method, fullPath: method.path });
      }
    }
  }
  const seen = new Set<string>();
  for (const { operation } of commands) {
    if (seen.has(operation.command)) throw new Error(`two operations map to "${operation.command}"`);
    seen.add(operation.command);
  }
  return commands;
}
