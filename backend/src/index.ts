import type { Env, Provider, ChatMessage } from "./types";
import { addMemory, deleteMemory, ensureUser, getMemories, loadHistory, saveMessage, updateMemory } from "./memory";
import { generate, listModels, transcribeGroqAudio, speakWithGroq } from "./providers";

const providers: Provider[] = ["openrouter", "cohere", "groq", "cloudflare", "gemini"];
const cors = {
  "content-type": "application/json",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS"
};
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: cors });
const readJson = async (request: Request) => request.json() as Promise<any>;
const validProvider = (value: unknown): value is Provider =>
  typeof value === "string" && providers.includes(value as Provider);

async function hashValue(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}
function ownerUserId(env: Env) { return env.OWNER_TELEGRAM_ID ? `tg:${env.OWNER_TELEGRAM_ID}` : ""; }
function isOwnerUser(env: Env, userId: string) { return !!env.OWNER_TELEGRAM_ID && userId === ownerUserId(env); }
async function authorized(request: Request, env: Env) {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!supplied || !env.OWNER_TELEGRAM_ID) return false;
  const tokenHash = await hashValue(supplied);
  const session = await env.DB.prepare("SELECT token_hash FROM app_sessions WHERE token_hash=? AND owner_telegram_id=? AND expires_at>CURRENT_TIMESTAMP")
    .bind(tokenHash, env.OWNER_TELEGRAM_ID).first();
  return !!session;
}
function randomCode() {
  const bytes = new Uint8Array(6); crypto.getRandomValues(bytes);
  return Array.from(bytes, b => String(b % 10)).join("");
}
async function requestLoginCode(request: Request, env: Env) {
  if (!env.OWNER_TELEGRAM_ID || !env.TELEGRAM_BOT_TOKEN) return response({error:"Owner login is not configured"},503);
  const body = await readJson(request);
  if (String(body.telegramUserId ?? "") !== env.OWNER_TELEGRAM_ID) return response({error:"Access denied"},403);
  const prior = await env.DB.prepare("SELECT requested_at FROM login_codes WHERE owner_telegram_id=?")
    .bind(env.OWNER_TELEGRAM_ID).first<{requested_at:string}>();
  if (prior && Date.now() - Date.parse(prior.requested_at.replace(" ","T")+"Z") < 60000)
    return response({error:"Wait 60 seconds before requesting another code"},429);
  const code = randomCode();
  await env.DB.prepare(`INSERT INTO login_codes(owner_telegram_id,code_hash,expires_at,attempts,requested_at)
    VALUES(?,?,datetime('now','+5 minutes'),0,CURRENT_TIMESTAMP)
    ON CONFLICT(owner_telegram_id) DO UPDATE SET code_hash=excluded.code_hash,
    expires_at=excluded.expires_at,attempts=0,requested_at=CURRENT_TIMESTAMP`)
    .bind(env.OWNER_TELEGRAM_ID,await hashValue(code)).run();
  await telegramApi(env,"sendMessage",{chat_id:env.OWNER_TELEGRAM_ID,text:`Your just.an.agent login code is: ${code}\nExpires in 5 minutes. It works once.`});
  return response({ok:true,message:"Login code sent to your Telegram"});
}
async function verifyLoginCode(request: Request, env: Env) {
  if (!env.OWNER_TELEGRAM_ID) return response({error:"Owner login is not configured"},503);
  const body = await readJson(request);
  if (String(body.telegramUserId ?? "") !== env.OWNER_TELEGRAM_ID) return response({error:"Access denied"},403);
  const code = String(body.code ?? "").trim();
  if (!/^\d{6}$/.test(code)) return response({error:"Enter the 6-digit code"},400);
  const row = await env.DB.prepare("SELECT code_hash,expires_at,attempts FROM login_codes WHERE owner_telegram_id=?")
    .bind(env.OWNER_TELEGRAM_ID).first<{code_hash:string;expires_at:string;attempts:number}>();
  if (!row || row.attempts >= 5 || Date.parse(row.expires_at.replace(" ","T")+"Z") <= Date.now()) {
    await env.DB.prepare("DELETE FROM login_codes WHERE owner_telegram_id=?").bind(env.OWNER_TELEGRAM_ID).run();
    return response({error:"Code expired or locked. Request a new code."},401);
  }
  if (await hashValue(code) !== row.code_hash) {
    await env.DB.prepare("UPDATE login_codes SET attempts=attempts+1 WHERE owner_telegram_id=?").bind(env.OWNER_TELEGRAM_ID).run();
    return response({error:"Incorrect code"},401);
  }
  await env.DB.prepare("DELETE FROM login_codes WHERE owner_telegram_id=?").bind(env.OWNER_TELEGRAM_ID).run();
  const token = crypto.randomUUID()+crypto.randomUUID();
  await env.DB.prepare("INSERT INTO app_sessions(token_hash,owner_telegram_id,expires_at) VALUES(?,?,datetime('now','+30 days'))")
    .bind(await hashValue(token),env.OWNER_TELEGRAM_ID).run();
  return response({ok:true,token,userId:ownerUserId(env),expiresInDays:30});
}

