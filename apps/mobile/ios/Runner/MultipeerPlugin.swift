import Flutter
import Foundation
import MultipeerConnectivity
import UIKit

/// iOS MultipeerConnectivity bridge matching the exact Flutter MethodChannel &
/// EventChannel contract of Android `WifiDirectPlugin.kt`.
///
/// Channels:
/// - MethodChannel: `com.cnw.mesh/wifi_direct`
///   Methods: `startDiscovery`, `stopDiscovery`, `connectPeer`, `sendPacket`
/// - EventChannel:  `com.cnw.mesh/wifi_direct_events`
///   Events:  `peersChanged`, `packetReceived`
public final class MultipeerPlugin: NSObject,
    FlutterPlugin,
    FlutterStreamHandler,
    MCSessionDelegate,
    MCNearbyServiceAdvertiserDelegate,
    MCNearbyServiceBrowserDelegate {

    private static let methodChannelName = "com.cnw.mesh/wifi_direct"
    private static let eventChannelName = "com.cnw.mesh/wifi_direct_events"
    private static let serviceType = "cnw-mesh" // Matches _cnw-mesh._tcp in Info.plist

    private var methodChannel: FlutterMethodChannel?
    private var eventChannel: FlutterEventChannel?
    private var eventSink: FlutterEventSink?

    private let localPeerId: MCPeerID
    private var session: MCSession?
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?

    private var discoveredPeers: [String: MCPeerID] = [:]
    private let stateQueue = DispatchQueue(label: "com.cnw.mesh.multipeer.state")

    public override init() {
        let hostName = UIDevice.current.name.isEmpty ? "CNW-iOS" : UIDevice.current.name
        self.localPeerId = MCPeerID(displayName: String(hostName.prefix(48)))
        super.init()
    }

    public static func register(with registrar: FlutterPluginRegistrar) {
        let instance = MultipeerPlugin()
        let methodChannel = FlutterMethodChannel(
            name: methodChannelName,
            binaryMessenger: registrar.messenger()
        )
        let eventChannel = FlutterEventChannel(
            name: eventChannelName,
            binaryMessenger: registrar.messenger()
        )
        instance.methodChannel = methodChannel
        instance.eventChannel = eventChannel
        registrar.addMethodCallDelegate(instance, channel: methodChannel)
        eventChannel.setStreamHandler(instance)
    }

    // MARK: - FlutterStreamHandler

    public func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink) -> FlutterError? {
        self.eventSink = events
        emitPeersChanged()
        return nil
    }

    public func onCancel(withArguments arguments: Any?) -> FlutterError? {
        self.eventSink = nil
        return nil
    }

    // MARK: - FlutterMethodCallHandler

    public func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
        switch call.method {
        case "startDiscovery":
            startDiscovery()
            result(true)

        case "stopDiscovery":
            stopDiscovery()
            result(nil)

        case "connectPeer":
            guard
                let args = call.arguments as? [String: Any],
                let peerAddress = args["peerAddress"] as? String,
                !peerAddress.isEmpty
            else {
                result(FlutterError(code: "INVALID_ARGS", message: "peerAddress is required", details: nil))
                return
            }
            let invited = invitePeer(peerAddress: peerAddress)
            result(invited)

        case "sendPacket":
            guard
                let args = call.arguments as? [String: Any],
                let peerAddress = args["peerAddress"] as? String,
                let payload = args["payload"] as? FlutterStandardTypedData
            else {
                result(FlutterError(code: "INVALID_ARGS", message: "peerAddress and payload are required", details: nil))
                return
            }
            let sent = sendPacket(peerAddress: peerAddress, data: payload.data)
            result(sent)

        default:
            result(FlutterMethodNotImplemented)
        }
    }

    // MARK: - Discovery & Session Management

    private func startDiscovery() {
        stopDiscovery()

        let newSession = MCSession(
            peer: localPeerId,
            securityIdentity: nil,
            encryptionPreference: .required
        )
        newSession.delegate = self
        self.session = newSession

        let newAdvertiser = MCNearbyServiceAdvertiser(
            peer: localPeerId,
            discoveryInfo: ["proto": "cnw-v1"],
            serviceType: Self.serviceType
        )
        newAdvertiser.delegate = self
        newAdvertiser.startAdvertisingPeer()
        self.advertiser = newAdvertiser

        let newBrowser = MCNearbyServiceBrowser(
            peer: localPeerId,
            serviceType: Self.serviceType
        )
        newBrowser.delegate = self
        newBrowser.startBrowsingForPeers()
        self.browser = newBrowser
    }

    private func stopDiscovery() {
        advertiser?.stopAdvertisingPeer()
        advertiser?.delegate = nil
        advertiser = nil

        browser?.stopBrowsingForPeers()
        browser?.delegate = nil
        browser = nil

        session?.disconnect()
        session?.delegate = nil
        session = nil

        stateQueue.sync {
            discoveredPeers.removeAll()
        }
        emitPeersChanged()
    }

    private func invitePeer(peerAddress: String) -> Bool {
        guard let session = self.session, let browser = self.browser else {
            return false
        }
        var target: MCPeerID?
        stateQueue.sync {
            target = discoveredPeers[peerAddress]
        }
        guard let peer = target else { return false }
        browser.invitePeer(peer, to: session, withContext: nil, timeout: 10)
        return true
    }

    private func sendPacket(peerAddress: String, data: Data) -> Bool {
        guard let session = self.session, !data.isEmpty else {
            return false
        }

        // Prefer matching connected peer; if not yet connected, initiate invite.
        if let connectedPeer = session.connectedPeers.first(where: { $0.displayName == peerAddress }) {
            do {
                try session.send(data, toPeers: [connectedPeer], with: .reliable)
                return true
            } catch {
                return false
            }
        }

        _ = invitePeer(peerAddress: peerAddress)
        return false
    }

    private func emitPeersChanged() {
        let peerPayload: [[String: Any]] = stateQueue.sync {
            let connectedNames = Set(session?.connectedPeers.map { $0.displayName } ?? [])
            return discoveredPeers.values.map { peer in
                [
                    "deviceAddress": peer.displayName,
                    "deviceName": peer.displayName,
                    "status": connectedNames.contains(peer.displayName) ? 0 : 3
                ]
            }
        }

        DispatchQueue.main.async { [weak self] in
            self?.eventSink?([
                "event": "peersChanged",
                "peers": peerPayload
            ])
        }
    }

    // MARK: - MCNearbyServiceAdvertiserDelegate

    public func advertiser(
        _ advertiser: MCNearbyServiceAdvertiser,
        didReceiveInvitationFromPeer peerID: MCPeerID,
        withContext context: Data?,
        invitationHandler: @escaping (Bool, MCSession?) -> Void
    ) {
        stateQueue.sync {
            discoveredPeers[peerID.displayName] = peerID
        }
        invitationHandler(true, session)
        emitPeersChanged()
    }

    public func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
        // Retry handled by Flutter duty-cycle restart if needed.
    }

    // MARK: - MCNearbyServiceBrowserDelegate

    public func browser(
        _ browser: MCNearbyServiceBrowser,
        foundPeer peerID: MCPeerID,
        withDiscoveryInfo info: [String: String]?
    ) {
        stateQueue.sync {
            discoveredPeers[peerID.displayName] = peerID
        }
        if let session = self.session, !session.connectedPeers.contains(peerID) {
            browser.invitePeer(peerID, to: session, withContext: nil, timeout: 10)
        }
        emitPeersChanged()
    }

    public func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
        stateQueue.sync {
            discoveredPeers.removeValue(forKey: peerID.displayName)
        }
        emitPeersChanged()
    }

    public func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
        // Handled gracefully without crashing mesh engine.
    }

    // MARK: - MCSessionDelegate

    public func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
        if state == .connected {
            stateQueue.sync {
                discoveredPeers[peerID.displayName] = peerID
            }
        }
        emitPeersChanged()
    }

    public func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
        let typed = FlutterStandardTypedData(bytes: data)
        DispatchQueue.main.async { [weak self] in
            self?.eventSink?([
                "event": "packetReceived",
                "peerAddress": peerID.displayName,
                "payload": typed
            ])
        }
    }

    public func session(
        _ session: MCSession,
        didReceive stream: InputStream,
        withName streamName: String,
        fromPeer peerID: MCPeerID
    ) {}

    public func session(
        _ session: MCSession,
        didStartReceivingResourceWithName resourceName: String,
        fromPeer peerID: MCPeerID,
        with progress: Progress
    ) {}

    public func session(
        _ session: MCSession,
        didFinishReceivingResourceWithName resourceName: String,
        fromPeer peerID: MCPeerID,
        at localURL: URL?,
        withError error: Error?
    ) {}
}
