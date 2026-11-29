import React, { useEffect, useMemo, useState } from 'react';
import { BookingStatusPanel } from './BookingStatusPanel';

interface InventoryViewProps {
  /** Live inventory rows; App keeps this fresh over SSE (hold / confirm / expiry events). */
  items: any[];
  invariants: any;
  /** Username of the logged-in traveller, to mark their own holds. */
  currentUser?: string;
}

interface ActiveHold {
  holdId: string;
  bookingId: string;
  inventoryId: string;
  quantity: number;
  expiresAt: string;
  heldBy?: string;
}

const BASE_URL = import.meta.env.VITE_API_URL || '';
const TYPES = ['all', 'flight', 'train', 'bus', 'hotel', 'airbnb', 'package'] as const;
const ICON: Record<string, string> = { flight: '✈️', train: '🚆', bus: '🚌', hotel: '🏨', airbnb: '🏡', package: '🎁' };
const UNIT: Record<string, string> = { flight: 'seats', train: 'seats', bus: 'seats', hotel: 'rooms', airbnb: 'stays', package: 'packages' };
const PLURAL: Record<string, string> = { flight: 'Flights', train: 'Trains', bus: 'Buses', hotel: 'Hotels', airbnb: 'Airbnb stays', package: 'Packages' };
const isLive = (i: any) => String(i.id).startsWith('serp_');

