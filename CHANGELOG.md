# Change Log

## [0.3.16] - 2026-12-31

### Fixed

- **SSE chunks sent as `data:{...}` without a space after the colon were silently dropped, surfacing as an empty response.** `parseSseLine` (`src/api.ts`) required exactly `data: `, but the SSE spec makes the space after the field colon optional (at most one leading space is removed from the value), so OpenAI-compatible servers and proxies that emit `data:{...}` or `data:[DONE]` lost every chunk. The parser now accepts the `data:` prefix, removes at most one leading space, and treats a trimmed `[DONE]` payload as the terminator.

### Added

- **Tests for the SSE data-field variants** (`tests/api.test.ts`): chunks sent as `data:` without a space (including `data:[DONE]`) are yielded, and a CRLF stream is covered as regression protection. 17 suites, 310 tests.

## [0.3.15] - 2026-12-26

### Fixed

- **Leaving a chat stream early left the response stream open, occupying the connection while the model kept generating unread output.** `streamChatCompletion` (`src/api.ts`) only released the reader's lock in its `finally` block, so a consumer that broke out of its `for await` loop — or threw inside it, which is how the streaming caller surfaces a VS Code cancellation — never cancelled the underlying stream. The generator now tracks how it exits: a stream the server closed itself needs no cancel, and the error paths that can leave a live reader (idle timeout, oversized SSE line) still cancel it themselves exactly once, while an early consumer exit now awaits a best-effort `reader.cancel()` before the lock is released; a rejecting cancel is swallowed so it cannot mask the early exit.

### Added

- **Tests for the early-exit reader cancel** (`tests/api.test.ts`): the reader is cancelled before its lock is released when the consumer breaks out early, a rejecting cancel does not throw, and a normally completed stream is not cancelled. 17 suites, 308 tests.

## [0.3.14] - 2026-12-23

### Changed

- **Nemotron 3.5 Lightning 30B A3B now reports a 1M-token context window and 1M max output.** Synced from the pi-ai 1.11.0 NVIDIA catalog: `nvidia/nemotron-3.5-lightning-30b-a3b` in `KNOWN_MODEL_OVERRIDES` (`src/model-catalog.ts`) moves `contextWindow` and `maxOutputTokens` from 262144 to 1048576, so VS Code no longer truncates long conversations for this model at 256K. `docs/models.md` notes the 1M context. No other catalog differences were detected.

## [0.3.13] - 2026-12-21

### Fixed

- **A failed model discovery left its error response body unread, occupying the connection until garbage collection.** `fetchModels` (`src/api.ts`) returned `null` for a non-ok `/models` response without reading or cancelling its body — the same leak the retry loop already guards against for intermediate responses. The final response that `fetchWithRetry` deliberately hands to the caller (a non-retryable error, or the last response after retries are exhausted) is now released via `discardResponseBody` before returning `null`; the release is best-effort, so an already-consumed or locked body never turns a failed discovery into a new error.

### Added