async function saveSettings(env: Env, userId: string, provider: Provider, model: string) {
  await env.DB.prepare(`INSERT INTO user_settings (user_id,provider,model)
    VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET
    provider=excluded.provider, model=excluded.model, updated_at=CURRENT_TIMESTAMP`)
    .bind(userId, provider, model).run();
}

async function getOrCreateConversation(env: Env, userId: string, client: string) {
  const current = await env.DB.prepare(
    "SELECT conversation_id FROM active_conversations WHERE user_id=? AND client=?"
  ).bind(userId,client).first<{conversation_id:string}>();
  if (current) return current.conversation_id;
  const id=crypto.randomUUID();
  await env.DB.prepare("INSERT INTO conversations (id,user_id,client) VALUES (?,?,?)").bind(id,userId,client).run();
  await env.DB.prepare("INSERT INTO active_conversations (user_id,client,conversation_id) VALUES (?,?,?)")
    .bind(userId,client,id).run();
  return id;
}

async function runChat(env: Env, userId: string, conversationId: string, text: string, provider: Provider, model: string, imageDataUrl?: string) {
  const eligible = await listModels(env,provider);
  const selected = eligible.find(item => item.id === model);
  if (!selected) {
    throw new Error("Selected model is not verified as free or is no longer available. Run /models or reload the model list.");
  }
  if (imageDataUrl && provider !== "gemini" && !(provider === "openrouter" && selected.modalities.includes("image"))) {
    throw new Error("This selected model is not verified for image input. Choose a vision model from OpenRouter or Gemini.");
  }
  const memories = await getMemories(env,userId) as any[];
  const history = await loadHistory(env,conversationId);
  const conversation = await env.DB.prepare("SELECT summary FROM conversations WHERE id=? AND user_id=?")
    .bind(conversationId,userId).first<{summary:string|null}>();
  const system = "You are a helpful multimodal chat assistant. Use saved memory only when relevant. " +
    (conversation?.summary ? "Earlier context from this conversation:\n" + conversation.summary + "\n" : "") +
    "Saved user memory:\n" + memories.slice(0,20).map(m => `- ${m.content}`).join("\n");
  const userContent = imageDataUrl
    ? [{type:"text" as const,text}, {type:"image_url" as const,image_url:{url:imageDataUrl}}]
    : text;
  const messages: ChatMessage[] = [{role:"system",content:system},...history,{role:"user",content:userContent}];
  await saveMessage(env,conversationId,"user",text + (imageDataUrl ? " [Image attached]" : ""));
  const answer = await generate(env,provider,model,messages);
  await saveMessage(env,conversationId,"assistant",answer,provider,model);
  await env.DB.prepare("UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(conversationId).run();
  await archiveOlderConversations(env,userId,provider,model);
  return answer;
}


async function archiveOlderConversations(env: Env, userId: string, provider: Provider, model: string) {
  // Process at most one eligible conversation per chat request to protect latency and free quotas.
  // Never remove transcript rows until a non-empty summary has been persisted successfully.
  const older = await env.DB.prepare(`
    SELECT c.id,c.summary
    FROM conversations c
    WHERE c.user_id=?
      AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=c.id)
      AND c.id IN (
        SELECT ranked.id FROM conversations ranked
        WHERE ranked.user_id=?
        ORDER BY COALESCE(
          (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id=ranked.id),
          ranked.updated_at
        ) DESC, ranked.id ASC
        LIMIT -1 OFFSET 10
      )
    ORDER BY COALESCE(
      (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id=c.id),
      c.updated_at
    ) DESC, c.id ASC
    LIMIT 1
  `).bind(userId,userId).first<{id:string;summary:string|null}>();
  if (!older) return;

  const rows = await env.DB.prepare(
    "SELECT role,content FROM messages WHERE conversation_id=? ORDER BY created_at ASC,id ASC LIMIT 1000"
  ).bind(older.id).all<{role:string;content:string}>();
  if (!rows.results.length) return;
  const transcript = rows.results.map(m => `${m.role}: ${m.content}`).join("\n").slice(-18000);
  const prompt = [
    "Update the durable context summary of this conversation.",
    "Preserve goals, preferences, constraints, decisions, project names, unresolved tasks, and important facts.",
    "Remove greetings, repetition, and temporary details. Do not invent facts.",
    "Use concise bullets. Keep it under 1800 characters.",
    older.summary ? "Previous summary to preserve and update:\n" + older.summary : "",
    "New conversation messages:\n" + transcript
  ].filter(Boolean).join("\n\n");
  try {
    const summary = await generate(env,provider,model,[
      {role:"system",content:"You summarize conversations accurately. Preserve supported facts from the previous summary and new messages. Never add unsupported information."},
      {role:"user",content:prompt}
    ]);
    if (!summary.trim()) return;
    const saved = await env.DB.prepare(
      "UPDATE conversations SET summary=?, archived_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?"
    ).bind(summary.trim().slice(0,6000),older.id,userId).run();
    if (saved.meta.changes < 1) return;
    await env.DB.prepare("DELETE FROM messages WHERE conversation_id=?").bind(older.id).run();
  } catch {
    // Provider or database failures leave the original transcript available for retry.
  }
}

async function handleChat(request: Request, env: Env) {
  if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
  const body = await readJson(request);
  const userId = String(body.userId ?? "").slice(0,128);
  if (!isOwnerUser(env,userId)) return response({error:"Access denied"},403);
  const text = String(body.message ?? "").trim();
  const imageDataUrl = typeof body.imageDataUrl === "string" ? body.imageDataUrl : undefined;
  const documentText = typeof body.documentText === "string" ? body.documentText : "";
  if (!userId || (!text && !imageDataUrl && !documentText) || text.length>12000 || documentText.length>1024*1024) return response({error:"userId and message or supported attachment are required; text documents are limited to 1 MB"},400);
  if (imageDataUrl && (imageDataUrl.length>11*1024*1024 || !/^data:image\/(jpeg|png|webp);base64,/.test(imageDataUrl))) {
    return response({error:"Image must be JPEG, PNG, or WebP and no larger than 8 MB"},400);
  }
  await ensureUser(env,userId);
  const provider = validProvider(body.provider) ? body.provider : null;
  const setting = await env.DB.prepare("SELECT provider,model FROM user_settings WHERE user_id=?").bind(userId).first<any>();
  const chosenProvider = provider ?? (validProvider(setting?.provider) ? setting.provider : "openrouter");
  const model = String(body.model ?? setting?.model ?? "");
  if (!model) return response({error:"Select a model first",code:"MODEL_REQUIRED"},400);
  const conversationId = String(body.conversationId ?? await getOrCreateConversation(env,userId,String(body.client ?? "android").slice(0,20)));
  const owned = await env.DB.prepare("SELECT id FROM conversations WHERE id=? AND user_id=?").bind(conversationId,userId).first();
  if (!owned) {
    await env.DB.prepare("INSERT INTO conversations (id,user_id,client) VALUES (?,?,?)")
      .bind(conversationId,userId,String(body.client ?? "android").slice(0,20)).run();
  }
  try {
    const prompt = documentText ? `Analyze this attached text document.\n\n${documentText}${text ? `\n\nUser request: ${text}` : ""}` : text || "Please describe this image.";
    const answer = await runChat(env,userId,conversationId,prompt,chosenProvider,model,imageDataUrl);
    return response({answer,conversationId,provider:chosenProvider,model});
  } catch(error) {
    return response({error:error instanceof Error?error.message:"Provider request failed",provider:chosenProvider,model},502);
  }
}


async function handleAudioTranscription(request: Request, env: Env) {
  if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
  const form=await request.formData();
  const userId=String(form.get("userId") ?? "");
  if (!isOwnerUser(env,userId)) return response({error:"Access denied"},403);
  const file=form.get("file");
  const model=String(form.get("model") ?? "whisper-large-v3-turbo");
  if (!(file instanceof File)) return response({error:"Audio file is required"},400);
  try { return response({ok:true,model,transcript:await transcribeGroqAudio(env,file,model)}); }
  catch(error) { return response({error:error instanceof Error?error.message:"Transcription failed"},502); }
}
async function handleAudioSpeech(request: Request, env: Env) {
  if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
  const body=await readJson(request);
  if (!isOwnerUser(env,String(body.userId ?? ""))) return response({error:"Access denied"},403);
  try {
    const audio=await speakWithGroq(env,String(body.text ?? ""),String(body.voice ?? "hannah"));
    return new Response(audio,{headers:{"content-type":"audio/wav","content-disposition":'attachment; filename="speech.wav"',"cache-control":"no-store"}});
  } catch(error) { return response({error:error instanceof Error?error.message:"Speech generation failed"},502); }
}
async function telegramApi(env: Env, method: string, payload: unknown) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)
  });
  const data:any = await r.json();
  if (!r.ok || !data.ok) throw new Error(data.description ?? `Telegram HTTP ${r.status}`);
  return data.result;
}

