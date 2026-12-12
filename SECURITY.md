# Security Policy

## Reporting a vulnerability

Do not open a public issue for security problems. Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on https://github.com/Rain6435/zen-ai-tabs.

Include the affected file(s), the browser and version, and steps to reproduce. Expect an initial response within 7 days.

## Scope

In scope:
- Leaks of API keys, OAuth tokens, or tab data (full URLs, paths, query strings) to any host other than the configured provider endpoints.
- Provider output that moves tabs not present in the request, or bypasses the validation in `src/adapters/aiProvider.js`.
- Snapshot/undo paths that can close, unpin, or lose tabs unexpectedly.
- Sine mod chrome-scope code that can be abused by web content.

Out of scope: issues that require a compromised browser profile, or problems in Zen Browser, Firefox, Sine, or the AI providers themselves (report those upstream).

## Handling of secrets

API keys and OAuth tokens are stored only in local browser storage (`browser.storage.local` or Zen `extensions.zen-ai-tabs.*` prefs). They are sent only to the selected provider's endpoint over HTTPS. If you believe a key was exposed through this project, rotate it with your provider.
