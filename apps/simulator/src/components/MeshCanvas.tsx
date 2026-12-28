import React, { useEffect, useRef, useState } from 'react';
import {
  distanceMeters,
  MeshSimulation,
  SimNode,
  worldToGps,
} from '../engine/index.js';

interface MeshCanvasProps {
  simRef: React.MutableRefObject<MeshSimulation>;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
  showRanges: boolean;
  showMeshEdges: boolean;
  isRunning: boolean;
  speed: number;
  renderNonce: number;
  onFrameTick: () => void;
}

const ROLE_COLORS = {
  VICTIM: '#ef4444',
  RELAY: '#38bdf8',
  GATEWAY: '#10b981',
  ATTACKER: '#f59e0b',
} as const;

export const MeshCanvas: React.FC<MeshCanvasProps> = ({
  simRef,
  selectedNodeId,
  onSelectNode,
  showRanges,
  showMeshEdges,
  isRunning,
  speed,
  renderNonce,
  onFrameTick,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  const transformRef = useRef({
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    sizePx: 600,
  });

  // Main 60fps animation & simulation loop
  useEffect(() => {
    let rafId = 0;
    let lastTs = performance.now();
    let lastUiSyncTs = 0;

    const draw = (nowTs: number) => {
      const dtRealMs = Math.min(60, Math.max(0, nowTs - lastTs));
      lastTs = nowTs;

      const sim = simRef.current;
      if (isRunning && dtRealMs > 0) {
        sim.step(dtRealMs * speed);
      }

      if (nowTs - lastUiSyncTs >= 120) {
        lastUiSyncTs = nowTs;
        onFrameTick();
      }

      renderCanvas(
        canvasRef.current,
        containerRef.current,
        sim,
        selectedNodeId,
        hoveredNodeId,
        showRanges,
        showMeshEdges,
        transformRef,
        nowTs,
      );

      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [
    simRef,
    selectedNodeId,
    hoveredNodeId,
    showRanges,
    showMeshEdges,
    isRunning,
    speed,
    renderNonce,
    onFrameTick,
  ]);

  const findNodeAtClientPos = (clientX: number, clientY: number): SimNode | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const { scale, offsetX, offsetY } = transformRef.current;
    const wx = (px - offsetX) / scale;
    const wy = (py - offsetY) / scale;

    const hitRadiusM = Math.max(42, 18 / scale);
    let best: SimNode | null = null;
    let bestDist = hitRadiusM;

    for (const node of simRef.current.nodes) {
      const d = distanceMeters(wx, wy, node.x, node.y);
      if (d < bestDist) {
        bestDist = d;
        best = node;
      }
    }
    return best;
  };

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const node = findNodeAtClientPos(e.clientX, e.clientY);
    onSelectNode(node ? node.id : null);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const node = findNodeAtClientPos(e.clientX, e.clientY);
    setHoveredNodeId(node ? node.id : null);
  };

  return (
    <div ref={containerRef} className="canvas-wrapper">
      <canvas
        ref={canvasRef}
        className="mesh-canvas"
        style={{ cursor: hoveredNodeId ? 'pointer' : 'crosshair' }}
        onClick={handleClick}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoveredNodeId(null)}
      />
      <div className="canvas-legend">
        <span className="legend-item">
          <i className="dot dot-victim" /> Mağdur (SOS)
        </span>
        <span className="legend-item">
          <i className="dot dot-relay" /> Röle / DTN
        </span>
        <span className="legend-item">
          <i className="dot dot-gateway" /> Gateway
        </span>
        <span className="legend-item">
          <i className="dot dot-attacker" /> Saldırgan
        </span>
        <span className="legend-item">
          <i className="ring-swatch ring-ble" /> BLE 140m
        </span>
        <span className="legend-item">
          <i className="ring-swatch ring-wfd" /> Wi-Fi Direct 260m
        </span>
        <span className="legend-item">
          <i className="ring-swatch ring-heat" /> Düşük Pil (&lt;15%)
        </span>
      </div>
    </div>
  );
};

