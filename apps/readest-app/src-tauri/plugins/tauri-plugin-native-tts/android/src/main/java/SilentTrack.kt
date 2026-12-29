package com.readest.native_tts

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack

// Silence, playing while a session does: it keeps the audio output open between
// sentences and carries the media session's playing state. The system's mixer
// loops the one buffer by itself. An ExoPlayer looping a silent MP3 took more of
// the CPU than all the rest of Read Aloud.
class SilentTrack(private val onPlayingChanged: (Boolean) -> Unit) {
    private var track: AudioTrack? = null

    var isPlaying = false
        private set(value) {
            if (field == value) return
            field = value
            onPlayingChanged(value)
        }

    fun play() {
        val track = track ?: open().also { track = it }
        track.play()
        isPlaying = true
    }

    fun pause() {
        track?.pause()
        isPlaying = false
    }

    fun release() {
        track?.release()
        track = null
        isPlaying = false
    }

    private fun open(): AudioTrack = AudioTrack.Builder()
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
        .setAudioFormat(
            AudioFormat.Builder()
                .setSampleRate(RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()
        )
        .setBufferSizeInBytes(RATE * 2)
        .setTransferMode(AudioTrack.MODE_STATIC)
        .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_POWER_SAVING)
        .build()
        .apply {
            write(ShortArray(RATE), 0, RATE)
            setLoopPoints(0, RATE, -1)
        }

    private companion object {
        const val RATE = 48000
    }
}
