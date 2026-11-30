import { setLanguage } from './i18n/domTranslate';
import { AuthView } from './components/Auth/AuthView';
import { AuthUser, clearSession, getStoredUser, verifySession } from './services/auth';
import React, { useState, useEffect, useCallback } from 'react';
import { Navbar } from './components/Navbar';
import { SearchCard } from './components/TravellerView/SearchCard';
import { HoldCountdownCard } from './components/TravellerView/HoldCountdownCard';
import { ReconcilingCard } from './components/TravellerView/ReconcilingCard';
import { ConfirmedTicketCard } from './components/TravellerView/ConfirmedTicketCard';
import { RecoveryCard } from './components/TravellerView/RecoveryCard';

import { InventoryView } from './components/Inventory/InventoryView';
import { InvariantPanel } from './components/OpsDashboard/InvariantPanel';
import { LiveStateBoard } from './components/OpsDashboard/LiveStateBoard';
import { CopilotCard } from './components/OpsDashboard/CopilotCard';
import { EventTimeline, BookingEvent } from './components/OpsDashboard/EventTimeline';

import { DemoControls } from './components/DemoPanel/DemoControls';
import { TripGuideView } from './components/TripGuide/TripGuideView';
import { PluginShowcase } from './components/PluginSDK/PluginShowcase';
import { TripSentinelView } from './components/TripSentinel/TripSentinelView';
import { PassengerCheckoutModal } from './components/TravelPortal/PassengerCheckoutModal';
import { ETicketModal } from './components/TravelPortal/ETicketModal';
import { MyTripsManager } from './components/TravelPortal/MyTripsManager';
import { LiveActivityTicker } from './components/TravelPortal/LiveActivityTicker';

import { Language, translate } from './i18n';
import { 
  fetchInventory, 
  fetchInvariants, 
  createHold, 
  confirmBooking, 
  fetchReconciliations, 
  applyReconciliation,
  getProviderMode,
  getBooking,
  getBookingStatus,
  releaseHold
} from './services/api';
import { sseManager } from './services/sse';
import { AiPlannerView } from './components/AiPlanner/AiPlannerView';
import { TransactionOpsView } from './components/TransactionOps/TransactionOpsView';