async function sendModelPage(env: Env, chatId: number|string, userId: string, provider: Provider, page: number) {
  const totalRow=await env.DB.prepare("SELECT COUNT(*) AS total FROM model_choices WHERE user_id=? AND provider=?")
    .bind(userId,provider).first<{total:number}>();
  const total=Number(totalRow?.total ?? 0), pageSize=8, pages=Math.max(1,Math.ceil(total/pageSize));
  const current=Math.min(Math.max(0,page),pages-1);
  const rows=await env.DB.prepare("SELECT token,model FROM model_choices WHERE user_id=? AND provider=? ORDER BY model LIMIT ? OFFSET ?")
    .bind(userId,provider,pageSize,current*pageSize).all<{token:string;model:string}>();
  const keyboard=rows.results.map(row=>[{text:row.model.slice(0,55),callback_data:`model:${row.token}`}]);
  const navigation=[];
  if(current>0) navigation.push({text:"Previous",callback_data:`page:${provider}:${current-1}`});
  if(current<pages-1) navigation.push({text:"Next",callback_data:`page:${provider}:${current+1}`});
  if(navigation.length) keyboard.push(navigation);
  await telegramApi(env,"sendMessage",{chat_id:chatId,text:`Free models for ${provider} (page ${current+1}/${pages}). Select one:`,reply_markup:{inline_keyboard:keyboard}});
}