export const InventoryView: React.FC<InventoryViewProps> = ({ items, invariants, currentUser }) => {
  const [type, setType] = useState<(typeof TYPES)[number]>('all');
  const [source, setSource] = useState<'all' | 'live' | 'local'>('all');
  const [holds, setHolds] = useState<ActiveHold[]>([]);
  const [now, setNow] = useState(Date.now());

  // Per-second tick so hold countdowns move without refetching.
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Refetch active holds whenever stock changes (every hold / confirm / expiry changes a counter).
  useEffect(() => {
    let cancelled = false;
    fetch(`${BASE_URL}/api/inventory/holds/active`)
      .then(r => r.json())
      .then(d => { if (!cancelled && d?.success) setHolds(d.holds); })
      .catch(() => { /* keep last known holds */ });
    return () => { cancelled = true; };
  }, [items]);

  const holdsByItem = useMemo(() => {
    const m = new Map<string, ActiveHold[]>();
    for (const h of holds) m.set(h.inventoryId, [...(m.get(h.inventoryId) ?? []), h]);
    return m;
  }, [holds]);

  const rows = items.filter(i =>
    (type === 'all' || i.resource_type === type) &&
    (source === 'all' || (source === 'live') === isLive(i))
  );

  const sum = (k: string) => rows.reduce((a, i) => a + Number(i[k] ?? 0), 0);
  const totals = { total: sum('total_quantity'), available: sum('available_quantity'), held: sum('held_quantity'), confirmed: sum('confirmed_quantity') };
  const balanced = rows.every(i => Number(i.available_quantity) + Number(i.held_quantity) + Number(i.confirmed_quantity) === Number(i.total_quantity));
  const oversold = rows.filter(i => Number(i.available_quantity) < 0).length;

  const card = (label: string, value: React.ReactNode, color: string) => (
    <div style={{ flex: '1 1 140px', background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '14px 16px' }}>
      <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase' }}>{label}</div>
      <div style={{ color, fontSize: '1.7rem', fontWeight: 900, marginTop: 2 }}>{value}</div>
    </div>
  );
  const chip = (active: boolean) => ({
    padding: '6px 12px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.12)', cursor: 'pointer', fontWeight: 700, fontSize: '0.8rem',
    background: active ? 'linear-gradient(135deg, #0ea5e9, #2563eb)' : 'transparent', color: active ? '#fff' : '#94a3b8'
  }) as const;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }} data-testid="inventory-view">
      <div>
        <h2 style={{ margin: 0, color: '#f8fafc', fontSize: '1.5rem', fontWeight: 900 }}>📦 Live Inventory</h2>
        <div style={{ color: '#94a3b8', fontSize: '0.85rem', marginTop: 4 }}>
          Every seat and room is always exactly one of: available, held (1-minute payment window) or confirmed. Unpaid holds return to available automatically.
        </div>
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {card('Total units', totals.total, '#f8fafc')}
        {card('Available', totals.available, '#10b981')}
        {card('On hold', totals.held, '#fbbf24')}
        {card('Confirmed', totals.confirmed, '#38bdf8')}
        {card('Oversold', oversold, oversold ? '#f87171' : '#10b981')}
      </div>
      <div style={{ color: balanced && !oversold ? '#10b981' : '#f87171', fontSize: '0.82rem', fontWeight: 700 }}>
        {balanced && !oversold ? '✓ Invariant holds: available + held + confirmed = total for every item' : '⚠ Inventory invariant violated'}
        {invariants?.equation ? <span style={{ color: '#64748b', fontWeight: 500 }}> · system-wide {invariants.equation}</span> : null}
      </div>

      {/* Totals per category: total / available / held / confirmed, in that category's own unit */}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }} data-testid="type-totals">
        {TYPES.filter(t => t !== 'all' && items.some(i => i.resource_type === t)).map(t => {
          const rs = items.filter(i => i.resource_type === t);
          const n = (k: string) => rs.reduce((a, i) => a + Number(i[k] ?? 0), 0);
          return (
            <div key={t} style={{ flex: '1 1 200px', background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '12px 14px' }}>
              <div style={{ color: '#f8fafc', fontWeight: 800 }}>{ICON[t]} {PLURAL[t]} <span style={{ color: '#64748b', fontWeight: 600 }}>· {rs.length} listings</span></div>
              <div style={{ color: '#f8fafc', fontSize: '1.3rem', fontWeight: 900, margin: '4px 0' }}>{n('total_quantity')} <span style={{ fontSize: '0.8rem', color: '#94a3b8', fontWeight: 600 }}>total {UNIT[t]}</span></div>
              <div style={{ fontSize: '0.78rem', fontWeight: 800, display: 'flex', gap: 10 }}>
                <span style={{ color: '#10b981' }}>{n('available_quantity')} free</span>
                <span style={{ color: '#fbbf24' }}>{n('held_quantity')} held</span>
                <span style={{ color: '#38bdf8' }}>{n('confirmed_quantity')} booked</span>
              </div>
            </div>
          );
        })}
      </div>

      <BookingStatusPanel refreshKey={items} currentUser={currentUser} />

      <h3 style={{ margin: '4px 0 -6px', color: '#f8fafc', fontSize: '1.05rem', fontWeight: 800 }}>Stock</h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {TYPES.map(t => <button key={t} onClick={() => setType(t)} style={chip(type === t)}>{t === 'all' ? 'All' : `${ICON[t]} ${PLURAL[t]}`}</button>)}
        <span style={{ width: 12 }} />
        {(['all', 'live', 'local'] as const).map(s => (
          <button key={s} onClick={() => setSource(s)} style={chip(source === s)}>{s === 'all' ? 'All sources' : s === 'live' ? '🔴 Live (SerpApi)' : 'Local'}</button>
        ))}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {rows.length === 0 && <div style={{ color: '#94a3b8', padding: 20 }}>No inventory yet. Run a search in Search & Book to pull live listings.</div>}
        {rows.map(i => {
          const total = Math.max(1, Number(i.total_quantity));
          const pct = (n: number) => `${(Number(n) / total) * 100}%`;
          const itemHolds = holdsByItem.get(i.id) ?? [];
          return (
            <div key={i.id} style={{ background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '14px 16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ color: '#f8fafc', fontWeight: 800 }}>
                    {ICON[i.resource_type] ?? '•'} {i.name} <span style={{ color: '#64748b', fontWeight: 600 }}>· {i.code}</span>
                    {isLive(i) && <span style={{ marginLeft: 8, color: '#38bdf8', fontSize: '0.72rem', fontWeight: 700, background: 'rgba(56,189,248,0.12)', padding: '2px 8px', borderRadius: 4 }}>🔴 Live · SerpApi</span>}
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '0.8rem', marginTop: 2 }}>
                    {i.origin === i.destination ? i.origin : `${i.origin} ➔ ${i.destination}`} · {String(i.travel_date).slice(0, 10)} · ₹{Number(i.price).toLocaleString('en-IN')}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 14, fontSize: '0.82rem', fontWeight: 800, alignItems: 'center' }}>
                  <span style={{ color: '#10b981' }}>{i.available_quantity} available</span>
                  <span style={{ color: '#fbbf24' }}>{i.held_quantity} held</span>
                  <span style={{ color: '#38bdf8' }}>{i.confirmed_quantity} confirmed</span>
                  <span style={{ color: '#f8fafc', background: 'rgba(255,255,255,0.08)', borderRadius: 6, padding: '2px 8px' }}>Total {UNIT[i.resource_type] ?? 'units'}: {i.total_quantity}</span>
                </div>
              </div>
              <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', marginTop: 10 }}>
                <div style={{ width: pct(i.available_quantity), background: '#10b981', transition: 'width .3s' }} />
                <div style={{ width: pct(i.held_quantity), background: '#fbbf24', transition: 'width .3s' }} />
                <div style={{ width: pct(i.confirmed_quantity), background: '#38bdf8', transition: 'width .3s' }} />
              </div>
              {itemHolds.length > 0 && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  {itemHolds.map(h => {
                    const left = Math.max(0, Math.ceil((new Date(h.expiresAt).getTime() - now) / 1000));
                    return (
                      <span key={h.holdId} style={{ color: left <= 10 ? '#fca5a5' : '#fbbf24', background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.3)', borderRadius: 8, padding: '3px 10px', fontSize: '0.76rem', fontWeight: 700 }}>
                        ⏳ {h.quantity} on hold · releases in {String(Math.floor(left / 60)).padStart(2, '0')}:{String(left % 60).padStart(2, '0')}
                        {h.heldBy && <span data-no-translate> · {h.heldBy === currentUser ? 'you' : h.heldBy}</span>}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
