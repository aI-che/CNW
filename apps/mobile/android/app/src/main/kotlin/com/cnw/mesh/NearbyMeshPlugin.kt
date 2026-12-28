package com.cnw.mesh

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.nearby.Nearby
import com.google.android.gms.nearby.connection.AdvertisingOptions
import com.google.android.gms.nearby.connection.ConnectionInfo
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback
import com.google.android.gms.nearby.connection.ConnectionResolution
import com.google.android.gms.nearby.connection.ConnectionsClient
import com.google.android.gms.nearby.connection.ConnectionsStatusCodes
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo
import com.google.android.gms.nearby.connection.DiscoveryOptions
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback
import com.google.android.gms.nearby.connection.Payload
import com.google.android.gms.nearby.connection.PayloadCallback
import com.google.android.gms.nearby.connection.PayloadTransferUpdate
import com.google.android.gms.nearby.connection.Strategy
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.embedding.engine.plugins.activity.ActivityAware
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.PluginRegistry
import java.util.concurrent.ConcurrentHashMap

/**
 * Offline Android mesh plugin powered by Google Nearby Connections
 * (`com.google.android.gms:play-services-nearby`, [ConnectionsClient],
 * [Strategy.P2P_CLUSTER]).
 *
 * Enables modemless, internetless BLE + Wi-Fi Direct discovery and
 * bidirectional binary packet exchange (`Payload.fromBytes`) between real
 * Android ULAK devices with automatic connection acceptance and reconnect retry.
 */
