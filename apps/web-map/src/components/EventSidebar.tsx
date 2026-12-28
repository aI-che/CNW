import {
  AlertTriangle,
  Battery,
  Clock,
  GitBranch,
  MapPin,
  Radio,
  Search,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import {
  formatRelativeTime,
  getBatteryStatus,
  getPriorityPillClass,
  getUrgencyInfo,
  shortPubKey,
} from '../lib/format';
import type { DisasterEvent, EventFilter } from '../types/events';
import { SignalBars } from './SignalBars';

interface EventSidebarProps {
  events: DisasterEvent[];
  allCount: number;
  sosCount: number;
  safeCount: number;
  gatewayCount: number;
  filter: EventFilter;
  onFilterChange: (filter: EventFilter) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  selectedId: string | null;
  onSelectEvent: (ev: DisasterEvent) => void;
  isLoading: boolean;
  error: string | null;
}

export function EventSidebar({
  events,
  allCount,
  sosCount,
  safeCount,
  gatewayCount,
  filter,
  onFilterChange,
  searchQuery,
  onSearchChange,
  selectedId,
  onSelectEvent,
  isLoading,
  error,
}: EventSidebarProps) {
  return (
    <aside className="sidebar" aria-label="Canlı Olay Akışı">
      <div className="sidebar-header">
        <div className="sidebar-title-row">
          <h2>Canlı Olay Akışı</h2>
          <span className="feed-count-badge">{events.length}</span>
        </div>

        <div className="search-box">
          <Search size={15} className="search-icon" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="ID, mahalle, kategori, not veya gateway ara..."
            aria-label="Olaylarda ara"
          />
          {searchQuery && (
            <button
              type="button"
              className="search-clear"
              onClick={() => onSearchChange('')}
              aria-label="Aramayı temizle"
            >
              <X size={14} />
            </button>
          )}
        </div>

        <div className="filter-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'ALL'}
            className={`filter-tab ${filter === 'ALL' ? 'active' : ''}`}
            onClick={() => onFilterChange('ALL')}
          >
            Tümü <span>{allCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'SOS'}
            className={`filter-tab filter-sos ${filter === 'SOS' ? 'active' : ''}`}
            onClick={() => onFilterChange('SOS')}
          >
            SOS <span>{sosCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'SAFE'}
            className={`filter-tab filter-safe ${filter === 'SAFE' ? 'active' : ''}`}
            onClick={() => onFilterChange('SAFE')}
          >
            Güvende <span>{safeCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'GATEWAY'}
            className={`filter-tab filter-gw ${filter === 'GATEWAY' ? 'active' : ''}`}
            onClick={() => onFilterChange('GATEWAY')}
          >
            GW <span>{gatewayCount}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="sidebar-alert" role="alert">
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      <div className="event-list">
        {isLoading && events.length === 0 ? (
          <div className="empty-state">
            <div className="spinner-ring" />
            <p>Mesh olayları yükleniyor...</p>
          </div>
        ) : events.length === 0 ? (
          <div className="empty-state">
            <p className="empty-title">Gösterilecek olay yok</p>
            <p className="empty-desc">
              Üst bardan <strong>Hatay CSV Yükle</strong> ile saha verisini yükleyebilir veya
              simülatörden canlı paket gönderebilirsiniz.
            </p>
          </div>
        ) : (
          events.map((ev) => {
            const isSelected = ev.packetId === selectedId;
            const urgency = ev.nodeRole === 'SOS' ? getUrgencyInfo(ev.urgency) : null;
            const battery = getBatteryStatus(ev.batteryPct);
            const cardRoleClass =
              ev.nodeRole === 'SOS'
                ? 'card-sos'
                : ev.nodeRole === 'GATEWAY'
                  ? 'card-gw'
                  : 'card-safe';

            return (
              <button
                key={ev.packetId}
                type="button"
                className={`event-card ${cardRoleClass} ${isSelected ? 'selected' : ''}`}
                onClick={() => onSelectEvent(ev)}
              >
                <div className="event-card-top">
                  <div className="event-type-group">
                    {ev.nodeRole === 'SOS' ? (
                      <span className="type-badge badge-sos">
                        <AlertTriangle size={11} />
                        {ev.displayId || 'SOS'}
                      </span>
                    ) : ev.nodeRole === 'GATEWAY' ? (
                      <span className="type-badge badge-gw">
                        <Radio size={11} />
                        {ev.displayId || ev.gatewayId}
                      </span>
                    ) : (
                      <span className="type-badge badge-safe">
                        <ShieldCheck size={11} />
                        {ev.displayId || 'GÜVENDEYİM'}
                      </span>
                    )}

                    {ev.priorityLabel ? (
                      <span className={`priority-pill ${getPriorityPillClass(ev.priorityLabel)}`}>
                        {ev.priorityLabel}
                      </span>
                    ) : (
                      urgency && (
                        <span
                          className="urgency-chip"
                          style={{ backgroundColor: urgency.badgeBg }}
                        >
                          U{urgency.level} · {urgency.shortLabel}
                        </span>
                      )
                    )}
                  </div>

                  <span className="event-time">
                    <Clock size={11} />
                    {ev.nodeRole === 'GATEWAY' && ev.statusLabel === 'Aktif'
                      ? 'Canlı'
                      : formatRelativeTime(ev.receivedAt)}
                  </span>
                </div>

                {(ev.category || ev.locationName) && (
                  <div className="event-tactical-row">
                    {ev.category && <span className="category-tag">{ev.category}</span>}
                    {ev.locationName && (
                      <span className="location-tag">
                        <MapPin size={11} />
                        {ev.locationName}
                        {ev.distanceLabel ? ` · ${ev.distanceLabel}` : ''}
                      </span>
                    )}
                  </div>
                )}

                <div className="event-note">
                  {ev.note ||
                    (ev.nodeRole === 'SOS'
                      ? 'Acil yardım çağrısı (not yok)'
                      : ev.nodeRole === 'GATEWAY'
                        ? 'Aktif uydu/4G ağ geçidi'
                        : 'Güvendeyim bildirimi')}
                </div>

                <div className="event-meta-row">
                  <span className="meta-mono" title={ev.senderPubKey}>
                    {ev.statusLabel || shortPubKey(ev.senderPubKey)}
                  </span>

                  <div className="meta-chips">
                    <SignalBars rssiDbm={ev.rssiDbm} />

                    <span className="meta-chip" title="Hop Sayısı">
                      <GitBranch size={11} />
                      {ev.hopCount} hop
                    </span>

                    {ev.peopleCount && (
                      <span className="meta-chip" title="Kişi Sayısı">
                        <Users size={11} />
                        {ev.peopleCount}
                      </span>
                    )}

                    {ev.batteryPct !== null && (
                      <span
                        className={`meta-chip ${battery.isCritical ? 'battery-critical-pulse' : ''}`}
                        style={{ color: battery.color }}
                        title={battery.label}
                      >
                        <Battery size={11} />%{battery.pct}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
