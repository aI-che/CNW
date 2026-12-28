import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Link2,
  Map as MapIcon,
  Network,
  Pause,
  Play,
  Radio,
  RotateCcw,
  Shield,
  Signal,
  Wifi,
} from 'lucide-react';
import { getApiBaseUrl, postPacketToBackendGateway } from './bridge/gatewayBridge.js';
import { MeshCanvas } from './components/MeshCanvas.js';
import { NodeInspector } from './components/NodeInspector.js';
import {
  GatewayDeliveryRecord,
  MeshSimulation,
  SCENARIO_LIST,
  ScenarioId,
  SimMetrics,
} from './engine/index.js';

function formatSimClock(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const tenths = Math.floor((ms % 1000) / 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export const App: React.FC = () => {
  const [scenarioId, setScenarioId] = useState<ScenarioId>('hatay-antakya');
  const [isRunning, setIsRunning] = useState<boolean>(true);
  const [speed, setSpeed] = useState<number>(1);
  const [showRanges, setShowRanges] = useState<boolean>(false);
  const [showMeshEdges, setShowMeshEdges] = useState<boolean>(true);
  const [bridgeEnabled, setBridgeEnabled] = useState<boolean>(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>('#SOS-104');
  const [rightTab, setRightTab] = useState<'inspector' | 'deliveries' | 'logs'>('deliveries');
  const [renderNonce, setRenderNonce] = useState<number>(0);

  const [bridgeStats, setBridgeStats] = useState({
    sent: 0,
    ok: 0,
    failed: 0,
    lastError: '' as string,
  });

  const bridgeEnabledRef = useRef(bridgeEnabled);
  bridgeEnabledRef.current = bridgeEnabled;

  // Start virtual clock slightly in the past (-60s) so 5x speed runs stay well within backend +10m future skew window
  const simRef = useRef<MeshSimulation>(
    new MeshSimulation('hatay-antakya', {
      startEpochMs: Date.now() - 60_000,
    }),
  );

  const [metrics, setMetrics] = useState<SimMetrics>(() => simRef.current.getMetrics());
  const [deliveries, setDeliveries] = useState<GatewayDeliveryRecord[]>([]);

  const syncUiFromSim = useCallback(() => {
    const sim = simRef.current;
    setMetrics(sim.getMetrics());
    setDeliveries([...sim.gatewayDeliveries]);
  }, []);

  // Wire Live Gateway Bridge callback
  useEffect(() => {
    simRef.current.setOnGatewayDelivery((gatewayId, packet) => {
      if (!bridgeEnabledRef.current) return;
      setBridgeStats((prev) => ({ ...prev, sent: prev.sent + 1 }));
      void postPacketToBackendGateway(gatewayId, packet).then((res) => {
        setBridgeStats((prev) => ({
          ...prev,
          ok: prev.ok + (res.ok ? 1 : 0),
          failed: prev.failed + (res.ok ? 0 : 1),
          lastError: res.ok ? '' : res.error ?? 'Backend erişilemiyor',
        }));
      });
    });
  }, []);

  const handleScenarioChange = (nextId: ScenarioId) => {
    setScenarioId(nextId);
    simRef.current.loadScenario(nextId, undefined, Date.now() - 60_000);
    const firstVictim = simRef.current.nodes.find((n) => n.role === 'VICTIM');
    setSelectedNodeId(firstVictim ? firstVictim.id : null);
    setIsRunning(true);
    setRenderNonce((n) => n + 1);
    syncUiFromSim();
  };

  const handleReset = () => {
    simRef.current.loadScenario(scenarioId, undefined, Date.now() - 60_000);
    setBridgeStats({ sent: 0, ok: 0, failed: 0, lastError: '' });
    setRenderNonce((n) => n + 1);
    syncUiFromSim();
  };

  const handleEmitSos = (nodeId?: string) => {
    simRef.current.emitSos(nodeId);
    syncUiFromSim();
  };

  const handleEmitSafe = (nodeId?: string) => {
    simRef.current.emitSafe(nodeId);
    syncUiFromSim();
  };

  const handleSelectNode = (nodeId: string | null) => {
    setSelectedNodeId(nodeId);
    if (nodeId) {
      setRightTab('inspector');
    }
  };

  const sim = simRef.current;
  const selectedNode = selectedNodeId ? sim.getNode(selectedNodeId) ?? null : null;
  const apiBase = getApiBaseUrl();
  const webMapUrl =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_WEB_MAP_URL
      ? String(import.meta.env.VITE_WEB_MAP_URL)
      : 'http://localhost:5173';
  const worldKm = (sim.scenario.worldSizeM / 1000).toFixed(1);
  const regionLabel = sim.scenario.regionLabel ?? 'İstanbul / Marmara';

  return (
    <div className="app-shell">
      {/* Top Header & Primary Controls */}
      <header className="topbar">
        <div className="brand-block">
          <div className="brand-icon">
            <Radio size={18} />
          </div>
          <div>
            <div className="brand-title-row">
              <h1 className="brand-title">CNW Mesh Simülatörü</h1>
              <span className="hud-live-badge">
                <i className="hud-live-dot" /> CANLI KOMUTA HUD
              </span>
            </div>
            <p className="brand-sub">
              {worldKm} × {worldKm} km {regionLabel} • Gerçek @cnw/protocol Ed25519 + BLE/WFD + DTN
            </p>
          </div>
        </div>

        <div className="topbar-right">
          <div className="scenario-pills" role="tablist" aria-label="Senaryo Seçici">
            {SCENARIO_LIST.map((sc) => (
              <button
                key={sc.id}
                type="button"
                className={`scenario-pill ${scenarioId === sc.id ? 'active' : ''}`}
                onClick={() => handleScenarioChange(sc.id)}
                title={sc.description}
              >
                {sc.shortName}
              </button>
            ))}
          </div>

          <a
            href={webMapUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-map-link"
            title="CNW Canlı Afet Haritasını yeni sekmede aç (port 5173)"
          >
            <MapIcon size={14} />
            <span>Canlı Haritayı Aç (5173)</span>
            <ExternalLink size={12} />
          </a>
        </div>
      </header>

      {/* Toolbar: Playback, Speed, Emitters, Toggles */}
      <section className="toolbar">
        <div className="tool-group">
          <button
            type="button"
            className={`btn ${isRunning ? 'btn-warn' : 'btn-primary'}`}
            onClick={() => setIsRunning((r) => !r)}
          >
            {isRunning ? <Pause size={15} /> : <Play size={15} />}
            {isRunning ? 'Duraklat' : 'Başlat'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={handleReset}>
            <RotateCcw size={15} /> Sıfırla
          </button>

          <div className="speed-group" aria-label="Simülasyon Hızı">
            <span className="speed-label">Hız:</span>
            {[1, 2, 5].map((s) => (
              <button
                key={s}
                type="button"
                className={`speed-btn ${speed === s ? 'active' : ''}`}
                onClick={() => setSpeed(s)}
              >
                {s}x
              </button>
            ))}
          </div>

          <span className="sim-clock mono" title="Simülasyon Zamanı">
            t = {formatSimClock(metrics.simTimeMs)}
          </span>
        </div>

        <div className="tool-group">
          <button
            type="button"
            className="btn btn-sos"
            onClick={() => handleEmitSos()}
          >
            <AlertTriangle size={15} /> SOS Yayınla
          </button>
          <button
            type="button"
            className="btn btn-safe"
            onClick={() => handleEmitSafe()}
          >
            <CheckCircle2 size={15} /> Güvendeyim Yayınla
          </button>
        </div>

        <div className="tool-group">
          <label className={`toggle-pill ${showMeshEdges ? 'toggle-mesh-on' : ''}`}>
            <input
              type="checkbox"
              checked={showMeshEdges}
              onChange={(e) => setShowMeshEdges(e.target.checked)}
            />
            <Network size={14} />
            <span>Mesh Bağlantıları</span>
          </label>

          <label className="toggle-pill">
            <input
              type="checkbox"
              checked={showRanges}
              onChange={(e) => setShowRanges(e.target.checked)}
            />
            <Wifi size={14} />
            <span>Menzil Halkaları</span>
          </label>

          <label
            className={`toggle-pill ${bridgeEnabled ? 'toggle-bridge-on' : ''}`}
            title={`Hedef: ${apiBase}/api/v1/gateway/packets`}
          >
            <input
              type="checkbox"
              checked={bridgeEnabled}
              onChange={(e) => setBridgeEnabled(e.target.checked)}
            />
            <Link2 size={14} />
            <span>Canlı Harita Köprüsü (Backend:4000)</span>
            {bridgeEnabled && (
              <span className={`bridge-dot ${bridgeStats.lastError ? 'err' : 'ok'}`}>
                {bridgeStats.ok > 0 ? `${bridgeStats.ok}✓` : 'AÇIK'}
              </span>
            )}
          </label>
        </div>
      </section>

      {/* KPI Metrics Bar */}
      <section className="kpi-strip">
        <div className="kpi-card">
          <div className="kpi-label">
            <Signal size={13} /> Teslimat Oranı
          </div>
          <div className="kpi-value text-emerald">%{metrics.deliveryRatePct}</div>
          <div className="kpi-sub">
            {metrics.totalDeliveredToGateway} / {metrics.totalOriginatedLegit} paket
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <Activity size={13} /> Ort. Hop & Mesafe
          </div>
          <div className="kpi-value text-sky">{metrics.avgHopCount.toFixed(1)}</div>
          <div className="kpi-sub">
            Maks: {(metrics.maxDistanceM / 1000).toFixed(2)} km
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <Radio size={13} /> Aktarılan Paket
          </div>
          <div className="kpi-value">{metrics.totalTransmissions}</div>
          <div className="kpi-sub">
            {metrics.dtnTransfers > 0
              ? `DTN Senk: ${metrics.dtnTransfers}`
              : `${metrics.nodeCount} düğüm • ${metrics.survivalModeNodes} pil koruma`}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <Shield size={13} /> Engellenen Tekrar / DoS
          </div>
          <div className="kpi-value text-amber">
            {metrics.blockedDuplicates} <span className="kpi-sep">/</span> {metrics.blockedDos}
          </div>
          <div className="kpi-sub">LRU Dedup / RateLimit+İmza</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <CheckCircle2 size={13} /> Gateway&apos;e Ulaşan
          </div>
          <div className="kpi-value text-emerald">{metrics.totalDeliveredToGateway}</div>
          <div className="kpi-sub">
            {bridgeEnabled
              ? bridgeStats.lastError
                ? `Köprü hata: ${bridgeStats.lastError.slice(0, 26)}`
                : `Backend Köprü: ${bridgeStats.ok} gönderildi`
              : 'Köprü kapalı (yerel mod)'}
          </div>
        </div>
      </section>

      {/* Main Split View */}
      <main className="main-workspace">
        <div className="canvas-column">
          <div className="scenario-banner">
            <strong>{sim.scenario.name}:</strong> {sim.scenario.description}
          </div>
          <MeshCanvas
            simRef={simRef}
            selectedNodeId={selectedNodeId}
            onSelectNode={handleSelectNode}
            showRanges={showRanges}
            showMeshEdges={showMeshEdges}
            isRunning={isRunning}
            speed={speed}
            renderNonce={renderNonce}
            onFrameTick={syncUiFromSim}
          />
        </div>

        <aside className="sidebar">
          <div className="sidebar-tabs">
            <button
              type="button"
              className={`tab-btn ${rightTab === 'deliveries' ? 'active' : ''}`}
              onClick={() => setRightTab('deliveries')}
            >
              Gateway ({deliveries.filter((d) => !d.isAttacker).length})
            </button>
            <button
              type="button"
              className={`tab-btn ${rightTab === 'inspector' ? 'active' : ''}`}
              onClick={() => setRightTab('inspector')}
            >
              Düğüm {selectedNode ? `(${selectedNode.id})` : ''}
            </button>
            <button
              type="button"
              className={`tab-btn ${rightTab === 'logs' ? 'active' : ''}`}
              onClick={() => setRightTab('logs')}
            >
              Olay Akışı
            </button>
          </div>

          <div className="sidebar-body">
            {rightTab === 'inspector' && (
              <NodeInspector
                node={selectedNode}
                simTimeMs={metrics.simTimeMs}
                worldSizeM={sim.scenario.worldSizeM}
                originLat={sim.scenario.originLat}
                originLng={sim.scenario.originLng}
                onEmitSosFromNode={(id) => handleEmitSos(id)}
                onEmitSafeFromNode={(id) => handleEmitSafe(id)}
              />
            )}

            {rightTab === 'deliveries' && (
              <div className="delivery-list">
                {deliveries.filter((d) => !d.isAttacker).length === 0 ? (
                  <div className="empty-state">
                    <Radio size={22} className="empty-icon" />
                    <p>
                      Henüz Gateway&apos;e ulaşan paket yok. Paketler çoklu atlama veya DTN kurye ile ulaştığında burada listelenir.
                    </p>
                  </div>
                ) : (
                  deliveries
                    .filter((d) => !d.isAttacker)
                    .map((rec) => (
                      <div
                        key={`${rec.gatewayId}-${rec.packetId}`}
                        className={`delivery-card ${rec.packetType === 'SOS' ? 'is-sos' : 'is-safe'}`}
                      >
                        <div className="delivery-top">
                          <span
                            className={`badge ${rec.packetType === 'SOS' ? 'badge-red' : 'badge-emerald'}`}
                          >
                            {rec.packetType === 'SOS' ? 'SOS ACİL' : 'GÜVENDEYİM'}
                          </span>
                          <span className="mono muted">{formatSimClock(rec.deliveredAtMs)}</span>
                        </div>
                        <div className="delivery-route">
                          <strong>{rec.originNodeId ?? 'Bilinmeyen'}</strong> →{' '}
                          <strong className="text-emerald">{rec.gatewayId}</strong>
                        </div>
                        <div className="delivery-stats mono">
                          <span>{rec.hopCount} hop</span>
                          <span>•</span>
                          <span>{(rec.distanceM / 1000).toFixed(2)} km</span>
                          <span>•</span>
                          <span>{rec.wireBytes} B</span>
                          <span>•</span>
                          <span>{(rec.latencyMs / 1000).toFixed(1)}s</span>
                        </div>
                        {rec.trace.length > 0 && (
                          <div className="trace-badges">
                            {rec.trace.slice(0, 8).map((hop, idx) => (
                              <span key={`${hop}-${idx}`} className="trace-chip mono">
                                {hop}
                              </span>
                            ))}
                            {rec.trace.length > 8 && (
                              <span className="trace-chip mono">+{rec.trace.length - 8}</span>
                            )}
                          </div>
                        )}
                      </div>
                    ))
                )}
              </div>
            )}

            {rightTab === 'logs' && (
              <div className="log-list">
                {sim.eventLogs.map((entry) => (
                  <div key={entry.id} className={`log-item log-${entry.level}`}>
                    <span className="log-time mono">{formatSimClock(entry.simTimeMs)}</span>
                    <span className="log-msg">{entry.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>
      </main>
    </div>
  );
};

export default App;
