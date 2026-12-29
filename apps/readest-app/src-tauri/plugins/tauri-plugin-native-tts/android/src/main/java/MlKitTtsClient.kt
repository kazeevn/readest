package com.readest.native_tts

import android.content.Context
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.google.mlkit.genai.common.DownloadStatus
import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.texttospeech.SpeechSynthesis
import com.google.mlkit.genai.texttospeech.SpeechSynthesizer
import com.google.mlkit.genai.texttospeech.VoiceInfo
import com.google.mlkit.genai.texttospeech.speechSynthesizerOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.Locale

// Google's on-device voices of the ML Kit GenAI Text to Speech API. ML Kit says
// which voices there are and downloads them, but its own synthesize() is only
// TextToSpeech.speak() with the voice "<name>-local": it plays every sentence
// itself, one after the other. Here the same voice renders to a file instead,
// so that readest buffers sentences ahead and plays them itself.
class MlKitTtsClient(private val context: Context, private val scope: CoroutineScope) {
    // `standIn`: spoken by another of Google's voices, as the one asked for is
    // not ready yet.
    class Speech(val clip: PcmClip, val words: JSONArray, val standIn: Boolean)

    private class EngineException(val code: Int) : IOException("Speech Services error $code")

    private class Rendering(val requestId: String, val utteranceId: String) {
        val done = CompletableDeferred<Unit>()
        val words: MutableList<IntArray> = Collections.synchronizedList(mutableListOf())
        @Volatile var sampleRate = SAMPLE_RATE
    }

    // One sentence at a time: the engine has a single queue, and cancelling
    // stops all of it.
    private val lock = Mutex()
    private var engine: TextToSpeech? = null
    private var engineVoice: String? = null
    @Volatile private var rendering: Rendering? = null

    private var mlKit: SpeechSynthesizer? = null
    private var voices: Map<String, VoiceInfo> = emptyMap()
    // When each language's model was last asked for.
    private val requested = Collections.synchronizedMap(mutableMapOf<Locale, Long>())

    @Synchronized
    private fun mlKit(): SpeechSynthesizer =
        mlKit ?: SpeechSynthesis.getClient(speechSynthesizerOptions(Locale.US) {}).also { mlKit = it }

    // None on a device or a Speech Services version that ML Kit does not support.
    suspend fun voices(): Collection<VoiceInfo> {
        if (voices.isEmpty()) {
            val client = mlKit()
            voices = coroutineScope {
                LANGUAGES.map { async { client.getSupportedVoices(Locale.forLanguageTag(it)) } }.awaitAll()
            }.flatten().associateBy { it.name }
        }
        return voices.values
    }

    suspend fun synthesize(id: String, text: String, voiceName: String): Speech {
        voices()
        val voice = voices[voiceName] ?: throw IOException("No ML Kit voice $voiceName")
        return lock.withLock {
            try {
                render(id, text, voiceName, standIn = false)
            } catch (e: EngineException) {
                if (e.code != TextToSpeech.ERROR_NOT_INSTALLED_YET) throw e
                requestDownload(voice)
                render(id, text, voiceName, standIn = true)
            }
        }
    }

    // Whether the voice can speak now. If not, its download is set off. If so, it
    // is also loaded, which takes the first sentence a second or two.
    suspend fun prepare(voiceName: String): Boolean {
        voices()
        val voice = voices[voiceName] ?: throw IOException("No ML Kit voice $voiceName")
        return lock.withLock {
            try {
                render("", "a", voiceName, standIn = false)
                true
            } catch (e: EngineException) {
                if (e.code != TextToSpeech.ERROR_NOT_INSTALLED_YET) throw e
                requestDownload(voice)
                false
            }
        }
    }

    fun cancel(id: String) {
        if (rendering?.requestId == id) engine?.stop()
    }

