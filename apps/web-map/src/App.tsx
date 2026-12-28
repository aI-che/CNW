import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DemoModal } from './components/DemoModal';
import { DisasterMap } from './components/DisasterMap';
import { EventDetailDrawer } from './components/EventDetailDrawer';
import { EventSidebar } from './components/EventSidebar';
import { TopBar } from './components/TopBar';
import {
  createWsClient,
  fetchInitialEvents,
  importCsvText,
  loadHatayDemo,
  sendDemoPacket,
} from './lib/api';
import { playSosAlertChime } from './lib/audio';
import {
  applyAckEvent,
  applyDuplicateEvent,
  computeKpiStats,
  filterEvents,
  normalizeEvent,
  upsertEvent,
} from './lib/eventStore';
import type {
  ConnectionStatus,
  DemoEmitInput,
  DisasterEvent,
  EventFilter,
  WsMessage,
} from './types/events';

export function App() {
  const [events, setEvents] = useState<DisasterEvent[]>([]);
  const [filter, setFilter] = useState<EventFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>('reconnecting');
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingHatay, setIsLoadingHatay] = useState(false);
  const [isImportingCsv, setIsImportingCsv] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isDemoOpen, setIsDemoOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [, setClockTick] = useState(0);

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => {
      setToast((prev) => (prev === message ? null : prev));
    }, 3800);
  }, []);

  const loadEvents = useCallback(async (isManual = false) => {
    if (isManual) {
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
    }
    try {
      const initial = await fetchInitialEvents();
      setEvents(initial);
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? `Backend bağlantısı kurulamadı: ${err.message}`
          : 'Backend bağlantısı kurulamadı.',
      );
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  // Fetch initial events on mount
  useEffect(() => {
    void loadEvents(false);
  }, [loadEvents]);

  // Subscribe to live WebSocket events
  useEffect(() => {
    const client = createWsClient({
      onStatusChange: (status) => {
        setConnectionStatus(status);
        if (status === 'connected') {
          setError(null);
        }
      },
      onMessage: (msg: WsMessage) => {
        if (msg.event === 'packet:new') {
          const normalized = normalizeEvent(msg.data);
          if (normalized) {
            setEvents((prev) => upsertEvent(prev, normalized));
            if (normalized.nodeRole === 'SOS' && soundEnabledRef.current) {
              playSosAlertChime();
            }
            const label =
              normalized.displayId ||
              (normalized.nodeRole === 'SOS'
                ? 'SOS'
                : normalized.nodeRole === 'GATEWAY'
                  ? normalized.gatewayId
                  : 'Güvendeyim');
            showToast(
              normalized.nodeRole === 'SOS'
                ? `Yeni SOS (${label}) · ${normalized.locationName || `${normalized.hopCount} hop`}`
                : normalized.nodeRole === 'GATEWAY'
                  ? `Gateway aktif: ${label}`
                  : `Güvendeyim (${label}) · ${normalized.locationName || normalized.gatewayId}`,
            );
          }
        } else if (msg.event === 'packet:duplicate') {
          setEvents((prev) => applyDuplicateEvent(prev, msg.data));
        } else if (msg.event === 'ack:new') {
          setEvents((prev) => applyAckEvent(prev, msg.data));
        }
      },
    });

    return () => client.close();
  }, [showToast]);

  // Refresh relative timestamps every 30s
  useEffect(() => {
    const id = window.setInterval(() => setClockTick((t) => t + 1), 30000);
    return () => window.clearInterval(id);
  }, []);

  const stats = useMemo(() => computeKpiStats(events), [events]);

  const filteredEvents = useMemo(
    () => filterEvents(events, filter, searchQuery),
    [events, filter, searchQuery],
  );

  const selectedEvent = useMemo(
    () => events.find((e) => e.packetId === selectedId) ?? null,
    [events, selectedId],
  );

  const handleSelectEvent = useCallback((ev: DisasterEvent) => {
    setSelectedId(ev.packetId);
  }, []);

  const handleSendDemo = useCallback(
    async (input: DemoEmitInput) => {
      const result = await sendDemoPacket(input);
      if (result.event) {
        setEvents((prev) => upsertEvent(prev, result.event as DisasterEvent));
        setSelectedId(result.event.packetId);
      }
      showToast(
        `${input.type === 'SOS' ? 'SOS' : 'Güvendeyim'} test paketi gönderildi (${
          result.via === 'demo' ? '/demo/emit' : '/gateway/packets'
        })`,
      );
    },
    [showToast],
  );

  const handleLoadHatay = useCallback(async () => {
    setIsLoadingHatay(true);
    try {
      const res = await loadHatayDemo();
      if (res.events.length > 0) {
        setEvents((prev) => {
          let next = prev;
          for (const ev of res.events) {
            next = upsertEvent(next, ev);
          }
          return next;
        });
      }
      setError(null);
      showToast(`Hatay / Antakya veri seti yüklendi (${res.imported} kayıt)`);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Hatay CSV yüklenirken hata oluştu',
      );
    } finally {
      setIsLoadingHatay(false);
    }
  }, [showToast]);

  const handleImportCsv = useCallback(
    async (csvText: string, fileName: string) => {
      setIsImportingCsv(true);
      try {
        const res = await importCsvText(csvText);
        if (res.events.length > 0) {
          setEvents((prev) => {
            let next = prev;
            for (const ev of res.events) {
              next = upsertEvent(next, ev);
            }
            return next;
          });
        }
        setError(null);
        showToast(`${fileName} içe aktarıldı (${res.imported} kayıt)`);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'CSV içe aktarılamadı',
        );
      } finally {
        setIsImportingCsv(false);
      }
    },
    [showToast],
  );

  const handleToggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      if (next) {
        playSosAlertChime();
      }
      return next;
    });
  }, []);

  return (
    <div className="app-shell">
      <TopBar
        stats={stats}
        connectionStatus={connectionStatus}
        onOpenDemoModal={() => setIsDemoOpen(true)}
        onRefresh={() => void loadEvents(true)}
        isRefreshing={isRefreshing}
        onLoadHatay={() => void handleLoadHatay()}
        isLoadingHatay={isLoadingHatay}
        onImportCsv={(csv, name) => void handleImportCsv(csv, name)}
        isImportingCsv={isImportingCsv}
        soundEnabled={soundEnabled}
        onToggleSound={handleToggleSound}
      />

      <main className="workspace-grid">
        <EventSidebar
          events={filteredEvents}
          allCount={stats.totalEvents}
          sosCount={stats.activeSos}
          safeCount={stats.safeCount}
          gatewayCount={stats.gatewayCount}
          filter={filter}
          onFilterChange={setFilter}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          selectedId={selectedId}
          onSelectEvent={handleSelectEvent}
          isLoading={isLoading}
          error={error}
        />

        <section className="map-stage" aria-label="Etkileşimli Afet Haritası">
          <DisasterMap
            events={filteredEvents}
            allEvents={events}
            selectedEvent={selectedEvent}
            onSelectEvent={handleSelectEvent}
          />

          <EventDetailDrawer
            event={selectedEvent}
            onClose={() => setSelectedId(null)}
          />
        </section>
      </main>

      <DemoModal
        isOpen={isDemoOpen}
        onClose={() => setIsDemoOpen(false)}
        onSubmit={handleSendDemo}
      />

      {toast && (
        <div className="toast-banner" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}

export default App;
