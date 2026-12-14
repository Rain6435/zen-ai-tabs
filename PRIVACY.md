# Privacy Policy

Last updated: 2026-12-14

Zen AI Tabs is open source and runs entirely in your browser. The developer operates no server, collects no analytics or telemetry, and receives none of your data.

## What the extension processes

When you click **Tidy ungrouped**, the extension reads the tabs in the current window (or the active Zen workspace) that are ungrouped and unpinned. For cloud providers, it keeps only:

- a numeric tab ID used internally,
- the domain name (for example `example.com`),
- the page title, truncated to 80 characters.

Full URLs, paths, query strings and fragments are discarded before anything is sent to a cloud provider. (In the Zen Sine mod's **Local On-Device** mode, readable URL path hints and short DOM text snippets from already-loaded tabs are also read locally in memory to improve grouping quality and never leave your device.)

## Where data goes

Data is sent only when you run a grouping and select a cloud provider. The request contains the tab lines above, the names of existing groups (so they can be reused), and the grouping instructions. It goes directly from your browser to the provider you selected over HTTPS:

| Provider you select | Endpoint | Provider's privacy terms |
|---|---|---|
| Google Gemini | `generativelanguage.googleapis.com` | [Google privacy policy](https://policies.google.com/privacy) |
| Anthropic Claude | `api.anthropic.com` | [Anthropic privacy center](https://www.anthropic.com/privacy) |
| OpenAI | `api.openai.com` | [OpenAI privacy policy](https://openai.com/policies/privacy-policy) |

Those providers process the data under their own terms, which you accept when you create your API key or account. Choose the provider accordingly.

**Local On-Device** (Zen Sine mod only) runs inference on your machine. Tab data is not sent to any provider. The first run downloads the selected profile's models (`smart-tab-embedding` and `smart-tab-topic`, plus `Xenova/{bge-base-en-v1.5,gte-base,all-mpnet-base-v2}` in `max` mode or `{all-MiniLM-L6-v2,bge-small-en-v1.5}` in `balanced` mode, and `onnx-community/Qwen2.5-0.5B-Instruct` if `local-llm-critic` is enabled) from Hugging Face or Mozilla's model hub; those requests reveal only that a model is being downloaded, from your IP address, as with any web download.

No data is sent when you use **Undo** or view the popup.

## What is stored on your device

- **Settings**: selected mode, provider, model override and the collapse option.
- **API keys and Claude OAuth tokens**: stored locally only. In the WebExtension they are in `browser.storage.local`. In the Zen Sine mod they are in Zen's preferences (`extensions.zen-ai-tabs.*`), which Zen keeps as plain text in your profile.
- **Undo snapshots**: the last 10 layouts, with tab IDs, positions, pinned state, group membership and group titles and colors. Snapshots do not contain URLs or page titles. In the Zen Sine mod, snapshots are kept in memory for the current session only and are not written to disk.

Clear the data by removing the extension, or by deleting the `extensions.zen-ai-tabs.*` preferences in Zen (for example in `about:config`).

## Permissions

- `tabs`, `tabGroups`: read tab metadata and create or change groups. Tab content is not read.
- `storage`: save the settings above.
- Host permissions: only the three provider API hosts listed above.

Firefox requires the add-on to declare `browsingActivity` as data collection. That declaration describes the tab-metadata processing above. It is not telemetry.

## Your choices

- Use Local On-Device to keep all processing on your machine.
- Delete your API keys from the provider's console at any time to revoke access.
- Remove the extension to delete all stored data.

## Changes

Changes to this policy are made in this file in the repository, with the date above updated. Review the git history for past versions.

## Contact

Open an issue at https://github.com/Rain6435/zen-ai-tabs/issues. For security-related questions, see [SECURITY.md](SECURITY.md).
