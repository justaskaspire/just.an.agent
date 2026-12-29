package com.justaskaspire.agent

import android.content.Context
import android.os.Bundle
import android.util.Base64
import android.net.Uri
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
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { AgentScreen(this) }
    }
}

private data class ChatLine(val role: String, val text: String)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentScreen(context: Context) {
    val prefs = remember { context.getSharedPreferences("agent", Context.MODE_PRIVATE) }
    var apiUrl by remember { mutableStateOf(prefs.getString("url", "") ?: "") }
    var authToken by remember { mutableStateOf(prefs.getString("token", "") ?: "") }
    var userId by remember { mutableStateOf(prefs.getString("user", "android-user") ?: "android-user") }
    var provider by remember { mutableStateOf(prefs.getString("provider", "openrouter") ?: "openrouter") }
    var model by remember { mutableStateOf(prefs.getString("model", "") ?: "") }
    var conversationId by remember { mutableStateOf(prefs.getString("conversationId", null)) }
    var message by remember { mutableStateOf("") }
    var selectedImage by remember { mutableStateOf<Uri?>(null) }
    var selectedDocument by remember { mutableStateOf<Uri?>(null) }
    var status by remember { mutableStateOf("Connect to your backend.") }
    var memoryDraft by remember { mutableStateOf("") }
    var memories by remember { mutableStateOf(listOf<Pair<String,String>>()) }
    var busy by remember { mutableStateOf(false) }
    var modelMenu by remember { mutableStateOf(false) }
    var providerMenu by remember { mutableStateOf(false) }
    var models by remember { mutableStateOf(listOf<Pair<String,String>>()) }
    val chat = remember {
        mutableStateListOf<ChatLine>().apply {
            val saved = runCatching { JSONArray(prefs.getString("chatTranscript", "[]")) }.getOrNull()
            if (saved != null) {
                for (i in 0 until saved.length()) {
                    val row = saved.optJSONObject(i) ?: continue
                    val role = row.optString("role")
                    val text = row.optString("text")
                    if (role.isNotBlank() && text.isNotBlank()) add(ChatLine(role, text))
                }
            }
        }
    }
    LaunchedEffect(chat.size, conversationId) {
        val saved = JSONArray()
        chat.forEach { line ->
            saved.put(JSONObject().put("role", line.role).put("text", line.text))
        }
        prefs.edit().putString("chatTranscript", saved.toString())
            .putString("conversationId", conversationId).apply()
    }
    val scope = rememberCoroutineScope()
    val client = remember { OkHttpClient() }
    val providers = listOf("openrouter", "cohere", "groq", "cloudflare", "gemini")
    val imagePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        selectedImage = uri
    }
    val documentPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        selectedDocument = uri
    }

    fun saveSettings() {
        prefs.edit().putString("url", apiUrl.trim().trimEnd('/'))
            .putString("token", authToken).putString("user", userId)
            .putString("provider", provider).putString("model", model).apply()
    }

    suspend fun request(path: String, body: JSONObject? = null): JSONObject = withContext(Dispatchers.IO) {
        val base = apiUrl.trim().trimEnd('/')
        require(base.startsWith("https://")) { "Backend URL must use HTTPS." }
        val builder = Request.Builder().url(base + path).header("Authorization", "Bearer $authToken")
        if (body != null) builder.post(body.toString().toRequestBody("application/json".toMediaType()))
        val response = client.newCall(builder.build()).execute()
        val raw = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException("HTTP ${response.code}: ${runCatching { JSONObject(raw).optString("error") }.getOrDefault(raw)}")
        JSONObject(raw)
    }

    MaterialTheme {
        Scaffold(topBar = { TopAppBar(title = { Text("just.an.agent") }) }) { padding ->
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(padding).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                item { OutlinedTextField(apiUrl, { apiUrl = it }, label = { Text("Backend HTTPS URL") }, modifier = Modifier.fillMaxWidth(), singleLine = true) }
                item { OutlinedTextField(authToken, { authToken = it }, label = { Text("Access token") }, modifier = Modifier.fillMaxWidth(), singleLine = true) }
                item { OutlinedTextField(userId, { userId = it }, label = { Text("Account ID") }, modifier = Modifier.fillMaxWidth(), singleLine = true) }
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
                    }, enabled = !busy && apiUrl.isNotBlank()) { Text("Connect") }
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
                        Text("Chat history saved on this device", style = MaterialTheme.typography.labelMedium)
                        TextButton(onClick = {
                            chat.clear()
                            conversationId = null
                            prefs.edit().remove("chatTranscript").remove("conversationId").apply()
                            status = "Local chat cleared."
                        }, enabled = !busy && chat.isNotEmpty()) { Text("Clear chat") }
                    }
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
                        }
                    }
                }
                items(chat) { line ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(12.dp)) {
                            Text(line.role.uppercase(), style = MaterialTheme.typography.labelSmall)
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
                                conversationId = result.optString("conversationId").takeIf { it.isNotBlank() }
                                chat.add(ChatLine("assistant", result.optString("answer", "Empty response")))
                                status = "Using ${result.optString("provider")} / ${result.optString("model")}"
                                selectedImage = null
                                selectedDocument = null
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
