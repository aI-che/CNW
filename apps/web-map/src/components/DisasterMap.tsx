import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Crosshair, GitBranch, Layers } from 'lucide-react';
import { buildHopRouteCoords } from '../lib/eventStore';
import { getUrgencyInfo } from '../lib/format';
import type { DisasterEvent } from '../types/events';

const DEFAULT_CENTER: [number, number] = [41.0082, 28.9784]; // Istanbul / Marmara
const DEFAULT_ZOOM = 11;

interface DisasterMapProps {
  events: DisasterEvent[];
  allEvents: DisasterEvent[];
  selectedEvent: DisasterEvent | null;
  onSelectEvent: (ev: DisasterEvent) => void;
}

function createMarkerIcon(ev: DisasterEvent, isSelected: boolean): L.DivIcon {
  if (ev.nodeRole === 'GATEWAY') {
    const label = ev.displayId || ev.gatewayId || 'GW';
    const html = `
      <div class="cnw-marker cnw-marker-gw ${isSelected ? 'is-selected' : ''}">
        <span class="cnw-gw-ring"></span>
        <div class="cnw-marker-core">
          <span class="cnw-marker-label">GW</span>
        </div>
        <span class="cnw-gw-tag">${label}</span>
      </div>
    `;
    return L.divIcon({
      className: 'cnw-div-icon',
      html,
      iconSize: [44, 44],
      iconAnchor: [22, 22],
    });
  }

  if (ev.nodeRole === 'SOS') {
    const urgency = getUrgencyInfo(ev.urgency);
    const html = `
      <div class="cnw-marker cnw-marker-sos ${urgency.colorClass} ${isSelected ? 'is-selected' : ''}">
        <span class="cnw-pulse-ring"></span>
        <span class="cnw-pulse-ring delay"></span>
        <div class="cnw-marker-core">
          <span class="cnw-marker-label">SOS</span>
        </div>
        <span class="cnw-urgency-badge" style="background:${urgency.badgeBg}">${urgency.level}</span>
      </div>
    `;
    return L.divIcon({
      className: 'cnw-div-icon',
      html,
      iconSize: [40, 40],
      iconAnchor: [20, 20],
    });
  }

  const html = `
    <div class="cnw-marker cnw-marker-safe ${isSelected ? 'is-selected' : ''}">
      <div class="cnw-marker-core">
        <span class="cnw-marker-label">✓</span>
      </div>
    </div>
  `;
  return L.divIcon({
    className: 'cnw-div-icon',
    html,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  });
}

