import React, { useEffect, useRef, useState } from 'react';
import { Bot, Send } from 'lucide-react';
import { chatApi, ChatApiError, PlannerAction, PlannerTarget } from '../../services/chatApi';
import { releaseHold } from '../../services/api';
import { getStoredUser } from '../../services/auth';
import { ChatTurn, TripState, UiMessage } from './chatTypes';
import {
  BookingPriorityCard,
  BookingRequestCard,
  HotelCards,
  ItineraryCard,
  PackageSummaryCard,
  PlaceCards,
  TransportCards
} from './PlannerCards';
import { TripPlanPanel } from './TripPlanPanel';
import { PackagePopup } from './PackagePopup';
import {
  PackagePaymentGateway,
  type PackageHoldInfo,
  type CustomerDetails
} from './PackagePaymentGateway';
import './AiPlanner.css';

const sessionKey = () => `bookguard.planner.session.${getStoredUser()?.id ?? 'anon'}`;
const STARTER_PROMPTS = [
  'I want to visit Goa for 3 days with 2 friends',
  'Plan a trip to Manali for 4 people',
  'I want a budget trip to Hyderabad',
  'Show me hotels in Goa'
];
const WELCOME: UiMessage = {
  id: 'welcome',
  role: 'assistant',
  text: 'Hi! I am your BookGuard travel planner. Tell me where you would like to go, and I will ask for anything I need, build an itinerary, and help you pick stays and transport.'
};

// Scope the planner session to the logged-in user and browser tab so switching accounts starts clean.
const storage = {
  get: () => { try { return sessionStorage.getItem(sessionKey()); } catch { return null; } },
  set: (v: string) => { try { sessionStorage.setItem(sessionKey(), v); } catch { /* ignore */ } },
  clear: () => { try { sessionStorage.removeItem(sessionKey()); } catch { /* ignore */ } }
};

let msgCounter = 0;
const newId = () => `m${Date.now()}_${msgCounter++}`;