function renderCanvas(
  canvas: HTMLCanvasElement | null,
  container: HTMLDivElement | null,
  sim: MeshSimulation,
  selectedNodeId: string | null,
  hoveredNodeId: string | null,
  showRanges: boolean,
  showMeshEdges: boolean,
  transformRef: React.MutableRefObject<{
    scale: number;
    offsetX: number;
    offsetY: number;
    sizePx: number;
  }>,
  wallNowMs: number,
): void {
  if (!canvas || !container) return;
  const rect = container.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(rect.width * dpr);
  const targetH = Math.round(rect.height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.scale(dpr, dpr);

  const worldSizeM = sim.scenario.worldSizeM;
  const w = rect.width;
  const h = rect.height;
  const pad = 26;
  const sizePx = Math.max(120, Math.min(w - pad * 2, h - pad * 2));
  const offsetX = (w - sizePx) / 2;
  const offsetY = (h - sizePx) / 2;
  const scale = sizePx / worldSizeM;

  transformRef.current = { scale, offsetX, offsetY, sizePx };

  const toX = (mx: number) => offsetX + mx * scale;
  const toY = (my: number) => offsetY + my * scale;

  // 1. Background
  ctx.fillStyle = '#070b14';
  ctx.fillRect(0, 0, w, h);

  // Map frame
  ctx.fillStyle = '#0b1220';
  ctx.fillRect(offsetX, offsetY, sizePx, sizePx);

  // 2. Tactical 500m grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.lineWidth = 1;
  for (let m = 0; m <= worldSizeM; m += 250) {
    const isMajor = m % 500 === 0;
    ctx.strokeStyle = isMajor ? 'rgba(148, 163, 184, 0.14)' : 'rgba(148, 163, 184, 0.05)';
    ctx.beginPath();
    ctx.moveTo(toX(m), offsetY);
    ctx.lineTo(toX(m), offsetY + sizePx);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(offsetX, toY(m));
    ctx.lineTo(offsetX + sizePx, toY(m));
    ctx.stroke();

    if (isMajor && m > 0 && m < worldSizeM) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(`${(m / 1000).toFixed(1)}km`, toX(m) + 3, offsetY + 12);
    }
  }

  // Border + Istanbul GPS corners
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
  ctx.lineWidth = 1;
  ctx.strokeRect(offsetX, offsetY, sizePx, sizePx);

  const nwGps = worldToGps(0, 0, worldSizeM, sim.scenario.originLat, sim.scenario.originLng);
  const seGps = worldToGps(
    worldSizeM,
    worldSizeM,
    worldSizeM,
    sim.scenario.originLat,
    sim.scenario.originLng,
  );
  const kmLabel = (worldSizeM / 1000).toFixed(1);
  const regionTag = sim.scenario.regionLabel ?? 'İstanbul / Marmara';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.65)';
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(
    `${regionTag} • NW ${nwGps.lat.toFixed(4)}°N, ${nwGps.lng.toFixed(4)}°E`,
    offsetX + 6,
    offsetY - 8,
  );
  const seLabel = `SE ${seGps.lat.toFixed(4)}°N, ${seGps.lng.toFixed(4)}°E (${kmLabel} × ${kmLabel} km)`;
  const seW = ctx.measureText(seLabel).width;
  ctx.fillText(seLabel, offsetX + sizePx - seW - 4, offsetY + sizePx + 15);

  // 3. Scenario Zones
  for (const zone of sim.scenario.zones) {
    const zx = toX(zone.x);
    const zy = toY(zone.y);
    const zw = zone.width * scale;
    const zh = zone.height * scale;

    if (zone.kind === 'rubble') {
      ctx.fillStyle = 'rgba(239, 68, 68, 0.08)';
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.32)';
    } else if (zone.kind === 'safe-zone') {
      ctx.fillStyle = 'rgba(16, 185, 129, 0.08)';
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.32)';
    } else if (zone.kind === 'water') {
      ctx.fillStyle = 'rgba(14, 165, 233, 0.09)';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.28)';
    } else {
      ctx.fillStyle = 'rgba(100, 116, 139, 0.08)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    }

    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 1.2;
    ctx.fillRect(zx, zy, zw, zh);
    ctx.strokeRect(zx, zy, zw, zh);
    ctx.restore();

    ctx.fillStyle = 'rgba(226, 232, 240, 0.55)';
    ctx.font = '600 10px Inter, system-ui, sans-serif';
    ctx.fillText(zone.label, zx + 8, zy + 15);
  }

  // 4. Waypoint routes for mobile DTN couriers / bridge teams
  for (const node of sim.nodes) {
    if (!node.waypoints || node.waypoints.length === 0) continue;
    ctx.save();
    ctx.strokeStyle = 'rgba(168, 85, 247, 0.35)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(toX(node.x), toY(node.y));
    for (let i = node.waypointIndex; i < node.waypoints.length; i++) {
      const wp = node.waypoints[i]!;
      ctx.lineTo(toX(wp.x), toY(wp.y));
    }
    ctx.stroke();
    ctx.restore();
  }

  // 5. Passive Neighbor Topology Links (BLE & WFD connectivity graph, toggleable)
  const nodes = sim.nodes;
  if (showMeshEdges) {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!;
      if (a.batteryPct <= 0 || a.role === 'ATTACKER') continue;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j]!;
        if (b.batteryPct <= 0 || b.role === 'ATTACKER') continue;
        const maxPossible = Math.max(a.wfdRangeM, a.bleRangeM);
        if (Math.abs(a.x - b.x) > maxPossible || Math.abs(a.y - b.y) > maxPossible) continue;
        const dist = distanceMeters(a.x, a.y, b.x, b.y);
        const maxBle = Math.min(a.bleRangeM, b.bleRangeM);
        const canWfd =
          a.wfdEnabled &&
          b.wfdEnabled &&
          !a.survivalMode &&
          !b.survivalMode &&
          dist <= Math.min(a.wfdRangeM, b.wfdRangeM);

        if (dist <= maxBle) {
          ctx.strokeStyle = 'rgba(34, 211, 238, 0.16)';
          ctx.lineWidth = 0.9;
          ctx.beginPath();
          ctx.moveTo(toX(a.x), toY(a.y));
          ctx.lineTo(toX(b.x), toY(b.y));
          ctx.stroke();
        } else if (canWfd) {
          ctx.strokeStyle = 'rgba(129, 140, 248, 0.12)';
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(toX(a.x), toY(a.y));
          ctx.lineTo(toX(b.x), toY(b.y));
          ctx.stroke();
        }
      }
    }
  }

  // 6. Optional BLE & WFD Range Rings
  for (const node of nodes) {
    const isFocused = node.id === selectedNodeId || node.id === hoveredNodeId;
    if (!showRanges && !isFocused) continue;
    if (node.batteryPct <= 0) continue;

    const nx = toX(node.x);
    const ny = toY(node.y);
    const alphaMult = isFocused ? 2.4 : 1;

    // BLE ring (140m)
    ctx.save();
    ctx.beginPath();
    ctx.arc(nx, ny, node.bleRangeM * scale, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(34, 211, 238, ${Math.min(0.75, 0.22 * alphaMult)})`;
    ctx.lineWidth = isFocused ? 1.5 : 0.8;
    ctx.setLineDash([3, 3]);
    ctx.stroke();
    ctx.restore();

    // WFD ring (260m) if enabled & not survival mode
    if (node.wfdEnabled && !node.survivalMode) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(nx, ny, node.wfdRangeM * scale, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(139, 92, 246, ${Math.min(0.7, 0.14 * alphaMult)})`;
      ctx.lineWidth = isFocused ? 1.4 : 0.7;
      ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 7. Active Hop Trails (SOS / SAFE / ACK)
  const simTime = sim.currentSimTimeMs;
  for (const trail of sim.trails) {
    const remaining = Math.max(0, trail.expiresAtMs - simTime);
    const totalLife = Math.max(1, trail.expiresAtMs - trail.createdAtMs);
    const fade = Math.min(1, remaining / (totalLife * 0.45));

    const fx = toX(trail.fromX);
    const fy = toY(trail.fromY);
    const tx = toX(trail.toX);
    const ty = toY(trail.toY);

    let color = `rgba(56, 189, 248, ${0.55 * fade})`;
    let lineW = 1.6;
    if (trail.packetType === 'SOS') {
      color = trail.deliveredToGateway
        ? `rgba(251, 191, 36, ${0.95 * fade})`
        : `rgba(248, 113, 113, ${0.85 * fade})`;
      lineW = trail.deliveredToGateway ? 3.2 : 2.3;
    } else if (trail.packetType === 'SAFE') {
      color = `rgba(52, 211, 153, ${0.85 * fade})`;
      lineW = 2.1;
    } else if (trail.packetType === 'ACK') {
      color = `rgba(56, 189, 248, ${0.55 * fade})`;
      lineW = 1.4;
    }

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineW;
    if (trail.packetType === 'ACK') {
      ctx.setLineDash([4, 4]);
    }
    ctx.beginPath();
    ctx.moveTo(fx, fy);
    ctx.lineTo(tx, ty);
    ctx.stroke();

    // Animated packet pulse travelling along recent trails
    const ageMs = simTime - trail.createdAtMs;
    if (ageMs >= 0 && ageMs < 900) {
      const p = ageMs / 900;
      const px = fx + (tx - fx) * p;
      const py = fy + (ty - fy) * p;
      ctx.fillStyle = trail.packetType === 'SOS' ? '#fef08a' : '#a7f3d0';
      ctx.beginPath();
      ctx.arc(px, py, trail.packetType === 'SOS' ? 3.2 : 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // 8. Expanding Animated Radio Waves
  for (const wave of sim.waves) {
    const progress = (simTime - wave.startedAtMs) / wave.durationMs;
    if (progress < 0 || progress > 1) continue;
    const radius = wave.maxRadiusM * scale * progress;
    const alpha = (1 - progress) * 0.65;

    let stroke = `rgba(56, 189, 248, ${alpha})`;
    if (wave.isAttack) {
      stroke = `rgba(245, 158, 11, ${alpha * 0.85})`;
    } else if (wave.packetType === 'SOS') {
      stroke =
        wave.transport === 'WFD'
          ? `rgba(244, 63, 94, ${alpha})`
          : `rgba(251, 113, 133, ${alpha})`;
    } else if (wave.packetType === 'SAFE') {
      stroke = `rgba(16, 185, 129, ${alpha})`;
    }

    ctx.save();
    ctx.beginPath();
    ctx.arc(toX(wave.x), toY(wave.y), radius, 0, Math.PI * 2);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = wave.transport === 'WFD' ? 2.2 : 1.5;
    if (wave.transport === 'WFD') {
      ctx.setLineDash([8, 4]);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 9. Render Nodes
  const pulsePhase = (wallNowMs % 1600) / 1600;
  for (const node of nodes) {
    const nx = toX(node.x);
    const ny = toY(node.y);
    const isSelected = node.id === selectedNodeId;
    const isHovered = node.id === hoveredNodeId;
    const isMobileCourier = Boolean(node.waypoints && node.waypoints.length > 0);
    const isWfdActive = node.wfdActiveUntilMs > simTime;
    const color = ROLE_COLORS[node.role];

    // Special ambient halos
    if (node.role === 'VICTIM') {
      ctx.beginPath();
      ctx.arc(nx, ny, 8 + pulsePhase * 12, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(239, 68, 68, ${(1 - pulsePhase) * 0.65})`;
      ctx.lineWidth = 1.8;
      ctx.stroke();
    } else if (node.role === 'GATEWAY') {
      ctx.beginPath();
      ctx.arc(nx, ny, 10 + pulsePhase * 10, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(16, 185, 129, ${(1 - pulsePhase) * 0.55})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    } else if (node.role === 'ATTACKER') {
      ctx.beginPath();
      ctx.arc(nx, ny, 9 + pulsePhase * 10, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(245, 158, 11, ${(1 - pulsePhase) * 0.65})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Active WFD indicator halo
    if (isWfdActive && node.role === 'RELAY') {
      ctx.beginPath();
      ctx.arc(nx, ny, 9, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(139, 92, 246, 0.8)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Battery heat ring on low-battery nodes (< 35% amber arc, < 15% pulsing red-orange survival heat ring)
    if (node.batteryPct > 0 && node.batteryPct < 35 && node.role !== 'GATEWAY' && node.role !== 'ATTACKER') {
      const isCritical = node.batteryPct < 15;
      const heatRadius = node.role === 'VICTIM' ? 11.5 : 8.5;
      ctx.save();
      ctx.beginPath();
      ctx.arc(
        nx,
        ny,
        heatRadius + (isCritical ? Math.sin(wallNowMs / 180) * 1.6 : 0),
        -Math.PI / 2,
        -Math.PI / 2 + Math.PI * 2 * Math.max(0.12, node.batteryPct / 100),
      );
      ctx.strokeStyle = isCritical ? 'rgba(249, 115, 22, 0.95)' : 'rgba(245, 158, 11, 0.72)';
      ctx.lineWidth = isCritical ? 2.4 : 1.6;
      ctx.stroke();

      if (isCritical) {
        ctx.beginPath();
        ctx.arc(nx, ny, heatRadius + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(239, 68, 68, ${0.28 + 0.32 * (0.5 + 0.5 * Math.sin(wallNowMs / 220))})`;
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
      ctx.restore();
    }

    // Node body shape
    ctx.save();
    ctx.fillStyle = node.batteryPct <= 0 ? '#334155' : color;
    ctx.strokeStyle = isSelected
      ? '#ffffff'
      : isHovered
        ? '#e2e8f0'
        : node.survivalMode
          ? '#f59e0b'
          : '#0f172a';
    ctx.lineWidth = isSelected ? 2.5 : node.survivalMode ? 2 : 1.5;

    if (node.role === 'GATEWAY') {
      // Diamond / beacon shape
      const r = 8.5;
      ctx.beginPath();
      ctx.moveTo(nx, ny - r);
      ctx.lineTo(nx + r, ny);
      ctx.lineTo(nx, ny + r);
      ctx.lineTo(nx - r, ny);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (node.role === 'ATTACKER') {
      // Warning triangle
      const r = 8.5;
      ctx.beginPath();
      ctx.moveTo(nx, ny - r);
      ctx.lineTo(nx + r, ny + r * 0.8);
      ctx.lineTo(nx - r, ny + r * 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (isMobileCourier) {
      // Rounded square / vehicle icon in bright violet-cyan
      ctx.fillStyle = '#a855f7';
      const r = 7;
      ctx.beginPath();
      ctx.roundRect(nx - r, ny - r, r * 2, r * 2, 3);
      ctx.fill();
      ctx.stroke();
    } else {
      const r = node.role === 'VICTIM' ? 7 : 4.8;
      ctx.beginPath();
      ctx.arc(nx, ny, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    // Queue badge if carrying SOS/SAFE packets (great for DTN courier visibility)
    const qSize = node.router.queue.size;
    if (qSize > 0 && (isMobileCourier || node.role === 'GATEWAY' || isSelected)) {
      ctx.fillStyle = '#0f172a';
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(nx + 7, ny - 13, 22, 13, 3);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fef08a';
      ctx.font = '700 9px ui-monospace, monospace';
      ctx.fillText(`Q:${qSize}`, nx + 9, ny - 4);
    }

    // Labels for key nodes, named SAFE shelters, mobile couriers, selected/hovered nodes
    const isNamedSafe = node.id.startsWith('#SAFE-');
    if (
      node.role === 'VICTIM' ||
      node.role === 'GATEWAY' ||
      node.role === 'ATTACKER' ||
      isNamedSafe ||
      isMobileCourier ||
      isSelected ||
      isHovered
    ) {
      ctx.font = '600 10px Inter, system-ui, sans-serif';
      const label =
        node.batteryPct < 15 && node.role === 'VICTIM'
          ? `${node.id} · %${Math.round(node.batteryPct)}`
          : node.id;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(7, 11, 20, 0.84)';
      ctx.fillRect(nx - tw / 2 - 4, ny + 10, tw + 8, 14);
      ctx.fillStyle = isSelected ? '#ffffff' : isNamedSafe ? '#6ee7b7' : '#e2e8f0';
      ctx.fillText(label, nx - tw / 2, ny + 20);
    }
  }

  // 10. Scale bar (500 m)
  const barW = 500 * scale;
  const barX = offsetX + 14;
  const barY = offsetY + sizePx - 14;
  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(barX, barY - 4);
  ctx.lineTo(barX, barY);
  ctx.lineTo(barX + barW, barY);
  ctx.lineTo(barX + barW, barY - 4);
  ctx.stroke();
  ctx.fillStyle = '#cbd5e1';
  ctx.font = '600 10px ui-monospace, monospace';
  ctx.fillText('500 m', barX + barW / 2 - 16, barY - 6);

  ctx.restore();
}
