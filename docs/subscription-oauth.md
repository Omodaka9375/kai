# Subscription OAuth (Claude Pro/Max + ChatGPT) — flow spec, report and plan

Date: 2026-12-18. Status: research + plan, nothing implemented.

Sources: Anthropic Claude Code `cli.js` v2.0.69 constants (extracted), public write-ups
of the Claude Code OAuth flow, OpenAI Codex CLI source (`openai/codex`, `codex-rs/login`
and `codex-rs/http-client`), OpenAI's auth docs, and T3 Code's Codex provider docs.

---

## 1. Terms reality check (read first)

Both subscriptions are licensed for their **official clients**:

- **OpenAI** (`learn.chatgpt.com/docs/auth`): "Sign in with ChatGPT for subscription access"
  is offered by the **Codex CLI, ChatGPT desktop app, and IDE extension**. Codex caches the
  login at `~/.codex/auth.json` (or the OS keyring via `cli_auth_credentials_store`).
- **Anthropic**: Claude subscription auth is for **Claude Code / claude.ai**. KAI's README
  already states this (section 4) and today recommends running Claude Code in a terminal pane.

T3 Code's two routes are both **OpenAI's own client**:
1. *Set up Codex* — installs and runs the **Codex CLI**; sign-in is the CLI's own
   (`codex login` or the browser/device-code flow the CLI drives).
2. *Connect a ChatGPT account* — T3 Code's own Codex runtime on a ChatGPT account
   connection (same client id / Codex backend, device-code supported).

So the honest options for KAI are:

| Option | What it is | Terms risk |
|---|---|---|
| A. CLI delegation | Spawn `codex` / `claude` CLI (the official clients) as a provider | None — same model as T3's "Set up Codex" and KAI's README |
| B. Embedded OAuth | KAI does the PKCE flow itself with the official client ids, then calls the provider API directly | **Elevated** — uses official-client credentials/endpoints from a third-party app |
| C. Docs only | Add a README section for Codex CLI like the Claude one | None |

The rest of this doc specifies Option B in full (so it can be built if we choose to), plus
the parts both options share (token storage, refresh, UI).

---

## 2. Anthropic (Claude Pro/Max) — Claude Code OAuth

### 2.1 Constants

```
CLIENT_ID            9d1c250a-e61b-44d9-88ed-5944d1962f5e
AUTHORIZE            https://claude.ai/oauth/authorize          (also console.anthropic.com/oauth/authorize)
TOKEN                https://console.anthropic.com/v1/oauth/token
REDIRECT (manual)    https://console.anthropic.com/oauth/code/callback
REDIRECT (localhost) http://localhost:{PORT}/callback           (some clients)
SUCCESS PAGE         https://console.anthropic.com/oauth/code/success?app=claude-code
ROLES                https://api.anthropic.com/api/oauth/claude_cli/roles
```

### 2.2 Authorization request (Authorization Code + PKCE S256)

```
GET https://claude.ai/oauth/authorize
    ?code=true                          # copy/paste friendly mode (success page shows the code)
    &client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e
    &response_type=code
    &redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback
    &scope=user:profile+user:inference  # minimum; Claude Code also requests
                                        #   org:create_api_key user:sessions:claude_code
                                        #   user:mcp_servers user:file_upload
    &code_challenge={base64url(sha256(code_verifier))}
    &code_challenge_method=S256
    &state={base64url(randomBytes(32))}
```

PKCE: `code_verifier` = 43-128 chars (32 random bytes base64url = 43 chars), `code_challenge`
= base64url(SHA-256(verifier)). `state` is a **separate** random value (CSRF guard), validated
on callback.

### 2.3 Callback

Manual flow: the success page shows an authorization code in the form
`{authorization_code}#{state}`. Split on `#`; the second part must equal the sent `state`.
Code lifetime ~5 minutes.

Localhost flow: `GET http://localhost:{PORT}/callback?code=...&state=...` (same code+state).

### 2.4 Token exchange

```
POST https://console.anthropic.com/v1/oauth/token
Content-Type: application/json
{
  "grant_type": "authorization_code",
  "code": "<code before #>",
  "state": "<state after #>",
  "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  "redirect_uri": "https://console.anthropic.com/oauth/code/callback",
  "code_verifier": "<verifier>"
}
```

Response:

```json
{
  "token_type": "Bearer",
  "access_token": "sk-ant-oat01-...",
  "expires_in": 28800,
  "refresh_token": "sk-ant-ort01-...",
  "scope": "user:inference user:profile",
  "organization": { "uuid": "…", "name": "…" },
  "account": { "uuid": "…", "email_address": "…@…" }
}
```

Access token lives 8 h (`expires_in` seconds). Refresh token **rotates** — each refresh returns a
new one and invalidates the old. Store the newest response every time.

### 2.5 Refresh

```
POST https://console.anthropic.com/v1/oauth/token
Content-Type: application/json
{ "grant_type": "refresh_token", "refresh_token": "<latest>", "client_id": "9d1c250a-…" }
```

### 2.6 Using the token against the API

```
POST https://api.anthropic.com/v1/messages
Authorization: Bearer sk-ant-oat01-…
anthropic-version: 2023-06-01
anthropic-beta: oauth-2025-04-20,claude-code-20250219
```

