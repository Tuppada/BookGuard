import React from 'react';
import { TripState, formatInr } from './chatTypes';
import type { PlannerTarget } from '../../services/chatApi';

interface Props {
  trip: TripState | null;
  open: boolean;
  /** What was just added / removed, shown briefly at the top of the popup. */
  flash: string | null;
  busy: boolean;
  onClose: () => void;
  onOpen: () => void;
  onRemove: (target: PlannerTarget, itemId?: string) => void;
  onChange?: (target: PlannerTarget) => void;
  onReserve: () => void;
}

const MODE_ICON = { flight: '✈️', train: '🚆', bus: '🚌' } as const;

/** Missing trip details, in plain words, so the user knows what to tell the chatbot. */
function missingDetails(t: TripState): string[] {
  const m: string[] = [];
  if (!t.origin) m.push('starting city');
  if (!t.startDate) m.push('travel date');
  if (!t.durationDays) m.push('number of days');
  if (!t.travellers) m.push('number of travellers');
  return m;
}

/**
 * Pop-up summary of everything in the package. Adding or removing an item updates this list
 * instead of posting another chat message.
 */
export const PackagePopup: React.FC<Props> = ({ trip, open, flash, busy, onClose, onOpen, onRemove, onChange, onReserve }) => {
  const items = trip
    ? [trip.transport, trip.hotel].filter(Boolean).length + trip.places.length
    : 0;

  const launcher = (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open package, ${items} items`}
      data-testid="package-launcher"
      style={{
        position: 'fixed', right: 18, bottom: 18, zIndex: 900, padding: '12px 18px', borderRadius: 999, cursor: 'pointer',
        background: 'linear-gradient(135deg, #0ea5e9, #2563eb)', color: '#fff', fontWeight: 800, fontSize: '0.9rem',
        border: 'none', boxShadow: '0 8px 24px rgba(14,165,233,0.4)'
      }}
    >
      🧳 My package ({items})
    </button>
  );

  if (!open || !trip) return items > 0 && trip ? launcher : null;

  const people = trip.travellers ?? 1;
  const nights = trip.durationDays ? Math.max(1, trip.durationDays - 1) : 1;
  const missing = missingDetails(trip);
  const canReserve = items > 0 && missing.length === 0 && !busy;

  const row = (key: string, icon: string, title: string, sub: string, price: string, remove?: () => void, change?: () => void) => (
    <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 0', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
      <span style={{ fontSize: '1.3rem' }}>{icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ color: '#f8fafc', fontWeight: 700, fontSize: '0.88rem' }}>{title}</div>
        <div style={{ color: '#94a3b8', fontSize: '0.76rem' }}>{sub}</div>
      </div>
      <div style={{ color: '#38bdf8', fontWeight: 800, fontSize: '0.85rem', whiteSpace: 'nowrap' }}>{price}</div>
      {change && (
        <button type="button" onClick={change} disabled={busy} aria-label={`Change ${title}`}
          style={{ background: 'transparent', border: '1px solid rgba(56,189,248,0.5)', color: '#7dd3fc', borderRadius: 8, padding: '4px 9px', cursor: 'pointer', fontSize: '0.74rem', fontWeight: 700 }}>
          Change
        </button>
      )}
      {remove && (
        <button type="button" onClick={remove} disabled={busy} aria-label={`Remove ${title}`}
          style={{ background: 'transparent', border: '1px solid rgba(248,113,113,0.5)', color: '#fca5a5', borderRadius: 8, padding: '4px 9px', cursor: 'pointer', fontSize: '0.74rem', fontWeight: 700 }}>
          Remove
        </button>
      )}
    </div>
  );

  return (
    <div role="dialog" aria-label="Your package" data-testid="package-popup"
      style={{
        position: 'fixed', right: 18, bottom: 18, zIndex: 900, width: 'min(400px, calc(100vw - 36px))', maxHeight: '75vh',
        overflowY: 'auto', background: '#0b1220', border: '1px solid rgba(56,189,248,0.35)', borderRadius: 18,
        boxShadow: '0 20px 50px rgba(0,0,0,0.6)', padding: '16px 18px'
      }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ color: '#f8fafc', fontWeight: 900, fontSize: '1.05rem' }}>🧳 Your package</div>
        <button type="button" onClick={onClose} aria-label="Close package" style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: '1.2rem', cursor: 'pointer' }}>✕</button>
      </div>
      {trip.destination && (
        <div style={{ color: '#94a3b8', fontSize: '0.78rem', marginTop: 2 }}>
          {trip.origin ? `${trip.origin.name} ➔ ` : ''}{trip.destination.name}
          {trip.durationDays ? ` · ${trip.durationDays} days` : ''}{trip.travellers ? ` · ${trip.travellers} travellers` : ''}
        </div>
      )}

      {flash && (
        <div role="status" style={{ marginTop: 10, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.4)', color: '#6ee7b7', borderRadius: 10, padding: '7px 12px', fontSize: '0.82rem', fontWeight: 700 }}>
          ✓ {flash}
        </div>
      )}

      <div style={{ marginTop: 6 }}>
        {items === 0 && <div style={{ color: '#94a3b8', fontSize: '0.85rem', padding: '14px 0' }}>Nothing added yet. Use "Add to package" on the options in the chat.</div>}
        {trip.transport && row('transport', MODE_ICON[trip.transport.mode] ?? '🧭',
          `${trip.transport.operator} ${trip.transport.code}`.trim(), `${trip.transport.mode} · ${trip.transport.departure} → ${trip.transport.arrival}`,
          formatInr(trip.transport.pricePerPerson * people), () => onRemove('transport'), onChange ? () => onChange('transport') : undefined)}
        {trip.hotel && row('hotel', '🏨', trip.hotel.name, `${formatInr(trip.hotel.pricePerNight)} / night × ${nights} night${nights === 1 ? '' : 's'}`,
          formatInr(trip.hotel.pricePerNight * nights), () => onRemove('hotel'), onChange ? () => onChange('hotel') : undefined)}
        {trip.places.map(p => row(p.id, '📍', p.name, `${p.area} · ${p.durationHrs}h`,
          p.entryFeeInr ? formatInr(p.entryFeeInr * people) : 'Free', () => onRemove('place', p.id), onChange ? () => onChange('place') : undefined))}
      </div>

      {trip.estimate && items > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 0 4px', color: '#f8fafc', fontWeight: 900 }}>
          <span>Estimated total</span><span style={{ color: '#38bdf8' }}>{formatInr(trip.estimate.total)}</span>
        </div>
      )}

      {items > 0 && missing.length > 0 && (
        <div style={{ color: '#fbbf24', fontSize: '0.8rem', margin: '6px 0' }}>
          Tell the chatbot your {missing.join(', ')} to finish the plan.
        </div>
      )}

      <button type="button" onClick={onReserve} disabled={!canReserve} className="btn btn-primary"
        style={{ width: '100%', marginTop: 10, justifyContent: 'center' }}>
        Reserve complete package
      </button>
    </div>
  );
};