async function downloadTelegramImage(env: Env, fileId: string) {
  const file:any=await telegramApi(env,"getFile",{file_id:fileId});
  if (!file.file_path) throw new Error("Telegram did not return an image file path.");
  if (Number(file.file_size ?? 0)>8*1024*1024) throw new Error("Image is larger than the 8 MB processing limit.");
  const download=await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
  if (!download.ok) throw new Error(`Telegram image download failed: HTTP ${download.status}`);
  const bytes=new Uint8Array(await download.arrayBuffer());
  if (bytes.byteLength>8*1024*1024) throw new Error("Image is larger than the 8 MB processing limit.");
  let binary="";
  for(let i=0;i<bytes.length;i+=0x8000) binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
  const base64=btoa(binary);
  return `data:image/jpeg;base64,${base64}`;
}


async function downloadTelegramAudio(env: Env, fileId: string, fileSize?: number) {
  const maxBytes=25*1024*1024;
  if (Number(fileSize ?? 0)>maxBytes) throw new Error("Audio files are limited to 25 MB.");
  const file:any=await telegramApi(env,"getFile",{file_id:fileId});
  if (!file.file_path) throw new Error("Telegram did not return an audio file path.");
  if (Number(file.file_size ?? 0)>maxBytes) throw new Error("Audio files are limited to 25 MB.");
  const r=await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
  if (!r.ok) throw new Error(`Telegram audio download failed: HTTP ${r.status}`);
  const bytes=await r.arrayBuffer();
  if (bytes.byteLength>maxBytes) throw new Error("Audio files are limited to 25 MB.");
  const name=file.file_path.split("/").pop() || "audio.ogg";
  const mime=name.endsWith(".ogg")?"audio/ogg":name.endsWith(".mp3")?"audio/mpeg":name.endsWith(".m4a")?"audio/mp4":"audio/webm";
  return new File([bytes],name,{type:mime});
}
async function sendTelegramSpeech(env: Env, chatId: number|string, text: string) {
  const audio=await speakWithGroq(env,text.slice(0,200),"hannah");
  const form=new FormData();
  form.set("chat_id",String(chatId));
  form.set("audio",new Blob([audio],{type:"audio/wav"}),"speech.wav");
  const r=await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendAudio`,{method:"POST",body:form});
  const data:any=await r.json();
  if(!r.ok || !data.ok) throw new Error(data.description ?? `Telegram sendAudio HTTP ${r.status}`);
}
async function downloadTelegramTextFile(env: Env, fileId: string, fileSize?: number) {
  const maxBytes=1024*1024;
  if (Number(fileSize ?? 0)>maxBytes) throw new Error("Text documents are limited to 1 MB.");
  const file:any=await telegramApi(env,"getFile",{file_id:fileId});
  if (!file.file_path) throw new Error("Telegram did not return a document path.");
  if (Number(file.file_size ?? 0)>maxBytes) throw new Error("Text documents are limited to 1 MB.");
  const download=await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
  if (!download.ok) throw new Error(`Telegram document download failed: HTTP ${download.status}`);
  const bytes=new Uint8Array(await download.arrayBuffer());
  if (bytes.byteLength>maxBytes) throw new Error("Text documents are limited to 1 MB.");
  return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
}

async function telegram(request: Request, env: Env) {
  if (!env.TELEGRAM_BOT_TOKEN) return response({error:"Telegram bot token missing"},503);
  const secret=request.headers.get("x-telegram-bot-api-secret-token");
  if (!env.TELEGRAM_WEBHOOK_SECRET || secret!==env.TELEGRAM_WEBHOOK_SECRET) return response({error:"Forbidden"},403);
  const update=await readJson(request);
  const callback=update.callback_query;
  if (callback) {
    const from=String(callback.from?.id ?? "");
    const chatId=callback.message?.chat?.id;
    const data=String(callback.data ?? "");
    const userId=`tg:${from}`;
    if (!env.OWNER_TELEGRAM_ID || from !== env.OWNER_TELEGRAM_ID) {
      await telegramApi(env,"answerCallbackQuery",{callback_query_id:callback.id,text:"Private assistant. Access denied.",show_alert:true});
      return response({ok:true});
    }
    await ensureUser(env,userId,from);
    await telegramApi(env,"answerCallbackQuery",{callback_query_id:callback.id});
    if (!chatId) return response({ok:true});
    if (data.startsWith("chat:")) {
      const conversationId=data.slice(5);
      const owned=await env.DB.prepare("SELECT id FROM conversations WHERE id=? AND user_id=?")
        .bind(conversationId,userId).first();
      if (owned) {
        await env.DB.prepare(`INSERT INTO active_conversations (user_id,client,conversation_id)
          VALUES (?,?,?) ON CONFLICT(user_id,client) DO UPDATE SET
          conversation_id=excluded.conversation_id,updated_at=CURRENT_TIMESTAMP`)
          .bind(userId,"telegram",conversationId).run();
        await telegramApi(env,"sendMessage",{chat_id:chatId,text:"Conversation restored. Send your next message to continue with its saved context."});
      } else {
        await telegramApi(env,"sendMessage",{chat_id:chatId,text:"That conversation is no longer available."});
      }
    } else if (data.startsWith("page:")) {
      const parts=data.split(":");
      const provider=parts[1];
      const page=Number(parts[2]);
      if(validProvider(provider) && Number.isInteger(page) && page>=0) await sendModelPage(env,chatId,userId,provider,page);
    } else if (data.startsWith("provider:")) {
      const provider=data.slice(9);
      if (!validProvider(provider)) return response({ok:true});
      try {
        const models=await listModels(env,provider);
        if (!models.length) {
          await telegramApi(env,"sendMessage",{chat_id:chatId,text:`No verified free models found for ${provider}. Check its API key and free-model allowlist.`});
        } else {
          await env.DB.prepare("DELETE FROM model_choices WHERE user_id=? AND provider=?").bind(userId,provider).run();
          for (const m of models) {
            const token=crypto.randomUUID().replace(/-/g,"").slice(0,10);
            await env.DB.prepare("INSERT INTO model_choices (token,user_id,provider,model) VALUES (?,?,?,?)")
              .bind(token,userId,provider,m.id).run();
          }
          await sendModelPage(env,chatId,userId,provider,0);
        }
      } catch(e) {
        await telegramApi(env,"sendMessage",{chat_id:chatId,text:`Model lookup failed: ${e instanceof Error?e.message:"unknown error"}`});
      }
    } else if (data.startsWith("model:")) {
      const token=data.slice(6);
      const choice=await env.DB.prepare("SELECT provider,model FROM model_choices WHERE token=? AND user_id=?")
        .bind(token,userId).first<any>();
      if (choice && validProvider(choice.provider)) {
        await saveSettings(env,userId,choice.provider,choice.model);
        await telegramApi(env,"sendMessage",{chat_id:chatId,text:`Selected model:\nProvider: ${choice.provider}\nModel: ${choice.model}\n\nSend a message to chat.`});
      } else {
        await telegramApi(env,"sendMessage",{chat_id:chatId,text:"That model selection expired. Run /models again."});
      }
    }
    return response({ok:true});
  }

  const msg=update.message;
  if (!msg?.chat?.id || !msg?.from?.id) return response({ok:true});
  const chatId=msg.chat.id, userId=`tg:${msg.from.id}`;
  if (!env.OWNER_TELEGRAM_ID || String(msg.from.id) !== env.OWNER_TELEGRAM_ID) return response({ok:true});
  await ensureUser(env,userId,String(msg.from.id));
  const text=String(msg.text ?? msg.caption ?? "").trim();
  const send=async (value:string,keyboard?:unknown)=>telegramApi(env,"sendMessage",{
    chat_id:chatId,text:value,...(keyboard?{reply_markup:keyboard}:{})
  });
  if (text.startsWith("/speak ")) {
    const spoken=text.slice(7).trim();
    if (!spoken) await send("Usage: /speak text to read aloud (maximum 200 characters).");
    else { try { await sendTelegramSpeech(env,chatId,spoken); } catch(e) { await send(e instanceof Error?e.message:"Speech generation failed."); } }
    return response({ok:true});
  }
  if (msg.audio || msg.voice) {
    try {
      const media=msg.audio ?? msg.voice;
      const file=await downloadTelegramAudio(env,String(media.file_id),media.file_size);
      const transcript=await transcribeGroqAudio(env,file,"whisper-large-v3-turbo");
      await send(transcript ? `Transcription (Whisper Large V3 Turbo):\\n\\n${transcript}\\n\\nUse /speak <text> for English speech (max 200 characters).` : "No speech detected.");
    } catch(e) { await send(e instanceof Error?e.message:"Audio transcription failed."); }
    return response({ok:true});
  }
  if (msg.video) { await send("Video transcription is not enabled yet. Send an audio or voice message."); return response({ok:true}); }
  let documentText="";
  if (msg.document) {
    const name=String(msg.document.file_name ?? "").toLowerCase();
    const mime=String(msg.document.mime_type ?? "").toLowerCase();
    const supported=/\\.(txt|md|csv|json|xml|html|log)$/i.test(name) ||
      ["text/plain","text/markdown","text/csv","application/json","application/xml","text/xml","text/html"].includes(mime);
    if (!supported) {
      await send("Unsupported document type. Send TXT, Markdown, CSV, JSON, XML, HTML, or LOG text files up to 1 MB.");
      return response({ok:true});
    }
    try { documentText=await downloadTelegramTextFile(env,String(msg.document.file_id),msg.document.file_size); }
    catch(e) { await send(e instanceof Error?e.message:"Document download failed."); return response({ok:true}); }
  }
  if (!text && !msg.photo && !documentText) return response({ok:true});
  if (text==="/start" || text==="/help") {
    await send("Welcome to just.an.agent.\n\n/models, choose a free model\n/model, show selected model\n/id, show shared account ID\n/memory, list saved memories\n/save <text>, save permanent memory\n/forget <id>, delete memory\n/edit <id> | <text>, edit memory\n/history, browse and resume saved conversations\n/new, start a new conversation\\n/speak <text>, generate English speech (200 characters max)");
    return response({ok:true});
  }
  if (text==="/models") {
    await send("Choose a provider:",{inline_keyboard:providers.map(p=>[{text:p,callback_data:`provider:${p}`}])});
    return response({ok:true});
  }
  if (text==="/model") {
    const s=await env.DB.prepare("SELECT provider,model FROM user_settings WHERE user_id=?").bind(userId).first<any>();
    await send(s?.model?`Current model: ${s.provider} / ${s.model}`:"No model selected. Use /models.");
    return response({ok:true});
  }
  if (text==="/id") {
    await send(`Your shared account ID is: tg:${msg.from.id}\nUse this exact ID in the Android app to share your saved memories and conversations.`);
    return response({ok:true});
  }
  if (text==="/memory") {
    const rows=await getMemories(env,userId) as any[];
    await send(rows.length?rows.map(m=>`${m.id}: ${m.content}`).join("\n\n"):"No saved memories.");
    return response({ok:true});
  }
  if (text.startsWith("/save ")) {
    const value=text.slice(6).trim();
    if (!value) await send("Usage: /save your memory");
    else await send(`Saved permanently. ID: ${await addMemory(env,userId,value)}`);
    return response({ok:true});
  }
  if (text.startsWith("/forget ")) {
    await send(await deleteMemory(env,userId,text.slice(8).trim())?"Memory deleted.":"Memory not found.");
    return response({ok:true});
  }
  if (text.startsWith("/edit ")) {
    const input=text.slice(6);
    const split=input.indexOf("|");
    if (split<1) await send("Usage: /edit <memory-id> | <new text>");
    else {
      const id=input.slice(0,split).trim(), content=input.slice(split+1).trim();
      await send(id && content && await updateMemory(env,userId,id,content) ? "Memory updated." : "Memory not found or new text is empty.");
    }
    return response({ok:true});
  }
  if (text==="/history") {
    const rows=await env.DB.prepare(`
      SELECT c.id,
        COALESCE(c.title,
          (SELECT substr(m.content,1,48) FROM messages m WHERE m.conversation_id=c.id AND m.role='user' ORDER BY m.created_at ASC LIMIT 1),
          CASE WHEN c.summary IS NOT NULL THEN substr(c.summary,1,48) ELSE 'Conversation' END
        ) AS title,
        c.updated_at,c.summary
      FROM conversations c
      WHERE c.user_id=?
      ORDER BY c.updated_at DESC,c.id ASC
      LIMIT 10
    `).bind(userId).all<{id:string;title:string;updated_at:string;summary:string|null}>();
    if (!rows.results.length) await send("No saved conversations yet.");
    else await send("Your recent conversations. Select one to resume:",{
      inline_keyboard:rows.results.map(row=>[{text:String(row.title ?? "Conversation").slice(0,55),callback_data:`chat:${row.id}` }])
    });
    return response({ok:true});
  }
  if (text==="/new") {
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO conversations (id,user_id,client) VALUES (?,?,?)").bind(id,userId,"telegram").run();
    await env.DB.prepare(`INSERT INTO active_conversations (user_id,client,conversation_id)
      VALUES (?,?,?) ON CONFLICT(user_id,client) DO UPDATE SET
      conversation_id=excluded.conversation_id, updated_at=CURRENT_TIMESTAMP`).bind(userId,"telegram",id).run();
    await send("Started a new conversation. Your saved memories remain available.");
    return response({ok:true});
  }

  const setting=await env.DB.prepare("SELECT provider,model FROM user_settings WHERE user_id=?").bind(userId).first<any>();
  if (!setting?.model || !validProvider(setting.provider)) {
    await send("Choose a free AI model first with /models.");
    return response({ok:true});
  }
  await telegramApi(env,"sendChatAction",{chat_id:chatId,action:"typing"});
  try {
    const conversationId=await getOrCreateConversation(env,userId,"telegram");
    let imageDataUrl: string | undefined;
    if (Array.isArray(msg.photo) && msg.photo.length) {
      const largest=msg.photo[msg.photo.length-1];
      imageDataUrl=await downloadTelegramImage(env,String(largest.file_id));
    }
    const prompt=documentText
      ? `Please analyze this attached text document.\n\nFilename: ${String(msg.document?.file_name ?? "document")}\n\n${documentText}${text ? `\n\nUser request: ${text}` : ""}`
      : text || "Please describe this image.";
    const answer=await runChat(env,userId,conversationId,prompt,setting.provider,setting.model,imageDataUrl);
    await send(answer || "The model returned an empty response.");
  } catch(error) {
    await send(`AI request failed. Provider: ${setting.provider}. Model: ${setting.model}. Error: ${error instanceof Error?error.message:"unknown"}`);
  }
  return response({ok:true});
}

const landingPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#0b1020">
  <meta name="description" content="just.an.agent private AI assistant API status and service information.">
  <title>just.an.agent</title>
  <style>
    :root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0b1020;color:#edf2ff}
    *{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 15% 0%,#182b50 0,transparent 48%),#0b1020;display:grid;place-items:center;padding:28px}
    main{width:min(100%,720px)}.brand{display:flex;align-items:center;gap:12px;margin-bottom:36px}.mark{width:42px;height:42px;border-radius:13px;background:linear-gradient(135deg,#80aaff,#8a75ff);display:grid;place-items:center;color:#0b1020;font-weight:900;font-size:21px}
    .brand-name{font-size:16px;font-weight:750;letter-spacing:.02em}.eyebrow{color:#9eb5e6;text-transform:uppercase;letter-spacing:.16em;font-size:11px;font-weight:700}
    h1{font-size:clamp(38px,8vw,64px);line-height:1.02;letter-spacing:-.055em;margin:12px 0 18px}.lead{font-size:17px;line-height:1.7;color:#aab8d3;max-width:570px;margin:0}
    .card{margin-top:34px;border:1px solid #263653;background:#111a2d;border-radius:20px;padding:22px;box-shadow:0 24px 70px #0005}.status{display:flex;align-items:center;gap:10px;font-weight:700}.dot{width:10px;height:10px;border-radius:50%;background:#f4bd54;box-shadow:0 0 14px #f4bd5470}.dot.ok{background:#4ade91;box-shadow:0 0 14px #4ade9170}.dot.fail{background:#fb7185;box-shadow:0 0 14px #fb718570}
    .muted{color:#93a4c2;font-size:13px;line-height:1.6;margin:9px 0 0}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px}.btn{display:inline-flex;align-items:center;justify-content:center;text-decoration:none;border-radius:11px;padding:12px 16px;font-size:14px;font-weight:700;background:#8ba9ff;color:#0b1020}.btn.secondary{background:#1c2942;color:#dce7ff;border:1px solid #344565}
    .section{margin-top:30px}.section h2{font-size:14px;margin:0 0 12px;color:#dce7ff}.endpoint{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-top:1px solid #25334d;font-size:13px}.endpoint code{color:#9eb8ff;overflow-wrap:anywhere}.endpoint span{color:#91a1bd;text-align:right}
    footer{margin-top:28px;color:#71819e;font-size:12px}
  </style>
</head>
<body>
<main>
  <div class="brand"><div class="mark">j.</div><div class="brand-name">just.an.agent</div></div>
  <div class="eyebrow">Private AI assistant · API service</div>
  <h1>Your assistant.<br>One connected space.</h1>
  <p class="lead">The just.an.agent backend connects your Android app and Telegram assistant with shared conversations and saved memory.</p>
  <section class="card" aria-live="polite">
    <div class="status"><span class="dot" id="status-dot"></span><span id="status-title">Checking service…</span></div>
    <p class="muted" id="status-detail">Contacting the backend health endpoint.</p>
    <div class="actions">
      <a class="btn" href="/health">View API health</a>
      <a class="btn secondary" href="https://github.com/justaskaspire/just.an.agent">Source code</a>
    </div>
  </section>
  <section class="section">
    <h2>Service endpoints</h2>
    <div class="endpoint"><code>GET /health</code><span>Service status</span></div>
    <div class="endpoint"><code>GET /api/providers</code><span>Available AI providers</span></div>
    <div class="endpoint"><code>POST /api/auth/request-code</code><span>Request sign-in code</span></div>
    <div class="endpoint"><code>POST /api/auth/verify-code</code><span>Verify sign-in code</span></div>
  </section>
  <footer>just.an.agent · Private owner-only service</footer>
</main>
<script>
fetch("/health",{cache:"no-store"}).then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.json()}).then(data=>{
  if(!data.ok)throw new Error("Unexpected health response");
  document.getElementById("status-dot").classList.add("ok");
  document.getElementById("status-title").textContent="All systems operational";
  document.getElementById("status-detail").textContent="Backend is online. Service: "+data.service;
}).catch(error=>{
  document.getElementById("status-dot").classList.add("fail");
  document.getElementById("status-title").textContent="Service check failed";
  document.getElementById("status-detail").textContent="The page loaded, but the health check failed: "+error.message;
});
</script>
</body>
</html>`;

export default {
  async fetch(request:Request,env:Env):Promise<Response> {
    if (request.method==="OPTIONS") return response({});
    const url=new URL(request.url);
    try {
      if (url.pathname==="/" && request.method==="GET") return new Response(landingPage,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
      if (url.pathname==="/health") return response({ok:true,service:"just.an.agent-api"});
      if (url.pathname==="/api/auth/request-code" && request.method==="POST") return requestLoginCode(request,env);
      if (url.pathname==="/api/auth/verify-code" && request.method==="POST") return verifyLoginCode(request,env);
      if (url.pathname==="/api/auth/logout" && request.method==="POST") {
        if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
        const supplied=request.headers.get("authorization")?.replace(/^Bearer\s+/i,"") ?? "";
        await env.DB.prepare("DELETE FROM app_sessions WHERE token_hash=? AND owner_telegram_id=?")
          .bind(await hashValue(supplied),env.OWNER_TELEGRAM_ID).run();
        return response({ok:true});
      }
      if (url.pathname==="/api/providers") return response({providers});
      if (url.pathname==="/api/models" && request.method==="GET") {
        if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
        const provider=url.searchParams.get("provider") as Provider;
        if (!validProvider(provider)) return response({error:"Unknown provider"},400);
        return response({models:await listModels(env,provider)});
      }
      if (url.pathname==="/api/memory" && ["GET","POST","PATCH","DELETE"].includes(request.method)) {
        if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
        const body = request.method==="GET" ? {userId:url.searchParams.get("userId") ?? ""} : await readJson(request);
        const userId=String(body.userId ?? "").slice(0,128);
        if (!isOwnerUser(env,userId)) return response({error:"Access denied"},403);
        if (!userId) return response({error:"userId is required"},400);
        await ensureUser(env,userId);
        if (request.method==="GET") return response({memories:await getMemories(env,userId)});
        if (request.method==="POST") {
          const content=String(body.content ?? "").trim();
          if (!content) return response({error:"content is required"},400);
          return response({id:await addMemory(env,userId,content,String(body.category ?? "general"))},201);
        }
        const id=String(body.id ?? "");
        if (request.method==="PATCH") {
          const content=String(body.content ?? "").trim();
          if (!id || !content) return response({error:"id and content are required"},400);
          return response({updated:await updateMemory(env,userId,id,content)});
        }
        if (!id) return response({error:"id is required"},400);
        return response({deleted:await deleteMemory(env,userId,id)});
      }
      if (url.pathname==="/api/conversations" && ["GET","POST"].includes(request.method)) {
        if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
        if (request.method==="GET") {
          const userId=String(url.searchParams.get("userId") ?? "").slice(0,128);
        if (!isOwnerUser(env,userId)) return response({error:"Access denied"},403);
          if (!userId) return response({error:"userId is required"},400);
          const limit=Math.min(200,Math.max(1,Number(url.searchParams.get("limit") ?? 100) || 100));
          const offset=Math.max(0,Number(url.searchParams.get("offset") ?? 0) || 0);
          const rows=await env.DB.prepare(
            "SELECT c.id,c.client,c.title,c.summary,c.archived_at,c.created_at,c.updated_at,COUNT(m.id) AS message_count,MAX(m.created_at) AS last_message_at FROM conversations c LEFT JOIN messages m ON m.conversation_id=c.id WHERE c.user_id=? GROUP BY c.id ORDER BY COALESCE(MAX(m.created_at),c.updated_at) DESC,c.id ASC LIMIT ? OFFSET ?"
          ).bind(userId,limit+1,offset).all();
          const conversations=rows.results.slice(0,limit);
          return response({conversations,hasMore:rows.results.length>limit,limit,offset});
        }
        const body=await readJson(request);
        const userId=String(body.userId ?? "").slice(0,128);
        if (!isOwnerUser(env,userId)) return response({error:"Access denied"},403);
        if (!userId) return response({error:"userId is required"},400);
        await ensureUser(env,userId);
        const id=String(body.id ?? crypto.randomUUID()).slice(0,80);
        const client=String(body.client ?? "android").slice(0,20);
        await env.DB.prepare("INSERT OR IGNORE INTO conversations (id,user_id,client) VALUES (?,?,?)").bind(id,userId,client).run();
        const owned=await env.DB.prepare("SELECT id FROM conversations WHERE id=? AND user_id=?").bind(id,userId).first();
        if (!owned) return response({error:"Conversation ID belongs to another account"},409);
        return response({id},201);
      }
      if (url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/messages") && request.method==="GET") {
        if (!(await authorized(request,env))) return response({error:"Unauthorized"},401);
        const userId=String(url.searchParams.get("userId") ?? "").slice(0,128);
        if (!isOwnerUser(env,userId)) return response({error:"Access denied"},403);
        const conversationId=decodeURIComponent(url.pathname.slice("/api/conversations/".length,-"/messages".length));
        if (!userId || !conversationId) return response({error:"userId and conversation ID are required"},400);
        const owned=await env.DB.prepare("SELECT id,summary,archived_at FROM conversations WHERE id=? AND user_id=?").bind(conversationId,userId).first<any>();
        if (!owned) return response({error:"Conversation not found"},404);
        const rows=await env.DB.prepare("SELECT id,role,content,provider,model,created_at FROM messages WHERE conversation_id=? ORDER BY created_at ASC,id ASC LIMIT 1000").bind(conversationId).all();
        return response({summary:owned.summary ?? null,archivedAt:owned.archived_at ?? null,messages:rows.results});
      }
      if (url.pathname==="/api/audio/transcribe" && request.method==="POST") return handleAudioTranscription(request,env);\n      if (url.pathname==="/api/audio/speech" && request.method==="POST") return handleAudioSpeech(request,env);\n      if (url.pathname==="/api/chat" && request.method==="POST") return handleChat(request,env);
      if (url.pathname==="/telegram/webhook" && request.method==="POST") return telegram(request,env);
      return response({error:"Not found"},404);
    } catch(error) {
      return response({error:error instanceof Error?error.message:"Internal error"},500);
    }
  }
};
