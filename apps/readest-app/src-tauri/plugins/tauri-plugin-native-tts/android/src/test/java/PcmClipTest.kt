package com.readest.native_tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class PcmClipTest {
    private fun bytes(samples: ShortArray): ByteArray =
        ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
            .apply { asShortBuffer().put(samples) }.array()

    // A second of silence, a second of sound, a second of silence.
    private fun speech(rate: Int) = ShortArray(rate * 3) { if (it / rate == 1) 10000 else 20 }

    private fun wav(rate: Int, samples: ShortArray, extraChunk: Boolean): ByteArray {
        val pcm = bytes(samples)
        val extra = if (extraChunk) 8 + 4 else 0
        return ByteBuffer.allocate(44 + extra + pcm.size).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray()); putInt(36 + extra + pcm.size); put("WAVE".toByteArray())
            put("fmt ".toByteArray()); putInt(16); putShort(1); putShort(1)
            putInt(rate); putInt(rate * 2); putShort(2); putShort(16)
            if (extraChunk) { put("LIST".toByteArray()); putInt(4); putInt(0) }
            put("data".toByteArray()); putInt(pcm.size); put(pcm)
        }.array()
    }

    @Test
    fun keepsTheSpeechWithRoomAroundIt() {
        val clip = PcmClip.fromPcm(bytes(speech(24000)), 24000)
        assertEquals(24000 - 480, clip.startSample)
        assertEquals(24000 + 480 + 1200, clip.samples.size)
        assertEquals(72000, clip.totalSamples)
        assertEquals(0, clip.samples.first().toInt())
        assertEquals(0, clip.samples.last().toInt())
        assertEquals(10000, clip.samples[12000].toInt())
    }

    @Test
    fun keepsSilenceAndNothing() {
        assertEquals(100, PcmClip.fromPcm(bytes(ShortArray(100)), 24000).samples.size)
        assertEquals(0, PcmClip.fromPcm(ByteArray(0), 24000).totalSamples)
    }

    @Test
    fun readsAWavAndBringsItToTheTracksRate() {
        for (rate in listOf(16000, 24000, 48000)) {
            val clip = PcmClip.fromWav(wav(rate, speech(rate), extraChunk = rate == 16000))
            assertEquals(72000, clip.totalSamples)
            assertEquals(24000.0 - 480, clip.startSample.toDouble(), 2.0)
            assertEquals(10000, clip.samples[12000].toInt())
        }
    }

    @Test
    fun dropsTheClipsUsedLongestAgo() {
        val clips = PcmClipStore(maxSamples = 250)
        val ids = List(2) { clips.add(PcmClip(ShortArray(100), 0, 100)) }
        clips.get(ids[0])
        val third = clips.add(PcmClip(ShortArray(100), 0, 100))
        assertNotNull(clips.get(ids[0]))
        assertNull(clips.get(ids[1]))
        assertNotNull(clips.get(third))
    }
}
