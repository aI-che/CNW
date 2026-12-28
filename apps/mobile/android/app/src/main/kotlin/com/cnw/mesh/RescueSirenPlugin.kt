package com.cnw.mesh

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * Native Android acoustic rescue whistle plugin (`com.cnw.mesh/rescue_siren`).
 *
 * Routes a high-frequency 3200 Hz Morse SOS tone directly to
 * [AudioManager.STREAM_ALARM] at maximum volume (bypassing silent/vibrate
 * ringer modes), and restores the user's previous alarm volume when stopped.
 */
class RescueSirenPlugin : FlutterPlugin, MethodChannel.MethodCallHandler {
    private lateinit var channel: MethodChannel
    private var context: Context? = null
    private var savedAlarmVolume: Int? = null

    @Volatile
    private var activeTrack: AudioTrack? = null

    @Volatile
    private var playThread: Thread? = null

    @Volatile
    private var stopRequested: Boolean = false

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        channel = MethodChannel(binding.binaryMessenger, CHANNEL_NAME)
        channel.setMethodCallHandler(this)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        stopActiveTone()
        restoreAlarmVolume()
        channel.setMethodCallHandler(null)
        context = null
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "saveAndMaximizeVolume" -> {
                val ok = saveAndMaximizeAlarmVolume()
                result.success(ok)
            }
            "playSosBurst" -> {
                val durationMs = (call.argument<Number>("durationMs")?.toInt() ?: 5000)
                    .coerceIn(500, 15000)
                val frequencyHz = (call.argument<Number>("frequencyHz")?.toInt() ?: 3200)
                    .coerceIn(1000, 6000)
                playSosBurst(durationMs, frequencyHz)
                result.success(true)
            }
            "stopTone" -> {
                stopActiveTone()
                result.success(true)
            }
            "restoreVolume" -> {
                stopActiveTone()
                restoreAlarmVolume()
                result.success(true)
            }
            else -> result.notImplemented()
        }
    }

    private fun saveAndMaximizeAlarmVolume(): Boolean {
        val ctx = context ?: return false
        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
        if (savedAlarmVolume == null) {
            savedAlarmVolume = audioManager.getStreamVolume(AudioManager.STREAM_ALARM)
        }
        val maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_ALARM)
        audioManager.setStreamVolume(AudioManager.STREAM_ALARM, maxVol, 0)
        return true
    }

    private fun restoreAlarmVolume() {
        val prev = savedAlarmVolume ?: return
        val ctx = context ?: return
        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        try {
            audioManager.setStreamVolume(AudioManager.STREAM_ALARM, prev, 0)
        } finally {
            savedAlarmVolume = null
        }
    }

    private fun playSosBurst(durationMs: Int, frequencyHz: Int) {
        stopActiveTone()
        stopRequested = false

        val pcm = synthesizeSosPcm(durationMs = durationMs, frequencyHz = frequencyHz)
        val thread = Thread {
            val minBuf = AudioTrack.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            val byteSize = pcm.size * 2
            val bufferSize = maxOf(minBuf, byteSize)

            val track = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build()
                )
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(bufferSize)
                .build()

            activeTrack = track
            try {
                if (stopRequested) return@Thread
                track.write(pcm, 0, pcm.size)
                track.play()
                val endAt = System.currentTimeMillis() + durationMs
                while (!stopRequested && System.currentTimeMillis() < endAt) {
                    Thread.sleep(25)
                }
            } catch (_: InterruptedException) {
                // Stopped cleanly.
            } catch (_: IllegalStateException) {
                // Track already stopped/released.
            } finally {
                try {
                    if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                        track.stop()
                    }
                } catch (_: Exception) {
                }
                try {
                    track.release()
                } catch (_: Exception) {
                }
                if (activeTrack === track) {
                    activeTrack = null
                }
            }
        }
        playThread = thread
        thread.start()
    }

    private fun stopActiveTone() {
        stopRequested = true
        val track = activeTrack
        activeTrack = null
        if (track != null) {
            try {
                if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                    track.stop()
                }
            } catch (_: Exception) {
            }
            try {
                track.release()
            } catch (_: Exception) {
            }
        }
        playThread?.interrupt()
        playThread = null
    }

    /**
     * Synthesizes a 3200 Hz sine wave modulated in international Morse SOS
     * rhythm (`... --- ...`) over [durationMs] milliseconds.
     */
    private fun synthesizeSosPcm(durationMs: Int, frequencyHz: Int): ShortArray {
        val totalSamples = (SAMPLE_RATE.toLong() * durationMs / 1000L).toInt()
        val samples = ShortArray(totalSamples)

        // International Morse SOS:
        // S: dot(1), gap(1), dot(1), gap(1), dot(1)
        // letter gap(3)
        // O: dash(3), gap(1), dash(3), gap(1), dash(3)
        // letter gap(3)
        // S: dot(1), gap(1), dot(1), gap(1), dot(1)
        // word gap(5) -> total 32 units
        val pattern = intArrayOf(
            1, -1, 1, -1, 1, -3,
            3, -1, 3, -1, 3, -3,
            1, -1, 1, -1, 1, -5,
        )
        val unitMs = if (durationMs <= 3200) 90 else 140
        val unitSamples = (SAMPLE_RATE * unitMs) / 1000
        val rampSamples = min((SAMPLE_RATE * 5) / 1000, unitSamples / 4)
        val angularFreq = 2.0 * PI * frequencyHz / SAMPLE_RATE

        var cursor = 0
        var pIdx = 0
        while (cursor < totalSamples) {
            val step = pattern[pIdx % pattern.size]
            pIdx++
            val isTone = step > 0
            val segLen = min(kotlin.math.abs(step) * unitSamples, totalSamples - cursor)
            if (isTone) {
                for (i in 0 until segLen) {
                    val env = when {
                        i < rampSamples -> i.toDouble() / rampSamples
                        i > segLen - rampSamples -> (segLen - i).toDouble() / rampSamples
                        else -> 1.0
                    }
                    val sample = (sin(angularFreq * (cursor + i)) * Short.MAX_VALUE * 0.95 * env)
                        .toInt()
                        .coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
                    samples[cursor + i] = sample.toShort()
                }
            }
            cursor += segLen
        }
        return samples
    }

    companion object {
        private const val CHANNEL_NAME = "com.cnw.mesh/rescue_siren"
        private const val SAMPLE_RATE = 22050
    }
}