Two extra requirements observed in the wild:
- The request must be Claude-Code-shaped: the **system prompt must start with**
  `You are Claude Code, Anthropic's official CLI for Claude.` — KAI would have to prepend
  this to its own system prompt (else 4xx).
- Beta header `oauth-2025-04-20` + `claude-code-20250219`.

### 2.7 KAI SDK mapping

`@ai-sdk/anthropic` accepts `authToken` (verified in `node_modules/@ai-sdk/anthropic/dist/index.mjs`:
`authToken` → `Authorization: Bearer <token>`; it refuses to set both `apiKey` and `authToken`)
plus `headers` for the beta header:

```ts
createAnthropic({
  authToken: accessToken,
  headers: { "anthropic-beta": "oauth-2025-04-20,claude-code-20250219" },
  fetch: cloudFetch,
})(modelId)
```

Note: the SDK composes its own `anthropic-beta` header from `betas` plus `configHeaders` /
`requestHeaders` — needs a live check that our value wins (lines 3371-3378 in `index.mjs`).
And KAI's system prompt (`config/prompt.ts`) must be prefixed with the Claude Code line.

---

## 3. OpenAI / ChatGPT — Codex CLI OAuth

### 3.1 Constants (from `codex-rs`, verified in source)

```
ISSUER            https://auth.openai.com
AUTHORIZE         https://auth.openai.com/oauth/authorize
TOKEN             https://auth.openai.com/oauth/token
REVOKE            https://auth.openai.com/oauth/revoke
CLIENT_ID         app_EMoamEEZ73f0CkXaXp7hrann        (const CLIENT_ID, manager.rs)
REDIRECT          http://127.0.0.1:{port}/auth/callback   (ports 1455 default, 1457 fallback)
DEVICE CODE       POST {issuer}/deviceauth/usercode   { "client_id": … }
                  POST {issuer}/deviceauth/token      { "device_auth_id": …, "user_code": … }
ORIGINATOR        codex_cli_rs
BACKEND           https://chatgpt.com/backend-api/codex/responses
```

### 3.2 Authorization request

```
GET https://auth.openai.com/oauth/authorize
    ?response_type=code
    &client_id=app_EMoamEEZ73f0CkXaXp7hrann
    &redirect_uri=http://127.0.0.1:{port}/auth/callback
    &code_challenge={S256}
    &code_challenge_method=S256
    &state={base64url(randomBytes(32))}
    &scope=openid profile email offline_access api.connectors.read api.connectors.invoke
    &id_token_add_organizations=true
    &codex_cli_simplified_flow=true
    &originator=codex_cli_rs
```

