import type { Env, Provider, ModelInfo, ChatMessage } from "./types";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const providerKey = (env: Env, provider: Provider): string | undefined => ({
  openrouter: env.OPENROUTER_API_KEY,
  cohere: env.COHERE_API_KEY,
  groq: env.GROQ_API_KEY,
  cloudflare: env.CLOUDFLARE_API_TOKEN,
  gemini: env.GEMINI_API_KEY
})[provider];

export async function listModels(env: Env, provider: Provider): Promise<ModelInfo[]> {
  const key = providerKey(env, provider);
  if (!key) return [];
  // Groq's official Free-plan rate-limit table lists these chat-capable model IDs.
  // Cohere stays fail-closed until the owner explicitly allowlists a model
  // confirmed usable with their free Trial key.
  const defaultFreeModels: Partial<Record<Provider, string[]>> = {
    groq: [
      "openai/gpt-oss-20b",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-safeguard-20b",
      "qwen/qwen3.8-27b"
    ]
  };
  let allowlist: string[] = defaultFreeModels[provider] ?? [];
  try {
    const configured = JSON.parse(env.FREE_MODEL_ALLOWLIST ?? "{}");
    if (Array.isArray(configured[provider])) {
      allowlist = [...new Set([...allowlist, ...configured[provider]])];
    }
  } catch {
    // Keep built-in Groq IDs; other providers remain fail-closed.
  }
  let url = "";
  let headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (provider === "openrouter") url = "https://openrouter.ai/api/v1/models";
  if (provider === "groq") url = "https://api.groq.com/openai/v1/models";
  if (provider === "cohere") url = "https://api.cohere.com/v1/models?endpoint=chat&page_size=1000";
  if (provider === "gemini") {
    url = `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`;
    headers = {};
  }
  if (provider === "cloudflare") {
    if (!env.CLOUDFLARE_ACCOUNT_ID) return [];
    url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/models/search`;
  }
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`${provider} model discovery failed: HTTP ${response.status}`);
  const body: any = await response.json();
  const rows: any[] = provider === "gemini" ? body.models ?? [] :
    provider === "cloudflare" ? body.result ?? [] :
    provider === "cohere" ? body.models ?? body.data ?? [] : body.data ?? [];
  return rows.map((m: any) => {
    const rawId = String(provider === "cohere" ? (m.name ?? m.id ?? "") : (m.id ?? m.name ?? ""));
    const id = provider === "gemini" ? rawId.replace(/^models\//, "") : rawId;
    const pricing = m.pricing;
    const openRouterZero = provider === "openrouter" &&
      (pricing?.prompt === "0" || pricing?.prompt === 0) &&
      (pricing?.completion === "0" || pricing?.completion === 0);
    const free = openRouterZero || (provider === "openrouter" && id.endsWith(":free")) || allowlist.includes(id);
    return {
      id,
      name: String(m.name ?? m.displayName ?? id),
      provider,
      free,
      modalities: Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities :
        Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : ["text"]
    };
  }).filter((m: ModelInfo) => m.id && m.free && (provider !== "gemini" || m.modalities.includes("generateContent")));
}

export async function generate(env: Env, provider: Provider, model: string, messages: ChatMessage[]) {
  const key = providerKey(env, provider);
  if (!key) throw new Error(`${provider} API key is not configured`);

  if (provider === "openrouter" || provider === "groq") {
    const base = provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.groq.com/openai/v1";
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, temperature: 0.7 })
    });
    const data: any = await r.json();
    if (!r.ok) throw new Error(`${provider} HTTP ${r.status}: ${data.error?.message ?? "request failed"}`);
    return String(data.choices?.[0]?.message?.content ?? "");
  }

  if (provider === "gemini") {
    const contents = messages.filter(m => m.role !== "system").map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: Array.isArray(m.content) ? m.content.map(part => {
        if (part.type === "text") return { text: part.text };
        const match = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
        if (!match) throw new Error("Gemini image input must be a base64 data URL");
        return { inlineData: { mimeType: match[1], data: match[2] } };
      }) : [{ text: m.content }]
    }));
    const system = messages.find(m => m.role === "system")?.content;
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}) })
    });
    const data: any = await r.json();
    if (!r.ok) throw new Error(`gemini HTTP ${r.status}: ${data.error?.message ?? "request failed"}`);
    return String(data.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "");
  }

  if (provider === "cohere") {
    if (messages.some(m => Array.isArray(m.content))) throw new Error("Cohere image input is not enabled for this adapter yet");
    // Cohere v2 expects a messages array with lowercase roles.
    // The old message/chat_history/preamble payload belongs to API v1.
    const cohereMessages = messages.map(m => ({
      role: m.role,
      content: String(m.content)
    }));
    const r = await fetch("https://api.cohere.com/v2/chat", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: cohereMessages })
    });
    const data: any = await r.json();
    if (!r.ok) throw new Error(`cohere HTTP ${r.status}: ${data.message ?? data.error?.message ?? "request failed"}`);
    return String(data.message?.content?.map((p: any) => p.text ?? "").join("") ?? "");
  }

  if (provider === "cloudflare") {
    if (!env.CLOUDFLARE_ACCOUNT_ID) throw new Error("Cloudflare account ID is not configured");
    if (messages.some(m => Array.isArray(m.content))) throw new Error("Cloudflare image input is not enabled for this adapter yet");
    const prompt = messages.map(m => `${m.role}: ${String(m.content)}`).join("\n");
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: prompt }] })
    });
    const data: any = await r.json();
    if (!r.ok || data.success === false) throw new Error(`cloudflare request failed: ${JSON.stringify(data.errors ?? r.status)}`);
    return String(data.result?.response ?? data.result?.output_text ?? "");
  }
  throw new Error("Unsupported provider");
}


const GROQ_FREE_AUDIO_MODELS = new Set([
  "whisper-large-v3",
  "whisper-large-v3-turbo"
]);

export async function transcribeGroqAudio(env: Env, file: File, model: string) {
  if (!GROQ_FREE_AUDIO_MODELS.has(model)) throw new Error("Audio transcription model is not on the approved Groq free list.");
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not configured.");
  if (file.size < 1 || file.size > 25 * 1024 * 1024) throw new Error("Audio file must be between 1 byte and 25 MB.");
  const form = new FormData();
  form.set("file", file, file.name || "audio.webm");
  form.set("model", model);
  form.set("response_format", "json");
  const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: form
  });
  const data: any = await r.json();
  if (!r.ok) throw new Error(`Groq transcription HTTP ${r.status}: ${data.error?.message ?? "request failed"}`);
  return String(data.text ?? "");
}

const GROQ_FREE_TTS_MODEL = "canopylabs/orpheus-v1-english";
const GROQ_TTS_VOICES = new Set(["autumn", "diana", "hannah", "austin", "daniel", "troy"]);

export async function speakWithGroq(env: Env, input: string, voice = "hannah") {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not configured.");
  if (!GROQ_TTS_VOICES.has(voice)) throw new Error("Unsupported Orpheus English voice.");
  const text = input.trim();
  if (!text || text.length > 200) throw new Error("Orpheus accepts 1 to 200 characters per request.");
  const r = await fetch("https://api.groq.com/openai/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: GROQ_FREE_TTS_MODEL, input: text, voice, response_format: "wav" })
  });
  if (!r.ok) {
    const data: any = await r.json().catch(() => ({}));
    throw new Error(`Groq speech HTTP ${r.status}: ${data.error?.message ?? "request failed"}`);
  }
  return r.arrayBuffer();
}
