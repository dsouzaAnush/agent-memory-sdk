# Generated surfaces

One OpenAPI spec in, every developer surface out, the way [Cloudflare Forge](https://github.com/cloudflare/forge) generates the `cf` CLI, SDKs and MCP tools from one model.

```console
npm ci
npm run generate   # all targets in parallel, about 5 s
npm run check      # typecheck, tests, and generated output is current
```

| Surface                                   | How                   | Output                                                   | Checked against                                                                                 |
| ----------------------------------------- | --------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| TypeScript SDK client                     | Forge `ts` target     | `../typescript/src/generated` (`npm run generate` there) | the SDK's own drift check                                                                       |
| MCP tools                                 | Forge `mcp` target    | `out/mcp`, served by `mcp/server.ts`                     | `test/mcp.test.ts` (in-process client, stubbed fetch)                                           |
| `sf ace` CLI operation table and commands | plugin `plugins/cli`  | `out/cli`                                                | `test/cli.test.ts`: equal to sf-plugin-ace's hand-written `src/contracts.ts`, all 33 operations |
| API reference pages                       | plugin `plugins/docs` | `out/docs`                                               | `test/docs.test.ts`: nothing the hand-written ace-docs page and the spec both have is missing   |

The parity tests read the CLI and docs repos from `CLI_REPO` and `DOCS_REPO` (defaults `../../sf-plugin-ace-private`, `../../ace-docs`) and skip when they are absent, as in CI.

## Inputs

`../typescript/spec/openapi.yaml`, which carries the API facts every surface shares (below), plus, for every surface:

1. `../typescript/spec/forge-overlay.yaml`: `<group>.<method>` ids, shared with the SDK.

`scripts/generate.ts` stamps the result (below) and writes it once to `out/openapi.json`, the MCP target's input. Each plugin job adds only its own overlay, so editing a hint doesn't touch the other surfaces:

2. `spec/cli-overlay.yaml` (cli): `x-agent-memory-cli` hints OpenAPI can't express (command ids, paging style, flag pairs, deliberate bound differences). Everything else is derived.
3. `spec/docs-overlay.yaml` (docs): `x-agent-memory-docs` page slugs that keep existing ace-docs URLs.

Plugins share `plugins/shared` (type walking, the facts below, a strict hint reader). Built plugins are cached in `node_modules/.cache/surfaces`, keyed by their sources and the Forge version.

### Shared facts

Forge copies operation-level `x-` keys into plugins and into each MCP tool's `operation.extensions`:

| Extension                           | On                                           | Meaning                                                                                                |
| ----------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `x-agent-memory-auth`               | every operation                              | `beacon`: runtime bearer on the Beacon host; `instance`: Salesforce core OAuth on the org instance URL |
| `x-agent-memory-read-only`          | `POST /api/v1/agentic/context`               | a non-GET that only reads                                                                              |
| `x-agent-memory-binding`            | identity parameters and body properties      | `agentId`, `ownerId`, `ownerType`, `profileId`, `profileType`, `dataspace` or `apiVersion`             |
| `x-agent-memory-bindings` (stamped) | operations taking any bound value            | `[{ location, wire, binding }]`, `location` one of `path`, `query`, `header`, `body`                   |
| `x-agent-memory-bounds` (stamped)   | parameters and top-level body properties     | the schema's `{ minimum, maximum }`, which Forge 0.5.1 doesn't pass to plugins                         |
| `x-agent-memory-example` (stamped)  | schemas, properties, parameters, media types | the OpenAPI `example`, or the first of `examples`, which Forge drops                                   |

An MCP server reads bindings and auth from the tool's `operation.extensions`; it needs no wire-name table.

Never edit `out/`; change a spec, an overlay or a plugin and regenerate.

## Writing help and page prose

Most of the CLI help and the reference pages is derived; write only what can't be. Put example values in `openapi.yaml` as plain OpenAPI `example:` (or `examples:`) on the schema, property or parameter: every surface picks them up. Words that belong to one surface go in its overlay.

### Derived, so don't write it

| Fact                             | CLI help (`plugins/cli/help.ts`)                                                                                                                                                                                                                                                                | Reference page (`plugins/docs`)                                                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| a write (non-GET, not read-only) | the write-approval paragraph; `--dry-run` in examples                                                                                                                                                                                                                                           | the "Write request" comment in the code samples                                                                             |
| `x-agent-memory-read-only`       | "Read-only: needs no write approval."                                                                                                                                                                                                                                                           | read comment                                                                                                                |
| `body` (CLI) / a JSON body       | the `--body-file` paragraph; `--body-file request.json` in examples                                                                                                                                                                                                                             | `request.json`                                                                                                              |
| a write without a body           |                                                                                                                                                                                                                                                                                                 | "No request body is required." opening `## Result`                                                                          |
| paginated / paging parameters    | "To read the next page, run the command in result.continuation." (page style adds "Pages start at 1…")                                                                                                                                                                                          | `## Pagination`, from `page_token`, `page`+`hasMore` or `offset`+`limit`                                                    |
| required flags, `together` pairs | in every example line                                                                                                                                                                                                                                                                           | required parameters in the samples                                                                                          |
| example values                   | `x-agent-memory-cli.example` › placeholder for identity and IDs (`BINDING_PLACEHOLDER` in `plugins/shared/facts.ts`, else `individual` for an owner or profile type, `EXAMPLE_ID` for any other bound value or `…Id`/`…_id` field) › spec `example` › first enum value › minimum › `EXAMPLE_ID` | spec `example` › default › first enum value › placeholder; query and header values that bind no identity are sent literally |

### `x-agent-memory-cli` help keys (`spec/cli-overlay.yaml`, its "help" section)

```yaml
# on an operation (or on one entry of its list)
x-agent-memory-cli:
  summary: Create memories for an authorized profile. # replaces the spec summary in help
  description: New prompts are inactive and unassociated. # replaces the spec description ('' drops it)
  tips: # paragraphs after the derived ones
    - Prefer this over ace context get for named Context Packs.
  bodyFile: category.json # the --body-file name in examples
  examples: # one line each; default [{}]
    - {} # required + paired flags only
    - summary: Project from the conversation API # optional caption line
      with: [owner-id, latency-budget] # optional flags to add (booleans render bare)
      values: { owner-type: employee, status: CLOSED } # values; naming a flag also adds it
      extra: { source: conversation } # flags outside the operation table, appended
# on a parameter or body property, only when neither the spec example nor a placeholder will do
x-agent-memory-cli: { example: VERIFIED_CATEGORY } # its example value in every line
```

Prefer the spec's own `summary` and `description` to `summary`, `description` and `tips` here: a better wording there improves the docs and MCP tools too.

Flag names in `with`/`values` are checked against the command; a typo fails generation. Quote YAML flow values that contain commas.

### `x-agent-memory-docs` prose keys (`spec/docs-overlay.yaml`, its "prose" section)

```yaml
# on an operation
x-agent-memory-docs:
  result: Deletion is permanent. Read the memory IDs first. # MDX, "## Result" after the response fields
  sections: # guide sections
    - title: Choose starter or named retrieval # anchor: the title lower-cased, dashed
      id: starter-or-named # only when the anchor must differ
      at: intro # intro: before the parameters;
      body: |- # response (default): after Result/Pagination;
        - **Beginning a conversation:** ...                   # end: after the reference grid
  badges: { profile_id: Required for profile-scoped categories, 'entries[].content': Required for Message }
  requestExample: { memories: [{ content: Prefers email }] } # replaces request.json
  responseExample: { memories: [] } # replaces the response example
```

Bodies are MDX for the site (links, inline code, fences), not escaped. Prefer a spec `example:` to `requestExample`/`responseExample`; use those only when one operation needs a body its schema's example can't show (memory create vs update share one POST).

The parity tests hold the generated help and pages to the hand-written ones: same summaries and example lines (flag order aside), every hand-written description sentence present, and every hand-written section heading and badge on the page at the same path.

## MCP server

`mcp/server.ts` is a stdio server over the generated tools. It routes each tool to its host by the spec's security scheme (runtime bearer from the SDK's `ContextAuth`, or the org instance URL with the core token), binds identity (agent, owner, dataspace, API version) from the environment so the model can't choose it, and registers write tools only with `AGENT_MEMORY_ALLOW_WRITES=1`.

Each tool's description is a prompt for a model, in the hosted app's style: the operation's `x-agent-memory-mcp.useWhen` (in `openapi.yaml`, starting "Use this when…": when to call it, what it returns, what it doesn't do), a blank line, then Forge's description (the spec description, or the summary, and any preview, deprecation or confirmation notes) with hard-wrapped lines joined. Forge's closing `METHOD /path` line is dropped: the server picks the host and binds identity, so the route is nothing a model can act on. An operation without a valid `useWhen` stops the server at startup, so a new operation can't ship without one.