const AppInner: React.FC<{ user: AuthUser; onLogout: () => void }> = ({ user, onLogout }) => {
  const [currentView, setCurrentView] = useState<'trip_guide' | 'ai_planner' | 'my_trips' | 'sentinel' | 'plugin_sdk' | 'ops' | 'tx_ops' | 'demo' | 'inventory'>('ai_planner');
  const [lang, setLang] = useState<Language>(() => {
    try {
      const saved = localStorage.getItem('bg_language');
      if (saved === 'hi' || saved === 'kn') return saved;
    } catch { /* use English when browser storage is unavailable */ }
    return 'en';
  });

  // Translate every screen (not just the few components that call translate()) whenever the language changes.
  useEffect(() => {
    setLanguage(lang);
    try { localStorage.setItem('bg_language', lang); } catch { /* language still works for this session */ }
  }, [lang]);

  // Inventory & System State
  const [inventoryItems, setInventoryItems] = useState<any[]>([]);
  const [invariants, setInvariants] = useState<any>(null);
  const [counters, setCounters] = useState<any>(null);
  const [events, setEvents] = useState<BookingEvent[]>([]);
  const [reconciliations, setReconciliations] = useState<any[]>([]);
  const [providerMode, setProviderModeState] = useState<'SUCCESS' | 'FAILURE' | 'TIMEOUT' | 'DELAY'>('SUCCESS');

  // Traveller Screen State
  const [travellerStep, setTravellerStep] = useState<'SEARCH' | 'HELD' | 'RECONCILING' | 'CONFIRMED' | 'FAILED'>('SEARCH');
  const [currentHold, setCurrentHold] = useState<any>(null);
  const [currentBookingId, setCurrentBookingId] = useState<string | null>(null);
  const [confirmedTicket, setConfirmedTicket] = useState<any>(null);
  const [recoveryInfo, setRecoveryInfo] = useState<any>(null);

  // Real-Time Checkout & Ticket Modals State
  const [selectedInventoryItem, setSelectedInventoryItem] = useState<any>(null);
  const [isCheckoutModalOpen, setIsCheckoutModalOpen] = useState(false);
  const [activeTicket, setActiveTicket] = useState<any>(null);
  const [isTicketModalOpen, setIsTicketModalOpen] = useState(false);

  const [isHolding, setIsHolding] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isApplyingCopilot, setIsApplyingCopilot] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 4000);
  };

  // Load Initial Data
  const loadData = useCallback(async () => {
    try {
      const [invRes, statsRes, recRes, provRes] = await Promise.all([
        fetchInventory(),
        fetchInvariants(),
        fetchReconciliations(),
        getProviderMode()
      ]);

      if (invRes.success) setInventoryItems(invRes.items);
      if (statsRes.success) {
        setInvariants(statsRes.inventory);
        setCounters(statsRes.auditCounters);
      }
      if (recRes.success) setReconciliations(recRes.reconciliations);
      if (provRes.mode) setProviderModeState(provRes.mode);
    } catch (err) {
      console.error('Error loading initial state:', err);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Subscribe to Live Server-Sent Events (SSE)
  useEffect(() => {
    const unsubscribe = sseManager.subscribe((event, data) => {
      console.log(`[App SSE] Received ${event}:`, data);

      if (event === 'inventory_updated') {
        fetchInvariants().then(res => {
          if (res.success) {
            setInvariants(res.inventory);
            setCounters(res.auditCounters);
          }
        });
        fetchInventory().then(res => {
          if (res.success) setInventoryItems(res.items);
        });
      }

      if (event === 'booking_state_changed') {
        showToast(`Booking ${data.bookingId?.substring(0, 10)}... moved to ${data.toState}`);
        
        // Add to audit timeline
        setEvents(prev => [{
          id: `evt_${Date.now()}`,
          booking_id: data.bookingId,
          from_state: data.fromState,
          to_state: data.toState,
          reason: data.reason,
          operator: data.operator,
          created_at: data.timestamp || new Date().toISOString()
        }, ...prev]);

        // If active traveller booking changed state externally
        if (currentBookingId && data.bookingId === currentBookingId) {
          if (data.toState === 'CONFIRMED') {
            setTravellerStep('CONFIRMED');
            getBooking(currentBookingId).then(b => {
              if (b.success) setConfirmedTicket(b.booking);
            });
          } else if (data.toState === 'FAILED' || data.toState === 'EXPIRED') {
            setTravellerStep('FAILED');
          }
        }

        fetchInvariants().then(res => {
          if (res.success) {
            setInvariants(res.inventory);
            setCounters(res.auditCounters);
          }
        });
      }

      if (event === 'copilot_recommendation') {
        showToast(`AI Copilot recommendation ready for booking ${data.bookingId?.substring(0, 10)}`);
        fetchReconciliations().then(res => {
          if (res.success) setReconciliations(res.reconciliations);
        });
      }

      if (event === 'reconciliation_resolved') {
        fetchReconciliations().then(res => {
          if (res.success) setReconciliations(res.reconciliations);
        });
      }

      if (event === 'demo_reset') {
        loadData();
        setTravellerStep('SEARCH');
        setCurrentHold(null);
        setCurrentBookingId(null);
        setConfirmedTicket(null);
        setRecoveryInfo(null);
        setEvents([]);
      }
    });

    return () => unsubscribe();
  }, [currentBookingId, loadData]);

  // Primary Flight (BLR -> GOI)
  const primaryFlight = inventoryItems.find(item => item.code === 'IX 6534') || inventoryItems[0] || null;

  // Handler: Hold a Seat / Room / Vehicle
  const handleHoldSeat = async (inventoryId?: string, item?: any, quantity = 1) => {
    const targetInvId = inventoryId || primaryFlight?.id;
    if (!targetInvId) return;

    // The customer closed the checkout and came back: resume the SAME hold, timer included, instead of starting a new one.
    let live = currentHold && new Date(currentHold.expiresAt).getTime() > Date.now() ? currentHold : null;
    if (live) {
      // Trust the server: only a hold that is still HELD can be resumed (not one already paid, failed or released).
      const st = await getBookingStatus(live.bookingId).catch(() => null);
      if (st?.status !== 'HELD') live = null;
    }
    if (live && live.inventoryId === targetInvId && Number(live.quantity) === quantity) {
      setSelectedInventoryItem(item || inventoryItems.find(i => i.id === targetInvId) || selectedInventoryItem);
      setCurrentBookingId(live.bookingId);
      setIsCheckoutModalOpen(true);
      return;
    }

    setIsHolding(true);
    try {
      // A different selection replaces the earlier unpaid hold, so abandoned seats go straight back to stock.
      if (live) {
        try { await releaseHold(live.bookingId, 'Customer chose a different option'); } catch { /* the sweeper will expire it */ }
      }
      const res = await createHold(targetInvId, quantity, 60, 'traveller_priya');
      if (res.success) {
        const heldItem = item || inventoryItems.find(i => i.id === targetInvId) || primaryFlight;
        setSelectedInventoryItem(heldItem);
        setCurrentHold({
          ...res.hold,
          flightCode: heldItem?.code || 'IX 6534'
        });
        setCurrentBookingId(res.hold.bookingId);
        setIsCheckoutModalOpen(true);
        loadData();
      }
    } catch (err: any) {
      if (err.error === 'INSUFFICIENT_INVENTORY') {
        // Another traveller is holding / has bought the last units: say so plainly instead of failing silently.
        showToast('⚠️ Not available: another traveller holds or has booked the last unit. If they do not pay within 1 minute it returns to stock.');
        setRecoveryInfo(err.recovery);
        setTravellerStep('FAILED');
      } else {
        alert('Hold failed: ' + (err.error || err.message));
      }
    } finally {
      setIsHolding(false);
    }
  };

  // Handler: Confirm Booking with Passenger & Payment Gateway
  const handleConfirmBooking = async (passengerDetails?: any, paymentDetails?: any) => {
    if (!currentHold) return;
    setIsConfirming(true);

    const idempotencyKey = `idem_${currentHold.bookingId}`;
    const travellerName = passengerDetails?.name || 'Priya Sharma';

    try {
      const { status, data } = await confirmBooking(
        currentHold.bookingId,
        travellerName,
        idempotencyKey,
        lang,
        passengerDetails,
        paymentDetails
      );

      if (status === 200) {
        // Confirmed!
        const fullTicket = {
          ...data,
          origin: selectedInventoryItem?.origin || 'BLR',
          destination: selectedInventoryItem?.destination || 'GOI',
          departureTime: selectedInventoryItem?.departure_time || '06:10 AM',
          arrivalTime: selectedInventoryItem?.arrival_time || '07:25 AM',
          code: selectedInventoryItem?.code || 'IX 6534',
          name: selectedInventoryItem?.name || 'Air India Express'
        };

        setConfirmedTicket(fullTicket);
        setActiveTicket(fullTicket);
        setIsCheckoutModalOpen(false);
        setIsTicketModalOpen(true);
        showToast(`🎉 Booking confirmed! E-Ticket ${fullTicket.pnr} issued.`);
      } else if (status === 202) {
        // Reconciling
        setIsCheckoutModalOpen(false);
        setTravellerStep('RECONCILING');
      } else if (status === 400 || status === 410) {
        // Failed
        setIsCheckoutModalOpen(false);
        setRecoveryInfo(data.recovery);
        setTravellerStep('FAILED');
      }
      loadData();
    } catch (err: any) {
      alert('Confirmation failed: ' + (err.message || 'Unknown error'));
    } finally {
      setIsConfirming(false);
    }
  };

  const handleHoldExpired = async () => {
    if (!currentBookingId) return;
    try {
      // Status reads apply expiry using the database clock and the shared booking engine.
      const status = await getBookingStatus(currentBookingId);
      if (status.status === 'EXPIRED' || status.status === 'RELEASED') {
        setIsCheckoutModalOpen(false);
        setRecoveryInfo({ message: 'Payment session expired. The backend released the hold and returned the inventory.', alternatives: [] });
        setTravellerStep('FAILED');
        loadData();
      } else if (status.status === 'HELD') {
        window.setTimeout(() => { void handleHoldExpired(); }, 750);
      }
    } catch {
      setRecoveryInfo({ message: 'Payment session expired, but the backend could not be reached to verify the hold. Reconnect and check booking status before retrying.', alternatives: [] });
    }
  };

  const handleDemoPaymentFailure = async () => {
    if (!currentBookingId) return;
    try {
      const result = await releaseHold(currentBookingId, 'Demo payment failed; release the inventory hold');
      if (result.success) {
        setIsCheckoutModalOpen(false);
        setRecoveryInfo({ message: 'Demo payment failed. The backend released the hold; you can retry or choose another option.', alternatives: [] });
        setTravellerStep('FAILED');
        loadData();
      } else {
        showToast(result.message || 'Could not release the hold. Check booking status.');
      }
    } catch {
      showToast('Could not reach the backend to release this hold. Check booking status before retrying.');
    }
  };

  // Handler: Apply AI Copilot Recommendation
  const handleApplyCopilot = async (
    bookingId: string,
    decisionId: string | undefined,
    action: 'CONFIRM' | 'FAIL',
    operatorName: string
  ) => {
    setIsApplyingCopilot(true);
    try {
      const res = await applyReconciliation(bookingId, decisionId, action, operatorName);
      if (res.success) {
        showToast(`Reconciliation resolved to ${action}`);
        loadData();
      }
    } catch (err: any) {
      alert('Failed to apply decision: ' + (err.error || err.message));
    } finally {
      setIsApplyingCopilot(false);
    }
  };

  // Handler: Reset traveller flow
  const handleResetTraveller = () => {
    setTravellerStep('SEARCH');
    setCurrentHold(null);
    setCurrentBookingId(null);
    setConfirmedTicket(null);
    setRecoveryInfo(null);
    loadData();
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {/* Navigation Header */}
      <Navbar
        currentView={currentView}
        setCurrentView={setCurrentView}
        lang={lang}
        setLang={setLang}
        oversoldCount={counters?.oversold ?? 0}
        duplicateCount={counters?.duplicateBookings ?? 0}
        user={user}
        onLogout={onLogout}
      />

      {/* Floating Toast Notification */}
      {toastMessage && (
        <div style={{
          position: 'fixed',
          bottom: 24,
          right: 24,
          background: 'rgba(15, 23, 42, 0.95)',
          border: '1px solid var(--primary)',
          borderRadius: 12,
          padding: '12px 20px',
          color: '#F8FAFC',
          fontSize: '0.88rem',
          fontWeight: 600,
          boxShadow: '0 10px 30px rgba(0,0,0,0.5)',
          zIndex: 100,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          animation: 'fadeIn 0.2s ease-out'
        }}>
          <span>⚡ {toastMessage}</span>
        </div>
      )}

      {/* Main Container */}
      <main style={{ flex: 1, padding: '28px 24px', maxWidth: 1440, margin: '0 auto', width: '100%' }}>
        
        {/* Real-Time Live Activity Ticker Feed */}
        <LiveActivityTicker />

        {/* VIEW 1: TRADITIONAL SEARCH & BOOK (date search, results, checkout) */}
        {currentView === 'trip_guide' && (
          <TripGuideView
            inventoryItems={inventoryItems}
            onHoldItem={handleHoldSeat}
            isHolding={isHolding}
            lang={lang}
          />
        )}

        {/* AI TRAVEL PLANNER CHATBOT */}
        {currentView === 'ai_planner' && <AiPlannerView />}
        {currentView === 'inventory' && <InventoryView items={inventoryItems} invariants={invariants} currentUser={user.username} />}



        {/* VIEW 2: MY TRIPS & BOOKINGS MANAGER */}
        {currentView === 'my_trips' && (
          <MyTripsManager
            onViewTicket={(ticket) => {
              setActiveTicket(ticket);
              setIsTicketModalOpen(true);
            }}
            onRefreshInventory={loadData}
          />
        )}



        {/* VIEW 4: ANTI-DOUBLE-BOOKING PLUGIN SDK & MILLISECOND RACE SIMULATOR */}
        {currentView === 'plugin_sdk' && (
          <PluginShowcase />
        )}



        {/* VIEW 5B: TRANSACTION OPERATIONS & RESEARCH DASHBOARD (saga engine, read-only) */}
        {currentView === 'tx_ops' && (
          <TransactionOpsView
            copilot={{ reconciliations, onApply: handleApplyCopilot, isApplying: isApplyingCopilot }}
          />
        )}

        {/* VIEW 6: DEMO CONTROL CENTER */}
        {currentView === 'demo' && (
          <DemoControls
            providerMode={providerMode}
            onProviderModeChange={(m) => setProviderModeState(m)}
            onRefreshData={loadData}
          />
        )}

      </main>

      {/* REAL-TIME PASSENGER CHECKOUT & PAYMENT MODAL */}
      <PassengerCheckoutModal
        item={selectedInventoryItem}
        hold={currentHold}
        isOpen={isCheckoutModalOpen}
        onClose={() => setIsCheckoutModalOpen(false)}
        onConfirmPayment={handleConfirmBooking}
        onHoldExpired={handleHoldExpired}
        onPaymentFailure={handleDemoPaymentFailure}
        isProcessing={isConfirming}
      />

      {/* LUXURY E-TICKET & BOARDING PASS MODAL */}
      <ETicketModal
        ticket={activeTicket}
        isOpen={isTicketModalOpen}
        onClose={() => setIsTicketModalOpen(false)}
      />

      {/* Footer */}
      <footer style={{
        borderTop: '1px solid var(--border)',
        padding: '20px 24px',
        textAlign: 'center',
        fontSize: '0.8rem',
        color: 'var(--text-muted)',
        background: 'rgba(11, 17, 32, 0.95)'
      }}>
        BookGuard Prototype • KogniVera Hackathon 2026 • Team Ctrl Alt Elite • Zero Oversold Seats Guarantee
      </footer>
    </div>
  );
};

/** Shows the login screen until someone is logged in; each browser tab has its own login. */
export const App: React.FC = () => {
  const [user, setUser] = useState<AuthUser | null>(() => getStoredUser());
  const [checking, setChecking] = useState(() => getStoredUser() !== null);

  useEffect(() => {
    if (!checking) return;
    verifySession().then(u => { if (!u) clearSession(); setUser(u); }).finally(() => setChecking(false));
  }, [checking]);

  const logout = () => { clearSession(); setUser(null); };

  if (checking) return null;
  if (!user) return <AuthView onAuthed={setUser} />;
  return <AppInner key={user.id} user={user} onLogout={logout} />;
};

export default App;