Loopback listener: `127.0.0.1` only, port 1455 (fallback 1457 — those exact values are what the
Codex CLI's Hydra redirect allow-list accepts; a random port is not on the list).
`state` checked before consuming `code`. Browser never leaves the machine.

### 3.3 Device-code fallback (nice for headless/remote)

1. `POST /deviceauth/usercode {client_id}` → `{device_auth_id, user_code, interval}`
2. User opens the verification URL, enters `user_code`
3. Poll `POST /deviceauth/token {device_auth_id, user_code}` every `interval` seconds
   (up to 15 min; 403/404 = still pending) → `{authorization_code, code_challenge, code_verifier}`
4. Exchange the returned `authorization_code` with the returned `code_verifier` at the token
   endpoint (standard authorization_code grant).

### 3.4 Token exchange + token data

`OAuthClient::exchange_code` posts form-encoded for the authorization-code grant; `RefreshTokenGrant`
uses JSON for ChatGPT refresh (both in `codex-rs/login/src/oauth/client.rs`):

```
POST https://auth.openai.com/oauth/token
grant_type=authorization_code&client_id=…&code=…&redirect_uri=…&code_verifier=…
```

Token shape (`TokenData`):
```
{ "id_token": "<JWT>", "access_token": "<JWT>", "refresh_token": "…", "account_id": "…" }
```

`id_token` JWT claims (`https://api.openai.com/auth`):
```
chatgpt_plan_type:      "free" | "plus" | "pro" | "business" | "enterprise" | "edu"
chatgpt_user_id:        …
chatgpt_account_id:     …        (this is the account routing id)
chatgpt_account_is_fedramp: bool
```
plus `email` from `https://api.openai.com/profile`.

### 3.5 Refresh

```
POST https://auth.openai.com/oauth/token
Content-Type: application/json
{ "grant_type": "refresh_token", "client_id": "app_EMoam…", "refresh_token": "…" }
```

Refresh rotation is in place (Codex keeps access_token/refresh_token/id_token in sync).
Access tokens are short-lived (JWT `exp`); refresh proactively before expiry and on 401.

### 3.6 Inference call (ChatGPT backend)

Codex calls the **Responses API** against a different host than `api.openai.com`:

```
POST https://chatgpt.com/backend-api/codex/responses
Authorization: Bearer <access_token>
chatgpt-account-id: <chatgpt_account_id from id_token>
originator: codex_cli_rs
OAI-Product-Sku: codex                       (some chatgpt_client.rs calls)
Content-Type: application/json

{ "model": "...", "instructions": "...", "input": [...], "store": false,
  "stream": true, "prompt_cache_key": "<session id>", "tools": [...] }
```

Notes from the source:
- Host is `chatgpt.com` (not `api.openai.com`); Codex classifies `chatgpt.com`,
  `chatgpt-staging.com`, `api.openai.com` etc. as supported OpenAI destinations.
- `prompt_cache_key` = a stable per-conversation key (we would use the KAI session id).
- `store: false` for non-persistent turns; Codex toggles store when conversation state is
  server-side. KAI's history is client-side, so `store: false` is the match.
- `originator` default is `codex_cli_rs`; `x-openai-internal-codex-residency` and
  `openai-organization` / `openai-project` are optional routing headers.

### 3.7 KAI SDK mapping

`@ai-sdk/openai` exposes `provider.responses(modelId)` (OpenAI Responses model) and
`createOpenAI({ apiKey, baseURL, headers })` (verified in its `index.d.ts`: `baseURL`, `headers`,
`organization`, `project`; `responses(modelId)` -> `LanguageModelV3`):

```ts
createOpenAI({
  apiKey: accessToken,
  baseURL: "https://chatgpt.com/backend-api/codex",
  headers: { "chatgpt-account-id": accountId, originator: "codex_cli_rs" },
  fetch: cloudFetch,
}).responses(modelId)
```

Needs a live check:
- whether the SDK's request path equals `{baseURL}/responses` and whether it sets `store`,
  `instructions`, `prompt_cache_key` in the shape Codex sends;
- whether the ChatGPT backend accepts the AI SDK's extra headers (`OpenAI-Beta`, etc.)
  and its `apiKey`-as-Bearer behaviour;
- which model ids the ChatGPT plan exposes (Codex ships its own model list; KAI's `openai`
  models like `gpt-5.4-nano` may not be selectable on a ChatGPT plan).

### 3.8 Credential storage (how Codex does it)

- `~/.codex/auth.json` (plaintext file) or the OS keyring — `cli_auth_credentials_store`:
  `file | keyring | auto | ephemeral`; `auto` = keyring if available else file.
- `auth.json` contains access tokens — treat as a password.

KAI already has a keyring abstraction (`src-tauri/src/modules/secrets.rs`, service `"kai"`,
per-provider `keyringAccount`, Linux Secret Service probe with `secrets.json` 0600 fallback).
OAuth tokens can be stored as one JSON blob under a per-provider account
(e.g. `openai-oauth` / `anthropic-oauth`) — same code path as API keys, never in the settings store.

---

## 4. KAI integration surface (what a real implementation touches)

| Area | File(s) | Change |
|---|---|---|
| Provider registry | `src/modules/ai/config/providers.ts` | No new provider id needed for B, or add `authMode` (`apiKey` \| `oauth`) to `ProviderInfo`. For A (CLI), no registry change. |
| Key/token storage | `src/modules/ai/lib/keyring.ts` | Add OAuth blob helpers (`getOAuthTokens(provider)`, `setOAuthTokens`, `clearOAuthTokens`). Blob: `{accessToken, refreshToken, expiresAt, accountId?, planType?, email?}` under `…-oauth` account. |
| Keyring backend | `src-tauri/src/modules/secrets.rs` | None — reuse `secrets_get/set/delete` with the new account names. |
| OAuth loopback callback | `src-tauri/src/modules/mcp_oauth.rs` + `lib.rs` | Generalise the existing loopback listener (127.0.0.1, one-shot, timeout, cancel) into `oauth_loopback_start(port?)` or add `body_oauth_*` commands; emit `Kai://oauth-callback`. Codex needs fixed ports 1455/1457; Anthropic can use the manual copy/paste flow (no listener). |
| PKCE / state | new `src/modules/ai/lib/oauthPkce.ts` | `crypto.subtle.digest("SHA-256")` + `crypto.getRandomValues`; base64url helpers; state compare. |
| OAuth flows | new `src/modules/ai/lib/oauthFlow.ts` | Anthropic: authorize URL + exchange + refresh. OpenAI: authorize URL + loopback + device-code + exchange + refresh + JWT id_token claim parse (plan type, account id). All HTTP via `ai_http_request` (Rust proxy, `allowPrivateNetwork: false`) so tokens never leave the app through a webview CORS path. |
| Provider clients | `src/modules/ai/lib/agent.ts` `buildLanguageModel` | Branch: if OAuth tokens exist for the provider, build Anthropic with `authToken` + beta headers (and the Claude Code system-prompt prefix), OpenAI with `createOpenAI({baseURL: chatgpt backend, headers}).responses(...)`. Token refresh before each request (single-flight); on 401 force refresh + retry once. |
| Model registry | `src/modules/ai/config/models.ts` | Possibly a separate model list for the OAuth surface (ChatGPT plan models; Claude subscription models). Keep API-key models unchanged. |
| Settings → Models | `src/settings/sections/ModelsSection.tsx` | Add "Sign in with Claude" / "Sign in with ChatGPT" buttons next to the key field: browser open, waiting state, "Connected as …@… (plan)", "Sign out". |
| Usage ledger | `src/modules/ai/lib/usageLedger.ts` | Mark rows from an OAuth/subscription provider as **subscription** (cost 0 / "included"), not API price; Cost Tracker should not add them to spend. |
| Security | `src/modules/ai/lib/security.ts`/redact | Ensure tokens never appear in tool outputs, logs, session journals, transcripts. `save_memory`/journal are scrubbed already — add token-shaped redaction for `sk-ant-oat`, `sk-ant-ort`, OpenAI JWT-token fields. |
| Docs | `README.md` section 4, `KAI.md`, `CHANGELOG.md` | State the terms position and what KAI does/doesn't do. |

---

## 5. Risks / constraints checklist

1. **Terms** — see section 1. Option B is the risky one; A (CLI) is the supported path and is
   what T3 Code's first route does.
2. **Anthropic system-prompt constraint** — requests must start with the Claude Code prompt.
   KAI's own system prompt (`config/prompt.ts`) would be appended after it; the agent's memory
   (KAI.md, MEMORY.md) still rides along. Confirm with a live call.
3. **OpenAI model availability** — a ChatGPT plan exposes Codex's model list, not the API's.
   KAI's `openai` model ids may not be valid on the ChatGPT backend.
4. **Token refresh rotation** — Anthropic (and OpenAI) rotate refresh tokens; a lost write
   after a refresh can log the user out. Persist atomically (keyring write) and single-flight
   refreshes across concurrent requests.
5. **Linux keyring** — Secret Service may be absent → KAI falls back to plaintext
   `secrets.json` 0600; OAuth tokens would live there as a long-lived credential. The Security
   panel already warns about the plaintext case; extend the copy.
6. **Service worker/CSP** — OAuth hosts are normal HTTPS hosts; KAI's `cloudFetch` falls back to
   the Rust proxy (`allowPrivateNetwork: true` in that path) so CORS is not a blocker.
7. **Redirect port allow-list (OpenAI)** — only 1455/1457 are accepted; binds may fail if busy
   — fall back to the other port, then to device-code.
8. **No PKCE secret storage leak** — verifier lives in memory only for the flow duration.
9. **Account switching** — T3 Code supports multiple Codex accounts via `CODEX_HOME` shadow
   dirs. KAI has one token blob per provider; a multi-account picker is out of scope for v1.
10. **402/403 plan errors** — surface clearly ("your ChatGPT plan does not cover this model").

---

## 6. Plan (incremental, Option B; Option A is a 2-line alternative)

### Phase 0 — decide terms posture (1 note, no code)
- Choose Option A (CLI delegation, no terms risk) or Option B (embedded OAuth).
- If B: write the README position (KAI uses the official public clients to sign in; the user
  accepts the same terms as using the official CLI).

### Phase 1 — OAuth primitives (≈ 1 day, no UI)
- `oauthPkce.ts`: verifier/challenge (S256), state.
- Rust: generalise the MCP loopback listener → `oauth_loopback_start/2` (port optional, timeout,
  cancel), event `Kai://oauth-callback`; keep it loopback-only.
- `oauthFlow.ts`: Anthropic authorize URL + manual code (#state) parsing + token exchange +
  refresh; OpenAI authorize URL (1455/1457 redirect) + loopback capture + device-code fallback
  + exchange + refresh + id_token claim parse.
- `keyring.ts`: `getOAuthTokens/setOAuthTokens/clearOAuthTokens` (JSON blob per account).
- Tests: PKCE vectors, state compare, token parsing/refresh JSON, claim parsing, port fallback.

### Phase 2 — provider clients (≈ 0.5 day)
- `agent.ts`: `buildLanguageModel` checks for OAuth tokens before the API-key check for
  `anthropic` / `openai`.
  - Anthropic: `createAnthropic({authToken, headers: {"anthropic-beta": …}})`, prepend the
    Claude Code prompt line.
  - OpenAI: `createOpenAI({apiKey: accessToken, baseURL: chatgpt backend, headers: {
    "chatgpt-account-id": accountId, originator: "codex_cli_rs"}}).responses(modelId)`.
- Single-flight `refreshIfNeeded(provider)` before each request; 401 → force refresh + retry.
- Model list for OAuth surfaces (separate `models-oauth.ts` or a filter flag).
- Tests: model construction branches, refresh single-flight, 401 retry (mocked fetch).

### Phase 3 — Settings UI + lifecycle (≈ 0.5 day)
- Settings → Models: "Sign in with ChatGPT" / "Sign in with Claude" buttons (reuse the key-card
  layout): browser opens, "waiting…", "Connected as email (plan)", "Sign out".
- Linux Secret Service-missing copy: "tokens stored in plaintext file".
- Security panel: OAuth tokens are credentials like API keys.
- Audit: `auditAppend("oauth.login" | "oauth.logout")` (no token contents).

### Phase 4 — ledger + docs (≈ 0.25 day)
- Usage ledger: subscription rows cost 0, Cost Tracker labels them "included in plan".
- README section 4 rewrite (Codex + Claude), KAI.md note, CHANGELOG.

### Phase 5 — verification gates
- `pnpm exec tsc --noEmit`, `pnpm test`, `cargo check`, `cargo clippy -D warnings`, `pnpm eol:check`.
- Live smoke (manual, on a box with a real subscription):
  - Anthropic: connect → `/messages` 200 with a Claude model; token refresh after expiry.
  - OpenAI: connect → `chatgpt.com/backend-api/codex/responses` 200; check model ids.
- Drift gates: if a new provider id/auth field is added, update `kaiMdDriftGate` / provider tests.

### Option A sketch (if we take the no-risk path instead)
- `codex` / `claude` CLI remain the auth holder; add a README section (Codex: install CLI,
  `codex login`, keep `OPENAI_API_KEY` unset) and optionally a thin "CLI provider" that spawns
  `codex exec` / `claude -p` and streams stdout. No tokens in KAI, no OAuth code.

---

## 7. Open questions to settle with a live call (build-time, not spec-time)

1. Does `@ai-sdk/anthropic`'s `headers["anthropic-beta"]` survive SDK composition (does the SDK
   override it when `betas` is empty)?
2. Does the ChatGPT backend accept the AI SDK Responses request as-is (store/instructions/
   prompt_cache_key shape), and what headers does it reject?
3. Which model ids are selectable on a ChatGPT plan (vs `api.openai.com`)?
4. Does `@ai-sdk/openai`.responses set `store` by default — pass explicit `store:false` via
   provider options?
5. Anthropic: exact system prompt prefix accepted today ("You are Claude Code, Anthropic's
   official CLI for Claude."); does the beta header value still work.
6. OpenAI: whether `originator: codex_cli_rs` is required for subscription routing or only for
   telemetry.


---

## 8. Option A with approvals fully integrated (CLI agents as first-class providers)

Goal: `generate`-style delegation is NOT acceptable (no KAI cards). Instead each CLI exposes its
own approval protocol and KAI maps every CLI permission request onto a normal KAI approval card,
so the user experience is identical to BYOK tool calls: Ask mode -> card per action; Allow mode
-> auto-approved within the existing carve-outs; Stop interrupts a running turn.

Three KEYLESS providers (no API key, the CLI holds the subscription login):

| Provider id | Label | CLI | Models (from CLI, per plan) |
|---|---|---|---|
| `claude-cli` | Claude Code (subscription) | `claude` | `opus`, `sonnet`, `haiku`, `fable`, `opusplan`, `best` (CLI aliases) |
| `codex-cli` | Codex (ChatGPT) | `codex` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, `gpt-6.2-astra`, `gpt-6-astra` |
| `antigravity-cli` | Antigravity (subscription) | `agy` (ACP) | `gemini-helium` / `gemini-4-hydrogen` x low/medium/high/xhigh thought levels |

Model picker: a separate group ("Subscription CLIs") with only these lists; Settings → Models:
a status card per CLI (installed? signed in? e-mail/plan) instead of an API-key field.

### 8.1 Claude Code — control protocol (stream-json, bidirectional)

Spawn (long-lived, one process per KAI session; do NOT pass `-p` + prompt):

```bash
claude --output-format stream-json --input-format stream-json --verbose \
       --permission-prompt-tool stdio [--model <alias>]
```

- `--permission-prompt-tool stdio` is REQUIRED for `control_request`; without it tools auto-deny
  in non-interactive mode.
- Send a user message on stdin as one NDJSON line:
  `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}`
  (images ride as content blocks).
- stdout NDJSON types: `system` (init: session_id, model, tools, cwd), `assistant`, `user`,
  `result` (cost/usage, session_id, permission_denials), `stream_event` (text deltas with
  `--include-partial-messages`), `control_request`.
- **Approval request** (CLI -> host):

```json
{"type":"control_request","request_id":"req_abc","request":{
  "subtype":"can_use_tool","tool_name":"Bash",
  "input":{"command":"git add -A","description":"Stage all changes"},
  "decision_reason":"Command not in allowlist","tool_use_id":"toolu_xyz"}}
```

- **Approve** (host -> CLI; `updatedInput` mandatory — pass the original or a modified input):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"req_abc",
  "response":{"behavior":"allow","updatedInput":{"command":"git add -A"}}}}
