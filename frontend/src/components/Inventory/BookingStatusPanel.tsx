import React, { useEffect, useState } from 'react';

const BASE_URL = import.meta.env.VITE_API_URL || '';
const ICON: Record<string, string> = { flight: '✈️', train: '🚆', bus: '🚌', hotel: '🏨', package: '🎁' };

interface BookingRow {
  bookingId: string; status: string; totalAmount: string; createdAt: string; updatedAt: string;
  quantity: number | null; expiresAt: string | null; inventoryId: string | null;
  name: string | null; code: string | null; resourceType: string | null; origin: string | null; destination: string | null;
  lastReason: string | null;
  bookedBy?: string | null;
}

/** Booking states shown in plain words. */
const STATUS: Record<string, { label: string; group: string; color: string; bg: string }> = {
  HELD:        { label: 'Active hold', group: 'active',   color: '#fbbf24', bg: 'rgba(251,191,36,0.12)' },
  PENDING:     { label: 'Pending',     group: 'active',   color: '#fbbf24', bg: 'rgba(251,191,36,0.12)' },
  RECONCILING: { label: 'Verifying with provider', group: 'active', color: '#22d3ee', bg: 'rgba(34,211,238,0.12)' },
  CONFIRMED:   { label: 'Accepted',    group: 'accepted', color: '#34d399', bg: 'rgba(52,211,153,0.12)' },
  FAILED:      { label: 'Rejected',    group: 'rejected', color: '#f87171', bg: 'rgba(248,113,113,0.12)' },
  EXPIRED:     { label: 'Expired – seats returned', group: 'expired', color: '#94a3b8', bg: 'rgba(148,163,184,0.12)' },
  RELEASED:    { label: 'Released – seats returned', group: 'expired', color: '#94a3b8', bg: 'rgba(148,163,184,0.12)' },
  CANCELLED:   { label: 'Cancelled',   group: 'expired', color: '#94a3b8', bg: 'rgba(148,163,184,0.12)' }
};
const GROUPS = [
  { id: 'all', label: 'All' }, { id: 'active', label: '⏳ Active holds' }, { id: 'accepted', label: '✅ Accepted' },
  { id: 'rejected', label: '❌ Rejected' }, { id: 'expired', label: '↩ Expired / returned' }
] as const;

const statusOf = (s: string, reason?: string | null) => {
  // A hold released because the payment failed / was declined is a rejection, not a customer cancellation.
  if (s === 'RELEASED' && /fail|declin|reject/i.test(reason ?? '')) {
    return { label: 'Rejected – payment failed, seats returned', group: 'rejected', color: '#f87171', bg: 'rgba(248,113,113,0.12)' };
  }
  if (s === 'RELEASED') return { ...STATUS.RELEASED, label: 'Cancelled by customer – seats returned' };
  return STATUS[s] ?? { label: s, group: 'expired', color: '#94a3b8', bg: 'rgba(148,163,184,0.12)' };
};

interface Props {
  /** Username of the logged-in traveller: their rows are marked "you". */
  currentUser?: string;
  /** Change this value to force an immediate refetch (e.g. the live inventory list). */
  refreshKey?: unknown;
}

/** Every booking and its status: active hold (with countdown), accepted, rejected, expired / released. */
export const BookingStatusPanel: React.FC<Props> = ({ refreshKey, currentUser }) => {
  const [bookings, setBookings] = useState<BookingRow[]>([]);
  const [group, setGroup] = useState<(typeof GROUPS)[number]['id']>('all');
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Refetch on every change signal, plus a light poll to catch rejections and state changes.
  useEffect(() => {
    let cancelled = false;
    const load = () => fetch(`${BASE_URL}/api/inventory/bookings`)
      .then(r => r.json())
      .then(d => { if (!cancelled && d?.success && Array.isArray(d.bookings)) setBookings(d.bookings); })
      .catch(() => { /* keep last known list */ });
    load();
    const t = window.setInterval(load, 3000);
    return () => { cancelled = true; window.clearInterval(t); };
  }, [refreshKey]);

  const chip = (active: boolean) => ({
    padding: '6px 12px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.12)', cursor: 'pointer', fontWeight: 700, fontSize: '0.8rem',
    background: active ? 'linear-gradient(135deg, #0ea5e9, #2563eb)' : 'transparent', color: active ? '#fff' : '#94a3b8'
  }) as const;
  const groupCount = (g: string) => bookings.filter(b => g === 'all' || statusOf(b.status, b.lastReason).group === g).length;
  const visible = bookings.filter(b => group === 'all' || statusOf(b.status, b.lastReason).group === group);

  return (
    <div style={{ background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '16px' }} data-testid="booking-activity">
      <h3 style={{ margin: 0, color: '#f8fafc', fontSize: '1.05rem', fontWeight: 800 }}>Booking status</h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '10px 0' }}>
        {GROUPS.map(g => <button key={g.id} onClick={() => setGroup(g.id)} style={chip(group === g.id)}>{g.label} ({groupCount(g.id)})</button>)}
      </div>
      {visible.length === 0 && <div style={{ color: '#94a3b8', fontSize: '0.85rem', padding: '8px 0' }}>No bookings in this state yet.</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 340, overflowY: 'auto' }}>
        {visible.map(b => {
          const st = statusOf(b.status, b.lastReason);
          const left = b.status === 'HELD' && b.expiresAt ? Math.max(0, Math.ceil((new Date(b.expiresAt).getTime() - now) / 1000)) : null;
          return (
            <div key={b.bookingId} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: '10px 12px', borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: `1px solid ${st.color}33` }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ color: '#f8fafc', fontWeight: 700, fontSize: '0.88rem' }}>
                  {ICON[b.resourceType ?? ''] ?? '•'} {b.name ?? 'Booking'} {b.code ? <span style={{ color: '#64748b', fontWeight: 600 }}>· {b.code}</span> : null}
                  {b.quantity ? <span style={{ color: '#94a3b8', fontWeight: 600 }}> × {b.quantity}</span> : null}
                </div>
                <div style={{ color: '#64748b', fontSize: '0.74rem', marginTop: 2 }}>
                  <span data-no-translate>{b.bookedBy ? <b style={{ color: b.bookedBy === currentUser ? '#38bdf8' : '#e2e8f0' }}>👤 {b.bookedBy === currentUser ? `${b.bookedBy} (you)` : b.bookedBy} · </b> : null}{b.bookingId.slice(0, 16)}… · ₹{Number(b.totalAmount).toLocaleString('en-IN')} · {new Date(b.updatedAt).toLocaleTimeString()}</span>
                  {b.lastReason ? <> <span data-no-translate>·</span> <span>{b.lastReason}</span></> : null}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <span style={{ color: st.color, background: st.bg, borderRadius: 6, padding: '3px 10px', fontWeight: 800, fontSize: '0.78rem' }}>{st.label}</span>
                {left !== null && (
                  <div style={{ color: left <= 10 ? '#fca5a5' : '#fbbf24', fontSize: '0.74rem', fontWeight: 700, marginTop: 4 }}>
                    releases in {String(Math.floor(left / 60)).padStart(2, '0')}:{String(left % 60).padStart(2, '0')}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
