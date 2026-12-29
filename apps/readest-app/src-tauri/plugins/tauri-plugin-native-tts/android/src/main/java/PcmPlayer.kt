package com.readest.native_tts

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.media.PlaybackParams
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import kotlin.math.roundToInt

// Plays the sentences of the on-device engines on one AudioTrack. A session is
// one paragraph, as in the page's players. The track stays open from one to the
// next, so the pause between them is timed from the last sound of the first.
//
// Its buffer holds seconds and is filled in bulk, so that little runs between
// sentences. Speed is the track's own, which keeps the pitch and applies at once.
class PcmPlayer(private val onEvent: (type: String, session: Long, index: Int, positionMs: Long) -> Unit) {
    private class Item(val index: Int, val clip: PcmClip, val gapMs: Double)

    // Frames [start, end) of the track.
    private class Played(val index: Int, val start: Long, val end: Long) {
        var announced = false
    }

    // Where the sound is: the sentence, and how far into its speech.
    class Position(val index: Int, val positionMs: Long, val playing: Boolean)

    private val handler = Handler(HandlerThread("pcm-player").apply { start() }.looper)
    private val tick = Runnable { tick() }
    private val silence = ShortArray(PcmClip.RATE / 10)
    private val timestamp = AudioTimestamp()

    @Volatile private var session = NONE
    // Whether Play and Pause are this player's to answer.
    val active get() = session != NONE

    private var track: AudioTrack? = null
    private var playing = false
    private var paused = false
    private var speed = 1f

    private val queue = ArrayDeque<Item>()
    private var writing: Item? = null
    private var offset = 0
    private var silenceLeft = 0
    private var written = 0L
    // The pause to leave after the sentence written last.
    private var gapMs = 0.0
    private var lastEnd = 0L
    // When that sentence was heard to its end; 0 while it plays.
    private var lastEndedAt = 0L
    private var tailWritten = false

    private val played = ArrayDeque<Played>()
    private var current: Played? = null
    private var ending = false

    // `gapMs`: the pause since the previous session, if that played to its end.
    fun start(session: Long, gapMs: Double, speed: Float) = handler.post {
        if (this.session != NONE) abortNow()
        this.session = session
        this.gapMs = gapMs
        setSpeedNow(speed)
        if (paused) resumeNow()
    }

    // False once the session is over.
    fun enqueue(session: Long, index: Int, clip: PcmClip, gapMs: Double, done: (Boolean) -> Unit) = handler.post {
        val accepted = session == this.session
        if (accepted) {
            queue.addLast(Item(index, clip, gapMs))
            tick()
        }
        done(accepted)
    }

    // No more sentences: "session-end" follows the last one.
    fun end(session: Long) = handler.post {
        if (session != this.session) return@post
        ending = true
        tick()
    }

    // Closes the track too, also when the last session has played to its end.
    fun abort(session: Long) = handler.post {
        if (session == this.session || this.session == NONE) abortNow()
    }

    fun pause(session: Long) = handler.post { if (session == this.session) pauseNow() }

    fun resume(session: Long) = handler.post { if (session == this.session) resumeNow() }

    fun setSpeed(speed: Float) = handler.post {
        setSpeedNow(speed)
        tick()
    }

    fun position(done: (Position) -> Unit) = handler.post { done(positionNow()) }

    // For the media service, while the page may be frozen. The page hears of it,
    // so its clock neither counts the frozen time nor misses what played on.
    fun control(play: Boolean) = handler.post {
        if (session == NONE) return@post
        if (play) resumeNow() else pauseNow()
        val position = positionNow()
        onEvent(if (play) "resumed" else "paused", session, position.index, position.positionMs)
    }

    fun close() = handler.post { abortNow() }

    private fun abortNow() {
        handler.removeCallbacks(tick)
        session = NONE
        queue.clear()
        played.clear()
        current = null
        writing = null
        offset = 0
        silenceLeft = 0
        written = 0
        gapMs = 0.0
        lastEnd = 0
        lastEndedAt = 0
        tailWritten = false
        ending = false
        playing = false
        paused = false
        val old = track ?: return
        track = null
        // Pausing fades out what is playing, which releasing at once would cut.
        old.pause()
        handler.postDelayed({ old.release() }, FADE_OUT_MS)
    }

    private fun pauseNow() {
        if (paused) return
        paused = true
        handler.removeCallbacks(tick)
        if (playing) track?.pause()
    }

    private fun resumeNow() {
        if (!paused) return
        paused = false
        if (playing) track?.play()
        tick()
    }

    private fun setSpeedNow(value: Float) {
        if (value == speed) return
        speed = value
        track?.playbackParams = params()
    }

    private fun params() = PlaybackParams().setSpeed(speed).setPitch(1f)

