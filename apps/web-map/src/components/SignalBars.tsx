import { getSignalMeta } from '../lib/format';

interface SignalBarsProps {
  rssiDbm?: number | null;
  showLabel?: boolean;
}

export function SignalBars({ rssiDbm, showLabel = true }: SignalBarsProps) {
  if (rssiDbm === undefined || rssiDbm === null || !Number.isFinite(rssiDbm)) {
    return null;
  }

  const meta = getSignalMeta(rssiDbm);

  return (
    <span
      className="signal-indicator"
      title={`Sinyal: ${meta.label} (${meta.quality})`}
    >
      <span className="signal-bars" aria-hidden="true">
        {[1, 2, 3, 4].map((level) => (
          <span
            key={level}
            className={`signal-bar bar-${level} ${level <= meta.bars ? 'active' : ''}`}
            style={level <= meta.bars ? { backgroundColor: meta.color } : undefined}
          />
        ))}
      </span>
      {showLabel && (
        <span className="signal-dbm" style={{ color: meta.color }}>
          {meta.label}
        </span>
      )}
    </span>
  );
}
