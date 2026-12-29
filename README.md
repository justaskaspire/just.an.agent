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

Model discovery uses provider APIs. OpenRouter models with zero prompt and completion pricing are eligible automatically. Other providers require explicit model IDs in the free-model allowlist. This avoids treating every model returned by an API as free. Every chat request checks eligibility again. There is no paid fallback.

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
- `/new`

Text chat, provider/model selection, persistent conversations, and memory create/list/edit/delete are implemented. Authenticated `/api/conversations` endpoints list a user's conversations, create or register a conversation, and retrieve its messages. Cloud history keeps full transcripts for the 10 most recently active conversations. Older transcripts are summarized, then their full cloud messages are removed after the summary is safely saved. Android sync downloads full messages for up to 10 recent chats and compact summaries for older chats. Existing offline transcripts on the device are preserved. Android sync UI is still pending. Telegram and Android image input work with eligible vision models from OpenRouter and Gemini. Telegram and Android also accept UTF-8 text documents (TXT, Markdown, CSV, JSON, XML, HTML, and LOG) up to 1 MB. PDF, video, and audio understanding are still pending.

## Backend setup
1. Install Node.js 20+.
2. From `backend/`, run `npm install`.
3. Create a Cloudflare D1 database named `just-an-agent-memory`.
4. Put its ID in `backend/wrangler.toml`.
5. From `backend/`, apply migrations with `npx wrangler d1 migrations apply just-an-agent-memory --remote`.
6. Configure Worker secrets:
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_WEBHOOK_SECRET`
   - `APP_AUTH_SECRET`
   - `OPENROUTER_API_KEY`
   - `COHERE_API_KEY`
   - `GROQ_API_KEY`
   - `CLOUDFLARE_API_TOKEN`
   - `GEMINI_API_KEY`
   - `FREE_MODEL_ALLOWLIST`
7. Set `CLOUDFLARE_ACCOUNT_ID` as a Worker variable.
8. Deploy with `npm run deploy`.
9. Set the Telegram webhook to `https://<worker-domain>/telegram/webhook` and pass the same webhook secret as Telegram's `secret_token`.

For local development, use `npm run dev`. Never commit API keys.

## Android build
Open the `android/` directory in Android Studio, or use the GitHub Actions workflow. The workflow builds a debug APK and uploads it as an artifact.

The Android app currently supports backend connection, free model discovery, provider selection, text chat, image picker uploads, text-document uploads (up to 1 MB), permanent memory list/save, and persisted conversation IDs. PDF, video, and audio uploads are pending.

## Security status
The current Android API uses a shared bearer secret for the first private test build. Do not distribute the APK publicly with this authentication design. Per-user Android authentication and account linking must be completed before public release.

## Project status
Active development on `feature/agent-v1`. Do not deploy or merge to `main` until the backend, Android client, authentication, and media flows pass tests.