export const AiPlannerView: React.FC = () => {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<UiMessage[]>([WELCOME]);
  const [trip, setTrip] = useState<TripState | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [suggestions, setSuggestions] = useState<string[]>(STARTER_PROMPTS);
  const [aiMode, setAiMode] = useState<'llm' | 'demo' | null>(null);
  const [geminiUsage, setGeminiUsage] = useState<{ calls: number; callsWithUsage: number; inputTokens: number; outputTokens: number; totalTokens: number } | null>(null);
  const [agentStopped, setAgentStopped] = useState(false);
  const [activeRuns, setActiveRuns] = useState(0);
  const [trace, setTrace] = useState<Array<{ id: string; at: string; level: 'info' | 'decision' | 'tool' | 'warning'; event: string; details: Record<string, unknown> }>>([]);
  const [paymentGatewayOpen, setPaymentGatewayOpen] = useState(false);
  const [packageHold, setPackageHold] = useState<PackageHoldInfo | null>(null);
  const [packageBookingTurn, setPackageBookingTurn] = useState<ChatTurn | null>(null);
  const [pkgOpen, setPkgOpen] = useState(false);
  const [pkgFlash, setPkgFlash] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // Restore an existing session (text history + trip state) after a page reload.
  useEffect(() => {
    chatApi.status().then(s => setAiMode(s.aiMode)).catch(() => setAiMode(null));
    chatApi.usage().then(result => setGeminiUsage(result.usage)).catch(() => undefined);
    chatApi.controlStatus().then(s => { setAgentStopped(s.stopped); setActiveRuns(s.activeRuns); }).catch(() => undefined);
    const saved = storage.get();
    if (!saved) { setRestoring(false); return; }
    chatApi
      .session(saved)
      .then(s => {
        setSessionId(s.sessionId);
        setTrip(s.trip);
        if (s.history.length) {
          setMessages([WELCOME, ...s.history.map(h => ({ id: newId(), role: h.role, text: h.text }) as UiMessage)]);
        }
      })
      .catch(() => {
        storage.clear();
        setMessages(prev => prev.length > 1 ? prev : [WELCOME, { id: newId(), role: 'assistant', text: 'Your previous planner session is no longer available. Your trip details may need to be entered again.' }]);
      })
      .finally(() => setRestoring(false));
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [messages, busy]);

  useEffect(() => {
    if (!sessionId) return;
    const refresh = () => {
      chatApi.trace(sessionId).then(r => setTrace(r.trace)).catch(() => undefined);
      chatApi.controlStatus().then(r => { setAgentStopped(r.stopped); setActiveRuns(r.activeRuns); }).catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => window.clearInterval(timer);
  }, [sessionId]);

  const applyTurn = (turn: ChatTurn) => {
    setSessionId(turn.sessionId);
    storage.set(turn.sessionId);
    setTrip(turn.trip);
    setAiMode(prev => prev ?? turn.aiMode); // header shows configured mode; per-turn fallbacks show aiNotice
    if (turn.suggestions?.length) setSuggestions(turn.suggestions);
    setMessages(prev => [...prev, { id: newId(), role: 'assistant', text: turn.reply, turn }]);
    chatApi.usage().then(result => setGeminiUsage(result.usage)).catch(() => undefined);
  };

  // Same as applyTurn but without a chat bubble: used when adding to / removing from the package.
  const applyTurnQuietly = (turn: ChatTurn) => {
    setSessionId(turn.sessionId);
    storage.set(turn.sessionId);
    setTrip(turn.trip);
    if (turn.suggestions?.length) setSuggestions(turn.suggestions);
  };

  const fail = (err: unknown) => {
    const text =
      err instanceof ChatApiError
        ? err.message
        : "I couldn't retrieve that right now. You can try again, or continue with the available demo options.";
    setMessages(prev => [...prev, { id: newId(), role: 'error', text }]);
  };

  const stopAgent = async () => {
    try {
      const result = await chatApi.stop();
      setAgentStopped(result.stopped);
      setActiveRuns(0);
      setMessages(prev => [...prev, { id: newId(), role: 'error', text: `Emergency stop activated. Cancelled ${result.cancelledRuns} active run(s).` }]);
    } catch (err) {
      fail(err);
    }
  };

  const resumeAgent = async () => {
    try {
      const result = await chatApi.resume();
      setAgentStopped(result.stopped);
      setMessages(prev => [...prev, { id: newId(), role: 'assistant', text: 'Agent execution resumed.' }]);
    } catch (err) {
      fail(err);
    }
  };

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy || restoring) return;
    setInput('');
    setMessages(prev => [...prev, { id: newId(), role: 'user', text: message }]);
    setBusy(true);
    try {
      applyTurn(await chatApi.send(sessionId, message));
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Reserves the whole package (one hold per transport / stay item) and opens the payment gateway.
   * `quiet` skips the chat bubbles (used when the traveller count is changed from inside the gateway);
   * `exclude` lists booking ids that were just released and must not be treated as live holds.
   */
  const reservePackage = async (currentTrip: TripState, opts: { quiet?: boolean; exclude?: string[] } = {}): Promise<boolean> => {
    if (!sessionId) return false;
    const numTravellers = currentTrip.travellers ?? 1;
    const numDays = currentTrip.durationDays ?? 3;
    const total =
      (currentTrip.estimate?.total) ??
      ((currentTrip.transport ? currentTrip.transport.pricePerPerson * numTravellers * 2 : 0) +
        (currentTrip.hotel ? currentTrip.hotel.pricePerNight * Math.max(1, numDays - 1) : 0) +
        currentTrip.places.reduce((acc, p) => acc + (p.entryFeeInr || 0) * numTravellers, 0));

    if (!opts.quiet) setMessages(prev => [...prev, { id: newId(), role: 'user', text: 'Reserve Complete Package' }]);
    setBusy(true);
    let turn: ChatTurn;
    try {
      turn = await chatApi.action(sessionId, 'book', 'package');
      if (opts.quiet) applyTurnQuietly(turn); else applyTurn(turn);
    } catch (err) {
      fail(err);
      return false;
    } finally {
      setBusy(false);
    }

    const exclude = new Set(opts.exclude ?? []);
    const bookingRecord = turn.bookingRequest ?? null;
    const live = turn.trip.bookingRequests.filter(b => b.status === 'HELD' && b.bookingId && !exclude.has(b.bookingId) && Date.now() - new Date(b.createdAt).getTime() < 90_000);
    const bookingIds = Array.from(new Set([...live.map(b => b.bookingId as string), ...(bookingRecord?.bookingId && !exclude.has(bookingRecord.bookingId) ? [bookingRecord.bookingId] : [])]));
    if (bookingIds.length === 0 && opts.quiet) {
      setMessages(prev => [...prev, { id: newId(), role: 'error', text: turn.reply || 'Not enough availability for that many travellers.' }]);
      return false;
    }
    const items: PackageHoldInfo['bookingRequests'] = turn.trip.bookingRequests.map(b => ({ type: b.type, itemId: b.itemId, itemName: b.itemName }));
    const backendHold = bookingRecord?.booking?.hold;
    const expiresAt = backendHold?.expiresAt ? new Date(backendHold.expiresAt).toISOString() : new Date(Date.now() + 60_000).toISOString();

    setPackageBookingTurn(turn);
    setPackageHold({
      bookingIds,
      bookingId: bookingIds[0] ?? bookingRecord?.bookingId ?? undefined,
      holdId: bookingRecord?.requestId ?? undefined,
      expiresAt,
      totalAmountInr: total,
      bookingRequests: items
    });
    setPaymentGatewayOpen(true);
    return true;
  };

  /** Called from the payment gateway: release the current holds, update the head-count, hold again. */
  const changeTravellers = async (n: number) => {
    if (!sessionId || !trip) return;
    const oldIds = Array.from(new Set([...(packageHold?.bookingIds ?? []), ...(packageHold?.bookingId ? [packageHold.bookingId] : [])]));
    setBusy(true);
    try {
      await Promise.all(oldIds.map(id => releaseHold(id, 'Traveller count changed').catch(() => undefined)));
      const turn = await chatApi.send(sessionId, `We are ${n} people`);
      applyTurnQuietly(turn);
      setBusy(false);
      await reservePackage(turn.trip, { quiet: true, exclude: oldIds });
    } catch (err) {
      fail(err);
      setBusy(false);
    }
  };

  const editTripField = (
    field: 'destination' | 'origin' | 'date' | 'duration' | 'travellers',
    value: string
  ) => {
    const messages: Record<'destination' | 'origin' | 'date' | 'duration' | 'travellers', string> = {
      destination: `Change destination to ${value}`,
      origin: `Change starting city to ${value}`,
      date: `Change travel date to ${value}`,
      duration: `Change trip duration to ${value} days`,
      travellers: `Change number of travellers to ${value}`
    };
    void send(messages[field]);
  };

  const act = async (action: PlannerAction, target: PlannerTarget, itemId?: string, mode?: string) => {
    if (!sessionId || busy || restoring) return;

    // Reserve Complete Package → open the dedicated payment gateway with a 1-minute timer
    if (action === 'book' && target === 'package' && trip) {
      await reservePackage(trip);
      return;
    }

    // Adding / removing a package item updates the package popup instead of posting more chat text.
    if ((action === 'select' || action === 'remove') && (target === 'hotel' || target === 'transport' || target === 'place')) {
      setBusy(true);
      try {
        const turn = await chatApi.action(sessionId, action, target, itemId, mode);
        const after = turn.trip;
        const name = (t: TripState | null) =>
          target === 'hotel' ? t?.hotel?.name
          : target === 'transport' ? (t?.transport ? `${t.transport.operator} ${t.transport.code}`.trim() : undefined)
          : t?.places.find(p => p.id === itemId)?.name;
        const present = !!name(after);
        if (action === 'select' && !present) {
          applyTurn(turn); // the planner could not add it: let its explanation show in the chat
        } else {
          applyTurnQuietly(turn);
          setPkgFlash(action === 'select' ? `Added ${name(after)}` : `Removed ${name(trip) ?? 'item'}`);
          setPkgOpen(true);
        }
      } catch (err) {
        fail(err);
      } finally {
        setBusy(false);
      }
      return;
    }

    const label = { select: 'Select', book: 'Book', remove: 'Remove', change: 'Change', cheaper: 'Cheaper options', add: 'Add', show: 'Show' }[action];
    const userText = target === 'priority'
      ? (action === 'change' ? 'Change booking priority' : `Priority: ${String(mode || itemId).toUpperCase()} first`)
      : target === 'package'
        ? 'Reserve Complete Package'
        : `${label} ${target}`;
    setMessages(prev => [...prev, { id: newId(), role: 'user', text: userText }]);
    setBusy(true);
    try {
      applyTurn(await chatApi.action(sessionId, action, target, itemId, mode));
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (busy) return;
    if (sessionId) {
      try {
        await chatApi.reset(sessionId);
      } catch {
        /* a fresh session will be created on the next message anyway */
      }
    }
    storage.clear();
    setSessionId(null);
    setTrip(null);
    setSuggestions(STARTER_PROMPTS);
    setMessages([WELCOME]);
    setPaymentGatewayOpen(false);
    setPackageHold(null);
    setPackageBookingTurn(null);
    setPkgOpen(false);
    setPkgFlash(null);
  };

  const handlePaymentSuccess = (customer: CustomerDetails, paymentInfo: { method: string; ref: string; paidAt: string }) => {
    const confirmedTurn = packageBookingTurn
      ? {
          ...packageBookingTurn,
          bookingRequest: packageBookingTurn.bookingRequest
            ? {
                ...packageBookingTurn.bookingRequest,
                status: 'CONFIRMED' as const,
                message: `Paid via ${paymentInfo.method} · Ref: ${paymentInfo.ref}`,
                booking: packageBookingTurn.bookingRequest.booking
                  ? { ...packageBookingTurn.bookingRequest.booking, status: 'CONFIRMED' }
                  : packageBookingTurn.bookingRequest.booking
              }
            : null
        }
      : undefined;
    const paidBookingId = packageBookingTurn?.bookingRequest?.bookingId;
    const assistantText =
      `🎉 Payment of ${packageHold ? '₹' + Math.round(packageHold.totalAmountInr).toLocaleString('en-IN') : 'the package amount'} was confirmed. ` +
      `BookGuard's saga engine secured all inventory for your package. ` +
      `A confirmation email with e-tickets and vouchers has been sent to ${customer.email}. ` +
      `Traveller: ${customer.fullName} · Paid via ${paymentInfo.method} · Ref: ${paymentInfo.ref}.`;
    setMessages(prev => [
      ...prev.map(m =>
        paidBookingId && m.turn?.bookingRequest?.bookingId === paidBookingId
          ? {
              ...m,
              turn: {
                ...m.turn,
                bookingRequest: {
                  ...m.turn.bookingRequest,
                  status: 'CONFIRMED' as const,
                  booking: m.turn.bookingRequest.booking
                    ? { ...m.turn.bookingRequest.booking, status: 'CONFIRMED' }
                    : m.turn.bookingRequest.booking
                }
              }
            }
          : m
      ),
      {
        id: newId(),
        role: 'assistant',
        text: assistantText,
        turn: confirmedTurn
      }
    ]);
    // Keep the gateway open until the user dismisses it (success screen shows booking details).
  };

  const handlePaymentExpired = () => {
    setMessages(prev => [...prev, {
      id: newId(),
      role: 'error',
      text: 'The 1-minute payment window for your package closed. Held inventory has been returned to the pool. You can reserve again anytime.'
    }]);
  };

  const handlePaymentCancelled = () => {
    setMessages(prev => [...prev, {
      id: newId(),
      role: 'error',
      text: 'Payment was not completed. No money was charged. You can re-initiate the package reservation when ready.'
    }]);
  };

  const handleGatewayClose = () => {
    setPaymentGatewayOpen(false);
    setPackageHold(null);
    setPackageBookingTurn(null);
  };

  // Cards always reflect the latest trip, so "Selected" is current even on older messages.
  const liveTrip = trip;

  return (
    <div className="planner-layout">
      <section className="glass-panel planner-chat" aria-label="AI travel planner chat">
        <div className="planner-chat-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Bot size={22} color="#38bdf8" />
            <div>
              <h2 style={{ fontSize: '1.1rem' }}>AI Travel Planner</h2>
              <div className="opt-meta">Plan, adjust and send demo booking requests by chatting</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {aiMode && (
              <span className={`planner-mode ${aiMode}`} title={aiMode === 'llm' ? 'Understanding powered by an LLM' : 'No AI key configured: offline demo understanding'}>
                {aiMode === 'llm' ? 'AI mode' : 'Demo mode'}
              </span>
            )}
            {agentStopped ? (
              <button type="button" className="btn btn-outline" onClick={() => void resumeAgent()} style={{ padding: '7px 10px', color: '#86efac', borderColor: 'rgba(74,222,128,.45)' }}>
                Resume agent
              </button>
            ) : (
              <button type="button" className="btn btn-outline" onClick={() => void stopAgent()} style={{ padding: '7px 10px', color: '#fca5a5', borderColor: 'rgba(248,113,113,.45)' }}>
                Emergency stop
              </button>
            )}
          </div>
        </div>
        <div
          style={{
            margin: '0 18px 10px',
            padding: '8px 12px',
            borderRadius: 10,
            background: 'rgba(14, 165, 233, 0.1)',
            border: '1px solid rgba(56, 189, 248, 0.28)',
            color: '#cbd5e1',
            fontSize: '0.8rem',
            lineHeight: 1.4
          }}
        >
          🇮🇳 <strong style={{ color: '#f8fafc' }}>Currently supporting domestic travel across India.</strong>{' '}
          BookGuard&apos;s current prototype focuses on Indian destinations, with international travel support planned for future expansion.
        </div>
        <details style={{ padding: '0 18px 10px', color: 'var(--text-muted)', fontSize: 12 }}>
          <summary style={{ cursor: 'pointer' }}>Developer usage</summary>
          <div style={{ paddingTop: 8 }}>
            Gemini calls: {geminiUsage?.calls ?? '—'} · input tokens: {geminiUsage?.inputTokens ?? '—'} · output tokens: {geminiUsage?.outputTokens ?? '—'} · total: {geminiUsage?.totalTokens ?? '—'}
            <div>Usage counts come from Gemini responses when available; totals reset when the backend restarts.</div>
          </div>
        </details>
        <details style={{ padding: '0 18px 10px', color: 'var(--text-muted)', fontSize: 12 }}>
          <summary style={{ cursor: 'pointer' }}>Live agent trace · {activeRuns} active run(s)</summary>
          <div style={{ maxHeight: 180, overflowY: 'auto', paddingTop: 8, display: 'grid', gap: 6 }}>
            {trace.length === 0 ? (
              <div>No agent events yet.</div>
            ) : trace.slice(-20).reverse().map(entry => (
              <div key={entry.id} style={{ borderLeft: `3px solid ${entry.level === 'warning' ? '#f87171' : entry.level === 'decision' ? '#38bdf8' : entry.level === 'tool' ? '#34d399' : '#94a3b8'}`, paddingLeft: 8 }}>
                <strong>{entry.event}</strong> · {entry.level} · {new Date(entry.at).toLocaleTimeString()}
                {Object.keys(entry.details).length > 0 && <div style={{ overflowWrap: 'anywhere' }}>{JSON.stringify(entry.details)}</div>}
              </div>
            ))}
          </div>
        </details>

        <div className="planner-messages" aria-live="polite">
          {messages.map(m => (
            <div key={m.id} className={`msg ${m.role === 'user' ? 'user' : m.role === 'error' ? 'error' : 'assistant'}`}>
              <div className="msg-bubble" {...(m.role === 'user' ? { "data-no-translate": "" } : {})}>{m.text}</div>
              {m.turn?.aiNotice && <div className="msg-notice">{m.turn.aiNotice}</div>}
              {m.turn && liveTrip && <TurnCards turn={m.turn} trip={liveTrip} busy={busy || restoring} onAction={act} />}
            </div>
          ))}
          {busy && (
            <div className="msg assistant" aria-label="Assistant is typing">
              <div className="msg-bubble typing"><span /><span /><span /></div>
            </div>
          )}
          <div ref={endRef} />
        </div>

        <div className="planner-input">
          <div className="quick-prompts">
            {suggestions.map(s => (
              <button key={s} className="chip" disabled={busy || restoring} onClick={() => send(s)}>{s}</button>
            ))}
          </div>
          <form
            className="input-row"
            onSubmit={e => {
              e.preventDefault();
              send(input);
            }}
          >
            <input
              value={input}
              onChange={e => setInput(e.target.value)}
              placeholder={restoring ? 'Restoring your trip…' : 'Try "Plan a 3-day Goa trip from Bengaluru for 3 people"'}
              maxLength={1000}
              aria-label="Message"
              disabled={restoring}
            />
            <button className="btn btn-primary" type="submit" disabled={busy || restoring || !input.trim()} aria-label="Send">
              <Send size={16} /> Send
            </button>
          </form>
        </div>
      </section>

      <TripPlanPanel trip={trip} onReset={reset} busy={busy || restoring} onAction={act} onEdit={editTripField} />

      {!paymentGatewayOpen && (
        <PackagePopup
          trip={trip}
          open={pkgOpen}
          flash={pkgFlash}
          busy={busy || restoring}
          onClose={() => { setPkgOpen(false); setPkgFlash(null); }}
          onOpen={() => { setPkgFlash(null); setPkgOpen(true); }}
          onRemove={(target, id) => void act('remove', target, id)}
          onChange={target => { setPkgOpen(false); void act('change', target); }}
          onReserve={() => { setPkgOpen(false); void act('book', 'package'); }}
        />
      )}

      {trip && (
        <PackagePaymentGateway
          open={paymentGatewayOpen}
          trip={trip}
          hold={packageHold}
          onClose={handleGatewayClose}
          onSuccess={handlePaymentSuccess}
          onExpired={handlePaymentExpired}
          onCancelled={handlePaymentCancelled}
          onChangeTravellers={changeTravellers}
          timerSeconds={60}
        />
      )}
    </div>
  );
};

function TurnCards({
  turn,
  trip,
  busy,
  onAction
}: {
  turn: ChatTurn;
  trip: TripState;
  busy: boolean;
  onAction: (a: PlannerAction, t: PlannerTarget, id?: string, mode?: string) => void;
}) {
  const recs = turn.recommendations;
  const itinerary = turn.trip.itinerary;
  const isPlanned = trip.status === 'PLANNED';
  return (
    <>
      {turn.show.includes('itinerary') && itinerary && turn.trip.destination && (
        <ItineraryCard itinerary={itinerary} title={`${turn.trip.destination.name}: ${itinerary.length} Day${itinerary.length > 1 ? 's' : ''}`} />
      )}
      {recs && recs.transport.length > 0 && <TransportCards options={recs.transport} trip={trip} busy={busy} onAction={onAction} />}
      {recs && recs.hotels.length > 0 && <HotelCards hotels={recs.hotels} trip={trip} busy={busy} onAction={onAction} />}
      {recs && recs.places.length > 0 && <PlaceCards places={recs.places} trip={trip} busy={busy} onAction={onAction} />}
      {isPlanned && turn.show.includes('itinerary') && <PackageSummaryCard trip={trip} busy={busy} onAction={onAction} />}
      {isPlanned && turn.show.includes('itinerary') && <BookingPriorityCard trip={trip} busy={busy} onAction={onAction} />}
      {turn.bookingRequest && <BookingRequestCard record={turn.bookingRequest} />}
    </>
  );
}
