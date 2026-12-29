import type { Env } from "./types";

export async function ensureUser(env: Env, id: string, telegramId?: string) {
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, telegram_id) VALUES (?, ?)")
    .bind(id, telegramId ?? null).run();
}

export async function getMemories(env: Env, userId: string) {
  const result = await env.DB.prepare(
    "SELECT id, content, category, created_at FROM memories WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100"
  ).bind(userId).all();
  return result.results;
}

export async function addMemory(env: Env, userId: string, content: string, category = "general") {
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO memories (id,user_id,content,category) VALUES (?,?,?,?)")
    .bind(id, userId, content.slice(0, 2000), category.slice(0, 40)).run();
  return id;
}

export async function deleteMemory(env: Env, userId: string, id: string) {
  const result = await env.DB.prepare("DELETE FROM memories WHERE id = ? AND user_id = ?")
    .bind(id, userId).run();
  return result.meta.changes > 0;
}

export async function loadHistory(env: Env, conversationId: string) {
  const result = await env.DB.prepare(
    "SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 20"
  ).bind(conversationId).all<{role: "user"|"assistant"; content: string}>();
  return result.results.reverse();
}

export async function saveMessage(env: Env, conversationId: string, role: "user"|"assistant", content: string, provider?: string, model?: string) {
  await env.DB.prepare(
    "INSERT INTO messages (id,conversation_id,role,content,provider,model) VALUES (?,?,?,?,?,?)"
  ).bind(crypto.randomUUID(), conversationId, role, content, provider ?? null, model ?? null).run();
}

export async function updateMemory(env: Env, userId: string, id: string, content: string) {
  const result = await env.DB.prepare(
    "UPDATE memories SET content=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?"
  ).bind(content.slice(0,2000),id,userId).run();
  return result.meta.changes > 0;
}