```

- **Deny** (host -> CLI; `message` mandatory — Claude reads it and adjusts):

```json
{"type":"control_response","response":{"subtype":"success","request_id":"req_abc",
  "response":{"behavior":"deny","message":"User denied this action"}}}
```

- Other control subtypes on the same channel: `set_permission_mode` (e.g. `plan`).
- The CLI blocks waiting for the response (documented default timeout ~60 s -> OPEN QUESTION:
  what happens on timeout — auto-deny vs kill; KAI must answer fast or re-ask).
- `--permission-mode` stays at `default` (or `plan`); KAI does NOT pass `--allowedTools`, so
  everything that needs permission routes through `can_use_tool` -> KAI card.
- `--bare` must NOT be used: bare mode does not use the claude.ai subscription login.

### 8.2 Codex — app-server JSON-RPC 2.0 (stdio)

Spawn: `codex app-server` (newline-delimited JSON-RPC over stdio). Per KAI session one process.

- `initialize` handshake first: `capabilities: { experimentalApi: true }` (needed for some
  approval fields; `requiredHumanApproval` only for human-command checkpoints).
- `thread/start` with `{ cwd, model, approvalPolicy, approvalsReviewer, sandbox }`:
  - `approvalPolicy`: `"untrusted"` (ask unless trusted; closest to KAI Ask) | `"on-request"` |
    `"never"`.
  - `approvalsReviewer`: `"user"` (requests go to the client) — NOT `"auto_review"` (Guardian
    would auto-decide and bypass KAI cards).
  - `sandbox`: `"readOnly"` | `"workspaceWrite"` | `"dangerFullAccess"`.
- A user turn: `turn/start { threadId, input: [...] }`. Stop: `turn/interrupt`.
- Notifications (server -> client, no id): `thread/started`, `turn/started`, `item/started`,
  `item/agentMessage/delta`, `item/completed`, `turn/completed`, `turn/failed`, ...
- **Approval requests are server->client JSON-RPC REQUESTS (have an id; the client MUST reply):**

| Method | Params | Response |
|---|---|---|
| `item/commandExecution/requestApproval` | `{ kind, threadId, turnId, itemId, startedAtMs, approvalId?, reason?, command?, cwd?, commandActions?, availableDecisions? }` | `{ decision: "accept" \| "acceptForSession" \| "acceptWithExecpolicyAmendment" \| "decline" \| "cancel" }` |
| `item/fileChange/requestApproval` | `{ threadId, turnId, itemId, startedAtMs, reason?, grantRoot? }` | `{ decision: "accept" \| "acceptForSession" \| "decline" \| "cancel" }` |
| `item/permissions/requestApproval` | additional-permissions request | same shape family |
| `item/tool/requestUserInput` | CLI asks the user a question (clarifying) | answer payload |
| `mcpServer/elicitation/request` | MCP elicitation | accept/decline |

  (Client replies `{ jsonrpc: "2.0", id: <request id>, result: { decision: ... } }`.)
  `"decline"` lets the agent continue the turn; `"cancel"` interrupts the turn too.
  `"acceptForSession"` = remember for the session (maps to an "Allow for this session" option).
  `"acceptWithExecpolicyAmendment"` = persistent rule in codex config (map to "Always allow").
- `serverRequest/resolved` notification tells the client a pending approval was resolved
  elsewhere (e.g. auto-review) — drop the KAI card.

### 8.2b Antigravity - ACP JSON-RPC 2.0 (stdio, `agy acp`)

Added 2026-12-20 (agy 1.6.1 spike). Personal accounts moved off Gemini CLI to
Antigravity CLI on 2026-06-18, so `agy` is the Google subscription path.
Spawn: `agy acp` (newline-delimited JSON-RPC over stdio, one process per KAI
session). `GOOGLE_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS`
are scrubbed in Rust so the CLI bills the Google login, never an API key.

- `initialize` handshake first: `clientCapabilities.fs = { readTextFile: false,
  writeTextFile: false }` (agy applies edits through its own tool calls).
- `session/new { cwd }` -> `sessionId`; resume across restarts with
  `session/load { sessionId, cwd }` (replays history; verified spike).
- Pin the model after session creation: `session/set_config_option`
  `configId: "model"` (`gemini-helium` / `gemini-4-hydrogen`) and
  `configId: "thought_level"` (`low` / `medium` / `high`). Best-effort.
- A user turn: `session/prompt { sessionId, prompt: [...] }` (text + image
  blocks). Updates arrive as `session/update` notifications
  (`agent_message_chunk`, `tool_call`, `tool_call_update`, ...). Stop:
  `session/cancel` notification. The prompt response carries `stopReason`
  and `usage` (inputTokens / outputTokens / cached* / thoughtTokens).
- **Approval requests are server->client JSON-RPC REQUESTS (have an id; the
  client MUST reply):** `session/request_permission` with `toolCall`
  (`toolCallId`, `kind`, `title`, `locations`, `rawInput`) and `options`
  (`optionId` + `kind`: `allow_once` / `allow_always` / `reject_once` /
  `reject_always`). Reply `{ outcome: { outcome: "selected", optionId } }`.
  Do NOT use `--dangerously-skip-permissions` (would bypass KAI cards);
  headless `stream-json` mode has no approval round trip at all.

### 8.3 Mapping CLI approvals onto KAI's existing card flow

KAI's card plumbing today (BYOK): AI SDK tool parts in state `approval-requested` render
`AiToolApproval`; the click calls `chatStore.respondToApproval(approvalId, approved, reason)`;
`approvalResponders` (per-session, registered by `AgentRunBridge`) routes to the owning chat,
`applyApprovalResponseToChat` sets the part to `approval-responded` and the SDK continues the
run; `effectiveSessionAutoApprove(sessionId)` (trust gate + safe harbor) auto-approves in Allow
mode with carve-outs (`autoApprovePrediction`).

CLI turns do not run through `streamText` (no AI SDK tool calls), so the plan is to REUSE the
same card + responder plumbing with a CLI-specific part type:

1. New chat part type `cli-approval` rendered by the same `AiToolApproval`-style card (label from
   the CLI tool name: `Bash`/`Edit`/`Write` -> "Run command"/"Edit file"/"Write file"; command or
   file inputs shown; buttons Allow / Deny (+ "Allow for session" when the CLI offers it)).
2. `respondToApproval(approvalId, approved, reason)` gains a CLI branch: if the id belongs to a
   live CLI approval (`cliApprovals` map in chatStore: approvalId -> { provider, sessionId,
   kind, requestId }), it answers the CLI protocol instead of the SDK:
   - Claude: write `control_response` allow(+updatedInput)/deny(+message) to the CLI stdin.
   - Codex: reply to the JSON-RPC request `{ decision: "accept" | "decline" | "cancel" }`.
   The card then flips to `approval-responded` locally (no SDK auto-continuation for this part).
3. Auto-approve: the same rule as today — when `effectiveSessionAutoApprove(sessionId) === "all"`
   the CLI approval is answered automatically (`accept`), EXCEPT the non-auto carve-outs:
   the CLI only asks for things KAI would card anyway, and the standing-authority/privacy rules
   don't apply to CLI tool names; the practical carve-out is: in Allow mode auto-accept, in Ask
   mode always card. Untrusted project -> `effectiveSessionAutoApprove` is "off" -> card.
4. Trust/sandbox mapping (KAI settings -> CLI flags):
   - KAI sandbox `readOnly` -> codex `sandbox: "readOnly"`, `approvalPolicy: "untrusted"`.
   - KAI sandbox `workspaceOnly` -> codex `sandbox: "workspaceWrite"`, `approvalPolicy: "untrusted"`.
   - KAI sandbox `off` -> codex `sandbox` from user's codex config (omit), `approvalPolicy: "untrusted"`
     still (so cards fire).
   - Claude: no sandbox flag; rely on `can_use_tool` cards (every Bash/Write/Edit asks).
   - Untrusted project: force Ask regardless of Allow (same as the BYOK trust gate).
5. Stop button: `turn/interrupt` (codex) or kill the process (claude: SIGINT / control interrupt;
   OPEN QUESTION: exact stdin interrupt subtype) -> cards for that run are dismissed as denied.

### 8.4 Process bridge (Rust)

The webview cannot spawn processes. Add a small Rust module `modules/cli_agent.rs`:
- `cli_agent_spawn(provider, cwd, args) -> id` — spawns the CLI with piped stdin/stdout/stderr,
  one persistent child per KAI CLI session.
- stdout lines streamed to the webview via a Tauri `Channel` (the PTY channel pattern), stderr
  captured for diagnostics.
- `cli_agent_write(id, line)` — write one NDJSON/JSON-RPC line to stdin (user message, protocol
  responses, interrupts).
- `cli_agent_kill(id)` on session close; reap children on app exit (Job Object on Windows as
  with PTY/shell children).
- Reuse the existing Windows Job-Object kill-on-close pattern so a closed KAI does not orphan
  CLI children.

### 8.5 The KAI run lifecycle for a CLI provider (normal flow)

```
user sends message
  -> if model.provider is claude-cli / codex-cli:
       - spawn (or reuse) the CLI process for this session (cwd = project root)
       - send the user turn (claude: stdin user message; codex: thread/start + turn/start)
       - stream deltas into the assistant message (claude stream_event text_delta;
         codex item/agentMessage/delta)
       - on CLI approval request: add a cli-approval part (state approval-requested)
         to the assistant message -> AiToolApproval card -> user click ->
         respondToApproval -> write protocol response -> CLI continues
       - on result / turn/completed: finalize (usage -> ledger as "included in plan"),
         set agent status ready
       - Stop -> interrupt + deny pending cards
  -> KAI tools, MemoChain, autoVerify, diff-tabs do NOT run for CLI turns
     (the CLI has its own tools)