- **Tests for the `fetchModels` error-body release** (`tests/api.test.ts`): a non-retryable 401 body is cancelled before returning null, the retries-exhausted final 503 body is cancelled as well (three cancels in total, including the retry loop's own), and a rejecting `body.cancel()` still returns null. 17 suites, 305 tests.

## [0.3.12] - 2026-12-16

### Fixed

- **Exhausted retries threw a generic `HTTP <status>` error and discarded the API's own error detail.** `fetchWithRetry` (`src/api.ts`) cancelled the body of the final 429/502/503/504 response and threw `HTTP 429 Too Many Requests`-style text, so `streamChatCompletion` could not build its detailed `[RATE_LIMITED]` / `[SERVER_ERROR]` messages — even though non-retryable errors were already returned to the caller for exactly that purpose. The final retryable response is now returned without cancelling its body (ownership passes to the caller), so its body and headers survive; intermediate retryable responses are still discarded before retrying.

### Added

- **Tests for the retry-exhaustion return** (`tests/api.test.ts`): the final 429 response is returned without cancellation and its body stays readable, the last 503 response is returned after three attempts, and a streamed 429 now surfaces as `[RATE_LIMITED]` with the API detail instead of `HTTP 429`. 17 suites, 302 tests.

## [0.3.11] - 2026-12-11

### Fixed

- **`provideTokenCount` counted tool calls and tool results as a flat 2 tokens, so VS Code's own token count hid most of an agent-mode conversation.** The provider's `provideTokenCount` (`src/provider.ts`) counted only text parts and added 2 tokens for everything else, while `convertMessages` sends tool call parts (name + JSON arguments) and tool result parts to the API verbatim — the same undercount fixed for the internal context-window guard in 0.3.9, left behind in this entry point. A conversation whose visible text was short but whose tool payload was large therefore looked far under the limit to VS Code. `provideTokenCount` now delegates to `estimateMessagesTokens`, reusing the same extraction the internal guard uses, so the two counts cannot drift apart.

### Added

- **Tests for `provideTokenCount`** (`tests/provider.test.ts`): six new cases — a plain string, text parts, tool call name + arguments, tool result text, a 2,000-character tool result that the flat estimate would hide, and agreement with `estimateMessagesTokens` for a mixed message. 17 suites, 301 tests.

## [0.3.10] - 2026-12-06

### Fixed

- **Retryable responses were discarded without releasing their bodies, so the retry could stall behind the response it was recovering from.** `fetchWithRetry` (`src/api.ts`) built a generic `HTTP <status>` error for 429/502/503/504 responses and moved on without reading or cancelling the body; an unconsumed `Response` body keeps its underlying connection occupied until garbage collection or timeout, so repeated retries could also exhaust the connection pool. A best-effort `discardResponseBody` helper now cancels the body before the retry wait and on the final attempt, and a body that is absent, already consumed, or whose cancellation rejects never turns a retryable failure into a new error.

### Added

- **Tests for the response-body release** (`tests/api.test.ts`): three new cases — the body is cancelled before a retry, the final attempt's body is cancelled when retries are exhausted, and a retry still proceeds when cancellation rejects. 17 suites, 295 tests.

## [0.3.9] - 2026-11-30

### Fixed

- **Token estimates ignored tool calls and tool results, so the context-window guard could be bypassed in agent mode.** `estimateMessagesTokens` (`src/tokenizer.ts`) counted only text and data-text parts, while `convertMessages` sends tool call parts (name + JSON arguments) and tool result parts to the API verbatim — and in agent mode those are usually the largest share of the payload. A conversation whose visible text was short but whose tool payload was large therefore passed the guard in `provider.ts`, over-allocated the output budget, and was rejected by the API instead of returning the structured `TOKEN_LIMIT_EXCEEDED` error. Tool calls are now counted via `getToolCallInfo` (name + safely stringified arguments) and tool results via `getToolResultTexts`, reusing the same extraction `convertMessages` uses so the estimate and the payload cannot drift apart.
- **Supplementary-plane CJK ideographs were counted at the Latin rate.** Characters in U+20000–U+2FA1F (CJK Ext B and later) arrive as surrogate pairs, so the BMP-only CJK pattern in `estimateTokens` missed them and counted two ideographs as one token instead of one token each. They now count at the CJK rate.

### Added

- **Tests for the tool-part estimates** (`tests/utils.test.ts`): five new cases — supplementary-plane CJK counting, tool call name + arguments, tool result text, a 2,000-character tool result that would bypass the guard on text alone, and structured tool result values counted via their JSON form. 17 suites, 292 tests.

## [0.3.8] - 2026-10-16

### Fixed

- **Cancellations were detected with a realm-dependent guard, so an aborted request was retried and reported as a failure.** The check was `error instanceof Error && error.name === "AbortError"`, but `instanceof` behaves differently by realm: Node's `DOMException` extends `Error`, while the one Jest's node environment installs does not (measured on Node 22, `Error.prototype.isPrototypeOf(DOMException.prototype)` is `true` in plain Node and `false` under Jest). The same abort therefore passed the guard in production and failed it under test. In `fetchWithRetry` an cancelled request was treated as a network failure and retried; once the retries were exhausted the abort was rethrown as a generic `Error`, so `provider.ts` and `streaming/openai.ts` no longer recognized it as a cancellation and the stop button stopped meaning "stopped". Classification is now by `name` alone (`src/errors.ts`), so an abort is recognized identically in both realms.

### Added

- **`src/errors.ts`** — realm-safe error classification and normalization: `isAbortError`, `isTimeoutError`, `errorMessage`, `abortError`, `abortReasonOf`, `toError`. Every abort/timeout decision point uses it now (`api.ts`, `provider.ts`, `streaming/openai.ts`, `tools.ts`, `extension.ts`), and `errorMessage()` recovers messages from `DOMException` where the previous inline conversions stringified them. `TIMEOUT_ERROR_NAME` replaces the two inline `"TimeoutError"` literals so the thrower and the catcher cannot drift apart.
- **Tests for the abort paths** (`tests/errors.test.ts`, plus three `fetchWithRetry` cases in `tests/api.test.ts`): 16 suites, 278 tests. The three `fetchWithRetry` tests assert the abort stays recognizable when it lands on the last attempt, when no retry waits are left (previous behaviour: `"Error"`), and when the request timeout fires while a retry is waiting out a 429 (previous behaviour: `"Error"`, and the 30s wait ran to completion). `tests/errors.test.ts` pins the realm asymmetry itself — it asserts `signal.reason` is not an `instanceof Error` under Jest, which is what broke the old guard.

### Changed

- **`fetchWithRetry` stops on cancellation in two cases it previously missed**: when the signal is aborted even though the rejection looked like a transport failure, and when the signal carries no reason (`abort()` with no argument leaves `reason` undefined) — it throws a named `AbortError` instead of an unidentifiable value. `sleep` no longer schedules a timer when the signal is already aborted.

## [0.3.7] - 2026-10-16

### Fixed

- **The 120s request timeout reached the user as a silent cancellation.** `streamChatCompletion` aborts its `timeoutController` when no response headers have arrived within `REQUEST_TIMEOUT_MS`, and it passed no reason, so `fetch` rejected with `AbortError`; `fetchWithRetry` rethrew it untouched and both `src/streaming/openai.ts` and `src/provider.ts` map any `AbortError` to `vscode.CancellationError`, which Copilot Chat renders as "you stopped this" with no message. A busy NIM backend therefore ended the chat with no explanation, indistinguishable from the stop button, while the mid-stream idle timeout already explained itself ("NVIDIA NIM streaming timeout: ...") — the same condition was reported or silent depending on when it happened. A timeout now throws a `TimeoutError` with `NVIDIA NIM request timeout: no response headers after 120s. The service may be overloaded.`, and a caller's own cancellation stays an `AbortError`.
- **Retry waits ignored cancellation.** Both backoff waits in `fetchWithRetry` were a bare `setTimeout`, so a 429 carrying `Retry-After` (up to `MAX_RETRY_DELAY_MS` = 30s) left the stop button unresponsive for that whole window. A cancellable `sleep(ms, signal)` now rejects on abort, which also surfaces the request timeout immediately if it fires while a retry is waiting instead of after the wait completes.
- **`bun run sync:pi` compared nothing.** `flattenPi` keyed its map on pi-ai's raw JSON key, which carries a kind prefix (`chat:deepseek-ai/deepseek-v4.1-flash`) while `KNOWN_MODEL_OVERRIDES` writes the bare id. Every lookup missed, so the gate reported all 90 overrides as "not in Pi" and could no longer detect drift (measured 2026-10-04). Keyed by `model.id` instead: 16 overrides compare and find no drift, and the remaining 74 are genuinely override-only entries.

### Added

- **Tests for the abort paths** (`tests/api.test.ts`, 21 tests in the suite, 267 in the project): a request timeout reports `TimeoutError` rather than `AbortError` and does not retry, a caller cancellation before the timeout stays an `AbortError`, and a 429 with `retry-after: 30` settles immediately with `AbortError` when aborted mid-wait. The file previously had no request-timeout or abort coverage at all.

### Changed

- **README translated to English**, matching the repository's English public artifacts.
- **The README architecture diagram uses the archify PNG export** (`docs/architecture.png`) instead of a committed `visual-check` capture. The four `docs/architecture.visual-check.*` screenshots, the capture HTML/JSON and their `archify visual-check` receipts are dropped (579 lines), and `.gitignore` now ignores `*.visual-check.*` since the command regenerates them.

## [0.3.6] - 2026-09-17

### Added

- **Docs inventories are now checked against the tree.** `tests/docs-inventories.test.ts` compares the three hand-written file lists — the test-suite list and project tree in `docs/contributing.md`, and the module table in `docs/architecture.md` — with what is actually on disk, so a module or suite added without its row fails CI instead of drifting silently (these lists have drifted twice already). Only membership is compared; what a row says about its module stays prose.

### Changed

- **Coverage now measures `scripts/`.** `jest.config.js` adds `scripts/` to both `roots` and `collectCoverageFrom`, because CI runs `bun run sync:pi`: the one file that command executes (`scripts/sync-from-pi.ts`, 52.33% lines) was the one file no coverage report named. The global floor is unchanged (75% lines/statements/functions, 60% branches); the merged report clears it at 83.19% lines and 73.59% branches.
- **`bun run format` reformats `scripts/` too**, and the resulting Prettier changes are applied to `scripts/sync-from-pi.ts`. Also dropped that file's unused `#!/usr/bin/env bun` shebang — nothing executes it directly.
- **CI actions moved to current majors.** `actions/checkout` v4 → v7 and `actions/upload-artifact` v4 → v7 in `ci.yml` and `publish.yml`; `peter-evans/create-pull-request` v6 → v8 in `sync-cron.yml`.
- **The release docs describe the path that actually exists.** `docs/contributing.md` now documents the automated flow — commit, push, then `git tag vX.Y.Z` / `git push origin vX.Y.Z`, with `.github/workflows/publish.yml` compiling, packaging and publishing to the VS Code Marketplace (no GitHub release, and a manual run only validates the build) — instead of the removed manual `vsce publish` steps. It also marks `sync-from-pi.test.ts` and `docs-inventories.test.ts` as the suites covering `scripts/` and the docs rather than `src/`.

### Fixed

- `docs/architecture.md`'s module table was a file short of `src/`: added the `utils.ts` row for `<think>` block stripping (`filterThinkTagsFromChunk`, `flushThinkTagFilter`), including a tag split across two chunks.

## [0.3.5] - 2026-09-16

### Changed

- **Coverage floor raised to the sibling-repo level.** `jest.config.js` now enforces 75% lines/statements/functions and 60% branches, up from a flat 50%. The measured suite reports 85.13% lines and 74.67% branches identically on ubuntu, macOS and Windows, so the old floor sat ~25–35pt below the real value and no longer caught regressions; the new one leaves 10.13pt of line and 14.67pt of branch headroom. The two paths left uncovered (`readWithTimeout`'s settled guard, the 1 MB buffer cap) are unreachable by test. `docs/contributing.md` documents the new thresholds.

### Fixed

- `docs/contributing.md` lists all 14 test suites again: the five that had gone unmentioned (`constants`, `model-profile`, `output-channel`, `status-bar`, `sync-from-pi`) are appended with a one-line description each, matching the enumerative style of the sibling `opencode-go-provider`.

## [0.3.4] - 2026-09-15

### Added

- **Automated publishing.** `.github/workflows/publish.yml` compiles the extension, packages the VSIX and publishes to the VS Code Marketplace on every `v*` tag push; manual runs only validate the build. No Open VSX step — the extension only registers a `languageModelChatProviders` entry, and Copilot Chat does not exist in the editors Open VSX serves.
- **Pi Sync (manual) workflow.** `.github/workflows/sync-cron.yml` runs the `sync:pi` drift check on demand and, when the catalog has drifted, applies `--write` and opens a PR for review. The redundant `issues:write` permission was dropped during review.
- **Interactive architecture diagram.** `docs/architecture.html` (generated from `docs/architecture.archify.json`) maps the runtime flow with source references, guided views and theme switching; the README links it and embeds a light-theme capture.
- **DeepSeek V4 Pro 0813** override in the model catalog (1M context, 384K max output).

### Changed

- **Maintenance stance documented.** README and `docs/contributing.md` now state that the project is as-is, with no support: issues and PRs may be read, ignored or closed without a reply, and forking (MIT) is the intended path. Security reports should put `security` in the title.
- **The Pi catalog watch is homepi-only.** The daily drift check runs on homepi (systemd user timer `daily-pi-provider-sync.timer`) and publishes directly, so the GitHub Actions workflow no longer carries a `schedule` — a second automatic path would open duplicate PRs.
- `.gitignore` ignores `.env` / `.env.*` (keeping `.env.example`), so real values are never committed; dotenvx-encrypted files are added explicitly.

### Fixed

- **Coverage no longer hides untested modules.** `jest.config.js` adds `src` to `roots` so Jest's haste map sees every `src/**/*.ts`; a module that no test imports is now reported at 0% instead of silently missing from the `collectCoverageFrom` report.
- **Deterministic `Retry-After` test.** The API test freezes the client clock and sets the HTTP-date one second ahead, so the date branch no longer depends on sub-second timing (which flipped branch coverage between 74.57% and 75.75%); a second test covers an already-past date falling back to exponential backoff.
- `docs/contributing.md` no longer lists a `tests/tool-repair.test.ts`: tool argument repair and dedup are covered by `tests/provider.test.ts`.

## [0.3.3] - 2026-08-26

### Added

- **Pi sync script.** `scripts/sync-from-pi.ts` pulls the NVIDIA model table from Pi (`@earendil-works/pi-ai`'s `nvidia.json`, local install → CDN fallback) and checks it against `KNOWN_MODEL_OVERRIDES`. `bun run sync:pi` reports drift (exits 1, wired into CI), `bun run sync:pi:write` applies it. Pi-only values are rejected per-model via the `IGNORED` table (3 seeded: llama-3.1-8b ctx typo, gpt-oss-120b output cap below the 16K reasoning floor, cosmos-reason2-8b ctx — NVIDIA documents 256K).

### Changed

- **Catalog refreshed from Pi (50 field updates across 32 models):** `deepseek-ai/deepseek-v4-flash-0731` now 1M context / 384K max output (was 128K), `minimaxai/minimax-m3` 1M context, Llama 3.1/3.2/3.3 family 128K, vision flags for Kimi K2.6, MiniMax M3, Muse Glimmer, Gemma 3 4B/12B, Step 3.7 Flash, Inkling; per-model `maxOutputTokens` throughout (e.g. Llama 3.1 4K–8K, Kimi K2.6 256K, Nemotron 3 Super 256K).
- Bumped `MODELS_CACHE_VERSION` 5 → 6 so existing installs refresh their cached catalog.
- CI: `bun run sync:pi` drift check added (fails the build when the override table falls out of sync with Pi).

## [0.3.2] - 2026-08-22

### Added

- **New NVIDIA catalog models (2026-08-22 live check: 102 models).** Added overrides for 8 models missing from 0.3.1 that the live `/v1/models` endpoint now serves: **Moonshot Kimi K3** (1M context, vision, reasoning — 2.8T MoE, KDA/AttnRes, MoonViT-V2), **NVIDIA Cosmos Reason2 8B** (256K, vision, reasoning — Qwen3-VL-8B based), **Llama 3.2 1B/3B Instruct** (128K), **Llama3 ChatQA 1.5 70B** (8K) and **Writer Palmyra Fin/Med 70B** family (32K/8K). Without overrides these fell back to generic defaults (131K, non-vision) which broke token accounting and vision fallback.
- **Thinking model coverage:** `THINKING_MODELS` now matches `kimi-k\d` (covers K2, K2.6, K3) and `cosmos-reason*` so Kimi K3 and Cosmos Reason2 get the 16K output-budget floor and reasoning-only silent retries.

### Changed

- Bumped `MODELS_CACHE_VERSION` 4 → 5 so existing installs refresh their cached catalog and pick up the 8 new overrides.
- Docs: updated `docs/models.md` (new overrides table rows + reasoning families) for the current live catalog. Verified stale overrides (21 models no longer served, e.g. `z-ai/glm-5.2`, `deepseek-r1`, `anthropic/claude-*`) are retained for older accounts.

## [0.3.1] - 2026-08-15

### Changed

- **Adapter profiles as data.** The per-family adapter class hierarchy in `src/adapters/index.ts`
  was replaced with a plain profile table (same patterns, temperatures, and tool-use messages).
  Also removed the per-model adapter cache (14 regex matches per lookup are negligible) and the
  unused `parseTextEmbeddedToolCalls` hook.
- **Clean builds.** `bun run compile` now removes `out/` before compiling, so stale compiled files
  (e.g. `out/model-profile.js`, `out/mcp-compat.js` from earlier renames) no longer ship in the
  VSIX. This release's package is ~10 KB smaller.
- Removed dead code (`stripThinkTags` had no callers), a duplicated trailing-prefix finder in
  `utils.ts`, a duplicated `DEFAULT_MAX_TOKENS` constant, and the unused `jest-util`
  devDependency.

## [0.3.0] - 2026-08-15

### Added

- **Current NVIDIA catalog support.** The model catalog (`src/model-catalog.ts`) now ships overrides
  for the models currently served by the NVIDIA NIM API — DeepSeek V4 Flash, Kimi K2.6, GLM 5.2,
  GPT-OSS 120B/20B, MiniMax M3, Muse Glimmer 30B, Gemma 4 31B, Nemotron 3 (Nano/Super/Ultra),
  Llama 3.3 Nemotron Super 49B, Llama 3.1 Nemotron 51B, Mistral Large 2, and more — with display
  names, context windows and vision flags. The API no longer returns capability metadata, so these
  overrides keep the picker, token accounting and the vision fallback accurate.
- **Vision capability overrides.** VLM models (Llama 3.2 Vision, Nemotron Nano VL, Nemotron 3 Nano
  Omni, Nemotron Nano 12B V2 VL, Phi 3 Vision, VILA, NeVA, Fuyu, DePlot, Kosmos 2) are now
  recognized as vision-capable even without API metadata, fixing the image fallback and the
  `analyze_image` tool. Known non-tool VLMs (Fuyu, DePlot, Kosmos 2) are excluded from Agent mode.
- **Preferred vision fallback.** `findPreferredVisionModel` picks the best known VLM for the silent
  image fallback (Llama 3.2 Vision → Nemotron Nano VL → Nemotron 3 Nano Omni → Phi 3 Vision →
  VILA/NeVA) instead of whatever the API lists first.
- **Broader thinking-model coverage.** `THINKING_MODELS` now also matches DeepSeek V4, Kimi K2.x,
  GLM 5.x, GPT-OSS, MiniMax M3, Nemotron 3 and Nemotron Super, giving them the 16K output budget
  floor and silent reasoning-only retries previously reserved for DeepSeek R1/QwQ.
- **MiniMax adapter** with family-appropriate temperature defaults and tool-use guidance.
- **Stricter non-chat filtering.** Guard/safety models (nemoguard, llama-guard, content-safety),
  base/completion models (codegemma, codellama, starcoder2, llama2, gemma-2b, recurrentgemma),
  image generation (diffusiongemma), translation (riva-translate) and calibration models are now
  excluded from the model picker.
- Codestral models now use the Mistral family adapter.

### Changed

- Bumped `MODELS_CACHE_VERSION` to 4 so existing installations refresh their cached catalog and
  pick up the new overrides automatically.
- Updated `docs/models.md` and the README with the current catalog and reasoning model list.

## [0.2.3] - 2026-08-02

### Added

- **Truncated response retry.** When the model hits its output token budget mid-response (`finish_reason: "length"`), the extension now retries with a doubled budget instead of silently stopping mid-sentence. If retries are exhausted, a truncation warning is shown.
- **Action-announcement nudge.** When a model ends its turn by announcing an action ("テストを実行します。" / "I will run the tests.") without emitting the tool call, the buffered announcement is replayed as an assistant message and a nudge asks the model to emit the tool call it announced — within the existing retry budget.
- **System prompt guidance** (`guidance.ts`): tool-use grounding instructions ("never end your response by announcing an action", prefer parallel tool calls) and DeepSeek identity sanitization (replaces "Claude"/"Anthropic" with "GitHub Copilot"/"NVIDIA NIM").
- **Thinking-model output budget floor.** Reasoning models (DeepSeek R1, QwQ) get a minimum 16K `max_tokens` budget so internal reasoning cannot exhaust the budget before a visible response is produced.
- **Capture logs** for truncated and no-output responses: full attempt payloads are written to the output channel for replay against the API.
- **Documentation** (`docs/architecture.md`, `docs/models.md`, `docs/contributing.md`) and coverage measurement with a 50% threshold and CI artifact upload.

### Fixed

- **Severe token underestimation for Japanese/Chinese/Korean input.** CJK and full-width characters now count as ~1 token each (other characters ~1/2 token each), preventing over-limit requests from slipping through to the API and failing with 400 errors.
- **Unbounded `reasoningCache` growth.** The cache mapping message text to reasoning content is now a 50-entry LRU.
- **Chat history pollution from the vision model-switch notice.** "Switching to X for image analysis" is now logged to the debug channel only.
- **Incomplete text-embedded tool calls not being retried.** `hasVisibleOutput` now excludes buffered text tied to an incomplete tool call, and the tool-call scanner buffer is inspected so cut-off text-embedded calls are reliably retried.

### Changed

- **Module-private output channel** (replaced the `globalThis` singleton) with a new `captureLog` entry point.
- **SSE buffer safety cap** (1 MB) and a 120s request-level timeout on chat completions.
- **Retries are silent.** No `(Retrying...)` markers are written into the conversation history; details stay in the debug log.
- Added type guards (`hasTextValue`, `isToolResultPart`, `isToolCallPart`) in `message-parts.ts` and replaced `as` casts with them in `tool-repair.ts`.
- Removed no-op tokenizer preload/dispose functions.

## [0.2.1] - 2026-05-24

### Added

- Contributed `languageModelTools` configuration in `package.json` to properly declare the `nvidia_nim_analyze_image` tool for automatic discovery by VS Code Copilot Chat.
- Robust API key dynamic synchronization that automatically saves credentials configured in model settings or provider groups to SecretStorage, preventing prompt loops.
- Intelligent multi-tiered Vision fallbacks: automatic vision-capable model fallback switching, and asynchronous background OCR/description fallback (using the MCP image analysis client) for text-only models.

## [0.1.23] - 2026-04-27

### Changed

- Reduced chat hot-path overhead by collapsing message conversion into a single content pass and by avoiding no-op copies in the Kimi reasoning-content workaround.
- Deferred tool parsing state construction until a response actually needs tool handling, reducing unnecessary per-request work on plain text chats.
- Expanded debug stream timing logs with request-preparation and lazy tool-parsing initialization durations so latency tuning can distinguish setup cost from first-token delay.

## [0.1.22] - 2026-04-26

### Added

- Model profiles for Mistral/Mixtral, Qwen, Phi, Yi, and Gemma model families with per-family temperature defaults and tool-use system messages.
- Known model display-name overrides for Llama-4 Scout, Nemotron 4, Nemotron Ultra, Mistral Large, Mixtral 8x22B, Qwen 2.5 (72B/Coder 32B), Phi 3.5 Mini, Yi Large, and Gemma 2.
- Expanded VS Code mock for better test coverage (EventEmitter, CancellationError, Disposable, etc.).

### Changed

- Model-profile matching uses word-boundary regex instead of naive `includes()` to avoid false matches.
- Image analysis requests now use `fetchWithRetry` and include a User-Agent header.
- Token estimation is now character-type-aware (CJK vs. Latin) for better accuracy while retaining a safety margin.
- Unrecognized message parts log via the debug channel instead of `console.warn`.

## [0.1.21] - 2026-04-26

### Fixed

- Stop leaking split or truncated DSML and text-embedded tool-control markers into streamed chat text.
- Treat malformed text-embedded tool calls as invalid calls so the provider retries once with corrective guidance instead of echoing raw control tokens or silently dropping them.
- Prefer required-argument retry and fallback guidance when the model emits multiple invalid tool calls in a single response.

## [0.1.20] - 2026-04-26

### Fixed

- Exclude local development-only files such as `.venv`, tests, docs, and source TypeScript from the
  published VSIX so Marketplace installs only ship the runtime extension payload.

## [0.1.19] - 2026-04-26

### Fixed

- Retry NVIDIA model responses once when they emit a required-argument tool call such as
  `read_file` with an empty JSON object, so Copilot Chat can recover instead of immediately
  surfacing a retry error to the user.

## [0.1.18] - 2026-04-26

### Fixed

- Correctly treat VS Code's groupless provider resolution as groupless when the extension host
  passes `configuration: undefined`. This prevents the legacy `nvidia-nim/<model>` model set from
  being re-registered and shown alongside `nvidia-nim/NVIDIA NIM/<model>` in Manage Models.

## [0.1.17] - 2026-04-26

### Fixed

- Stop advertising the legacy groupless NVIDIA NIM model set now that the named provider group is
  restored. This removes the duplicate `nvidia-nim/<model>` and `nvidia-nim/NVIDIA NIM/<model>`
  rows from VS Code Manage Models.
- Keep the named NVIDIA NIM group working with either its configured API key or the legacy
  SecretStorage key fallback.

## [0.1.16] - 2026-04-26

### Fixed

- Treat VS Code provider-group resolutions that only include `configuration` as provider-group
  calls, so the NVIDIA row can resolve models even when VS Code does not pass a string group name.
- Keep the duplicate-picker guard from resetting during those configuration-only group calls.

## [0.1.15] - 2026-04-26

### Fixed

- Restore legacy groupless NVIDIA NIM model identifiers such as `nvidia-nim/<model>` so stale VS
  Code model selections remain backed by the NVIDIA provider instead of falling back to Copilot.
- Keep named NVIDIA NIM provider-group models resolvable while hiding them from the picker when the
  groupless legacy entries are already visible, preventing duplicate selectable rows.

## [0.1.14] - 2026-04-26

### Fixed

- Restore broken NVIDIA NIM Manage Models entries that exist without an `apiKey` by falling back to
  the legacy SecretStorage API key for named provider groups.
- Stop hiding duplicate provider groups by returning an empty model list. Duplicate model IDs now
  remain resolvable for existing chats but are marked non-selectable so the model picker does not
  show duplicate rows.
- Reintroduce one-time legacy key migration to avoid repeatedly creating or touching VS Code model
  groups on every startup.
- Filter obvious non-chat NVIDIA catalog entries and exact duplicate model IDs from the picker cache.

## [0.1.13] - 2026-04-27

### Fixed

- **Duplicate model display (root cause fixed)**: Replaced the API-key-based duplicate guard with a
  per-resolution-cycle flag. VS Code calls `provideLanguageModelChatInformation` once per provider
  group per cycle; the extension now returns models only for the first group call in each cycle and
  suppresses all subsequent calls — regardless of whether those groups share the same API key or use
  different keys. This eliminates the duplicate model picker entries that persisted through v0.1.11
  and v0.1.12.
- **Restore Manage Models entry on startup**: Reverted the one-time migration guard introduced in
  v0.1.12. `migrateLanguageModelProviderGroup` now runs on every startup when a legacy API key is
  present, so the NVIDIA NIM entry in VS Code's Manage Models is automatically recreated if it was
  accidentally removed.

## [0.1.12] - 2026-04-27

### Fixed

- **Duplicate model display (root cause)**: Legacy API key migration is now performed only once
  per installation. Previously the migration ran on every startup, which could create multiple
  NVIDIA NIM provider groups in VS Code's Manage Models system and cause every model to appear
  twice in the model picker.
- **Diagnostic logging**: The NVIDIA NIM output channel now logs each VS Code model resolution
  call with its call number and result count. When a duplicate provider group is detected, a
  actionable warning is written to the output channel explaining how to remove the extra entry
  via VS Code Settings → Manage Models.

### How to diagnose remaining duplicate models

Open the NVIDIA NIM output channel (`View → Output → NVIDIA NIM`) and look for lines starting
with `[NVIDIA NIM] resolution:`. A `⚠️ duplicate provider group detected` message means VS Code
is still invoking your provider more than once with the same API key. Open VS Code Settings
(⌘,), search "Manage Models", find NVIDIA NIM, and remove the extra entry.

## [0.1.11] - 2026-04-26

### Fixed

- Suppress duplicate model picker entries when multiple configured NVIDIA NIM provider groups use
  the same API key.

## [0.1.10] - 2026-04-25

### Fixed

- Avoid duplicate NVIDIA NIM model picker entries by only returning models for VS Code provider
  groups that supply an API key configuration.
- Keep legacy API keys available for migration and chat fallback without advertising a second
  unconfigured copy of every model.

## [0.1.9] - 2026-04-25

### Fixed

- Mark NVIDIA NIM models as user-selectable so Copilot Chat's model picker does not filter them out.
- Treat missing NVIDIA `/models` tool-calling metadata as unknown/supported instead of unsupported, so
  chat models are still available when Copilot Chat is in Agent mode.
- Refresh stale normalized model caches when VS Code model settings provide an API key, ensuring older
  caches written before this picker metadata fix are upgraded.

## [0.1.8] - 2026-04-25

### Fixed

- Automatically migrate API keys saved by the legacy `NVIDIA NIM: Manage NVIDIA NIM API Key`
  command into VS Code's language model provider group, so Copilot Chat's model picker resolves
  NVIDIA NIM models instead of only showing the provider in settings.
- Keep the legacy SecretStorage key as a fallback while wiring it into VS Code's model configuration
  flow.

## [0.1.7] - 2026-04-25

### Fixed

- Add the VS Code language model provider configuration schema for the NVIDIA NIM API key.
- Read API keys supplied by VS Code model settings when resolving picker models and chat requests.
- Remove the deprecated model provider `managementCommand` contribution so VS Code can create a
  configured NVIDIA NIM model group.

## [0.1.6] - 2026-04-25

### Fixed

- Fetch NVIDIA NIM models on demand when the Copilot Chat model picker asks for models before the
  background refresh has populated the cache.

## [0.1.5] - 2026-04-25

### Fixed

- Clear stale cached models when NVIDIA NIM `/models` successfully returns an empty list.
- Treat non-array persisted model cache values as malformed and return no picker models.
- Update image-analysis helper comments to reflect cached vision-model selection rather than fallback behavior.

## [0.1.4] - 2026-04-25

### Fixed

- Removed the copied OpenCode Go fallback model catalog. The model picker now relies on models
  discovered from NVIDIA NIM `/models` and returns no models until a normalized NVIDIA model cache
  exists.
- Updated README and Marketplace metadata so the extension no longer advertises copied OpenCode Go
  model names.

## [0.1.3] - 2026-04-25

### Added

- NVIDIA NIM Copilot Chat provider.
- Dynamic model discovery from `https://integrate.api.nvidia.com/v1/models`.
- OpenAI-compatible streaming chat completions through NVIDIA NIM.
- Tool calling and vision capability gating based on normalized NVIDIA model metadata.
- Secure NVIDIA API key storage via VS Code SecretStorage.
- Commands for managing the API key, refreshing models, and opening debug logs.

### Changed

- Project was rebranded from the reference implementation to NVIDIA NIM.
