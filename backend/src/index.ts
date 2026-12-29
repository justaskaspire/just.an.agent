import type { Env, Provider, ChatMessage } from "./types";
import { addMemory, deleteMemory, ensureUser, getMemories, loadHistory, saveMessage } from "./memory";
import { generate, listModels } from "./providers";

const providers: Provider[] = ["openrouter", "cohere", "groq", "cloudflare", "gemini"];
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET,POST,DELETE,OPTIONS" }
});
const readJson = async (r: Request) => r.json() as Promise<any>;

function authorized(request: Request, env: Env) {
  const expected = env.APP_AUTH_SECRET;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  return !!expected && !!supplied && supplied === expected;
}

async function handleChat(request: Request, env: Env) {
  if (!authorized(request, env)) return response({ error: "Unauthorized" }, 401);
  const body = await readJson(request);
  const userId = String(body.userId ?? "").slice(0, 128);
  const conversationId = String(body.conversationId ?? crypto.randomUUID()).slice(0, 128);
  const text = String(body.message ?? "").trim();
  if (!userId || !text || text.length > 12000) return response({ error: "userId and message (max 12000 chars) are required" }, 400);
  await ensureUser(env, userId);
  await env.DB.prepare("INSERT OR IGNORE INTO conversations (id,user_id,client) VALUES (?,?,?)")
    .bind(conversationId, userId, String(body.client ?? "android").slice(0, 20)).run();

  const provider = providers.includes(body.provider) ? body.provider as Provider : "openrouter";
  const setting = await env.DB.prepare("SELECT provider,model FROM user_settings WHERE user_id=?").bind(userId).first<any>();
  const chosenProvider = body.provider && providers.includes(body.provider) ? provider : (setting?.provider ?? provider);
  const model = String(body.model ?? setting?.model ?? "");
  if (!model) return response({ error: "Select a model first", code: "MODEL_REQUIRED" }, 400);

  const memories = await getMemories(env, userId) as any[];
  const history = await loadHistory(env, conversationId);
  const system = "You are a helpful multimodal chat assistant. Use saved memory only when relevant. Saved user memory:\n" +
    memories.map(m => `- ${m.content}`).join("\n");
  const messages: ChatMessage[] = [{ role: "system", content: system }, ...history, { role: "user", content: text }];
  await saveMessage(env, conversationId, "user", text);
  try {
    const answer = await generate(env, chosenProvider, model, messages);
    await saveMessage(env, conversationId, "assistant", answer, chosenProvider, model);
    await env.DB.prepare("UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(conversationId).run();
    return response({ answer, conversationId, provider: chosenProvider, model });
  } catch (error) {
    return response({ error: error instanceof Error ? error.message : "Provider request failed", provider: chosenProvider, model }, 502);
  }
}

async function telegram(request: Request, env: Env) {
  if (!env.TELEGRAM_BOT_TOKEN) return response({ error: "Telegram bot token missing" }, 503);
  const secret = request.headers.get("x-telegram-bot-api-secret-token");
  if (env.TELEGRAM_WEBHOOK_SECRET && secret !== env.TELEGRAM_WEBHOOK_SECRET) return response({ error: "Forbidden" }, 403);
  const update = await readJson(request);
  const msg = update.message;
  if (!msg?.chat?.id || !msg?.text) return response({ ok: true });
  const chatId = String(msg.chat.id), userId = `tg:${msg.from?.id ?? chatId}`;
  await ensureUser(env, userId, String(msg.from?.id ?? chatId));
  const send = async (text: string, keyboard?: any) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, ...(keyboard ? { reply_markup: keyboard } : {}) })
  });
  const text = String(msg.text).trim();
  if (text === "/start" || text === "/help") {
    await send("Welcome to just.an.agent.\n\nCommands:\n/models - choose a free AI model\n/memory - view saved memories\n/save <text> - save a memory\n/forget <id> - delete a memory\n/new - start a new chat");
    return response({ ok: true });
  }
  if (text === "/models") {
    await send("Choose a provider:", { inline_keyboard: providers.map(p => [{ text: p, callback_data: `provider:${p}` }]) });
    return response({ ok: true });
  }
  if (text === "/memory") {
    const rows = await getMemories(env, userId) as any[];
    await send(rows.length ? rows.map(m => `${m.id}: ${m.content}`).join("\n\n") : "No saved memories.");
    return response({ ok: true });
  }
  if (text.startsWith("/save ")) {
    const id = await addMemory(env, userId, text.slice(6));
    await send(`Saved permanently. ID: ${id}`);
    return response({ ok: true });
  }
  if (text.startsWith("/forget ")) {
    const ok = await deleteMemory(env, userId, text.slice(8).trim());
    await send(ok ? "Memory deleted." : "Memory not found.");
    return response({ ok: true });
  }
  if (text === "/new") {
    await send("New conversation started. Send your next message.");
    return response({ ok: true });
  }
  await send("Chat endpoint is ready for model selection. Use /models first.");
  return response({ ok: true });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return response({});
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") return response({ ok: true, service: "just.an.agent-api" });
      if (url.pathname === "/api/providers") return response({ providers });
      if (url.pathname.startsWith("/api/models/")) {
        const provider = url.pathname.split("/").pop() as Provider;
        if (!providers.includes(provider)) return response({ error: "Unknown provider" }, 404);
        return response({ models: await listModels(env, provider) });
      }
      if (url.pathname === "/api/chat" && request.method === "POST") return handleChat(request, env);
      if (url.pathname === "/telegram/webhook" && request.method === "POST") return telegram(request, env);
      return response({ error: "Not found" }, 404);
    } catch (error) {
      return response({ error: error instanceof Error ? error.message : "Internal error" }, 500);
    }
  }
};
