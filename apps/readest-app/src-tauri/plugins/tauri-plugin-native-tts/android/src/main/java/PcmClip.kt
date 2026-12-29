package com.readest.native_tts

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs

// A synthesized sentence, held here until PcmPlayer has played it: 16-bit mono
// at PcmClip.RATE, cut to its speech. The page only knows its id and times.
class PcmClip(
    val samples: ShortArray,
    // Of the sentence as synthesized: where the speech begins, and its length.
    val startSample: Int,
    val totalSamples: Int,
) {
    companion object {
        const val RATE = 24000

        // The same cut and fades as the page makes for web audio (pcm.ts):
        // speech is louder than ~-46 dBFS, with some room left around it.
        private const val SILENCE = (0.005 * 32768).toInt()
        private const val HEAD_PAD = RATE * 20 / 1000
        private const val TAIL_PAD = RATE * 50 / 1000
        private const val EDGE_FADE = RATE * 3 / 1000

        fun fromPcm(bytes: ByteArray, rate: Int, offset: Int = 0, length: Int = bytes.size - offset): PcmClip {
            val raw = ShortArray(length / 2)
            ByteBuffer.wrap(bytes, offset, length).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(raw)
            val all = resample(raw, rate)
            val first = all.indexOfFirst { abs(it.toInt()) > SILENCE }
            // All silence: played as it is.
            if (first < 0) return PcmClip(all, 0, all.size)
            val last = all.indexOfLast { abs(it.toInt()) > SILENCE }
            val start = maxOf(0, first - HEAD_PAD)
            val samples = all.copyOfRange(start, minOf(all.size, last + 1 + TAIL_PAD))
            val fade = minOf(EDGE_FADE, samples.size / 2)
            for (i in 0 until fade) {
                val end = samples.size - 1 - i
                samples[i] = (samples[i] * i / fade).toShort()
                samples[end] = (samples[end] * i / fade).toShort()
            }
            return PcmClip(samples, start, all.size)
        }

        // 16-bit mono WAV, as Android's speech engines write it.
        fun fromWav(wav: ByteArray): PcmClip {
            val header = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
            var rate = RATE
            var at = 12
            while (at + 8 <= wav.size) {
                val id = String(wav, at, 4, Charsets.US_ASCII)
                val size = header.getInt(at + 4)
                at += 8
                if (id == "fmt ") rate = header.getInt(at + 4)
                // The size may be missing or wrong when the file was streamed.
                if (id == "data") {
                    val rest = wav.size - at
                    return fromPcm(wav, rate, at, if (size in 0..rest) size else rest)
                }
                if (size < 0) break
                at += size + (size and 1)
            }
            throw IllegalArgumentException("Not a WAV file")
        }

        private fun resample(samples: ShortArray, rate: Int): ShortArray {
            if (rate == RATE || samples.isEmpty()) return samples
            return ShortArray((samples.size.toLong() * RATE / rate).toInt()) { i ->
                val at = i.toDouble() * rate / RATE
                val left = at.toInt()
                val right = minOf(left + 1, samples.size - 1)
                (samples[left] + (samples[right] - samples[left]) * (at - left)).toInt().toShort()
            }
        }
    }
}

// The latest clips, by id. The page can drop a sentence at any time, or play one
// twice, so nothing is handed back: the clips used longest ago go once there are
// several minutes of them, far more than are ever waiting to be played.
class PcmClipStore(private val maxSamples: Int = PcmClip.RATE * 60 * 6) {
    private val clips = LinkedHashMap<Int, PcmClip>(16, 0.75f, true)
    private var held = 0
    private var lastId = 0

    @Synchronized
    fun add(clip: PcmClip): Int {
        clips[++lastId] = clip
        held += clip.samples.size
        val oldest = clips.entries.iterator()
        while (held > maxSamples && clips.size > 1) {
            held -= oldest.next().value.samples.size
            oldest.remove()
        }
        return lastId
    }

    @Synchronized
    fun get(id: Int): PcmClip? = clips[id]

    @Synchronized
    fun clear() {
        clips.clear()
        held = 0
    }
}