    // Fails as "scheduled" while Speech Services goes on downloading, and once it
    // has the model, the engine may take up to an hour to notice (it caches what
    // is installed). So this only sets the download off; whether the voice is
    // there shows when it is next asked to speak.
    private fun requestDownload(voice: VoiceInfo) {
        val now = System.currentTimeMillis()
        if (now - (requested[voice.locale] ?: 0L) < DOWNLOAD_RETRY_MS) return
        requested[voice.locale] = now
        scope.launch(Dispatchers.IO) {
            try {
                if (mlKit().checkStatus(voice).status != FeatureStatus.DOWNLOADABLE) return@launch
                mlKit().download(voice).collect { status ->
                    if (status !is DownloadStatus.DownloadProgress) Log.i(TAG, "${voice.name}: $status")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Could not download ${voice.name}", e)
            }
        }
    }

    private suspend fun engine(): TextToSpeech {
        engine?.let { return it }
        val ready = CompletableDeferred<Int>()
        val created = TextToSpeech(context, { ready.complete(it) }, SPEECH_SERVICES)
        try {
            val status = withTimeout(INIT_TIMEOUT_MS) { ready.await() }
            if (status != TextToSpeech.SUCCESS) throw EngineException(status)
        } catch (e: Exception) {
            created.shutdown()
            throw e
        }
        created.setOnUtteranceProgressListener(listener)
        engine = created
        engineVoice = null
        return created
    }

    private val listener = object : UtteranceProgressListener() {
        private fun of(utteranceId: String?) = rendering?.takeIf { it.utteranceId == utteranceId }

        override fun onStart(utteranceId: String?) {}

        override fun onBeginSynthesis(utteranceId: String?, sampleRateInHz: Int, audioFormat: Int, channelCount: Int) {
            of(utteranceId)?.sampleRate = sampleRateInHz
        }

        override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
            of(utteranceId)?.words?.add(intArrayOf(frame, start, end))
        }

        override fun onDone(utteranceId: String?) {
            of(utteranceId)?.done?.complete(Unit)
        }

        override fun onStop(utteranceId: String?, interrupted: Boolean) {
            of(utteranceId)?.done?.completeExceptionally(IOException("Cancelled"))
        }

        @Deprecated("deprecated in API level 21")
        override fun onError(utteranceId: String?) = onError(utteranceId, TextToSpeech.ERROR)

        override fun onError(utteranceId: String?, errorCode: Int) {
            of(utteranceId)?.done?.completeExceptionally(EngineException(errorCode))
        }
    }

    private suspend fun render(id: String, text: String, voiceName: String, standIn: Boolean): Speech {
        val tts = engine()
        if (engineVoice != voiceName) {
            val voice = withContext(Dispatchers.IO) { tts.voices }?.find { it.name == "$voiceName-local" }
                ?: throw IOException("Speech Services has no voice $voiceName")
            if (tts.setVoice(voice) != TextToSpeech.SUCCESS) throw IOException("Could not set voice $voiceName")
            engineVoice = voiceName
        }
        val current = Rendering(id, "mlkit-${++utterances}")
        val file = File.createTempFile("mlkit-tts", ".wav", context.cacheDir)
        // Without this another voice speaks for a missing one, and nothing says so.
        val params = Bundle().apply { putString(NO_FALLBACK, (!standIn).toString()) }
        rendering = current
        try {
            if (tts.synthesizeToFile(text, params, file, current.utteranceId) != TextToSpeech.SUCCESS) {
                throw EngineException(TextToSpeech.ERROR)
            }
            withTimeout(RENDER_TIMEOUT_MS) { current.done.await() }
            // The page counts samples at the usual rate.
            val words = JSONArray()
            for ((frame, start, end) in current.words) {
                words.put(JSONArray().put(frame * SAMPLE_RATE.toLong() / current.sampleRate).put(start).put(end))
            }
            return Speech(withContext(Dispatchers.IO) { PcmClip.fromWav(file.readBytes()) }, words, standIn)
        } catch (e: Exception) {
            // The service died or hangs: the next sentence connects anew.
            if (e is TimeoutCancellationException || (e is EngineException && e.code == TextToSpeech.ERROR)) {
                closeEngine()
            }
            throw e
        } finally {
            rendering = null
            file.delete()
        }
    }

    private fun closeEngine() {
        engine?.shutdown()
        engine = null
        engineVoice = null
    }

    fun release() {
        rendering?.done?.completeExceptionally(IOException("Released"))
        closeEngine()
        synchronized(this) {
            mlKit?.close()
            mlKit = null
        }
    }

    private var utterances = 0

    private companion object {
        const val TAG = "MlKitTtsClient"
        const val SPEECH_SERVICES = "com.google.android.tts"
        // As ML Kit sets it for setVoiceFallbackEnabled(false).
        const val NO_FALLBACK = "com.google.android.tts:DisableVoiceSelectionFallback"
        const val SAMPLE_RATE = 24000
        // ML Kit lists voices by language only: these are the ones it documents.
        val LANGUAGES = listOf(
            "ar", "da", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "nb", "nl", "pl", "pt", "ru", "sv", "tr",
        )
        const val INIT_TIMEOUT_MS = 10_000L
        const val RENDER_TIMEOUT_MS = 60_000L
        const val DOWNLOAD_RETRY_MS = 60_000L
    }
}