export function DisasterMap({
  events,
  allEvents,
  selectedEvent,
  onSelectEvent,
}: DisasterMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const routesLayerRef = useRef<L.LayerGroup | null>(null);
  const lastClusterKeyRef = useRef<string>('');
  const [showAllRoutes, setShowAllRoutes] = useState(true);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      zoomControl: false,
      attributionControl: true,
    });

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/">CARTO</a>',
      subdomains: 'abcd',
      maxZoom: 19,
    }).addTo(map);

    const routesLayer = L.layerGroup().addTo(map);
    const markersLayer = L.layerGroup().addTo(map);
    mapRef.current = map;
    routesLayerRef.current = routesLayer;
    markersLayerRef.current = markersLayer;

    return () => {
      map.remove();
      mapRef.current = null;
      routesLayerRef.current = null;
      markersLayerRef.current = null;
    };
  }, []);

  // Render hop-route polylines & markers whenever events, selection, or route toggle changes
  useEffect(() => {
    const map = mapRef.current;
    const markersLayer = markersLayerRef.current;
    const routesLayer = routesLayerRef.current;
    if (!map || !markersLayer || !routesLayer) return;

    markersLayer.clearLayers();
    routesLayer.clearLayers();

    const gateways = allEvents.filter((e) => e.nodeRole === 'GATEWAY');
    const coords: [number, number][] = [];

    for (const ev of events) {
      if (ev.lat === null || ev.lng === null) continue;
      coords.push([ev.lat, ev.lng]);

      const isSelected = selectedEvent?.packetId === ev.packetId;

      // Draw animated dashed hop-route polyline to receiving Gateway
      if (ev.nodeRole !== 'GATEWAY' && (showAllRoutes || isSelected)) {
        const route = buildHopRouteCoords(ev, gateways);
        if (route && route.length >= 2) {
          const isSos = ev.nodeRole === 'SOS';
          const color = isSelected
            ? '#38bdf8'
            : isSos
              ? 'rgba(248, 113, 113, 0.78)'
              : 'rgba(52, 211, 153, 0.65)';

          L.polyline(route, {
            color,
            weight: isSelected ? 3 : 2,
            opacity: isSelected ? 0.95 : 0.7,
            dashArray: '8 8',
            className: `cnw-hop-polyline ${isSelected ? 'selected-route' : ''}`,
          }).addTo(routesLayer);

          // Intermediate relay hop nodes
          for (let i = 1; i < route.length - 1; i += 1) {
            L.circleMarker(route[i], {
              radius: isSelected ? 4 : 3,
              color: '#070b14',
              weight: 1.5,
              fillColor: isSelected ? '#38bdf8' : isSos ? '#f87171' : '#34d399',
              fillOpacity: 0.95,
            }).addTo(routesLayer);
          }
        }
      }

      // Accuracy radius circle for selected marker
      if (isSelected && ev.accuracyM && ev.accuracyM > 0) {
        const ringColor =
          ev.nodeRole === 'SOS'
            ? '#ef4444'
            : ev.nodeRole === 'GATEWAY'
              ? '#22d3ee'
              : '#10b981';
        L.circle([ev.lat, ev.lng], {
          radius: ev.accuracyM,
          color: ringColor,
          fillColor: ringColor,
          fillOpacity: 0.14,
          weight: 1.5,
          dashArray: '4 4',
        }).addTo(markersLayer);
      }

      const zIndexOffset =
        ev.nodeRole === 'SOS'
          ? isSelected
            ? 1200
            : 600
          : ev.nodeRole === 'GATEWAY'
            ? isSelected
              ? 1100
              : 450
            : isSelected
              ? 1000
              : 200;

      const marker = L.marker([ev.lat, ev.lng], {
        icon: createMarkerIcon(ev, isSelected),
        zIndexOffset,
      });

      marker.on('click', () => {
        onSelectEvent(ev);
      });

      marker.addTo(markersLayer);
    }

    // Auto-fit bounds on first load or when switching region (e.g. Istanbul <-> Hatay)
    if (coords.length > 0) {
      const avgLat = coords.reduce((sum, c) => sum + c[0], 0) / coords.length;
      const avgLng = coords.reduce((sum, c) => sum + c[1], 0) / coords.length;
      const clusterKey = `${Math.round(avgLat)}:${Math.round(avgLng)}`;

      if (lastClusterKeyRef.current !== clusterKey) {
        lastClusterKeyRef.current = clusterKey;
        if (coords.length === 1) {
          map.setView(coords[0], 14, { animate: true });
        } else {
          map.fitBounds(L.latLngBounds(coords), {
            padding: [72, 72],
            maxZoom: 14,
            animate: true,
          });
        }
      }
    }
  }, [events, allEvents, selectedEvent, showAllRoutes, onSelectEvent]);

  // Smoothly pan to selected event when chosen from sidebar
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedEvent) return;
    if (selectedEvent.lat === null || selectedEvent.lng === null) return;

    map.flyTo([selectedEvent.lat, selectedEvent.lng], Math.max(map.getZoom(), 14), {
      duration: 0.6,
    });
  }, [selectedEvent?.packetId]);

  const handleFitAll = () => {
    const map = mapRef.current;
    if (!map) return;

    const coords: [number, number][] = events
      .filter((e) => e.lat !== null && e.lng !== null)
      .map((e) => [e.lat as number, e.lng as number]);

    if (coords.length === 0) {
      map.flyTo(DEFAULT_CENTER, DEFAULT_ZOOM, { duration: 0.6 });
    } else if (coords.length === 1) {
      map.flyTo(coords[0], 14, { duration: 0.6 });
    } else {
      map.fitBounds(L.latLngBounds(coords), {
        padding: [72, 72],
        maxZoom: 14,
        animate: true,
      });
    }
  };

  return (
    <div className="map-wrapper">
      <div ref={containerRef} className="leaflet-map-canvas" />

      <div className="map-overlay-controls">
        <button
          type="button"
          className="map-fab"
          onClick={handleFitAll}
          title="Tüm İşaretçilere Odakla"
        >
          <Crosshair size={15} />
          <span>Tümüne Odakla</span>
        </button>

        <button
          type="button"
          className={`map-fab ${showAllRoutes ? 'active' : ''}`}
          onClick={() => setShowAllRoutes((v) => !v)}
          title="Tüm Mesh Hop Rotalarını Göster / Gizle"
          aria-pressed={showAllRoutes}
        >
          <GitBranch size={15} />
          <span>{showAllRoutes ? 'Hop Rotaları: Açık' : 'Hop Rotaları: Seçili'}</span>
        </button>
      </div>

      <div className="map-legend">
        <div className="legend-title">
          <Layers size={13} />
          <span>Taktik Harita Göstergesi</span>
        </div>
        <div className="legend-items">
          <span className="legend-item">
            <i className="legend-dot dot-sos" />
            SOS (1: Kritik, 2: Yaralı, 3: Mahsur)
          </span>
          <span className="legend-item">
            <i className="legend-dot dot-safe" />
            Güvendeyim
          </span>
          <span className="legend-item">
            <i className="legend-dot dot-gw" />
            Gateway (GW-01)
          </span>
        </div>
      </div>
    </div>
  );
}
