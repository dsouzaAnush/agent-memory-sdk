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

`../typescript/spec/openapi.yaml` plus, for every surface:

1. `../typescript/spec/forge-overlay.yaml`: `<group>.<method>` ids, shared with the SDK.
2. `spec/coverage-overlay.yaml`: the 13 operations and few parameters the CLI calls that the spec lacks, and the API facts every surface shares (below). A staging area: fold it into `openapi.yaml` (and the Java `SpecConformanceTest`) rather than growing it.

`scripts/generate.ts` stamps the result (below) and writes it once to `out/openapi.json`, the MCP target's input. Each plugin job adds only its own overlay, so editing a hint doesn't touch the other surfaces:

3. `spec/cli-overlay.yaml` (cli): `x-agent-memory-cli` hints OpenAPI can't express (command ids, paging style, flag pairs, deliberate bound differences). Everything else is derived.
4. `spec/docs-overlay.yaml` (docs): `x-agent-memory-docs` page slugs that keep existing ace-docs URLs.

Plugins share `plugins/shared` (type walking, the facts below, a strict hint reader). Built plugins are cached in `node_modules/.cache/surfaces`, keyed by their sources and the Forge version.

### Shared facts

Forge copies operation-level `x-` keys into plugins and into each MCP tool's `operation.extensions`:

| Extension                           | On                                       | Meaning                                                                                                |
| ----------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `x-agent-memory-auth`               | every operation                          | `beacon`: runtime bearer on the Beacon host; `instance`: Salesforce core OAuth on the org instance URL |
| `x-agent-memory-read-only`          | `POST /api/v1/agentic/context`           | a non-GET that only reads                                                                              |
| `x-agent-memory-binding`            | identity parameters and body properties  | `agentId`, `ownerId`, `ownerType`, `profileId`, `profileType`, `dataspace` or `apiVersion`             |
| `x-agent-memory-bindings` (stamped) | operations taking any bound value        | `[{ location, wire, binding }]`, `location` one of `path`, `query`, `header`, `body`                   |
| `x-agent-memory-bounds` (stamped)   | parameters and top-level body properties | the schema's `{ minimum, maximum }`, which Forge 0.5.1 doesn't pass to plugins                         |

An MCP server reads bindings and auth from the tool's `operation.extensions`; it needs no wire-name table.

Never edit `out/`; change a spec, an overlay or a plugin and regenerate.

## MCP server

`mcp/server.ts` is a stdio server over the generated tools. It routes each tool to its host by the spec's security scheme (runtime bearer from the SDK's `ContextAuth`, or the org instance URL with the core token), binds identity (agent, owner, dataspace, API version) from the environment so the model can't choose it, and registers write tools only with `AGENT_MEMORY_ALLOW_WRITES=1`.
