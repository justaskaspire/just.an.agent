package com.justaskaspire.agent

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { AgentScreen() }
    }
}

@Composable
fun AgentScreen() {
    var apiUrl by remember { mutableStateOf("") }
    var authToken by remember { mutableStateOf("") }
    var userId by remember { mutableStateOf("android-user") }
    var message by remember { mutableStateOf("") }
    var provider by remember { mutableStateOf("openrouter") }
    var model by remember { mutableStateOf("") }
    var answer by remember { mutableStateOf("Set your backend URL and access token to connect.") }
    var busy by remember { mutableStateOf(false) }
    val providers = listOf("openrouter", "cohere", "groq", "cloudflare", "gemini")

    MaterialTheme {
        Scaffold(topBar = { TopAppBar(title = { Text("just.an.agent") }) }) { padding ->
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(padding).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                item { OutlinedTextField(apiUrl, { apiUrl = it }, label = { Text("Backend URL") }, modifier = Modifier.fillMaxWidth()) }
                item { OutlinedTextField(authToken, { authToken = it }, label = { Text("Access token") }, modifier = Modifier.fillMaxWidth()) }
                item { OutlinedTextField(userId, { userId = it }, label = { Text("Account ID") }, modifier = Modifier.fillMaxWidth()) }
                item { Text("Provider") }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        providers.forEach { p -> FilterChip(selected = provider == p, onClick = { provider = p }, label = { Text(p) }) }
                    }
                }
                item { OutlinedTextField(model, { model = it }, label = { Text("Model ID") }, modifier = Modifier.fillMaxWidth()) }
                item { Text("Model discovery and chat connection are the next implementation step.") }
                item { OutlinedTextField(message, { message = it }, label = { Text("Message") }, modifier = Modifier.fillMaxWidth(), minLines = 3) }
                item { Button(onClick = { answer = "Backend connection is not wired yet."; busy = false }, enabled = !busy && message.isNotBlank()) { Text("Send") } }
                item { Text(answer) }
            }
        }
    }
}