class NearbyMeshPlugin :
    FlutterPlugin,
    ActivityAware,
    PluginRegistry.RequestPermissionsResultListener,
    MethodChannel.MethodCallHandler,
    EventChannel.StreamHandler {

    companion object {
        private const val METHOD_CHANNEL = "com.cnw.mesh/nearby_mesh"
        private const val EVENT_CHANNEL = "com.cnw.mesh/nearby_mesh_events"
        private const val SERVICE_ID = "com.cnw.mesh.ULAK_NEARBY_V1"
        private const val REQUEST_CODE_MESH_PERMISSIONS = 41235
        private const val RETRY_DELAY_MS = 2500L
        private const val MAX_RECONNECT_ATTEMPTS = 3
    }

    private lateinit var appContext: Context
    private lateinit var methodChannel: MethodChannel
    private lateinit var eventChannel: EventChannel

    private var activity: Activity? = null
    private var activityBinding: ActivityPluginBinding? = null
    private var connectionsClient: ConnectionsClient? = null
    private var eventSink: EventChannel.EventSink? = null
    private var pendingPermissionResult: MethodChannel.Result? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val connectedEndpoints = ConcurrentHashMap<String, String>()
    private val discoveredEndpoints = ConcurrentHashMap<String, String>()
    private val reconnectAttempts = ConcurrentHashMap<String, Int>()

    private var localEndpointName: String = "ULAK-${Build.MODEL}"
    private var meshWanted = false
    private var isAdvertising = false
    private var isDiscovering = false
    private var lastErrorMessage: String? = null

    private fun client(): ConnectionsClient {
        val current = connectionsClient
        if (current != null) return current
        val act = activity
        val created = if (act != null) {
            Nearby.getConnectionsClient(act)
        } else {
            Nearby.getConnectionsClient(appContext)
        }
        connectionsClient = created
        return created
    }

    private val payloadCallback = object : PayloadCallback() {
        override fun onPayloadReceived(endpointId: String, payload: Payload) {
            if (payload.type != Payload.Type.BYTES) return
            val bytes = payload.asBytes() ?: return
            if (bytes.isEmpty()) return

            mainHandler.post {
                eventSink?.success(
                    mapOf(
                        "event" to "packetReceived",
                        "endpointId" to endpointId,
                        "payload" to bytes,
                    )
                )
            }
        }

        override fun onPayloadTransferUpdate(
            endpointId: String,
            update: PayloadTransferUpdate,
        ) {
            // Byte payloads arrive completely in onPayloadReceived.
        }
    }

    private val connectionLifecycleCallback = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(endpointId: String, info: ConnectionInfo) {
            discoveredEndpoints[endpointId] = info.endpointName
            client()
                .acceptConnection(endpointId, payloadCallback)
                .addOnFailureListener { err ->
                    lastErrorMessage = "Bağlantı kabul hatası: ${err.message}"
                    emitStatusChanged()
                }
        }

        override fun onConnectionResult(endpointId: String, result: ConnectionResolution) {
            when (result.status.statusCode) {
                ConnectionsStatusCodes.STATUS_OK -> {
                    val name = discoveredEndpoints[endpointId] ?: "ULAK-$endpointId"
                    connectedEndpoints[endpointId] = name
                    reconnectAttempts.remove(endpointId)
                    lastErrorMessage = null
                    emitPeersChanged()
                    emitStatusChanged()
                }
                else -> {
                    connectedEndpoints.remove(endpointId)
                    emitPeersChanged()
                    scheduleReconnectIfNeeded(endpointId)
                }
            }
        }

        override fun onDisconnected(endpointId: String) {
            connectedEndpoints.remove(endpointId)
            emitPeersChanged()
            emitStatusChanged()
            scheduleReconnectIfNeeded(endpointId)
        }
    }

    private val endpointDiscoveryCallback = object : EndpointDiscoveryCallback() {
        override fun onEndpointFound(endpointId: String, info: DiscoveredEndpointInfo) {
            discoveredEndpoints[endpointId] = info.endpointName
            if (connectedEndpoints.containsKey(endpointId)) return
            reconnectAttempts.remove(endpointId)
            requestConnectionTo(endpointId)
        }

        override fun onEndpointLost(endpointId: String) {
            discoveredEndpoints.remove(endpointId)
            reconnectAttempts.remove(endpointId)
            if (connectedEndpoints.remove(endpointId) != null) {
                emitPeersChanged()
                emitStatusChanged()
            }
        }
    }

    private fun requestConnectionTo(endpointId: String) {
        if (!meshWanted || connectedEndpoints.containsKey(endpointId)) return
        client()
            .requestConnection(
                localEndpointName,
                endpointId,
                connectionLifecycleCallback,
            )
            .addOnFailureListener {
                scheduleReconnectIfNeeded(endpointId)
            }
    }

    private fun scheduleReconnectIfNeeded(endpointId: String) {
        if (!meshWanted) return
        val attempts = (reconnectAttempts[endpointId] ?: 0) + 1
        if (attempts > MAX_RECONNECT_ATTEMPTS) {
            reconnectAttempts.remove(endpointId)
            return
        }
        reconnectAttempts[endpointId] = attempts
        mainHandler.postDelayed({
            if (!meshWanted || connectedEndpoints.containsKey(endpointId)) return@postDelayed
            if (discoveredEndpoints.containsKey(endpointId)) {
                requestConnectionTo(endpointId)
            }
            if (!isAdvertising) startAdvertisingInternal()
            if (!isDiscovering) startDiscoveryInternal()
        }, RETRY_DELAY_MS * attempts)
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        appContext = binding.applicationContext

        methodChannel = MethodChannel(binding.binaryMessenger, METHOD_CHANNEL)
        methodChannel.setMethodCallHandler(this)

        eventChannel = EventChannel(binding.binaryMessenger, EVENT_CHANNEL)
        eventChannel.setStreamHandler(this)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        stopMeshInternal()
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
    }

    override fun onAttachedToActivity(binding: ActivityPluginBinding) {
        activity = binding.activity
        activityBinding = binding
        connectionsClient = Nearby.getConnectionsClient(binding.activity)
        binding.addRequestPermissionsResultListener(this)
    }

    override fun onDetachedFromActivityForConfigChanges() {
        activityBinding?.removeRequestPermissionsResultListener(this)
        activityBinding = null
        activity = null
    }

    override fun onReattachedToActivityForConfigChanges(binding: ActivityPluginBinding) {
        onAttachedToActivity(binding)
    }

    override fun onDetachedFromActivity() {
        activityBinding?.removeRequestPermissionsResultListener(this)
        activityBinding = null
        activity = null
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
        emitPeersChanged()
        emitStatusChanged()
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "requestPermissions" -> requestMeshPermissions(result)
            "hasPermissions" -> result.success(getMissingPermissions().isEmpty())
            "startMesh" -> {
                val name = call.argument<String>("endpointName")
                if (!name.isNullOrBlank()) {
                    localEndpointName = name
                }
                startMesh(result)
            }
            "stopMesh" -> {
                stopMeshInternal()
                result.success(true)
            }
            "setSurvivalMode" -> {
                val enabled = call.argument<Boolean>("enabled") ?: false
                if (enabled) {
                    if (isDiscovering) {
                        client().stopDiscovery()
                        isDiscovering = false
                    }
                } else if (meshWanted && !isDiscovering && getMissingPermissions().isEmpty()) {
                    startDiscoveryInternal()
                }
                emitStatusChanged()
                result.success(true)
            }
            "sendPacket" -> {
                val endpointId = call.argument<String>("endpointId")
                val payload = call.argument<ByteArray>("payload")
                if (endpointId.isNullOrBlank() || payload == null || payload.isEmpty()) {
                    result.success(false)
                } else {
                    sendToEndpoint(endpointId, payload, result)
                }
            }
            "broadcastPacket" -> {
                val payload = call.argument<ByteArray>("payload")
                if (payload == null || payload.isEmpty()) {
                    result.success(0)
                } else {
                    broadcastToAll(payload, result)
                }
            }
            else -> result.notImplemented()
        }
    }

    private fun requiredPermissions(): Array<String> {
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_ADVERTISE,
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.NEARBY_WIFI_DEVICES,
                Manifest.permission.ACCESS_FINE_LOCATION,
            )
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> arrayOf(
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_ADVERTISE,
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.ACCESS_FINE_LOCATION,
            )
            else -> arrayOf(
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION,
            )
        }
    }

    private fun getMissingPermissions(): List<String> {
        return requiredPermissions().filter { perm ->
            ContextCompat.checkSelfPermission(appContext, perm) !=
                PackageManager.PERMISSION_GRANTED
        }
    }

    private fun requestMeshPermissions(result: MethodChannel.Result) {
        val missing = getMissingPermissions()
        if (missing.isEmpty()) {
            lastErrorMessage = null
            emitStatusChanged()
            result.success(true)
            return
        }
        val act = activity
        if (act == null) {
            lastErrorMessage = "Aktivite hazır değil (izin istenemedi)"
            emitStatusChanged()
            result.success(false)
            return
        }
        pendingPermissionResult?.success(false)
        pendingPermissionResult = result
        ActivityCompat.requestPermissions(
            act,
            missing.toTypedArray(),
            REQUEST_CODE_MESH_PERMISSIONS,
        )
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ): Boolean {
        if (requestCode != REQUEST_CODE_MESH_PERMISSIONS) return false
        val allGranted = grantResults.isNotEmpty() &&
            grantResults.all { it == PackageManager.PERMISSION_GRANTED }
        lastErrorMessage = if (allGranted) null else "Eksik Nearby/BLE izinleri"
        emitStatusChanged()
        pendingPermissionResult?.success(allGranted)
        pendingPermissionResult = null
        return true
    }

    private fun startMesh(result: MethodChannel.Result) {
        val missing = getMissingPermissions()
        if (missing.isNotEmpty()) {
            lastErrorMessage = "Eksik izinler: ${missing.joinToString { it.substringAfterLast('.') }}"
            emitStatusChanged()
            result.error("PERMISSIONS_MISSING", lastErrorMessage, missing)
            return
        }

        meshWanted = true
        lastErrorMessage = null
        startAdvertisingInternal()
        startDiscoveryInternal()
        emitStatusChanged()
        result.success(true)
    }

    private fun startAdvertisingInternal() {
        if (isAdvertising) return
        val options = AdvertisingOptions.Builder()
            .setStrategy(Strategy.P2P_CLUSTER)
            .build()
        client()
            .startAdvertising(
                localEndpointName,
                SERVICE_ID,
                connectionLifecycleCallback,
                options,
            )
            .addOnSuccessListener {
                isAdvertising = true
                lastErrorMessage = null
                emitStatusChanged()
            }
            .addOnFailureListener { err ->
                isAdvertising = false
                lastErrorMessage = "Yayın başlatılamadı: ${err.message}"
                emitStatusChanged()
            }
    }

    private fun startDiscoveryInternal() {
        if (isDiscovering) return
        val options = DiscoveryOptions.Builder()
            .setStrategy(Strategy.P2P_CLUSTER)
            .build()
        client()
            .startDiscovery(
                SERVICE_ID,
                endpointDiscoveryCallback,
                options,
            )
            .addOnSuccessListener {
                isDiscovering = true
                lastErrorMessage = null
                emitStatusChanged()
            }
            .addOnFailureListener { err ->
                isDiscovering = false
                lastErrorMessage = "Tarama başlatılamadı: ${err.message}"
                emitStatusChanged()
            }
    }

    private fun stopMeshInternal() {
        meshWanted = false
        mainHandler.removeCallbacksAndMessages(null)
        try {
            if (isAdvertising) client().stopAdvertising()
            if (isDiscovering) client().stopDiscovery()
            client().stopAllEndpoints()
        } catch (_: Exception) {
        }
        isAdvertising = false
        isDiscovering = false
        connectedEndpoints.clear()
        discoveredEndpoints.clear()
        reconnectAttempts.clear()
        emitPeersChanged()
        emitStatusChanged()
    }

    private fun sendToEndpoint(
        endpointId: String,
        payload: ByteArray,
        result: MethodChannel.Result,
    ) {
        if (!connectedEndpoints.containsKey(endpointId)) {
            result.success(false)
            return
        }
        client()
            .sendPayload(endpointId, Payload.fromBytes(payload))
            .addOnSuccessListener { result.success(true) }
            .addOnFailureListener { result.success(false) }
    }

    private fun broadcastToAll(payload: ByteArray, result: MethodChannel.Result) {
        val targets = connectedEndpoints.keys.toList()
        if (targets.isEmpty()) {
            result.success(0)
            return
        }
        client()
            .sendPayload(targets, Payload.fromBytes(payload))
            .addOnSuccessListener { result.success(targets.size) }
            .addOnFailureListener { result.success(0) }
    }

    private fun emitPeersChanged() {
        val serialized = connectedEndpoints.entries.map { (id, name) ->
            mapOf(
                "endpointId" to id,
                "name" to name,
            )
        }
        mainHandler.post {
            eventSink?.success(
                mapOf(
                    "event" to "peersChanged",
                    "peers" to serialized,
                )
            )
        }
    }

    private fun emitStatusChanged() {
        val message = when {
            lastErrorMessage != null -> lastErrorMessage!!
            isAdvertising && isDiscovering -> "Aktif (P2P_CLUSTER • Yayın + Tarama)"
            isAdvertising -> "Aktif (Yayın)"
            isDiscovering -> "Aktif (Tarama)"
            meshWanted -> "Başlatılıyor..."
            else -> "Beklemede"
        }
        mainHandler.post {
            eventSink?.success(
                mapOf(
                    "event" to "statusChanged",
                    "advertising" to isAdvertising,
                    "discovering" to isDiscovering,
                    "connectedCount" to connectedEndpoints.size,
                    "message" to message,
                    "error" to lastErrorMessage,
                )
            )
        }
    }
}
