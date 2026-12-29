package com.justaskaspire.agent

import android.content.Context
import android.os.Bundle
import android.util.Base64
import android.net.Uri
import android.media.MediaPlayer
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.Dns
import okhttp3.OkHttpClient
import java.net.Inet4Address
import java.net.InetAddress
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { AgentScreen(this) }
    }
}

private data class ChatLine(val role: String, val text: String)
private data class SavedChat(val id: String, val title: String, val lines: List<ChatLine>)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentScreen(context: Context) {
    val prefs = remember { context.getSharedPreferences("agent", Context.MODE_PRIVATE) }
    var apiUrl by remember { mutableStateOf(prefs.getString("url", "") ?: "") }
    var authToken by remember { mutableStateOf(prefs.getString("token", "") ?: "") }
    var userId by remember { mutableStateOf(prefs.getString("user", "") ?: "") }
    var telegramId by remember { mutableStateOf(prefs.getString("telegramId", "") ?: "") }
    var loginCode by remember { mutableStateOf("") }
    var provider by remember { mutableStateOf(prefs.getString("provider", "openrouter") ?: "openrouter") }
    var model by remember { mutableStateOf(prefs.getString("model", "") ?: "") }
    var conversationId by remember { mutableStateOf(prefs.getString("conversationId", null) ?: UUID.randomUUID().toString()) }
    var historyMenu by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var selectedImage by remember { mutableStateOf<Uri?>(null) }
    var selectedDocument by remember { mutableStateOf<Uri?>(null) }
    var selectedAudio by remember { mutableStateOf<Uri?>(null) }
    var transcriptionModel by remember { mutableStateOf("whisper-large-v3-turbo") }
    var speechText by remember { mutableStateOf("") }
    var status by remember { mutableStateOf("Connect to your backend.") }
    var memoryDraft by remember { mutableStateOf("") }
    var editingMemoryId by remember { mutableStateOf<String?>(null) }
    var editingMemoryDraft by remember { mutableStateOf("") }
    var memories by remember { mutableStateOf(listOf<Pair<String,String>>()) }
    var busy by remember { mutableStateOf(false) }
    var modelMenu by remember { mutableStateOf(false) }
    var providerMenu by remember { mutableStateOf(false) }
    var models by remember { mutableStateOf(listOf<Pair<String,String>>()) }
    fun parseLines(array: JSONArray): List<ChatLine> {
        val result = mutableListOf<ChatLine>()
        for (i in 0 until array.length()) {
            val row = array.optJSONObject(i) ?: continue
            val role = row.optString("role")
            val text = row.optString("text")
            if (role.isNotBlank() && text.isNotBlank()) result.add(ChatLine(role, text))
        }
        return result
    }
    val savedChats = remember {
        mutableStateListOf<SavedChat>().apply {
            val raw = runCatching { JSONArray(prefs.getString("savedConversations", "[]")) }.getOrNull()
            if (raw != null) for (i in 0 until raw.length()) {
                val row = raw.optJSONObject(i) ?: continue
                val id = row.optString("id")
                if (id.isNotBlank()) add(SavedChat(id, row.optString("title", "Chat"), parseLines(row.optJSONArray("lines") ?: JSONArray())))
            }
            if (isEmpty()) {
                val legacy = parseLines(runCatching { JSONArray(prefs.getString("chatTranscript", "[]")) }.getOrDefault(JSONArray()))
                if (legacy.isNotEmpty()) add(SavedChat(conversationId, legacy.firstOrNull { it.role == "you" }?.text?.take(36) ?: "Previous chat", legacy))
            }
        }
    }
    val chat = remember {
        mutableStateListOf<ChatLine>().apply {
            savedChats.firstOrNull { it.id == conversationId }?.lines?.let { addAll(it) }
        }
    }
    fun persistChats() {
        val all = JSONArray()
        savedChats.forEach { saved ->
            val lines = JSONArray()
            saved.lines.forEach { line -> lines.put(JSONObject().put("role", line.role).put("text", line.text)) }
            all.put(JSONObject().put("id", saved.id).put("title", saved.title).put("lines", lines))
        }
        prefs.edit().putString("savedConversations", all.toString())
            .putString("conversationId", conversationId).remove("chatTranscript").apply()
    }
    fun saveCurrentChat() {
        if (chat.isEmpty()) return
        val title = chat.firstOrNull { it.role == "you" }?.text?.take(36)?.ifBlank { "New chat" } ?: "New chat"
        val index = savedChats.indexOfFirst { it.id == conversationId }
        val entry = SavedChat(conversationId, title, chat.toList())
        if (index >= 0) savedChats[index] = entry else savedChats.add(0, entry)
        persistChats()
    }
    LaunchedEffect(chat.size, conversationId) { saveCurrentChat() }
    val scope = rememberCoroutineScope()
    // Prefer IPv4 on networks where IPv6 routes are advertised but unusable.
    // Keep IPv6 addresses in the list so OkHttp can fall back when IPv4 is unavailable.
    val client = remember {
        OkHttpClient.Builder()
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> =
                    Dns.SYSTEM.lookup(hostname).sortedBy { address ->
                        if (address is Inet4Address) 0 else 1
                    }
            })
            .build()
    }
    val providers = listOf("openrouter", "cohere", "groq", "cloudflare", "gemini")
    val imagePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        selectedImage = uri
    }
    val documentPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        selectedDocument = uri
    }
    val audioPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        selectedAudio = uri
    }

    fun saveSettings() {
        prefs.edit().putString("url", apiUrl.trim().trimEnd('/'))
            .putString("token", authToken).putString("user", userId).putString("telegramId", telegramId)
            .putString("provider", provider).putString("model", model).apply()
    }

    suspend fun request(
        path: String,
        body: JSONObject? = null,
        method: String = if (body != null) "POST" else "GET"
    ): JSONObject = withContext(Dispatchers.IO) {
        val base = apiUrl.trim().trimEnd('/')
        require(base.startsWith("https://")) { "Backend URL must use HTTPS." }
        val builder = Request.Builder().url(base + path)
        if (authToken.isNotBlank()) builder.header("Authorization", "Bearer $authToken")
        val requestBody = body?.toString()?.toRequestBody("application/json".toMediaType())
        builder.method(method, requestBody)
        val response = client.newCall(builder.build()).execute()
        val raw = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException("HTTP ${response.code}: ${runCatching { JSONObject(raw).optString("error") }.getOrDefault(raw)}")
        JSONObject(raw)
    }


    suspend fun transcribeAudio(uri: Uri, selectedModel: String): String = withContext(Dispatchers.IO) {
        require(apiUrl.startsWith("https://") && authToken.isNotBlank() && userId.isNotBlank()) { "Sign in before using audio tools." }
        val mime=context.contentResolver.getType(uri) ?: "audio/*"
        val bytes=context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
            ?: throw IllegalStateException("Unable to read selected audio.")
        require(bytes.isNotEmpty() && bytes.size <= 25*1024*1024) { "Audio must be smaller than 25 MB." }
        val body=MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("userId",userId)
            .addFormDataPart("model",selectedModel)
            .addFormDataPart("file","recording" + when(mime) { "audio/ogg" -> ".ogg"; "audio/mpeg" -> ".mp3"; "audio/mp4" -> ".m4a"; "audio/wav" -> ".wav"; "audio/webm" -> ".webm"; else -> ".audio" },bytes.toRequestBody(mime.toMediaType()))
            .build()
        val req=Request.Builder().url(apiUrl.trimEnd('/')+"/api/audio/transcribe")
            .header("Authorization","Bearer $authToken").post(body).build()
        val res=client.newCall(req).execute()
        val raw=res.body?.string().orEmpty()
        if(!res.isSuccessful) throw IllegalStateException("HTTP ${res.code}: ${runCatching { JSONObject(raw).optString("error") }.getOrDefault(raw)}")
        JSONObject(raw).optString("transcript")
    }

    suspend fun speakText(value: String) = withContext(Dispatchers.IO) {
        require(apiUrl.startsWith("https://") && authToken.isNotBlank() && userId.isNotBlank()) { "Sign in before using speech." }
        val payload=JSONObject().put("userId",userId).put("text",value).put("voice","hannah")
        val req=Request.Builder().url(apiUrl.trimEnd('/')+"/api/audio/speech")
            .header("Authorization","Bearer $authToken")
            .post(payload.toString().toRequestBody("application/json".toMediaType())).build()
        val res=client.newCall(req).execute()
        if(!res.isSuccessful) {
            val raw=res.body?.string().orEmpty()
            throw IllegalStateException("HTTP ${res.code}: ${runCatching { JSONObject(raw).optString("error") }.getOrDefault(raw)}")
        }
        val target=java.io.File(context.cacheDir,"just-an-agent-speech.wav")
        res.body?.byteStream()?.use { input -> target.outputStream().use { output -> input.copyTo(output) } }
            ?: throw IllegalStateException("Speech response was empty.")
        withContext(Dispatchers.Main) {
            MediaPlayer().apply {
                setDataSource(target.absolutePath)
                setOnPreparedListener { it.start() }
                setOnCompletionListener { it.release() }
                setOnErrorListener { player,_,_ -> player.release(); true }
                prepareAsync()
            }
        }
    }

    suspend fun syncHistory() {
        require(userId.isNotBlank()) { "Account ID is required." }
        val rows = JSONArray()
        var offset = 0
        while (true) {
            val listing = request("/api/conversations?userId=" + Uri.encode(userId) + "&limit=200&offset=$offset")
            val page = listing.optJSONArray("conversations") ?: JSONArray()
            for (i in 0 until page.length()) rows.put(page.optJSONObject(i))
            if (page.length() < 200) break
            offset += page.length()
        }
        var imported = 0
        var fullImported = 0
        var summariesImported = 0
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val id = row.optString("id")
            if (id.isBlank()) continue
            val summary = row.optString("summary")
            val existingIndex = savedChats.indexOfFirst { it.id == id }
            val existing = if (existingIndex >= 0) savedChats[existingIndex] else null
            val hasRemoteMessages = row.optInt("message_count") > 0 && fullImported < 10
            val lines = mutableListOf<ChatLine>()
            if (existing != null) lines.addAll(existing.lines)
            if (summary.isNotBlank()) {
                val contextIndex = lines.indexOfFirst { it.role == "context" }
                val contextLine = ChatLine("context", "Earlier conversation summary\n$summary")
                if (contextIndex >= 0) lines[contextIndex] = contextLine else lines.add(0, contextLine)
            }
            if (hasRemoteMessages) {
                val result = request("/api/conversations/" + Uri.encode(id) + "/messages?userId=" + Uri.encode(userId))
                val messages = result.optJSONArray("messages") ?: JSONArray()
                val remoteLines = mutableListOf<ChatLine>()
                for (j in 0 until messages.length()) {
                    val item = messages.optJSONObject(j) ?: continue
                    val role = when (item.optString("role")) {
                        "user" -> "you"
                        "assistant" -> "assistant"
                        else -> continue
                    }
                    val content = item.optString("content")
                    if (content.isNotBlank()) remoteLines.add(ChatLine(role, content))
                }
                // Keep the full offline transcript and append only remote messages not already present.
                remoteLines.forEach { remote ->
                    if (lines.none { it.role == remote.role && it.text == remote.text }) lines.add(remote)
                }
                fullImported++
            } else if (existing == null && summary.isBlank()) {
                // An empty server record still remains visible in history.
            }
            if (summary.isNotBlank()) summariesImported++
            val title = row.optString("title").takeIf { it.isNotBlank() }
                ?: lines.firstOrNull { it.role == "you" }?.text?.take(36)
                ?: "Conversation"
            val entry = SavedChat(id, title, lines)
            if (existingIndex >= 0) savedChats[existingIndex] = entry else savedChats.add(entry)
            if (id == conversationId) {
                chat.clear()
                chat.addAll(entry.lines)
            }
            imported++
        }
        persistChats()
        status = "Synced $imported chats: $fullImported full, $summariesImported summaries. Offline copies are saved."
    }

    LaunchedEffect(apiUrl, authToken, userId) {
        if (apiUrl.isNotBlank() && authToken.isNotBlank() && userId.isNotBlank()) {
            delay(1500)
            runCatching { syncHistory() }
            while (true) {
                delay(120000)
                if (!busy) runCatching { syncHistory() }
            }
        }
    }


    MaterialTheme {
        if (editingMemoryId != null) {
            AlertDialog(
                onDismissRequest = { editingMemoryId = null },
                title = { Text("Edit permanent memory") },
                text = {
                    OutlinedTextField(
                        editingMemoryDraft,
                        { editingMemoryDraft = it },
                        modifier = Modifier.fillMaxWidth(),
                        minLines = 3
                    )
                },
                confirmButton = {
                    TextButton(onClick = {
                        val id = editingMemoryId ?: return@TextButton
                        val value = editingMemoryDraft.trim()
                        if (value.isNotEmpty()) scope.launch {
                            busy = true
                            try {
                                request("/api/memory", JSONObject().put("userId", userId).put("id", id).put("content", value), "PATCH")
                                memories = memories.map { if (it.first == id) id to value else it }
                                editingMemoryId = null
                                status = "Memory updated permanently."
                            } catch (e: Exception) { status = e.message ?: "Memory update failed." }
                            busy = false
                        }
                    }, enabled = !busy && editingMemoryDraft.isNotBlank()) { Text("Save") }
                },
                dismissButton = {
                    TextButton(onClick = { editingMemoryId = null }) { Text("Cancel") }
                }
            )
        }
        Scaffold(topBar = { TopAppBar(title = { Text("just.an.agent") }) }) { padding ->
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(padding).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                item { OutlinedTextField(apiUrl, { apiUrl = it }, label = { Text("Backend HTTPS URL") }, modifier = Modifier.fillMaxWidth(), singleLine = true) }
                item { Text("Private account login", style = MaterialTheme.typography.titleMedium) }
                item { OutlinedTextField(telegramId, { telegramId = it }, label = { Text("Your Telegram numeric ID") }, modifier = Modifier.fillMaxWidth(), singleLine = true) }
                item {
                    Button(onClick = {
                        saveSettings()
                        scope.launch {
                            busy = true
                            try {
                                val payload = JSONObject().put("telegramUserId", telegramId.trim())
                                request("/api/auth/request-code", payload)
                                status = "Login code sent to your Telegram. It expires in 5 minutes."
                            } catch (e: Exception) { status = e.message ?: "Could not request login code." }
                            busy = false
                        }
                    }, enabled = !busy && apiUrl.startsWith("https://") && telegramId.isNotBlank()) { Text("Send login code") }
                }
                item { OutlinedTextField(loginCode, { loginCode = it }, label = { Text("6-digit Telegram code") }, modifier = Modifier.fillMaxWidth(), singleLine = true) }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = {
                            scope.launch {
                                busy = true
                                try {
                                    val result = request("/api/auth/verify-code", JSONObject()
                                        .put("telegramUserId", telegramId.trim()).put("code", loginCode.trim()))
                                    authToken = result.optString("token")
                                    userId = result.optString("userId")
                                    loginCode = ""
                                    saveSettings()
                                    status = "Signed in. Session expires in 30 days."
                                    runCatching { syncHistory() }
                                } catch (e: Exception) { status = e.message ?: "Login failed." }
                                busy = false
                            }
                        }, enabled = !busy && telegramId.isNotBlank() && loginCode.length == 6) { Text("Verify and sign in") }
                        OutlinedButton(onClick = {
                            scope.launch {
                                busy = true
                                runCatching { request("/api/auth/logout", JSONObject()) }
                                authToken = ""; userId = ""
                                prefs.edit().remove("token").remove("user").apply()
                                status = "Signed out. Server session revoked."
                                busy = false
                            }
                        }, enabled = !busy && authToken.isNotBlank()) { Text("Sign out") }
                    }
                }
                item {
                    Text(if (authToken.isNotBlank()) "Signed in as $userId" else "Not signed in", style = MaterialTheme.typography.bodySmall)
                }
                item {
                    Button(onClick = {
                        saveSettings()
                        scope.launch {
                            busy = true
                            status = "Checking backend..."
                            try {
                                val result = request("/health")
                                status = if (result.optBoolean("ok")) "Backend connected." else "Backend did not return healthy status."
                            } catch (e: Exception) { status = e.message ?: "Connection failed." }
                            busy = false
                        }
                    }, enabled = !busy && apiUrl.isNotBlank()) { Text("Check backend") }
                }
                item { Text("AI provider", style = MaterialTheme.typography.titleMedium) }
                item {
                    ExposedDropdownMenuBox(expanded = providerMenu, onExpandedChange = { providerMenu = it }) {
                        OutlinedTextField(provider, {}, readOnly = true, label = { Text("Provider") },
                            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(providerMenu) },
                            modifier = Modifier.menuAnchor().fillMaxWidth())
                        ExposedDropdownMenu(expanded = providerMenu, onDismissRequest = { providerMenu = false }) {
                            providers.forEach { p -> DropdownMenuItem(text = { Text(p) }, onClick = {
                                provider = p; model = ""; models = emptyList(); providerMenu = false; saveSettings()
                            }) }
                        }
                    }
                }
                item {
                    Button(onClick = {
                        scope.launch {
                            busy = true
                            try {
                                val result = request("/api/models?provider=$provider")
                                val array = result.optJSONArray("models") ?: JSONArray()
                                models = (0 until array.length()).mapNotNull { i ->
                                    val item = array.optJSONObject(i) ?: return@mapNotNull null
                                    val id = item.optString("id")
                                    if (id.isBlank()) null else item.optString("name", id) to id
                                }
                                status = if (models.isEmpty()) "No verified free models found. Check API key and free-model allowlist." else "Loaded ${models.size} free models."
                            } catch (e: Exception) { status = e.message ?: "Model lookup failed." }
                            busy = false
                        }
                    }, enabled = !busy && apiUrl.isNotBlank() && authToken.isNotBlank()) { Text("Load free models") }
                }
                item {
                    ExposedDropdownMenuBox(expanded = modelMenu, onExpandedChange = { modelMenu = it }) {
                        OutlinedTextField(model, {}, readOnly = true, label = { Text("Selected model") },
                            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(modelMenu) },
                            modifier = Modifier.menuAnchor().fillMaxWidth())
                        ExposedDropdownMenu(expanded = modelMenu, onDismissRequest = { modelMenu = false }) {
                            models.forEach { (name, id) -> DropdownMenuItem(text = { Text(name) }, onClick = {
                                model = id; modelMenu = false; saveSettings()
                            }) }
                        }
                    }
                }
                item { Text(status, style = MaterialTheme.typography.bodySmall) }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = {
                            saveCurrentChat()
                            chat.clear()
                            conversationId = UUID.randomUUID().toString()
                            status = "New conversation started. Previous chats are saved."
                        }, enabled = !busy) { Text("New chat") }
                        Box {
                            OutlinedButton(onClick = { historyMenu = true }, enabled = !busy) { Text("History (${savedChats.size})") }
                            DropdownMenu(expanded = historyMenu, onDismissRequest = { historyMenu = false }) {
                                savedChats.toList().forEach { saved ->
                                    DropdownMenuItem(
                                        text = { Text(saved.title.ifBlank { "Chat" }, maxLines = 1) },
                                        onClick = {
                                            saveCurrentChat()
                                            chat.clear()
                                            conversationId = saved.id
                                            chat.addAll(saved.lines)
                                            historyMenu = false
                                            status = "Opened saved conversation."
                                        }
                                    )
                                }
                            }
                        }
                    }
                    Text("Conversations are saved on this device and remain readable offline.", style = MaterialTheme.typography.labelSmall)
                    OutlinedButton(onClick = {
                        scope.launch {
                            busy = true
                            status = "Syncing conversations..."
                            try { syncHistory() }
                            catch (e: Exception) { status = e.message ?: "History sync failed." }
                            busy = false
                        }
                    }, enabled = !busy && apiUrl.isNotBlank() && authToken.isNotBlank() && userId.isNotBlank()) {
                        Text("Sync history")
                    }
                    Text("Use the same account ID as Telegram, for example tg:123456789, to see its conversations.", style = MaterialTheme.typography.labelSmall)
                }

                item { Text("Groq audio tools · free-plan limits", style = MaterialTheme.typography.titleMedium) }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { audioPicker.launch("audio/*") }, enabled = !busy) {
                            Text(if (selectedAudio == null) "Choose audio" else "Change audio")
                        }
                        OutlinedButton(onClick = {
                            transcriptionModel = if (transcriptionModel == "whisper-large-v3-turbo") "whisper-large-v3" else "whisper-large-v3-turbo"
                        }, enabled = !busy) { Text(if (transcriptionModel.endsWith("turbo")) "Turbo" else "Higher accuracy") }
                    }
                    Text("Selected: ${selectedAudio?.lastPathSegment ?: "No audio"} · ${transcriptionModel}", style = MaterialTheme.typography.labelSmall)
                    Button(onClick = {
                        val uri=selectedAudio ?: return@Button
                        scope.launch {
                            busy=true
                            try {
                                val transcript=transcribeAudio(uri,transcriptionModel)
                                chat.add(ChatLine("you","[Audio transcription]"))
                                chat.add(ChatLine("assistant",transcript.ifBlank { "No speech detected." }))
                                speechText=transcript.take(200)
                                status="Transcribed with ${transcriptionModel}."
                                saveCurrentChat()
                            } catch(e:Exception) { status=e.message ?: "Audio transcription failed." }
                            busy=false
                        }
                    }, enabled = !busy && selectedAudio != null && authToken.isNotBlank()) { Text("Transcribe audio") }
                }
                item {
                    OutlinedTextField(speechText,{speechText=it},label={Text("Text to speak, 200 characters max")},modifier=Modifier.fillMaxWidth(),maxLines=4,enabled=!busy)
                    Button(onClick={
                        val value=speechText.trim()
                        if(value.isNotEmpty()) scope.launch {
                            busy=true
                            try { speakText(value); status="Playing Orpheus English speech." }
                            catch(e:Exception) { status=e.message ?: "Speech generation failed." }
                            busy=false
                        }
                    },enabled=!busy && speechText.trim().isNotEmpty() && speechText.trim().length<=200 && authToken.isNotBlank()) { Text("Speak with Orpheus") }
                }
                item { Text("Permanent memory", style = MaterialTheme.typography.titleMedium) }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = {
                            scope.launch {
                                busy = true
                                try {
                                    val result = request("/api/memory?userId=" + Uri.encode(userId))
                                    val array = result.optJSONArray("memories") ?: JSONArray()
                                    memories = (0 until array.length()).mapNotNull { i ->
                                        val item = array.optJSONObject(i) ?: return@mapNotNull null
                                        val id = item.optString("id")
                                        val content = item.optString("content")
                                        if (id.isBlank()) null else id to content
                                    }
                                    status = "Loaded ${memories.size} saved memories."
                                } catch (e: Exception) { status = e.message ?: "Memory load failed." }
                                busy = false
                            }
                        }, enabled = !busy && apiUrl.isNotBlank() && authToken.isNotBlank()) { Text("Load memory") }
                    }
                }
                item {
                    OutlinedTextField(memoryDraft, { memoryDraft = it },
                        label = { Text("Save a permanent memory") }, modifier = Modifier.fillMaxWidth(),
                        minLines = 2, enabled = !busy)
                }
                item {
                    Button(onClick = {
                        val value = memoryDraft.trim()
                        if (value.isNotEmpty()) scope.launch {
                            busy = true
                            try {
                                val payload = JSONObject().put("userId", userId).put("content", value)
                                request("/api/memory", payload)
                                memoryDraft = ""
                                val result = request("/api/memory?userId=" + Uri.encode(userId))
                                val array = result.optJSONArray("memories") ?: JSONArray()
                                memories = (0 until array.length()).mapNotNull { i ->
                                    val item = array.optJSONObject(i) ?: return@mapNotNull null
                                    val id = item.optString("id")
                                    if (id.isBlank()) null else id to item.optString("content")
                                }
                                status = "Memory saved permanently."
                            } catch (e: Exception) { status = e.message ?: "Memory save failed." }
                            busy = false
                        }
                    }, enabled = !busy && memoryDraft.isNotBlank() && apiUrl.isNotBlank() && authToken.isNotBlank()) {
                        Text("Save memory")
                    }
                }
                items(memories) { memory ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(12.dp)) {
                            Text("MEMORY · ${memory.first.take(8)}", style = MaterialTheme.typography.labelSmall)
                            Text(memory.second)
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                TextButton(onClick = {
                                    editingMemoryId = memory.first
                                    editingMemoryDraft = memory.second
                                }, enabled = !busy) { Text("Edit") }
                                TextButton(onClick = {
                                    scope.launch {
                                        busy = true
                                        try {
                                            request("/api/memory", JSONObject().put("userId", userId).put("id", memory.first), "DELETE")
                                            memories = memories.filterNot { it.first == memory.first }
                                            status = "Memory deleted."
                                        } catch (e: Exception) { status = e.message ?: "Memory deletion failed." }
                                        busy = false
                                    }
                                }, enabled = !busy) { Text("Delete") }
                            }
                        }
                    }
                }
                items(chat) { line ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(12.dp)) {
                            Text(when (line.role) {
                                "context" -> "SAVED CONVERSATION CONTEXT"
                                "you" -> "YOU"
                                else -> line.role.uppercase()
                            }, style = MaterialTheme.typography.labelSmall)
                            Text(line.text)
                        }
                    }
                }
                item {
                    OutlinedTextField(message, { message = it }, label = { Text("Message") },
                        modifier = Modifier.fillMaxWidth(), minLines = 2, enabled = !busy)
                }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { imagePicker.launch("image/*") }, enabled = !busy) {
                            Text(if (selectedImage == null) "Attach image" else "Change image")
                        }
                        OutlinedButton(onClick = { documentPicker.launch("*/*") }, enabled = !busy) {
                            Text(if (selectedDocument == null) "Attach text file" else "Change file")
                        }
                        if (selectedImage != null || selectedDocument != null) {
                            TextButton(onClick = { selectedImage = null; selectedDocument = null }, enabled = !busy) { Text("Remove") }
                        }
                    }
                }
                item {
                    Button(onClick = {
                        val outgoing = message.trim()
                        val imageUri = selectedImage
                        val documentUri = selectedDocument
                        if (outgoing.isNotEmpty() || imageUri != null || documentUri != null) scope.launch {
                            busy = true
                            chat.add(ChatLine("you", outgoing.ifBlank {
                                if (imageUri != null) "[Image attached]" else "[Text document attached]"
                            }))
                            message = ""
                            try {
                                saveSettings()
                                val payload = JSONObject().put("userId", userId).put("client", "android")
                                    .put("message", outgoing).put("provider", provider).put("model", model)
                                if (imageUri != null) {
                                    val encoded = withContext(Dispatchers.IO) {
                                        val mime = context.contentResolver.getType(imageUri) ?: "image/jpeg"
                                        require(mime in listOf("image/jpeg", "image/png", "image/webp")) { "Choose a JPEG, PNG, or WebP image." }
                                        val bytes = context.contentResolver.openInputStream(imageUri)?.use { it.readBytes() }
                                            ?: throw IllegalStateException("Unable to read selected image.")
                                        require(bytes.size <= 8 * 1024 * 1024) { "Image limit is 8 MB." }
                                        "data:$mime;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
                                    }
                                    payload.put("imageDataUrl", encoded)
                                }
                                if (documentUri != null) {
                                    val document = withContext(Dispatchers.IO) {
                                        val mime = context.contentResolver.getType(documentUri) ?: "text/plain"
                                        require(mime.startsWith("text/") || mime in listOf("application/json", "application/xml")) {
                                            "Choose a text, Markdown, CSV, JSON, or XML file."
                                        }
                                        val bytes = context.contentResolver.openInputStream(documentUri)?.use { it.readBytes() }
                                            ?: throw IllegalStateException("Unable to read selected document.")
                                        require(bytes.size <= 1024 * 1024) { "Text document limit is 1 MB." }
                                        String(bytes, Charsets.UTF_8)
                                    }
                                    payload.put("documentText", document)
                                }
                                conversationId?.let { payload.put("conversationId", it) }
                                val result = request("/api/chat", payload)
                                conversationId = result.optString("conversationId").takeIf { it.isNotBlank() } ?: conversationId
                                chat.add(ChatLine("assistant", result.optString("answer", "Empty response")))
                                status = "Using ${result.optString("provider")} / ${result.optString("model")}"
                                selectedImage = null
                                selectedDocument = null
                                saveCurrentChat()
                                runCatching { syncHistory() }
                            } catch (e: Exception) {
                                chat.add(ChatLine("error", e.message ?: "Request failed"))
                            }
                            busy = false
                        }
                    }, enabled = !busy && model.isNotBlank() && (message.isNotBlank() || selectedImage != null || selectedDocument != null)) {
                        Text(if (busy) "Working..." else "Send")
                    }
                }
            }
        }
    }
}
