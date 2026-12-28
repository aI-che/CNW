import { AlertTriangle, Send, ShieldCheck, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { DemoEmitInput, UrgencyLevel } from '../types/events';

interface DemoModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (input: DemoEmitInput) => Promise<void>;
}

const LOCATION_PRESETS = [
  { label: 'Antakya / Cebrail', lat: 36.2048, lng: 36.156 },
  { label: 'Antakya / Akevler', lat: 36.2115, lng: 36.1505 },
  { label: 'Antakya / Armutlu', lat: 36.1885, lng: 36.151 },
  { label: 'Kadıköy / Moda', lat: 40.9862, lng: 29.0285 },
  { label: 'Beşiktaş / Barbaros', lat: 41.0422, lng: 29.0067 },
  { label: 'Avcılar / Sahil', lat: 40.9792, lng: 28.7214 },
];

export function DemoModal({ isOpen, onClose, onSubmit }: DemoModalProps) {
  const [type, setType] = useState<'SOS' | 'SAFE'>('SOS');
  const [lat, setLat] = useState('36.2048');
  const [lng, setLng] = useState('36.1560');
  const [accuracyM, setAccuracyM] = useState('12');
  const [batteryPct, setBatteryPct] = useState('14');
  const [urgency, setUrgency] = useState<UrgencyLevel>(1);
  const [peopleCount, setPeopleCount] = useState('3');
  const [note, setNote] = useState('Enkaz altı, 3 kişi bilinci açık');
  const [hopCount, setHopCount] = useState('4');
  const [gatewayId, setGatewayId] = useState('GW-01');
  const [contactCount, setContactCount] = useState('2');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const applyPreset = (preset: { lat: number; lng: number }) => {
    const jitterLat = (Math.random() - 0.5) * 0.005;
    const jitterLng = (Math.random() - 0.5) * 0.005;
    setLat((preset.lat + jitterLat).toFixed(5));
    setLng((preset.lng + jitterLng).toFixed(5));
  };

  const handleTypeSwitch = (nextType: 'SOS' | 'SAFE') => {
    setType(nextType);
    if (nextType === 'SOS') {
      setNote('Enkaz altı, 2 kişi bilinci açık');
      setBatteryPct('18');
    } else {
      setNote('Ailemle toplanma alanındayım, güvendeyiz');
      setBatteryPct('64');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsedLat = Number(lat);
    const parsedLng = Number(lng);
    if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) {
      setError('Geçerli enlem ve boylam değerleri girin.');
      return;
    }

    setSubmitting(true);
    try {
      await onSubmit({
        type,
        lat: parsedLat,
        lng: parsedLng,
        accuracyM: Math.max(1, Number(accuracyM) || 15),
        batteryPct: Math.max(0, Math.min(100, Number(batteryPct) || 50)),
        urgency,
        peopleCount: type === 'SOS' ? Math.max(1, Number(peopleCount) || 1) : undefined,
        note,
        hopCount: Math.max(0, Math.min(15, Number(hopCount) || 0)),
        gatewayId,
        contactCount: Math.max(0, Math.min(5, Number(contactCount) || 0)),
      });
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Paket gönderilemedi. Backend bağlantısını kontrol edin.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Test Paketi Gönder">
      <div className="modal-card">
        <div className="modal-header">
          <div>
            <h3>Test Paketi Gönder</h3>
            <p>Canlı harita ve WebSocket akışını doğrulamak için demo mesh paketi üretin.</p>
          </div>
          <button
            type="button"
            className="drawer-close"
            onClick={onClose}
            aria-label="Kapat"
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-form">
          <div className="type-toggle-row">
            <button
              type="button"
              className={`type-toggle-btn sos ${type === 'SOS' ? 'active' : ''}`}
              onClick={() => handleTypeSwitch('SOS')}
            >
              <AlertTriangle size={16} />
              <span>SOS (Acil Yardım)</span>
            </button>
            <button
              type="button"
              className={`type-toggle-btn safe ${type === 'SAFE' ? 'active' : ''}`}
              onClick={() => handleTypeSwitch('SAFE')}
            >
              <ShieldCheck size={16} />
              <span>Güvendeyim (SAFE)</span>
            </button>
          </div>

          <div className="preset-bar">
            <span className="preset-label">Hızlı Konum:</span>
            <div className="preset-chips">
              {LOCATION_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="preset-chip"
                  onClick={() => applyPreset(p)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="form-grid-2">
            <label className="form-field">
              <span>Enlem (Lat)</span>
              <input
                type="number"
                step="0.00001"
                value={lat}
                onChange={(e) => setLat(e.target.value)}
                required
              />
            </label>
            <label className="form-field">
              <span>Boylam (Lng)</span>
              <input
                type="number"
                step="0.00001"
                value={lng}
                onChange={(e) => setLng(e.target.value)}
                required
              />
            </label>
          </div>

          <div className="form-grid-3">
            <label className="form-field">
              <span>Doğruluk (m)</span>
              <input
                type="number"
                min="1"
                max="500"
                value={accuracyM}
                onChange={(e) => setAccuracyM(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span>Batarya (%)</span>
              <input
                type="number"
                min="0"
                max="100"
                value={batteryPct}
                onChange={(e) => setBatteryPct(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span>Hop Sayısı</span>
              <input
                type="number"
                min="0"
                max="15"
                value={hopCount}
                onChange={(e) => setHopCount(e.target.value)}
              />
            </label>
          </div>

          {type === 'SOS' && (
            <div className="form-grid-2">
              <label className="form-field">
                <span>Aciliyet Seviyesi</span>
                <select
                  value={urgency}
                  onChange={(e) => setUrgency(Number(e.target.value) as UrgencyLevel)}
                >
                  <option value={1}>1 — Kritik / Enkaz Altı</option>
                  <option value={2}>2 — Yaralı</option>
                  <option value={3}>3 — Mahsur / Yardım</option>
                </select>
              </label>
              <label className="form-field">
                <span>Kişi Sayısı</span>
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={peopleCount}
                  onChange={(e) => setPeopleCount(e.target.value)}
                />
              </label>
            </div>
          )}

          <div className="form-grid-2">
            <label className="form-field">
              <span>Gateway ID</span>
              <input
                type="text"
                value={gatewayId}
                onChange={(e) => setGatewayId(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span>Bildirilecek Yakın Sayısı</span>
              <input
                type="number"
                min="0"
                max="5"
                value={contactCount}
                onChange={(e) => setContactCount(e.target.value)}
              />
            </label>
          </div>

          <label className="form-field">
            <span>Kısa Not (maks. 80 byte)</span>
            <input
              type="text"
              maxLength={80}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Durum notu..."
            />
          </label>

          {error && <div className="form-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              Vazgeç
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              <Send size={15} />
              <span>{submitting ? 'Gönderiliyor...' : 'Paketi Yayınla'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
