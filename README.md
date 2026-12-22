# Zen AI Tabs

<a href="https://zen-browser.app/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/heyitszenithyt/zen-browser-badges/main/dark/zen-badge-dark.svg" />
    <img width="140" alt="Made for Zen Browser" src="https://raw.githubusercontent.com/heyitszenithyt/zen-browser-badges/main/light/zen-badge-light.svg" />
  </picture>
</a>

BYOK AI tab grouping for **Zen Browser** (native Sine mod) and **Firefox 140+** (MV3 WebExtension), sharing one sanitized core and snapshot-backed undo.

- **Bring your own AI**: Google Gemini, Anthropic Claude (API key or Pro/Max OAuth), OpenAI, Custom / OpenAI-compatible (Ollama, LM Studio, vLLM, Groq, OpenRouter, etc.), or local on-device ML (Zen Sine mod only, with optional automatic fallback to Local ML when no API key is set). Requests go directly from your browser. No proxy, no telemetry.
- **Preview & cherry-pick**: Optional preview before moving tabs lets you uncheck unwanted groups, rename groups inline, and inspect included tabs.
- **Rules & customization**: Deterministic domain, wildcard, and `title:` rules (`github.com/* -> Dev blue`) run before AI/ML so matched tabs skip inference; add custom prompt instructions for LLMs.
- **Tab hygiene & Zen workspace routing**: Find and close duplicate tabs (ignoring `utm_*`/tracking parameters, preserving the active tab), auto-hibernate background tabs placed into collapsed folders/groups (`discardBrowser` / `tabs.discard`), route matching groups across existing Zen Workspaces with Undo restore, and clean empty or merge duplicate folders/groups.
- **Automatic tidying & feedback learning**: Optional auto-tidy when ungrouped tabs reach threshold N, background auto-sorting of newly loaded tabs into existing Zen Folders/Groups, and local must-link/cannot-link preference learning on Undo or manual `TabGrouped` moves.
- **Undo & shortcuts**: Restores membership, pins, cross-workspace moves, order, titles, colors, and collapsed state across the last 10 snapshots (persisted to `zen-ai-tabs-snapshots.json` in Zen so Undo survives restarts). Press `Ctrl+Shift+Y` (`Cmd+Shift+Y`) to tidy or open the panel, and `Ctrl+Shift+U` (`Cmd+Shift+U`) to Undo.

---

## Which version should I use?

### 1. Zen Browser (Native Sine Mod — Recommended)

Standard `browser.tabGroups` WebExtensions do not work reliably out of the box on Zen Browser because Zen disables `browser.tabs.groups.enabled`, replaces native `<tab-group>` UI with pinned-only **Zen Folders** (`<zen-folder>` with `color: "zen-workspace-color"`), lacks vertical-sidebar collapse CSS and context menus for plain `<tab-group>`s, has a `ZenWindowSync` `addTabGroup([])` crash with multiple windows, and does not expose a WebExtension API for Zen Folders or Workspaces.

The Sine mod (`theme.json`, `zen-ai-tabs.uc.mjs`, `zen/`) runs directly in Zen's chrome scope and supports two modes (selectable in the toolbar popup or Zen Settings → Sine Mods):

- **Native Zen Folders (default)**: Pins grouped tabs into real `<zen-folder>` folders in the active workspace using `gZenFolders.createFolder` (and unpins them cleanly on Undo).
- **Unpinned Tab Groups**: Keeps tabs unpinned using `gBrowser.addTabGroup` anchored safely outside existing groups, enables `browser.tabs.groups.enabled`, injects collapse/color CSS, and patches `ZenWindowSync` for multi-window safety.

