import {
  Activity,
  AlertTriangle,
  Database,
  Download,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Upload,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useRef, type ChangeEvent } from 'react';
import { getExportCsvUrl } from '../lib/api';
import type { ConnectionStatus, KpiStats } from '../types/events';

interface TopBarProps {
  stats: KpiStats;
  connectionStatus: ConnectionStatus;
  onOpenDemoModal: () => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onLoadHatay: () => void;
  isLoadingHatay: boolean;
  onImportCsv: (csvText: string, fileName: string) => void;
  isImportingCsv: boolean;
  soundEnabled: boolean;
  onToggleSound: () => void;
}

export function TopBar({
  stats,
  connectionStatus,
  onOpenDemoModal,
  onRefresh,
  isRefreshing,
  onLoadHatay,
  isLoadingHatay,
  onImportCsv,
  isImportingCsv,
  soundEnabled,
  onToggleSound,
}: TopBarProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const statusConfig = {
    connected: {
      label: 'Canlı WS',
      className: 'status-pill status-connected',
      icon: <Wifi size={13} />,
    },
    reconnecting: {
      label: 'Yeniden Bağlanıyor',
      className: 'status-pill status-reconnecting',
      icon: <RefreshCw size={13} className="spin" />,
    },
    disconnected: {
      label: 'Çevrimdışı',
      className: 'status-pill status-disconnected',
      icon: <WifiOff size={13} />,
    },
  }[connectionStatus];

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (text.trim()) {
        onImportCsv(text, file.name);
      }
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  };

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <div className="brand-emblem" aria-hidden="true">
          <Radio size={19} />
        </div>
        <div>
          <div className="brand-title">
            CNW <span className="brand-subtitle">Canlı Afet Haritası</span>
          </div>
          <div className="brand-meta">İnternetsiz Mesh &amp; Deprem Komuta Merkezi</div>
        </div>
      </div>

      <div className="kpi-strip" role="region" aria-label="Canlı İstatistikler">
        <div className="kpi-card kpi-sos">
          <div className="kpi-icon">
            <AlertTriangle size={15} />
          </div>
          <div className="kpi-content">
            <span className="kpi-value">{stats.activeSos}</span>
            <span className="kpi-label">Aktif SOS</span>
          </div>
        </div>

        <div className="kpi-card kpi-safe">
          <div className="kpi-icon">
            <ShieldCheck size={15} />
          </div>
          <div className="kpi-content">
            <span className="kpi-value">{stats.safeCount}</span>
            <span className="kpi-label">Güvendeyim</span>
          </div>
        </div>

        <div className="kpi-card kpi-hop">
          <div className="kpi-icon">
            <Activity size={15} />
          </div>
          <div className="kpi-content">
            <span className="kpi-value">{stats.avgHop.toFixed(1)}</span>
            <span className="kpi-label">Ort. Hop</span>
          </div>
        </div>

        <div className="kpi-card kpi-gw">
          <div className="kpi-icon">
            <Radio size={15} />
          </div>
          <div className="kpi-content">
            <span className="kpi-value">{stats.activeGateways}</span>
            <span className="kpi-label">Aktif Gateway</span>
          </div>
        </div>
      </div>

      <div className="topbar-actions">
        <div className={statusConfig.className} title="WebSocket Bağlantı Durumu">
          <span className="status-dot" />
          {statusConfig.icon}
          <span>{statusConfig.label}</span>
        </div>

        <button
          type="button"
          className={`btn btn-glass ${soundEnabled ? 'btn-sound-on' : ''}`}
          onClick={onToggleSound}
          title={soundEnabled ? 'Sesli SOS Alarmı Açık' : 'Sesli SOS Alarmı Kapalı'}
          aria-pressed={soundEnabled}
        >
          {soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
          <span className="hide-xl">Alarm</span>
        </button>

        <button
          type="button"
          className="btn btn-cyan"
          onClick={onLoadHatay}
          disabled={isLoadingHatay}
          title="Hatay / Antakya Afet Veri Setini Yükle"
        >
          <Database size={14} className={isLoadingHatay ? 'spin' : ''} />
          <span>{isLoadingHatay ? 'Yükleniyor...' : 'Hatay CSV Yükle'}</span>
        </button>

        <input
          ref={fileInputRef}
          type="file"
          accept=".csv,text/csv"
          onChange={handleFileChange}
          style={{ display: 'none' }}
          aria-hidden="true"
        />

        <button
          type="button"
          className="btn btn-glass"
          onClick={() => fileInputRef.current?.click()}
          disabled={isImportingCsv}
          title="Yerel CSV Dosyasını İçe Aktar"
        >
          <Upload size={14} />
          <span className="hide-lg">{isImportingCsv ? 'Aktarılıyor...' : 'CSV İçe Aktar'}</span>
        </button>

        <a
          href={getExportCsvUrl()}
          download="cnw-disaster-feed.csv"
          className="btn btn-glass"
          title="Mevcut Olayları CSV Olarak İndir"
        >
          <Download size={14} />
          <span className="hide-xl">CSV İndir</span>
        </a>

        <button
          type="button"
          className="btn btn-glass icon-only"
          onClick={onRefresh}
          disabled={isRefreshing}
          title="Olayları Yenile"
        >
          <RefreshCw size={14} className={isRefreshing ? 'spin' : ''} />
        </button>

        <button
          type="button"
          className="btn btn-primary"
          onClick={onOpenDemoModal}
        >
          <Send size={14} />
          <span>Test Paketi</span>
        </button>
      </div>
    </header>
  );
}
