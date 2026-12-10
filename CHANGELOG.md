# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
- Fragmented Attach streams are decoded in linear time. Multi-megabyte records no longer repeatedly scan the bytes already received, and the standalone gateway forwards its own SSE without decoding it again for usage statistics. No model, tier or context-window changes.

### Fixed
- Apply the existing 64 MiB NDJSON limit to encoded bytes consistently across packet boundaries. Stopping early or rejecting a malformed record cancels the underlying reader; an aborted partial read is not reported as successful EOF.
- Incremental Responses branches no longer attach to an advanced or already leased thread. Cold recovery retains complete bounded history and reports unavailable snapshots instead of replaying only the most recent turn.
- Image attachments survive text compaction. If the final upload would exceed the transport budget, reject it intact.
- The standalone gateway batches statistics writes and uses a setup-only deadline for default account failover before a turn is submitted.
- New turns are submitted with `StartIfIdle`. Without a mode the backend steered the message into a turn that was still running on a reused thread; a busy thread now fails with HTTP 409 (or falls back to a fresh thread for cached conversations).
- An Attach stream that ends before `turnCompleted` no longer reports a truncated reply as success. It is reopened once if nothing was relayed yet; otherwise the turn is interrupted and the request fails with HTTP 502.
- A reused thread with no requested speed tier now clears its tier explicitly instead of keeping the previous one.
- Magpie: the account's Codex (access-token) rate-limit windows are sent `aside: true`. Aeon turns aren't gated by them, so a used-up weekly window no longer benches a working account.

### Changed
- Split `lib/translator.mjs` into `lib/protocol/*` and `lib/aeon-client.mjs` into `lib/aeon/*`; both entry files still re-export everything they did.
- Tests split by area under `test/`, with shared mocks in `test/helpers.mjs`.

### Added
- Behaviour aligned with openai/codex `cloud-client`: unary RPCs time out after 150 s and the model catalog after 10 s (capped at 1 MiB); Attach must answer within 30 s; transient `AddUserMessage` failures are retried with the same `clientUserMessageId`, which the backend de-duplicates; image batches over the 4 MiB forwarding budget return HTTP 413 without dropping attachments.
- Repository infrastructure: lint (ESLint), CONTRIBUTING, SECURITY, issue and PR templates, Dependabot, CODEOWNERS, and a tag-driven npm release workflow with provenance.
- Magpie: per-model speed tiers (`priority` / `ultrafast`) and the Codex site link, like Magpie's built-in Codex subscription (#2).

## [0.1.0]

- First release: Codex Aeon provider for Magpie and OpenCode 1.x / 2.x, bridging OpenAI Responses, Chat Completions and Anthropic Messages to Codex Cloud `aeon_child` threads, with native tool calls, server-side image generation and live quota cards.

[Unreleased]: https://github.com/hacksynth/opencode-codex-aeon-auth/compare/5b14516...HEAD