**Install on Zen (via [Sine](https://github.com/CosmoCreeper/Sine)):**
1. Open **Settings → Sine Mods**.
2. Install this repository (`Rain6435/zen-ai-tabs`).
3. Click the **Zen AI Tabs** toolbar button (or press `Ctrl+Shift+Y` / `Cmd+Shift+Y`), choose a mode & provider, and paste your key (or use **Local On-Device** / **Ollama** with no API key).

### 2. Firefox 140+ (Standard WebExtension)

Works natively on Firefox 140+ (where `browser.tabGroups` and `data_collection_permissions` are supported). Supports Gemini, Claude, OpenAI, Custom/Ollama endpoints, preview & inline rename, deterministic rules, custom prompts, duplicate finder/closer, hibernate collapsed groups, and threshold-based auto-tidy.

**Development (temporary):**
1. Clone this repo.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `manifest.json`.
4. Click the toolbar button, choose a provider, paste your key (or pick Custom / Ollama), and click **Tidy ungrouped**.

**Permanent (self-distributed `.xpi`):**
Firefox and Zen only persist add-ons signed by Mozilla.
1. `./scripts/package.sh` → builds `dist/zen-ai-tabs.xpi` (containing `manifest.json`, `src/`).
2. Submit `dist/zen-ai-tabs.xpi` to [addons.mozilla.org](https://addons.mozilla.org/developers/) as an **unlisted** add-on to get it signed.
3. Install the signed `.xpi` from `about:addons` (gear menu → *Install Add-on From File…*).

---

## Providers and defaults

| Provider | Default model | Endpoint | Notes |
|---|---|---|---|
| Gemini | `gemini-3.1-flash-lite` | `generativelanguage.googleapis.com` | `responseJsonSchema` structured output (`4096` max tokens) |
| Claude (API key) | `claude-haiku-5-5` | `api.anthropic.com/v1/messages` | Forced single tool call (`temperature` omitted on Claude 5+) |
| Claude (OAuth) | `claude-haiku-4-5-20251001` | `api.anthropic.com/v1/messages` | Paste `~/.claude/.credentials.json` or `sk-ant-oat…` token |
| OpenAI | `gpt-6-luna` | `api.openai.com/v1/chat/completions` | Strict `json_schema` (`reasoning_effort: none` for `gpt-6-luna`) |
| Custom / Ollama | `llama3.2` | `http://localhost:11434/v1/chat/completions` | Any OpenAI-compatible endpoint; API key optional |
| Local On-Device | Ensemble (`smart-tab-embedding` + `bge-base` + `gte-base` + `all-mpnet-base`, or `balanced` / `fast` profiles), `smart-tab-topic` + optional `Qwen2.5-0.5B` critic (Sine mod only) | On-device (no network after download) | Sine mod enriches loaded tabs via `PageExtractor` + URL hints, learns from feedback, and clusters via z-fused distances |

Leave **Model** blank to use the default. Output from cloud providers is validated before moving tabs: names are truncated to 18 characters, colors are restricted to the allowed set, tab IDs must belong to eligible tabs sent in the request, no tab appears twice, and new groups require at least 2 tabs (1 tab allowed when matching an existing group or matched by an explicit user rule).

## Privacy

Full policy: [PRIVACY.md](PRIVACY.md).

- Only `[ID | domain | title]` is sent to cloud providers (plus existing group names and, when Zen workspace routing is enabled, workspace names with sample domains/titles). Full URLs, paths, query strings, and fragments are never sent.
- Keys and OAuth tokens are stored locally only (`browser.storage.local` in the WebExtension; `extensions.zen-ai-tabs.*` in Zen prefs for the Sine mod).

## Benchmark & Tests

```sh
npm test                                          # node --test tests/*.test.mjs (Node 20+)
npm run coverage                                  # fails below 100% coverage (Node 22.8+)
node bench/bench.mjs <gemini|claude|openai> <API_KEY> [model] [runs]
```

The benchmark makes real API calls and bills your key. Pass the key as an argument only in a trusted shell.

## Layout

```
package.json             npm scripts (test, coverage, bench, package); no runtime dependencies
manifest.json            MV3 WebExtension manifest (Firefox 140+)
theme.json               Sine mod manifest (Zen Browser)
preferences.json         Sine mod settings schema (Zen Settings)
zen-ai-tabs.uc.mjs       Sine mod entry point (toolbar panel, shortcuts, automation, prefs)
zen/
  zenTabManager.mjs      Native Zen Folders & patched Tab Groups manager, workspace routing, cleanup, disk undo
  localChrome.mjs        Chrome-scope EngineProcess Smart Tab Embedding + Topic ML + feedback & single-tab routing
  userChrome.css         Panel styling, preview UI, and unpinned tab-group collapse/color CSS
src/
  background.js          WebExtension message router, rules/preview pipeline, duplicate finder, auto-tidy
  core/rules.js          Deterministic rules parser, URL duplicate detector, local feedback constraints
  core/sanitize.js       URL stripping, title cleaning, eligibility filter
  core/tabManager.js     WebExtension capture, apply, snapshot ring, rollback, duplicate removal
  adapters/aiProvider.js Gemini / Claude / OpenAI / Custom (OpenAI-compatible) adapters + validation
  ui/popup.{html,css,js} WebExtension popup UI
  ui/icon.svg            Extension icon
tests/*.test.mjs         Unit tests (node --test)
bench/bench.mjs          Latency benchmark
scripts/package.sh       Validates JSON and builds dist/zen-ai-tabs.xpi
```

## Caveats

- **Zen Browser WebExtension mode**: If you run the WebExtension directly in Zen instead of the Sine mod, `browser.tabGroups` has known Zen limitations (missing native `<tab-group>` collapse CSS/context menu and `ZenWindowSync` multi-window bugs unless paired with `Advanced-Tab-Groups`). The WebExtension filters out pinned Zen Folders so Undo won't crash on `zen-workspace-color`.
- **Container & Workspace tabs**: The Sine mod scopes to the active Zen workspace and supports container-bound workspaces (`cookieStoreId`), while excluding pinned tabs, Essentials, Glance previews, and Split Views. Cross-workspace routing moves newly grouped tabs only when an unambiguous target workspace matches.
- **Local ML first run**: In default **Maximum quality** (`local-profile: max`), the Sine mod downloads `Mozilla/smart-tab-embedding`, `Mozilla/smart-tab-topic`, and `Xenova/{bge-base-en-v1.5,gte-base,all-mpnet-base-v2}` (~320 MB total). Switch to **Balanced** (`all-MiniLM-L6-v2` + `bge-small-en-v1.5`, ~50 MB) or **Fast** (Mozilla models only) in Sine prefs to trade accuracy for smaller downloads, and optionally enable `local-llm-critic` (`onnx-community/Qwen2.5-0.5B-Instruct`, +~350 MB) to audit borderline cluster members. If an extra model fails to load, it is skipped and grouping falls back to the remaining models via `EngineProcess.sys.mjs` (automatically enabling `browser.ml.enable`). The WebExtension has no Mozilla `trialML` provider (Firefox discontinued `browser.trial.ml`), though it supports local Ollama / LM Studio via **Custom / Ollama**.

## Contributing & Security

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and PR guidelines, and [SECURITY.md](SECURITY.md) to report vulnerabilities privately.

## License

MIT. See [LICENSE](LICENSE).
