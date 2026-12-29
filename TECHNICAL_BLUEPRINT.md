# Technical Blueprint

## Product goal
Build one lightweight AI chat product with two clients:
- Telegram bot
- Native Android APK

Both clients use the same Cloudflare Worker API and persistent D1 database. No PWA.

## Supported providers
- OpenRouter
- Cohere
- Groq
- Cloudflare Workers AI
- Google Gemini

Provider credentials stay in Worker secrets. Clients never receive provider keys.

## Free-only policy
1. OpenRouter models qualify when provider metadata reports zero prompt and completion prices, or the ID ends in `:free`.
2. Cohere, Cloudflare, and Gemini models require exact IDs in `FREE_MODEL_ALLOWLIST`. Groq chat models use a fixed free-plan allowlist. Groq speech models are separately restricted to `whisper-large-v3`, `whisper-large-v3-turbo`, and `canopylabs/orpheus-v1-english`.
3. The backend checks eligibility again before every generation.
4. There is no paid fallback.
5. If eligibility cannot be verified, the model is hidden or the request is rejected.

Provider quotas still apply. A free API tier is not unlimited.

## Architecture

```text
Telegram Bot ─────┐
                  ├── Cloudflare Worker API ── Provider adapters
Android APK ──────┘            │
                               └── Cloudflare D1
                                   ├── users
                                   ├── conversations
                                   ├── messages
                                   ├── memories
                                   ├── user_settings
                                   ├── model_choices
                                   └── active_conversations
```

## Backend routes
- `GET /health`
- `GET /api/providers`
- `GET /api/models?provider=<provider>`, authenticated
- `POST /api/chat`, authenticated\n- `POST /api/audio/transcribe`, authenticated multipart upload, Groq Whisper only\n- `POST /api/audio/speech`, authenticated JSON request, Groq Orpheus English WAV response
- `GET /api/memory?userId=<id>`, authenticated
- `POST /api/memory`, authenticated
- `PATCH /api/memory`, authenticated
- `DELETE /api/memory`, authenticated
- `POST /telegram/webhook`, Telegram webhook secret required

## Telegram commands
- `/start`, `/help`
- `/models`, browse providers and paginated free models
- `/model`, show selected model
- `/id`, show the account ID used to share memory with Android
- `/memory`, list durable memories
- `/save <text>`, add a durable memory
- `/edit <id> | <text>`, edit a memory
- `/forget <id>`, delete a memory
- `/history`, browse and resume recent conversations
- `/new`, create a new conversation\n- `/speak <text>`, generate English speech using Orpheus (200 characters maximum)

## Memory behavior
- D1 is the source of truth. Memory does not live only in process RAM.
- Messages and memories survive Worker restarts.
- The 10 most recently active conversations retain full cloud transcripts. Older conversations are compacted into durable summaries, then their full cloud message rows are deleted only after summary persistence succeeds.
- The model receives the latest 20 messages from the active conversation plus that conversation's archived summary when present.
- Android history sync paginates the full conversation list. The 10 most recently active conversations with cloud messages are fetched in full. Older conversations show their compact saved summary. Existing local offline transcripts are preserved and merged with new remote messages without exact duplicates.
- Archived conversations are still resumable. Their summary is injected into model context before new messages. If a resumed conversation is archived again, the new messages are summarized together with the previous summary.
- Archival is bounded to one conversation per chat request. Failed summarization or an empty summary never deletes message rows.
- The model receives up to 20 recent saved memories as context.
- Telegram account ID format is `tg:<telegram-user-id>`. Enter the same value in Android to share memory and conversation identity.
- Current memory saving is explicit. Automatic memory extraction and semantic retrieval are future work.

## Android behavior
Current screen supports:
- Backend URL and bearer token configuration
- Account ID configuration
- Provider selection
- Dynamic free-model loading
- Model selection
- Text chat
- Conversation ID reuse
- Permanent memory list, add, edit, and delete controls, backed by the shared D1 account ID
- Offline chat history with paginated cloud sync after chat activity and foreground refresh every two minutes
- Distinct rendering for archived context summaries

Pending:
- Secure per-user sign-in and account linking
- PDF, video, and audio uploads
- Better message rendering and streaming

