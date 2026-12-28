package com.cnw.mesh

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.NetworkInfo
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pDevice
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.os.Handler
import android.os.Looper
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android Wi-Fi Direct (WifiP2pManager) bridge for CNW Flutter Mesh Transport.
 *
 * Responsibilities:
 * - Peer discovery via [WifiP2pManager.discoverPeers] and [BroadcastReceiver].
 * - Group negotiation (`connect`) and TCP socket server/client exchange on port [MESH_PORT].
 * - Streams 4-byte uint32 BE length-prefixed binary packet batches between peers
 *   and forwards received frames to Flutter via [EventChannel].
 */
class WifiDirectPlugin : FlutterPlugin, MethodChannel.MethodCallHandler, EventChannel.StreamHandler {

    companion object {
        private const val METHOD_CHANNEL = "com.cnw.mesh/wifi_direct"
        private const val EVENT_CHANNEL = "com.cnw.mesh/wifi_direct_events"
        private const val MESH_PORT = 8988
        private const val SOCKET_TIMEOUT_MS = 8000
        private const val MAX_BATCH_BYTES = 1024 * 1024 // 1 MiB safety cap
    }

    private lateinit var appContext: Context
    private lateinit var methodChannel: MethodChannel
    private lateinit var eventChannel: EventChannel

    private var wifiP2pManager: WifiP2pManager? = null
    private var wifiP2pChannel: WifiP2pManager.Channel? = null
    private var eventSink: EventChannel.EventSink? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor: ExecutorService = Executors.newCachedThreadPool()
    private val isReceiverRegistered = AtomicBoolean(false)
    private val isServerRunning = AtomicBoolean(false)

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var groupOwnerAddress: InetAddress? = null

    private val discoveredPeers = mutableListOf<WifiP2pDevice>()

    private val p2pReceiver = object : BroadcastReceiver() {
        @SuppressLint("MissingPermission")
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                    val manager = wifiP2pManager ?: return
                    val channel = wifiP2pChannel ?: return
                    manager.requestPeers(channel) { peerList ->
                        discoveredPeers.clear()
                        discoveredPeers.addAll(peerList.deviceList)
                        emitPeersChanged(discoveredPeers)
                    }
                }

                WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                    val manager = wifiP2pManager ?: return
                    val channel = wifiP2pChannel ?: return
                    @Suppress("DEPRECATION")
                    val networkInfo = intent.getParcelableExtra<NetworkInfo>(
                        WifiP2pManager.EXTRA_NETWORK_INFO
                    )
                    if (networkInfo?.isConnected == true) {
                        manager.requestConnectionInfo(channel) { info: WifiP2pInfo ->
                            handleConnectionInfo(info)
                        }
                    } else {
                        groupOwnerAddress = null
                    }
                }
            }
        }
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        appContext = binding.applicationContext
        methodChannel = MethodChannel(binding.binaryMessenger, METHOD_CHANNEL)
        methodChannel.setMethodCallHandler(this)

        eventChannel = EventChannel(binding.binaryMessenger, EVENT_CHANNEL)
        eventChannel.setStreamHandler(this)

        wifiP2pManager = appContext.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
        wifiP2pChannel = wifiP2pManager?.initialize(appContext, Looper.getMainLooper(), null)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        stopDiscoveryInternal()
        stopSocketServer()
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
        ioExecutor.shutdownNow()
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "startDiscovery" -> startDiscovery(result)
            "stopDiscovery" -> {
                stopDiscoveryInternal()
                result.success(null)
            }
            "connectPeer" -> {
                val peerAddress = call.argument<String>("peerAddress")
                if (peerAddress.isNullOrBlank()) {
                    result.error("INVALID_ARGS", "peerAddress is required", null)
                } else {
                    connectToPeer(peerAddress, result)
                }
            }
            "sendPacket" -> {
                val peerAddress = call.argument<String>("peerAddress")
                val payload = call.argument<ByteArray>("payload")
                if (peerAddress.isNullOrBlank() || payload == null || payload.isEmpty()) {
                    result.error("INVALID_ARGS", "peerAddress and non-empty payload are required", null)
                } else {
                    sendPacketAsync(peerAddress, payload, result)
                }
            }
            else -> result.notImplemented()
        }
    }

    @SuppressLint("MissingPermission")
    private fun startDiscovery(result: MethodChannel.Result) {
        val manager = wifiP2pManager
        val channel = wifiP2pChannel
        if (manager == null || channel == null) {
            result.error("UNAVAILABLE", "Wi-Fi Direct is not supported on this device", null)
            return
        }

        registerReceiverIfNeeded()
        startSocketServerIfNeeded()

        manager.discoverPeers(channel, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                result.success(true)
            }

            override fun onFailure(reason: Int) {
                result.error("DISCOVERY_FAILED", "WifiP2pManager.discoverPeers failed (code=$reason)", null)
            }
        })
    }

    private fun stopDiscoveryInternal() {
        val manager = wifiP2pManager
        val channel = wifiP2pChannel
        if (manager != null && channel != null) {
            manager.stopPeerDiscovery(channel, null)
        }
        if (isReceiverRegistered.compareAndSet(true, false)) {
            try {
                appContext.unregisterReceiver(p2pReceiver)
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun connectToPeer(peerAddress: String, result: MethodChannel.Result) {
        val manager = wifiP2pManager
        val channel = wifiP2pChannel
        if (manager == null || channel == null) {
            result.error("UNAVAILABLE", "Wi-Fi Direct unavailable", null)
            return
        }

        val config = WifiP2pConfig().apply {
            deviceAddress = peerAddress
        }
        manager.connect(channel, config, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                result.success(true)
            }

            override fun onFailure(reason: Int) {
                result.error("CONNECT_FAILED", "WifiP2pManager.connect failed (code=$reason)", null)
            }
        })
    }

    private fun handleConnectionInfo(info: WifiP2pInfo) {
        if (!info.groupFormed) return
        groupOwnerAddress = info.groupOwnerAddress
        if (info.isGroupOwner) {
            startSocketServerIfNeeded()
        }
    }

    private fun startSocketServerIfNeeded() {
        if (!isServerRunning.compareAndSet(false, true)) return
        ioExecutor.execute {
            try {
                val server = ServerSocket(MESH_PORT)
                serverSocket = server
                while (isServerRunning.get() && !server.isClosed) {
                    val client = server.accept()
                    ioExecutor.execute { handleIncomingClient(client) }
                }
            } catch (_: IOException) {
                // Socket closed cleanly on shutdown.
            } finally {
                isServerRunning.set(false)
            }
        }
    }

    private fun stopSocketServer() {
        isServerRunning.set(false)
        try {
            serverSocket?.close()
        } catch (_: IOException) {
        }
        serverSocket = null
    }

    private fun handleIncomingClient(socket: Socket) {
        socket.use { client ->
            client.soTimeout = SOCKET_TIMEOUT_MS
            val peerIp = client.inetAddress?.hostAddress ?: "wfd-peer"
            try {
                val input = DataInputStream(client.getInputStream())
                val batchLength = input.readInt()
                if (batchLength <= 0 || batchLength > MAX_BATCH_BYTES) return
                val payload = ByteArray(batchLength)
                input.readFully(payload)

                mainHandler.post {
                    eventSink?.success(
                        mapOf(
                            "event" to "packetReceived",
                            "peerAddress" to peerIp,
                            "payload" to payload
                        )
                    )
                }
            } catch (_: IOException) {
                // Incomplete or dropped P2P connection; caller will retry via SCF queue.
            }
        }
    }

    private fun sendPacketAsync(peerAddress: String, payload: ByteArray, result: MethodChannel.Result) {
        val targetHost = groupOwnerAddress?.hostAddress
        if (targetHost == null) {
            // Attempt P2P group connection so subsequent sync bursts succeed.
            val manager = wifiP2pManager
            val channel = wifiP2pChannel
            if (manager != null && channel != null) {
                @SuppressLint("MissingPermission")
                val config = WifiP2pConfig().apply { deviceAddress = peerAddress }
                try {
                    manager.connect(channel, config, null)
                } catch (_: SecurityException) {
                }
            }
            result.success(false)
            return
        }

        ioExecutor.execute {
            var success = false
            try {
                Socket().use { socket ->
                    socket.connect(InetSocketAddress(targetHost, MESH_PORT), SOCKET_TIMEOUT_MS)
                    val output = DataOutputStream(socket.getOutputStream())
                    output.writeInt(payload.size)
                    output.write(payload)
                    output.flush()
                    success = true
                }
            } catch (_: IOException) {
                success = false
            }

            mainHandler.post {
                result.success(success)
            }
        }
    }

    private fun registerReceiverIfNeeded() {
        if (!isReceiverRegistered.compareAndSet(false, true)) return
        val filter = IntentFilter().apply {
            addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION)
        }
        appContext.registerReceiver(p2pReceiver, filter)
    }

    private fun emitPeersChanged(peers: List<WifiP2pDevice>) {
        val serialized = peers.map { device ->
            mapOf(
                "deviceAddress" to device.deviceAddress,
                "deviceName" to device.deviceName,
                "status" to device.status
            )
        }
        mainHandler.post {
            eventSink?.success(
                mapOf(
                    "event" to "peersChanged",
                    "peers" to serialized
                )
            )
        }
    }
}
