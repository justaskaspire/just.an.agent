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
2. Cohere, Groq, Cloudflare, and Gemini models require exact IDs in `FREE_MODEL_ALLOWLIST`.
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
- `POST /api/chat`, authenticated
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
- `/new`, create a new conversation

## Memory behavior
- D1 is the source of truth. Memory does not live only in process RAM.
- Messages and memories survive Worker restarts.
- The 10 most recently active conversations retain full cloud transcripts. Older conversations are compacted into durable summaries, then their full cloud message rows are deleted only after summary persistence succeeds.
- The model receives the latest 20 messages from the active conversation plus that conversation's archived summary when present.
- Android history sync downloads full messages for the 10 most recent chats and summaries for older chats. All conversation titles remain visible. Existing local offline transcripts are preserved.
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
- Permanent memory list and save controls, backed by the shared D1 account ID

Pending:
- Secure per-user sign-in and account linking
- Memory edit/delete controls in Android
- PDF, video, and audio uploads
- Chat history browser
- Better message rendering and streaming

## Media plan
- Images: Telegram photo uploads and Android image-picker uploads pass supported image payloads to vision-capable OpenRouter or Gemini models. Media is capped at 8 MB and raw image bytes are not stored in D1.
- Videos: inspect metadata and sample frames. Send frames to models that accept image input. Add audio transcription only through an eligible free provider.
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

No deployment or merge to `main` is performed by CI.


## Conversation synchronization API

- `GET /api/conversations?userId=<id>` returns up to 200 conversations owned by that account, ordered by latest activity.
- `POST /api/conversations` accepts `userId`, optional `id`, and optional `client`. It creates or safely reuses a conversation ID owned by the same account.
- `GET /api/conversations/<id>/messages?userId=<id>` returns up to 1,000 messages after verifying conversation ownership.
- All three endpoints require the existing bearer authorization. Android still needs UI-level background sync and conflict handling before Telegram and Android history appears automatically in both clients.


## Tiered conversation memory

- Keep full cloud transcripts for the 10 most recently active conversations per user.
- When a conversation falls outside the latest 10, summarize its important context with the currently selected verified-free model.
- Save the summary to the conversation record before deleting its full cloud message rows. If summarization fails, retain the full transcript and retry on a later chat request.
- Older conversations remain listed. Android sync imports their compact summary instead of requesting a full transcript.
- Local Android copies are not deleted by cloud archival and remain readable offline.
- Summaries preserve goals, preferences, constraints, decisions, and unfinished work. They are separate from explicit permanent memories.