## Media plan
- Images: Telegram photo uploads and Android image-picker uploads pass supported image payloads to vision-capable OpenRouter or Gemini models. Media is capped at 8 MB and raw image bytes are not stored in D1.
- Audio: Groq Whisper Large V3 and Turbo use the transcription endpoint. Orpheus English uses the speech endpoint and returns WAV. Telegram accepts audio/voice uploads up to 25 MB and provides `/speak <text>`; Android exposes model choice, transcription, and playback. Requests use only the fixed Groq Free-plan task model IDs. Provider free-plan quotas apply and there is no paid fallback. Audio is processed in memory and not persisted to D1. Orpheus accepts a maximum of 200 characters per request.\n- Videos: inspect metadata and sample frames. Send frames to models that accept image input.
- Documents: extract text within strict size and page limits.
- Never claim a model supports a modality unless its model metadata or explicit provider capability confirms it.
- Reject oversized media before downloading or processing.

## Security work before public release
- Replace the shared Android bearer secret with per-user credentials.
- Add Telegram user allowlisting or explicit multi-user policy.
- Add rate limits and request-size limits.
- Validate conversation ownership on every request.
- Keep provider keys and Telegram bot token in Worker secrets.
- Add abuse controls for free-tier quota protection.

## Build and verification
GitHub Actions runs:
- Backend TypeScript typecheck
- Android debug APK build
- APK artifact upload

No deployment is performed by the build workflow. Cloudflare deployment remains a separate manual workflow.


## Conversation synchronization API

- `GET /api/conversations?userId=<id>&limit=<n>&offset=<n>` returns a page of conversations owned by that account, ordered by latest activity. Android follows all pages.
- `POST /api/conversations` accepts `userId`, optional `id`, and optional `client`. It creates or safely reuses a conversation ID owned by the same account.
- `GET /api/conversations/<id>/messages?userId=<id>` returns up to 1,000 messages plus the archived summary and archive timestamp after verifying conversation ownership.
- All conversation endpoints require the existing bearer authorization. Android sync runs after chat activity and polls while the app is in the foreground. Telegram and Android share the same D1 conversation records when configured with the same `tg:<telegram-user-id>` account ID. Sync is not a background service when Android is closed.


## Tiered conversation memory

- Keep full cloud transcripts for the 10 most recently active conversations per user.
- When a conversation falls outside the latest 10, summarize its important context with the currently selected verified-free model.
- Save the summary to the conversation record before deleting its full cloud message rows. If summarization fails, retain the full transcript and retry on a later chat request.
- Older conversations remain listed. Android sync imports their compact summary instead of requesting a full transcript.
- Local Android copies are not deleted by cloud archival and remain readable offline.
- Summaries preserve goals, preferences, constraints, decisions, and unfinished work. They are separate from explicit permanent memories.


## Verification and migration status

- GitHub Actions checks the backend TypeScript and builds the Android debug APK.
- CI also runs SQLite regression tests against every migration, including migration 0004. The tests verify new columns, index creation, preservation of existing conversations, and summary updates.
- Migration 0004 passed a local SQLite schema execution check.
- Remote D1 database `just-an-agent-memory` is created in the EEUR region. Migrations 0001 through 0004 are recorded in `d1_migrations`; the `summary` and `archived_at` columns and `idx_conversations_user_updated` index were verified on the remote database. The UUID is configured in `backend/wrangler.toml`.
- The latest completed CI run must be checked against the current branch head before claiming the complete build passes.


## Private single-owner authentication

- The deployment is restricted to one owner, configured with the Worker variable `OWNER_TELEGRAM_ID` (numeric Telegram ID, without the `tg:` prefix).
- Telegram messages and inline callbacks from other Telegram accounts are ignored.
- Android requests a six-digit one-time code through `POST /api/auth/request-code`. The code is delivered to the owner through the Telegram bot, expires after five minutes, and is limited to five verification attempts.
- `POST /api/auth/verify-code` consumes the code and issues a random 30-day session token. Only its SHA-256 hash is stored in D1.
- Authenticated API requests validate the session against D1 and restrict every user-scoped operation to `tg:<OWNER_TELEGRAM_ID>`.
- `POST /api/auth/logout` revokes the current session. Android sign-out calls this endpoint before clearing its local token.
- Migration 0005 creates the one-time-code and session tables. It must be applied to remote D1 before deploying this backend.
- The APK contains no provider API keys or shared backend authentication secret.
- This implementation is intended for one personal account, not public registration or multi-user access.
