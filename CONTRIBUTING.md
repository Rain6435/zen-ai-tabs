# Contributing

Thanks for considering a contribution.

## Setup

No dependencies to install. Requires Node.js 20+ for tests.

```sh
npm test                 # node --test tests/*.test.mjs
npm run coverage         # same, failing below 100% coverage (Node 22.8+)
npm run package          # validates JSON, builds dist/zen-ai-tabs.xpi
```

Load the WebExtension in Firefox 140+ via `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on…* → `manifest.json`.
The Sine mod (`zen-ai-tabs.uc.mjs`, `zen/`) only runs inside Zen Browser; test it by installing the repo through Sine.

## Architecture

- `src/core/` and `src/adapters/` are shared by the WebExtension and tested in plain Node.
- `zen/` is Zen-only chrome-scope code (Zen Folders, Tab Groups patches, local ML). It is tested with the mocks in `tests/helpers/`, as are the popup and the `zen-ai-tabs.uc.mjs` entry point.
- Any change to a provider adapter must keep the output validation in `aiProvider.js` intact: tab IDs must come from the request, no duplicates, names truncated, colors from the allowed set.

## Pull requests

- Keep PRs focused; one behavior change per PR.
- Add or update tests for behavior changes. `npm test` and `npm run coverage` must pass.
- Do not log, store, or send anything beyond `[ID | domain | title]` to cloud providers. Full URLs, paths, query strings, and fragments must never leave the browser (see the Privacy section in `README.md`).
- Never commit API keys, OAuth tokens, or `~/.claude/.credentials.json` contents, including in test fixtures. Use obvious placeholders such as `sk-ant-test`.
- Bump the version in `manifest.json`, `theme.json`, and `package.json` together.

## Reporting bugs

Open an issue with your browser (Zen or Firefox) version, the grouping mode, the provider, and steps to reproduce. Remove keys and tokens from any logs you paste.

For security issues, see [SECURITY.md](SECURITY.md).
