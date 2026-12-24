# Contributing to agent-memory-sdk (community edition)

This repository is a community fork of
[salesforce-misc/agent-context-sdk](https://github.com/salesforce-misc/agent-context-sdk).
It welcomes pull requests that add or improve **framework adapters** (Python in
`adapters/`, TypeScript in `typescript/src/`) and the **TypeScript SDK**.

- Keep the core (`src/agentic_context/`) identical to upstream. Core fixes
  belong upstream; this fork takes them when it syncs a release.
- A new adapter comes with its tests, a guide in `docs/adapters/`, a row in the
  README table and a CHANGELOG entry.
- Run the checks in [AGENTS.md](AGENTS.md) before you open a pull request:
  `npm run check` in `typescript/`, and for Python changes the fixture,
  model and upstream checks listed there plus the adapter's own suite.

Upstream's own governance follows, unchanged.

---

# Contributing Guide For agent-context-sdk

This page lists the operational governance model of this project, as well as
the recommendations and requirements for how to engage with it.

# Governance Model

## Published but not supported

`agent-context-sdk` is published under the Salesforce Public Code License
(see [LICENSE.txt](LICENSE.txt)) so customers can read, install, and use the
SDK with Salesforce services. Salesforce maintains it, but we are not looking
for or soliciting code contributions, and pull requests will generally not be
merged.

# Issues, requests & ideas

Use the GitHub [Issues](https://github.com/salesforce-misc/agent-context-sdk/issues)
page to report bugs or request enhancements. Please search existing issues
first, and include enough detail (SDK version, Python version, framework and
adapter, and a minimal reproduction) for us to reproduce the problem.

Do not report security issues in GitHub Issues — see [SECURITY.md](SECURITY.md).

# Code of Conduct

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).

# License

This project is licensed under the terms in [LICENSE.txt](LICENSE.txt).
