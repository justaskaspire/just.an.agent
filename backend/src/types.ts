export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  APP_AUTH_SECRET?: string;
  OWNER_TELEGRAM_ID?: string;
  OPENROUTER_API_KEY?: string;
  COHERE_API_KEY?: string;
  GROQ_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  GEMINI_API_KEY?: string;
  APP_ENV?: string;
  FREE_ONLY?: string;
  FREE_MODEL_ALLOWLIST?: string;
}
export type Provider = "openrouter" | "cohere" | "groq" | "cloudflare" | "gemini";
export type ChatPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };
export interface ChatMessage { role: "system" | "user" | "assistant"; content: string | ChatPart[]; }
export interface ModelInfo { id: string; name: string; provider: Provider; free: boolean; modalities: string[]; }
