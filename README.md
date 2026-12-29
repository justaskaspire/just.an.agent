# just.an.agent

A lightweight multimodal AI chat system with a Telegram bot and a native Android app.

## Interfaces
- Telegram bot
- Native Android APK (Kotlin + Jetpack Compose)

## Backend
Cloudflare Workers + D1. Both clients use the same API and persistent memory store.

## AI providers
OpenRouter, Cohere, Groq, Cloudflare Workers AI, and Google Gemini.
Provider keys are server-side secrets. Model discovery is dynamic where provider APIs support it. The app and bot only show models classified as free by provider metadata or an explicit administrator allowlist. No paid fallback.

## Memory
D1 stores conversation messages and durable user memories. Memory persists across restarts and is shared between Telegram and Android when both clients use the same account identity. Users can inspect, add, and delete saved memories.

## Current status
Initial foundation. Authentication, provider adapters, media processing, Android UI, and deployment configuration are being built in stages.

## Local backend setup
1. Install Node.js 20+ and npm.
2. Run `npm install`.
3. Create a D1 database and apply `migrations/0001_initial.sql`.
4. Set Worker secrets: `TELEGRAM_BOT_TOKEN`, provider API keys, and `APP_AUTH_SECRET`.
5. Configure `wrangler.toml`, then run `npm run dev`.

Never put API keys in Android source code.
