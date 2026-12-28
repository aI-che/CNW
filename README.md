# CNW · Disaster mesh prototype

CNW explores how phones might relay short SOS and safety messages when the sender has no internet connection. A nearby peer can forward a packet until it reaches a gateway. The gateway submits it to a local API and the map displays the event.

**Research prototype.** Simulated delivery does not establish real radio range, availability or suitability for emergency response. Use synthetic data in a controlled environment. Do not rely on CNW for emergency assistance.

## Run the desktop demo

Use Node.js 24 and npm. The backend uses Node's built-in SQLite support. From the repository root, install the workspace packages and build the shared protocol first.

```sh
npm ci
npm run build:protocol
```

Run each command in its own terminal from the root.

```sh
HOST=127.0.0.1 CNW_DB_PATH=:memory: npm run dev --workspace=@cnw/backend
npm run dev --workspace=@cnw/web-map -- --host 127.0.0.1
npm run dev --workspace=@cnw/simulator -- --host 127.0.0.1
```

1. Check [gateway health](http://127.0.0.1:4000/api/v1/health).
2. Open the [simulator](http://127.0.0.1:5174) and run a scenario. Inspect the nodes and watch how relay paths change.
3. Open the [event map](http://127.0.0.1:5173) to inspect events sent to the gateway. External map tiles may require internet access.

The in-memory database resets when the backend stops. The optional Hatay CSV demo requires a separate file at `data/hatay-disaster-feed.csv`. Local incident data is excluded. The CSV tests create their own temporary fixtures.

## Source guide

| Workspace | Purpose |
| --- | --- |
| `packages/protocol` | Binary codec, Ed25519 signatures, fragmentation, duplicate suppression and relay queues |
| `apps/backend` | Fastify gateway, SQLite persistence, WebSocket events and optional notifications |
| `apps/simulator` | TypeScript mesh simulation with node movement, congestion and dropout scenarios |
| `apps/web-map` | React map and event inspector |
| `apps/mobile` | Flutter client, Dart protocol implementation and native Android and iOS integration code |

## Checks

After building the protocol, run the workspace tests and production builds.

```sh
npm test
npm test --workspace=@cnw/web-map
npm run build:backend
npm run build:web-map
npm run build:simulator
```

For the Flutter tests, install a compatible Flutter SDK and run these commands from the repository root.

```sh
cd apps/mobile
flutter pub get
flutter test
```

The mobile directory contains source code. Generated platform files, the Gradle wrapper binary and signing credentials are excluded. Native packaging requires local platform setup. Test BLE, Wi-Fi Direct and peer discovery on real devices before drawing conclusions from the simulator.

## Privacy and test boundaries

Keep the demo on localhost. Leave Telegram and webhook configuration unset to avoid forwarding messages. Location, contact hashes and message content can be sensitive. Packet signatures do not encrypt payloads. The predictable byte sequences in the cross-language test vectors are public test fixtures and must never be used as device credentials.
