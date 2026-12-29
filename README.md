# just.an.agent

Lightweight AI chat through a Telegram bot and a native Android APK. Both clients use one Cloudflare backend and persistent D1 storage.

## Clients
- Telegram bot with inline provider and model selection.
- Native Android app built with Kotlin and Jetpack Compose.
- Shared backend API and durable conversation storage.

## AI providers
- OpenRouter
- Cohere
- Groq
- Cloudflare Workers AI
- Google Gemini

Model discovery uses provider APIs. OpenRouter models with zero prompt and completion pricing are eligible automatically. Groq chat uses the four approved chat-capable model IDs: `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `openai/gpt-oss-safeguard-20b`, and `qwen/qwen3.8-27b`. Audio tasks use separate Groq Free-plan models: `whisper-large-v3`, `whisper-large-v3-turbo`, and `canopylabs/orpheus-v1-english`. These are not exposed as chat models. The backend calls dedicated transcription and speech endpoints. Groq Free-plan request/audio quotas apply; there is no paid fallback. Cohere model discovery filters for chat-compatible models, but Cohere models remain disabled until you explicitly add a model ID confirmed usable with your free Trial API key to `FREE_MODEL_ALLOWLIST`. Cloudflare and Gemini also require explicit model IDs. This avoids treating every model returned by an API as free. Every chat request checks eligibility again. There is no paid fallback. Cohere chat uses the v2 `messages` request format.

Set `FREE_MODEL_ALLOWLIST` to a JSON object, for example:
```json
{
  "openrouter": [],
  "cohere": ["exact-free-model-id"],
  "groq": ["exact-free-model-id"],
  "cloudflare": ["@cf/vendor/model-name"],
  "gemini": ["gemini-model-id"]
}
```
Use exact IDs returned by each provider. Keep the allowlist empty until you verify which models your own API key can call without charges.

## Permanent memory
D1 stores:
- User memories
- Full messages for the 10 most recently active conversations
- Compact summaries for older conversations
- Conversation records
- Provider/model settings
- Active conversation per client
- Short-lived model-selection tokens for Telegram

Memory survives Worker restarts. Telegram and Android share memory when configured with the same internal user ID. Telegram identities are stored as `tg:<telegram-user-id>`. Use `/id` in Telegram and enter the returned ID in Android to use the same persistent memory and conversation account.

## Telegram commands
- `/start` or `/help`
- `/models`
- `/model`
- `/id`, show the shared Telegram account ID for Android
- `/memory`
- `/save <text>`
- `/forget <memory-id>`
- `/edit <memory-id> | <new text>`
- `/history`, browse and resume recent conversations
- `/new`\n- `/speak <text>`, generate English speech with Orpheus (200 characters maximum)

Text chat, provider/model selection, persistent conversations, and memory create/list/edit/delete are implemented. Telegram `/history` lets you browse and resume recent conversations. Authenticated conversation APIs paginate the complete conversation list and return archived summaries with message history. The 10 most recently active conversations retain full cloud transcripts. Older conversations receive compact summaries. The backend processes at most one archive per chat request and never deletes message rows unless a non-empty summary was saved successfully. Reopened conversations receive their saved summary as model context, and new messages are folded into that summary if the conversation is archived again. Android keeps local transcripts offline, syncs all history pages after chat activity, and refreshes shared history in the foreground every two minutes. Android memory controls support viewing, adding, editing, and deleting permanent memories. Telegram and Android image input work with eligible vision models from OpenRouter and Gemini. Telegram accepts voice notes and audio files up to 25 MB and transcribes them with Whisper Large V3 Turbo. `/speak <text>` generates English WAV audio with Orpheus, up to 200 characters per request. Android supports audio-file selection, a choice between Whisper Large V3 and Turbo, transcription, and Orpheus English speech playback. Audio is processed in memory and is not stored in D1. PDF and video understanding are still pending.

## Backend setup
1. Install Node.js 20+.
2. From `backend/`, run `npm install`.
3. Create a Cloudflare D1 database named `just-an-agent-memory`.
4. Replace the placeholder D1 database ID in `backend/wrangler.toml` with the UUID of this database.
5. From `backend/`, apply migrations with `npx wrangler d1 migrations apply just-an-agent-memory --remote`. Migration 0004 is covered by SQLite regression tests in CI. The D1 database `just-an-agent-memory` has been created and migrations 0001 through 0004 have been applied and verified remotely. Migration 0005 adds one-time login codes and revocable Android sessions; apply it before deploying the updated backend.
6. Configure Worker secrets:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_SECRET`
   - `APP_AUTH_SECRET` (legacy secret; no longer used for Android session authentication)
   - `OPENROUTER_API_KEY`
   - `COHERE_API_KEY`
   - `GROQ_API_KEY`
   - `CLOUDFLARE_API_TOKEN`
   - `GEMINI_API_KEY`
   - `FREE_MODEL_ALLOWLIST`
7. Set `CLOUDFLARE_ACCOUNT_ID` and `OWNER_TELEGRAM_ID` as Worker variables. `OWNER_TELEGRAM_ID` is your numeric Telegram user ID, without the `tg:` prefix.
8. Deploy with `npm run deploy`.
9. Set the Telegram webhook to `https://<worker-domain>/telegram/webhook` and pass the same webhook secret as Telegram's `secret_token`.

For local development, use `npm run dev`. Never commit API keys.

### Cloudflare deployment workflow
The repository includes a manual GitHub Actions workflow at `.github/workflows/deploy-worker.yml`. Before running it, add these GitHub Actions repository secrets under Settings → Secrets and variables → Actions:
- `CLOUDFLARE_DEPLOY_TOKEN`, a dedicated Cloudflare API token with Workers Scripts Edit and Account Settings Read permissions. Keep it separate from the `CLOUDFLARE_API_TOKEN` Worker secret used by the Cloudflare AI provider.
- `TELEGRAM_BOT_TOKEN`, the same bot token configured on the Worker.
- `TELEGRAM_WEBHOOK_SECRET`, the same webhook secret configured on the Worker.

Then open Actions → Deploy Cloudflare Worker → Run workflow. The workflow typechecks and deploys the Worker, checks its health endpoint, and registers the Telegram webhook at `https://just-an-agent.justaskaspire.workers.dev/telegram/webhook`. The `workers.dev` route is enabled for this Worker. The deploy command uses `--keep-vars` so dashboard-managed variables and secrets, including `OWNER_TELEGRAM_ID`, remain in place.


## Android build
Open the `android/` directory in Android Studio, or use the GitHub Actions workflow. The workflow builds a debug APK and uploads it as an artifact.

The Android app currently supports backend connection, free model discovery, provider selection, text chat, image and text-document uploads, audio transcription with both Whisper models, Orpheus English speech generation/playback, offline conversation history, automatic foreground history sync, and permanent memory view/add/edit/delete. PDF and video uploads are pending.

## Security status
The service is single-owner. Set `OWNER_TELEGRAM_ID` to the owner's numeric Telegram ID. Telegram webhook messages and callbacks from all other accounts are ignored. Android login uses a one-time six-digit code delivered by the Telegram bot, expires after five minutes, allows five verification attempts, and issues a 30-day revocable session. Session tokens are stored hashed in D1. All user-scoped API operations are restricted to `tg:<OWNER_TELEGRAM_ID>`. Never embed provider API keys or a shared backend secret in the APK. Apply migration 0005 before deploying this backend. This is a private personal deployment, not a public multi-user service.

## Project status
Current working branch: `main`. Audio support is implemented in the backend, Android client, and Telegram webhook. The current CI run must pass before deployment.