```

Everything that makes KAI *KAI* for BYOK (tool cards, diff review, MemoChain, autoVerify) is
replaced by the CLI's own loop; the piece we must keep is the user-facing approval card and the
Ask/Allow + trust gate semantics.

### 8.6 Work plan (Option A with approvals)

| Phase | Work | Est |
|---|---|---|
| A1 | Rust `cli_agent.rs` (spawn/write/stream/kill, Job Object) + TS native bindings | 0.5-1 d |
| A2 | Claude Code protocol adapter: process flags, NDJSON codec, `control_request` -> `cli-approval` part, `control_response` writer, stream_event deltas, result/cost parsing | 1 d |
| A3 | Codex app-server adapter: JSON-RPC codec, initialize, thread/start (approvalPolicy/sandbox mapping), turn/start, server-request dispatcher (commandExecution/fileChange/permissions/userInput/elicitation), notifications -> deltas, turn/interrupt | 1 d |
| A4 | KAI card integration: `cli-approval` part type + `cliApprovals` routing in `respondToApproval`; auto-approve via `effectiveSessionAutoApprove`; trust gate; Stop dismisses cards | 0.5-1 d |
| A5 | Provider registry: `claude-cli`, `codex-cli` (keyless), model lists, model picker group, Settings status cards (installed/signed-in/plan), detection via `claude --version` / `codex --version` + login check | 0.5 d |
| A6 | Usage ledger: CLI turns cost 0 / "included in plan"; cost shown from CLI result where present | 0.25 d |
| A7 | Tests: protocol codecs (fixtures for control_request/control_response, JSON-RPC approval round-trip), approval routing, auto-approve/trust gate, source pins; docs (README section 4 update, KAI.md) | 0.5-1 d |

Total ~4-6 days for both CLIs with cards. Claude-only or Codex-only halves it.

### 8.7 Risks / open questions for Option A

1. **Claude approval timeout (~60 s default)**: what the CLI does when the KAI card sits
   unanswered — auto-deny, kill, or keep waiting. Need a live check; if it times out, the UI
   must say "approval expired — resend".
2. **Claude `--permission-mode` interaction**: which modes still emit `can_use_tool` (default
   does; `dontAsk` does not). Confirm `--permission-prompt-tool stdio` + default mode covers
   Bash, Write, Edit, Read-outside-cwd, MCP tools.
3. **Codex `approvalPolicy` values**: confirm `"untrusted"` prompts for ALL non-allowlisted
   commands and that `approvalsReviewer: "user"` is accepted in the initialize/thread handshake.
4. **Codex `item/permissions/requestApproval` and `item/tool/requestUserInput` payload shapes**:
   need a live capture to render them well (v1 can auto-deny permissions and show a plain
   text answer for userInput).
5. **Windows CLI availability**: `claude` is an npm-installed .cmd shim (spawn via shell or the
   bin path); `codex` is a native binary. `cli_agent_spawn` must resolve both.
6. **Project config loading**: `claude -p` (non-bare) loads the project's hooks and `.mcp.json`
   servers even in an untrusted folder. For untrusted projects we should pass `--settings` /
   restrict, or only offer CLI providers there when the project is trusted.
7. **Session continuity**: claude `--resume <session_id>` and codex `thread/resume <threadId>`
   if we restart the process; a long-lived process per KAI session avoids resume complexity.
8. **Attachments/images**: both accept images in the user content (`claude` content blocks,
   `codex turn/start.input`); v1 can pass text only.

### 8.8 Implementation status (2026-12-18)

Option A is BUILT through A6. Phases map to commits:

- **A1** `src-tauri/src/modules/cli_agent.rs` (16da6e8): spawn/write/kill over the
  Phase-A1 bridge; API-key env vars scrubbed so the subscription bills; Windows
  cmd.exe shim + Job Object tree kill; 32 MB line cap.
- **A2** `src/modules/ai/lib/cli/claudeCli.ts` (d9115eb): stream-json both ways +
  `--permission-prompt-tool stdio` (no `--bare`); can_use_tool codec; allow
  (mandatory `updatedInput`) / deny (mandatory `message`) responses.
- **A3** `src/modules/ai/lib/cli/codexCli.ts` (d9115eb): JSON-RPC 2.0 codec;
  initialize; thread/start pins `approvalPolicy: "untrusted"` +
  `approvalsReviewer: "user"`; approval decisions; interrupt.
- **A4** `lib/cli/cliApprovals.ts` + `cliSessionDriver.ts` (c98fadd): CLI
  approvals ride the NORMAL card flow; `respondToApproval` routes them before
  any SDK responder; monotonic deny latch applies; session cancel on Stop/exit.
- **A5** (ebff023): providers `claude-cli`/`codex-cli` (keyless), six registry
  models, `lib/cliTurn.ts` bridges the CLI protocol into UI chunks (approval
  cards emitted as NATIVE `tool-input-available` + `tool-approval-request`
  chunks so the SDK card machinery renders them); SDK continuation after a
  card response is a no-op while the CLI turn runs; Settings "Subscription CLIs"
  status cards (probe `<program> --version`); `buildLanguageModel` throws for
  CLI ids.
- **A6** (ecad5d7): CLI turns append ledger rows (tokens real, costUsd
  null); `isSubscriptionCliRow` keeps them out of spentUsd/unpriced counts;
  CostTracker per-model rows show `plan` instead of a dollar amount.
- **v1 limits closed (2026-12-18)**: the four remaining 8.7 items are done -
  - **#2 images**: `lib/cli/cliInput.ts` normalizes UI `file` parts (provider-
    safe media types only, stripped stubs dropped) into a `CliImageInput`;
    Claude sends base64 `image` blocks, Codex sends UserInput `image` data
    URLs (`buildTurnStartParams` gained an `images` arg).
  - **#3 untrusted projects**: `transport.ts` gates the CLI branch on
    `isWorkspaceTrusted(projectId)` - an untrusted project gets a plain-text
    refusal (`CLI_UNTRUSTED_PROJECT_MESSAGE`) instead of a spawn (the CLI
    loads repo hooks/.mcp.json/.codex layers before any KAI card can fire).
  - **#4 resume-after-restart**: `lib/cli/cliSessionStore.ts` persists the
    CLI conversation id per KAI session (`kai-cli-sessions.json`); Claude
    spawns with `--resume <session_id>` (from init/result), Codex calls
    `thread/resume { threadId }` (from thread/start), a dead driver is reaped
    and respawned with the stored id.
  - **#5 Stop path**: the abort listener is detached at settle (a later run's
    registerRunController abort no longer kills a driver it does not own),
    abort goes through `stopCliTurn` (evicts the driver), already-aborted
    signals are honoured, and a dead driver can never be reused as a silent
    no-op send.
  - `codexCli.ts` now reads the documented `thread/started` shape
    (`params.thread.id`, falling back to the flat `params.threadId`).
- **UI polish (2026-12-18)**: CLI approval cards are human - the CLI tool
  names (`Bash`, `Edit`, `Write`, `WebFetch`, `commandExecution`, `fileChange`,
  `permissions`, ...) carry registry rows in `toolPresentations.ts` (friendly
  titles like `Run command (CLI)`, detail summary) + policy rows, and
  `AiToolApproval` renders the `{ label, detail }` input as a code block (not a
  JSON dump) with the shell analyzer run on CLI commands
  (`cli/cliToolNames.ts` enumerates the names). The picker chips read
  `Claude CLI` / `Codex CLI`. (The Settings "Test model" button and the
  whole fit-check dialog were removed 2027-01-02.)

Remaining: live smoke test against real `claude`/`codex` logins (approval
timeout behavior, permissions/requestApproval payloads, Windows shim
resolution in the wild).