    private fun openTrack() = AudioTrack.Builder()
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
        )
        .setAudioFormat(
            AudioFormat.Builder()
                .setSampleRate(PcmClip.RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()
        )
        .setBufferSizeInBytes(BUFFER_FRAMES * 2)
        .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_POWER_SAVING)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()
        .apply {
            // By default nothing sounds until the whole buffer has been filled.
            setStartThresholdInFrames(PcmClip.RATE / 20)
            if (speed != 1f) playbackParams = params()
        }

    private fun head(track: AudioTrack) = track.playbackHeadPosition.toLong() and 0xffffffffL

    // Listening time of that many frames.
    private fun ms(frames: Long) = frames * 1000.0 / PcmClip.RATE / speed

    private fun frames(ms: Double) = (ms * PcmClip.RATE / 1000 * speed).roundToInt()

    private fun tick() {
        handler.removeCallbacks(tick)
        if (session == NONE) return
        try {
            val track = track ?: openTrack().also { track = it }
            fill(track)
            if (!playing && !paused && written > 0) {
                track.play()
                playing = true
            }
            val head = head(track)
            report(head)
            if (!paused) nextTick(head)?.let { handler.postDelayed(tick, it) }
        } catch (e: Exception) {
            Log.e(TAG, "Playback failed", e)
            val failed = session
            abortNow()
            onEvent("error", failed, -1, 0)
        }
    }

    private fun fill(track: AudioTrack) {
        while (true) {
            if (silenceLeft > 0) {
                val n = write(track, silence, 0, minOf(silenceLeft, silence.size))
                silenceLeft -= n
                if (n == 0) return
                continue
            }
            val item = writing
            if (item == null) {
                val next = queue.removeFirstOrNull() ?: break
                silenceLeft = silenceBefore(track)
                val start = written + silenceLeft
                writing = next
                offset = 0
                played.addLast(Played(next.index, start, start + next.clip.samples.size))
                continue
            }
            val samples = item.clip.samples
            if (offset < samples.size) {
                val n = write(track, samples, offset, samples.size - offset)
                offset += n
                if (n == 0) return
            }
            if (offset == samples.size) {
                writing = null
                gapMs = item.gapMs
                lastEnd = written
                lastEndedAt = 0
                tailWritten = false
            }
        }
        // The mixer leaves the last samples of a track in its buffer until more
        // follow, and the end of the sentence would neither sound nor show.
        if (!tailWritten && lastEnd > 0 && ms(written - head(track)) < TAIL_MS * 2) {
            tailWritten = true
            silenceLeft = frames(TAIL_MS)
            fill(track)
        }
    }

    private fun write(track: AudioTrack, samples: ShortArray, from: Int, count: Int): Int {
        val n = track.write(samples, from, count, AudioTrack.WRITE_NON_BLOCKING)
        check(n >= 0) { "AudioTrack.write: $n" }
        written += n
        return n
    }

    // What is left of the pause after the previous sentence: some may have been
    // heard already, or be on its way.
    private fun silenceBefore(track: AudioTrack): Int {
        if (lastEnd == 0L) return 0
        val passed = if (lastEndedAt == 0L) ms(written - lastEnd)
            else SystemClock.uptimeMillis() - lastEndedAt + ms(written - head(track))
        return frames(gapMs - passed).coerceAtLeast(0)
    }

    private fun report(head: Long) {
        while (true) {
            val next = played.firstOrNull() ?: break
            if (!next.announced && next.start <= head) {
                next.announced = true
                current = next
                onEvent("chunk-start", session, next.index, 0)
            }
            if (!next.announced || next.end > head) break
            played.removeFirst()
            lastEndedAt = if (next.end == lastEnd) SystemClock.uptimeMillis() else 0
        }
        if (!ending || played.isNotEmpty() || queue.isNotEmpty() || writing != null) return
        val ended = session
        session = NONE
        ending = false
        current = null
        onEvent("session-end", ended, -1, 0)
    }

    // When there is next something to do: a sentence starts or ends, or half the
    // buffer has played and there is more to write.
    private fun nextTick(head: Long): Long? {
        val times = mutableListOf<Double>()
        played.firstOrNull()?.let { times += ms((if (it.announced) it.end else it.start) - head) }
        val buffered = ms(written - head)
        if (writing != null || silenceLeft > 0) times += buffered / 2
        else if (!tailWritten && lastEnd > 0) times += buffered - TAIL_MS
        return times.minOrNull()?.toLong()?.plus(1)?.coerceAtLeast(MIN_TICK_MS)
    }

    // The head counts what the mixer took, ahead of the sound by the latency of
    // the output, which the timestamp knows.
    private fun positionNow(): Position {
        val track = track
        val sentence = current
        if (track == null || sentence == null) return Position(-1, 0, false)
        val head = head(track)
        var heard = head - frames(DEFAULT_LATENCY_MS)
        if (track.getTimestamp(timestamp)) {
            val since = if (paused) 0.0 else (System.nanoTime() - timestamp.nanoTime) / 1e6
            heard = (timestamp.framePosition + frames(since)).coerceIn(head - frames(MAX_LATENCY_MS), head)
        }
        return Position(sentence.index, ms(minOf(heard, sentence.end) - sentence.start).times(speed).toLong(), !paused)
    }

    private companion object {
        const val TAG = "PcmPlayer"
        const val NONE = 0L
        const val BUFFER_FRAMES = PcmClip.RATE * 6
        // More than the mixer takes at once, at any speed.
        const val TAIL_MS = 100.0
        const val MIN_TICK_MS = 5L
        const val FADE_OUT_MS = 200L
        const val DEFAULT_LATENCY_MS = 100.0
        const val MAX_LATENCY_MS = 1000.0
    }
}
