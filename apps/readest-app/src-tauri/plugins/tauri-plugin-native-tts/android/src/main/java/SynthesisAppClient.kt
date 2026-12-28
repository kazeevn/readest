package com.readest.native_tts

import android.content.ComponentName
import android.content.ContentProviderClient
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Uri
import android.os.Bundle
import android.os.DeadObjectException
import android.os.IBinder
import android.speech.tts.TextToSpeech
import android.util.Log
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder

// A speech engine in an app of its own (Kokoro TTS, CosyVoice) that synthesizes
// through its content provider instead of the system TTS API: the system engine
// queue only starts the next utterance once the previous one has nearly finished
// playing, while the provider answers any sentence at once, so readest buffers
// ahead and plays the audio itself. Wire format: see SynthesisProvider in the
// engine's app.
class SynthesisAppClient(
    private val context: Context,
    private val packageName: String,
    private val appName: String,
) {
    private val authority = "$packageName.synthesis"

    class Speech(val wav: ByteArray, val words: JSONArray)

    class SynthesisException(message: String) : IOException(message)

    private val synthesizeUri: Uri = Uri.parse("content://$authority/synthesize")
    @Volatile private var sampleRate = 24000

    // Unstable on purpose: a stable reference would take readest down with the
    // engine's process if the latter died (it is large and the first one the
    // low-memory killer picks). Held between requests so the engine process
    // shares readest's priority instead of being cached and killed.
    private var client: ContentProviderClient? = null

    @Synchronized
    private fun client(): ContentProviderClient =
        client
            ?: context.contentResolver.acquireUnstableContentProviderClient(authority)?.also { client = it }
            ?: throw SynthesisException("$appName is not installed")

    // The app's system TTS service, bound but never called. With the screen off
    // Android keeps a process that is only used through its provider on the
    // slowest cores; one with a bound service gets readest's own, which has a
    // foreground service while it plays. Its models load on binding, so not
    // before something is to be synthesized.
    private val service = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {}
        override fun onServiceDisconnected(name: ComponentName) {}
        // The app was updated: bind anew for the next sentence.
        override fun onBindingDied(name: ComponentName) = unbind()
    }
    private var bound = false

    @Synchronized
    private fun bind() {
        if (bound) return
        val intent = Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE).setPackage(packageName)
        bound = true
        if (!context.bindService(intent, service, Context.BIND_AUTO_CREATE)) {
            Log.w("SynthesisAppClient", "$appName has no TTS service to bind")
            unbind()
        }
    }

    @Synchronized
    private fun unbind() {
        if (bound) context.unbindService(service)
        bound = false
    }

    @Synchronized
    private fun disconnect() {
        client?.close()
        client = null
    }

    fun release() {
        disconnect()
        unbind()
    }

    private fun <T> withClient(block: (ContentProviderClient) -> T): T =
        try {
            block(client())
        } catch (e: DeadObjectException) {
            // The engine's process died: reconnect once, which restarts it.
            disconnect()
            block(client())
        }

    // What the app says about its voices, or null when it is not installed.
    fun voices(): Bundle? {
        val result = try {
            withClient { it.call("voices", null, null) }
        } catch (e: SynthesisException) {
            return null
        } ?: return null
        sampleRate = result.getInt("sampleRate", sampleRate)
        return result
    }

    fun cancel(id: String) {
        try {
            withClient { it.call("cancel", id, null) }
        } catch (_: Exception) {
        }
    }

    // Blocking: returns once the whole sentence is synthesized.
    fun synthesize(id: String, text: String, voice: String, language: String?): Speech {
        val opts = Bundle().apply {
            putString("id", id)
            putString("text", text)
            putString("voice", voice)
            putString("language", language)
        }
        bind()
        val afd = withClient { it.openTypedAssetFileDescriptor(synthesizeUri, "*/*", opts) }
            ?: throw SynthesisException("$appName returned no stream")
        val pcm = ByteArrayOutputStream()
        val words = JSONArray()
        DataInputStream(afd.createInputStream().buffered()).use { input ->
            try {
                loop@ while (true) {
                    when (val tag = input.readByte().toInt().toChar()) {
                        'W' -> repeat(input.readInt()) {
                            words.put(JSONArray().put(input.readInt()).put(input.readInt()).put(input.readInt()))
                        }
                        'A' -> {
                            val bytes = ByteArray(input.readInt())
                            input.readFully(bytes)
                            pcm.write(bytes)
                        }
                        'E' -> break@loop
                        'X' -> throw SynthesisException(input.readUTF())
                        else -> throw SynthesisException("Unexpected record '$tag'")
                    }
                }
            } catch (e: EOFException) {
                throw SynthesisException("$appName stream ended early")
            }
        }
        return Speech(wav(pcm.toByteArray()), words)
    }

    // 16-bit mono PCM in a WAV container, for decodeAudioData.
    private fun wav(pcm: ByteArray): ByteArray {
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray()); putInt(36 + pcm.size); put("WAVE".toByteArray())
            put("fmt ".toByteArray()); putInt(16); putShort(1); putShort(1)
            putInt(sampleRate); putInt(sampleRate * 2); putShort(2); putShort(16)
            put("data".toByteArray()); putInt(pcm.size)
        }
        return header.array() + pcm
    }
}
