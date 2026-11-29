import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X, ShieldCheck, CreditCard, QrCode, Smartphone, Building, Lock,
  ArrowRight, User, Mail, Phone, MapPin, Users, Clock, AlertTriangle,
  CheckCircle2, XCircle, Wallet, Plane, Hotel as HotelIcon, MapPin as MapPinIcon
} from 'lucide-react';
import { TripState, formatInr } from './chatTypes';
import { releaseHold, confirmBooking, getBookingStatus } from '../../services/api';
import { getStoredUser } from '../../services/auth';

export type PackagePaymentStage = 'details' | 'payment' | 'processing' | 'success' | 'cancelled' | 'expired';

export interface PackageHoldInfo {
  bookingId?: string;
  /** Every inventory hold in the package (transport + hotel); all are confirmed or released together. */
  bookingIds?: string[];
  holdId?: string;
  expiresAt: string;
  totalAmountInr: number;
  bookingRequests?: Array<{ type: string; itemName: string; itemId: string }>;
}

export interface CustomerDetails {
  fullName: string;
  email: string;
  phone: string;
  age: string;
  gender: 'Male' | 'Female' | 'Other';
  address: string;
  idType: 'Aadhaar Card' | 'Passport' | 'Voter ID' | 'Driving License';
  idNumber: string;
}

export interface PackagePaymentResult {
  status: 'confirmed' | 'cancelled' | 'expired' | 'failed';
  customerDetails?: CustomerDetails;
  paymentMethod?: string;
  paymentRef?: string;
  paidAt?: string;
}

interface Props {
  open: boolean;
  trip: TripState;
  hold: PackageHoldInfo | null;
  onClose: () => void;
  onSuccess: (customerDetails: CustomerDetails, paymentInfo: { method: string; ref: string; paidAt: string }) => void;
  onExpired: () => void;
  onCancelled: () => void;
  /** Re-reserves the package for a new number of travellers (releases the old holds first). */
  onChangeTravellers?: (n: number) => Promise<void>;
  timerSeconds?: number;
}

const PAYMENT_TTL_SECONDS = 60;

const holdIdsOf = (h: PackageHoldInfo | null): string[] =>
  h ? Array.from(new Set([...(h.bookingIds ?? []), ...(h.bookingId ? [h.bookingId] : [])])) : [];

const MODE_ICON: Record<string, string> = { flight: '✈️', train: '🚆', bus: '🚌' };

export const PackagePaymentGateway: React.FC<Props> = ({
  open,
  trip,
  hold,
  onClose,
  onSuccess,
  onExpired,
  onCancelled,
  onChangeTravellers,
  timerSeconds = PAYMENT_TTL_SECONDS
}) => {
  const [stage, setStage] = useState<PackagePaymentStage>('details');
  const [secondsRemaining, setSecondsRemaining] = useState(timerSeconds);
  const [expiryMessage, setExpiryMessage] = useState('');
  const expiryHandled = useRef(false);
  const paymentHandled = useRef(false);
  const startTsRef = useRef<number>(Date.now());
  const totalAmount = useMemo(() => hold?.totalAmountInr ?? trip.estimate?.total ?? 0, [hold, trip]);

  // Reset state when modal opens / hold changes
  useEffect(() => {
    if (!open) return;
    setStage('details');
    setExpiryMessage('');
    expiryHandled.current = false;
    paymentHandled.current = false;
    startTsRef.current = Date.now();
    if (hold?.expiresAt) {
      const ttl = Math.max(1, Math.ceil((new Date(hold.expiresAt).getTime() - Date.now()) / 1000));
      setSecondsRemaining(ttl);
    } else {
      setSecondsRemaining(timerSeconds);
    }
  }, [open, hold, timerSeconds]);

  // Countdown timer
  useEffect(() => {
    if (!open) return;
    if (secondsRemaining <= 0 && !expiryHandled.current) {
      expiryHandled.current = true;
      setStage('expired');
      setExpiryMessage('Payment session expired. Verifying hold release…');
      if (hold?.bookingId) {
        getBookingStatus(hold.bookingId)
          .then(s => {
            if (s.status === 'EXPIRED' || s.status === 'RELEASED') {
              setExpiryMessage('Hold expired. Inventory was returned to pool.');
            } else if (s.status === 'CONFIRMED') {
              setExpiryMessage('Booking was confirmed by the backend.');
            } else {
              setExpiryMessage('Checking hold status with the backend…');
            }
          })
          .catch(() => setExpiryMessage('Could not verify hold status. Please check bookings.'));
      }
      void onExpired();
      return;
    }
    const interval = window.setInterval(() => {
      if (hold?.expiresAt) {
        const remaining = Math.max(0, Math.ceil((new Date(hold.expiresAt).getTime() - Date.now()) / 1000));
        setSecondsRemaining(remaining);
      } else {
        const elapsed = Math.floor((Date.now() - startTsRef.current) / 1000);
        setSecondsRemaining(s => Math.max(0, timerSeconds - elapsed));
      }
    }, 250);
    return () => window.clearInterval(interval);
  }, [open, hold, timerSeconds, onExpired]);

  // Customer details form state
  const [fullName, setFullName] = useState(getStoredUser()?.name ?? 'Priya Sharma');
  const [email, setEmail] = useState(getStoredUser()?.email ?? 'priya.sharma@gmail.com');
  const [phone, setPhone] = useState('+91 98765 43210');
  const [age, setAge] = useState('28');
  const [gender, setGender] = useState<CustomerDetails['gender']>('Female');
  const [address, setAddress] = useState('42, Residency Road, Bengaluru, Karnataka 560025');
  const [idType, setIdType] = useState<CustomerDetails['idType']>('Aadhaar Card');
  const [idNumber, setIdNumber] = useState('XXXX-XXXX-4091');

  // Co-travellers (traveller 1 is the form above); one entry per extra person in the package.
  type Extra = { name: string; age: string; gender: string; idType: string; idNumber: string };
  const blankExtra = (): Extra => ({ name: '', age: '', gender: 'Female', idType: 'Aadhaar Card', idNumber: '' });
  const [extras, setExtras] = useState<Extra[]>([]);
  const [changingTravellers, setChangingTravellers] = useState(false);
  const updateExtra = (i: number, patch: Partial<Extra>) => setExtras(prev => prev.map((x, idx) => (idx === i ? { ...x, ...patch } : x)));
  const peopleCount = trip.travellers ?? 1;
  useEffect(() => {
    setExtras(prev => Array.from({ length: Math.max(0, peopleCount - 1) }, (_, i) => prev[i] ?? blankExtra()));
  }, [peopleCount]);
  const changeTravellers = async (n: number) => {
    if (!onChangeTravellers || changingTravellers || n < 1 || n > 6) return;
    setChangingTravellers(true);
    try { await onChangeTravellers(n); } finally { setChangingTravellers(false); }
  };

  // Payment state
  const [paymentMethod, setPaymentMethod] = useState<'wallet' | 'upi_qr' | 'upi_id' | 'card' | 'netbanking'>('upi_qr');
  const [upiId, setUpiId] = useState('priyasharma@okhdfcbank');
  const [cardNumber, setCardNumber] = useState('4532 1234 5678 8821');
  const [cardExpiry, setCardExpiry] = useState('08/29');
  const [cardCvv, setCardCvv] = useState('123');
  const [bankName, setBankName] = useState('HDFC Bank');
  const [processingMessage, setProcessingMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  // --- Validation ---
  const fullNameTrimmed = fullName.trim();
  const fullNameError = fullNameTrimmed.length === 0
    ? 'Full name is required.'
    : !/^[A-Za-z][A-Za-z .'-]*$/.test(fullNameTrimmed)
      ? 'Name must contain letters only, no numbers or symbols.'
      : '';
  const emailTrimmed = email.trim();
  const emailError = emailTrimmed.length === 0
    ? 'Email is required.'
    : !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailTrimmed)
      ? 'Enter a valid email (e.g. name@example.com).'
      : '';
  const phoneDigits = phone.replace(/[\s()-]/g, '');
  const phoneError = phoneDigits.length === 0
    ? 'Phone number is required.'
    : !/^\+?\d{10,13}$/.test(phoneDigits)
      ? 'Phone must contain 10-13 digits, optional + country code.'
      : '';
  const ageTrimmed = age.trim();
  const ageNum = Number(ageTrimmed);
  const ageError = ageTrimmed.length === 0
    ? 'Age is required.'
    : (!/^\d+$/.test(ageTrimmed) || ageNum < 1 || ageNum > 120)
      ? 'Age must be a number between 1 and 120.'
      : '';
  const addressError = address.trim().length < 10 ? 'Please enter a complete address (minimum 10 chars).' : '';
  const idNumberError = idNumber.trim().length < 6 ? 'ID number must be at least 6 characters.' : '';

  const extraErrors = extras.map(x => ({
    name: x.name.trim().length === 0 ? 'Full name is required.' : !/^[A-Za-z][A-Za-z .'-]*$/.test(x.name.trim()) ? 'Name must contain letters only.' : '',
    age: x.age.trim().length === 0 ? '' : (!/^\d+$/.test(x.age.trim()) || Number(x.age) < 1 || Number(x.age) > 120) ? 'Age must be 1-120.' : '',
    idNumber: x.idNumber.trim().length < 6 ? 'ID number must be at least 6 characters.' : ''
  }));
  const detailsValid =
    !fullNameError && !emailError && !phoneError && !ageError && !addressError && !idNumberError &&
    extraErrors.every(e => !e.name && !e.age && !e.idNumber);

  const cardNumberDigits = cardNumber.replace(/\s/g, '');
  const cardNumberError = cardNumberDigits.length === 0
    ? 'Card number is required.'
    : !/^\d+$/.test(cardNumberDigits)
      ? 'Card number must contain digits only.'
      : (cardNumberDigits.length < 13 || cardNumberDigits.length > 19)
        ? 'Card number must be 13-19 digits.'
        : '';
  const cardExpiryError = !/^(0[1-9]|1[0-2])\/\d{2}$/.test(cardExpiry) ? 'Enter expiry as MM/YY.' : '';
  const cardCvvError = !/^\d{3,4}$/.test(cardCvv) ? 'CVV must be 3-4 digits.' : '';
  const upiIdTrimmed = upiId.trim();
  const upiIdError = !/^[\w.-]{2,256}@[A-Za-z]{2,64}$/.test(upiIdTrimmed) ? 'Enter a valid UPI ID (e.g. name@bank).' : '';

  const paymentValid =
    (paymentMethod !== 'card' || (!cardNumberError && !cardExpiryError && !cardCvvError)) &&
    (paymentMethod !== 'upi_id' || !upiIdError);

  const canAct = secondsRemaining > 0 && stage !== 'processing';

  const timerText = `${String(Math.floor(secondsRemaining / 60)).padStart(2, '0')}:${String(secondsRemaining % 60).padStart(2, '0')}`;
  const timerDanger = secondsRemaining <= 10;
  const timerWarning = secondsRemaining <= 20 && !timerDanger;

  // Package summary breakdown
  const numTravellers = trip.travellers ?? 1;
  const numDays = trip.durationDays ?? 3;
  const transportCost = trip.transport ? trip.transport.pricePerPerson * numTravellers * 2 : 0;
  const hotelCost = trip.hotel ? trip.hotel.pricePerNight * Math.max(1, numDays - 1) : 0;
  const placesCost = trip.places.reduce((acc, p) => acc + (p.entryFeeInr || 0) * numTravellers, 0);
  const subtotal = transportCost + hotelCost + placesCost;
  const gst = Math.round(subtotal * 0.05);
  const payable = subtotal + gst;

  const handleProceedToPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailsValid || !canAct) return;
    setStage('payment');
  };

  const handleCancel = async () => {
    if (!canAct || paymentHandled.current) return;
    paymentHandled.current = true;
    setStage('cancelled');
    await Promise.all(holdIdsOf(hold).map(id => releaseHold(id, 'Customer cancelled payment').catch(() => undefined)));
    void onCancelled();
  };

  const handleSimulateFailure = async () => {
    if (!canAct || paymentHandled.current) return;
    paymentHandled.current = true;
    setStage('cancelled');
    setErrorMessage('Payment was declined by the provider. Inventory hold is being released.');
    await Promise.all(holdIdsOf(hold).map(id => releaseHold(id, 'Demo payment failure').catch(() => undefined)));
    void onCancelled();
  };

  const handlePay = async () => {
    if (!canAct || !paymentValid || paymentHandled.current) return;
    paymentHandled.current = true;
    setErrorMessage('');
    setStage('processing');
    setProcessingMessage('Authorising payment with secure gateway…');

    // Simulate processing steps
    const steps = [
      'Authenticating card / UPI credentials…',
      'Requesting 2FA OTP confirmation…',
      'Debiting amount from source account…',
      'Capturing payment & generating transaction ID…',
      'Confirming held inventory with BookGuard saga…'
    ];
    for (let i = 0; i < steps.length; i++) {
      await new Promise(r => window.setTimeout(r, 550));
      setProcessingMessage(steps[i]);
    }

    const methodLabel =
      paymentMethod === 'upi_qr' ? 'UPI (QR Scan)' :
      paymentMethod === 'upi_id' ? `UPI (${upiIdTrimmed})` :
      paymentMethod === 'card' ? 'Visa Credit Card (•••• 8821)' :
      paymentMethod === 'wallet' ? 'Demo Wallet' :
      `NetBanking (${bankName})`;
    const txnRef = `TXN_RZP_${Date.now().toString().slice(-8)}`;
    const paidAt = new Date().toISOString();

    const customer: CustomerDetails = {
      fullName: fullNameTrimmed,
      email: emailTrimmed,
      phone,
      age: ageTrimmed,
      gender,
      address: address.trim(),
      idType,
      idNumber: idNumber.trim()
    };

    // If we have a booking id for the package, try confirmBooking to mark it confirmed
    const confirmResults = await Promise.all(holdIdsOf(hold).map(id =>
      confirmBooking(id, customer.fullName, `idem_pkg_${id}`, 'en',
        { ...customer, name: customer.fullName, passengers: [
          { name: customer.fullName, age: customer.age, gender: customer.gender, idType: customer.idType, idNumber: customer.idNumber, seatPreference: 'Window Seat' },
          ...extras.map(x => ({ name: x.name.trim(), age: x.age.trim(), gender: x.gender, idType: x.idType, idNumber: x.idNumber.trim(), seatPreference: 'Window Seat' }))
        ], quantity: peopleCount },
        { method: methodLabel, amount: payable, transactionRef: txnRef, paidAt })
        .then(r => r.ok, () => false)
    ));
    if (confirmResults.some(ok => !ok)) {
      // A hold lapsed or was rejected: give back whatever did get held and tell the customer.
      await Promise.all(holdIdsOf(hold).map(id => releaseHold(id, 'Package confirmation failed').catch(() => undefined)));
      setStage('expired');
      setExpiryMessage('Part of your package could not be confirmed (hold expired). Held inventory was returned; please reserve again.');
      onExpired();
      return;
    }

    setProcessingMessage('Payment successful. Issuing booking confirmation…');
    await new Promise(r => window.setTimeout(r, 600));
    setStage('success');
    onSuccess(customer, { method: methodLabel, ref: txnRef, paidAt });
  };

  if (!open) return null;

  return (
    <div style={{
      position: 'fixed', inset: 0,
      background: 'rgba(2, 6, 23, 0.88)', backdropFilter: 'blur(12px)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: 2000, padding: 16
    }}>
      <div style={{
        background: '#070b13',
        border: '1px solid rgba(56, 189, 248, 0.28)',
        borderRadius: 22,
        maxWidth: 920,
        width: '100%',
        maxHeight: '92vh',
        overflowY: 'auto',
        boxShadow: '0 30px 80px rgba(0,0,0,0.65), 0 0 0 1px rgba(56,189,248,0.05) inset',
        display: 'flex', flexDirection: 'column'
      }}>
        {/* HEADER */}
        <div style={{
          padding: '18px 24px',
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16,
          background: 'linear-gradient(180deg, rgba(14,165,233,0.06), transparent)'
        }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{
                background: 'rgba(14, 165, 233, 0.18)',
                color: '#38bdf8', fontWeight: 800, fontSize: '0.72rem',
                padding: '4px 10px', borderRadius: 6, letterSpacing: 0.2
              }}>
                BOOKGUARD PAYMENT GATEWAY · {stage === 'details' ? 'STEP 1/2' : stage === 'payment' ? 'STEP 2/2' : stage.toUpperCase()}
              </span>
              <span
                aria-live="polite"
                style={{
                  color: timerDanger ? '#F87171' : timerWarning ? '#FBBF24' : '#10b981',
                  fontSize: '0.92rem', fontWeight: 900,
                  display: 'inline-flex', alignItems: 'center', gap: 6,
                  padding: '4px 10px', borderRadius: 6,
                  background: timerDanger ? 'rgba(248,113,113,0.08)' : timerWarning ? 'rgba(251,191,36,0.08)' : 'rgba(16,185,129,0.08)',
                  border: `1px solid ${timerDanger ? 'rgba(248,113,113,.35)' : timerWarning ? 'rgba(251,191,36,.35)' : 'rgba(16,185,129,.3)'}`
                }}
              >
                <Clock size={14} />
                Complete payment within {timerText}
              </span>
            </div>
            <h1 style={{ margin: '8px 0 2px', fontSize: '1.3rem', color: '#f8fafc', fontWeight: 800 }}>
              {stage === 'details' && 'Traveller & Booking Details'}
              {stage === 'payment' && 'Secure Checkout — Choose Payment Method'}
              {stage === 'processing' && 'Processing Payment…'}
              {stage === 'success' && '🎉 Payment Successful — Booking Confirmed'}
              {stage === 'cancelled' && (errorMessage ? 'Payment Failed' : 'Payment Cancelled')}
              {stage === 'expired' && 'Session Expired'}
            </h1>
            <div style={{ color: '#94a3b8', fontSize: '0.82rem' }}>
              Package: <strong>{trip.destination?.name ?? 'Curated Trip'}</strong> · {numDays}D · {numTravellers} traveller{numTravellers > 1 ? 's' : ''}
            </div>
            {expiryMessage && <div role="status" style={{ color: '#F87171', fontSize: '0.8rem', marginTop: 4 }}>{expiryMessage}</div>}
          </div>
          <button
            onClick={onClose}
            disabled={stage === 'processing'}
            title="Close gateway (hold remains active until expiry)"
            style={{
              background: 'transparent', border: 'none',
              color: stage === 'processing' ? '#475569' : '#94a3b8',
              cursor: stage === 'processing' ? 'not-allowed' : 'pointer',
              padding: 6, borderRadius: 8
            }}
          >
            <X size={20} />
          </button>
        </div>

        {/* BODY */}
        <div style={{ padding: '20px 28px', flex: 1 }}>
          {/* SUCCESS state */}
          {stage === 'success' && (
            <div style={{ textAlign: 'center', padding: '30px 10px' }}>
              <div style={{
                width: 72, height: 72, margin: '0 auto 14px',
                borderRadius: '50%',
                background: 'radial-gradient(circle, rgba(16,185,129,0.2), rgba(16,185,129,0.05))',
                border: '1px solid rgba(16,185,129,.4)',
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                <CheckCircle2 size={44} color="#10b981" />
              </div>
              <h2 style={{ color: '#f8fafc', margin: '4px 0', fontSize: '1.35rem' }}>Your Package is Confirmed</h2>
              <p style={{ color: '#94a3b8', fontSize: '0.9rem', maxWidth: 520, margin: '6px auto 18px' }}>
                A confirmation email with e-tickets and vouchers has been sent to <strong style={{ color: '#cbd5e1' }}>{emailTrimmed}</strong>.
              </p>
              <div style={{
                maxWidth: 480, margin: '0 auto', textAlign: 'left',
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '16px 18px'
              }}>
                {[
                  ['Booking Reference', hold?.bookingId ?? `BKPKG_${Date.now().toString().slice(-7)}`],
                  ['Traveller', fullNameTrimmed],
                  ['Destination', trip.destination?.name ?? '—'],
                  ['Total Paid', `${formatInr(payable)} (incl. 5% GST)`],
                  ['Payment Method', paymentMethod === 'upi_qr' ? 'UPI (QR)' : paymentMethod === 'upi_id' ? `UPI (${upiIdTrimmed})` : paymentMethod === 'card' ? 'Card •••• 8821' : paymentMethod === 'wallet' ? 'Wallet' : `NetBanking · ${bankName}`],
                  ['Transaction ID', `TXN_RZP_${Date.now().toString().slice(-8)}`]
                ].map(([k, v]) => (
                  <div key={k} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', padding: '3px 0' }}>
                    <span style={{ color: '#94a3b8' }}>{k}</span>
                    <span style={{ color: '#e2e8f0', fontWeight: 700 }}>{v}</span>
                  </div>
                ))}
              </div>
              <button
                onClick={onClose}
                style={{
                  marginTop: 22, padding: '12px 28px', borderRadius: 12,
                  background: 'linear-gradient(135deg, #0ea5e9, #2563eb)',
                  border: 'none', color: '#fff', fontWeight: 800, fontSize: '0.95rem',
                  cursor: 'pointer', boxShadow: '0 6px 18px rgba(14,165,233,0.35)'
                }}
              >
                Back to Trip Planner
              </button>
            </div>
          )}

          {/* CANCELLED / EXPIRED state */}
          {(stage === 'cancelled' || stage === 'expired') && (
            <div style={{ textAlign: 'center', padding: '30px 10px' }}>
              <div style={{
                width: 72, height: 72, margin: '0 auto 14px',
                borderRadius: '50%',
                background: stage === 'expired' ? 'radial-gradient(circle, rgba(251,191,36,0.18), rgba(251,191,36,0.05))' : 'radial-gradient(circle, rgba(248,113,113,0.18), rgba(248,113,113,0.05))',
                border: `1px solid ${stage === 'expired' ? 'rgba(251,191,36,.4)' : 'rgba(248,113,113,.4)'}`,
                display: 'flex', alignItems: 'center', justifyContent: 'center'
              }}>
                {stage === 'expired' ? <AlertTriangle size={44} color="#FBBF24" /> : <XCircle size={44} color="#F87171" />}
              </div>
              <h2 style={{ color: '#f8fafc', margin: '4px 0 6px', fontSize: '1.3rem' }}>
                {stage === 'expired' ? 'Payment Session Timed Out' : 'Payment Not Completed'}
              </h2>
              <p style={{ color: '#94a3b8', fontSize: '0.9rem', maxWidth: 520, margin: '0 auto' }}>
                {errorMessage ||
                  (stage === 'expired'
                    ? 'The 1-minute window to complete payment has closed. Held inventory has been returned to the available pool.'
                    : 'No money was charged. You can restart the package reservation anytime from the trip planner.')}
              </p>
              <button
                onClick={onClose}
                style={{
                  marginTop: 22, padding: '12px 28px', borderRadius: 12,
                  background: 'rgba(255,255,255,0.08)',
                  border: '1px solid rgba(255,255,255,0.15)',
                  color: '#e2e8f0', fontWeight: 700, fontSize: '0.95rem', cursor: 'pointer'
                }}
              >
                Return to Planner
              </button>
            </div>
          )}

          {/* PROCESSING state */}
          {stage === 'processing' && (
            <div style={{ textAlign: 'center', padding: '40px 10px' }}>
              <div style={{
                width: 56, height: 56, margin: '0 auto 18px',
                border: '3px solid rgba(56,189,248,0.2)',
                borderTopColor: '#38bdf8',
                borderRadius: '50%',
                animation: 'spin 0.9s linear infinite'
              }} />
              <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
              <div style={{ color: '#e2e8f0', fontSize: '1rem', fontWeight: 700 }}>{processingMessage}</div>
              <div style={{ color: '#64748b', fontSize: '0.8rem', marginTop: 6 }}>Please do not refresh or close this window.</div>
            </div>
          )}

          {/* STEP 1: CUSTOMER DETAILS */}
          {stage === 'details' && (
            <form onSubmit={handleProceedToPayment} style={{ display: 'grid', gridTemplateColumns: '1.1fr 1fr', gap: 24 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '10px 16px', borderRadius: 10,
                  background: 'rgba(16, 185, 129, 0.08)',
                  border: '1px solid rgba(16, 185, 129, 0.25)',
                  fontSize: '0.82rem'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#10b981', fontWeight: 700 }}>
                    <ShieldCheck size={16} />
                    Package Inventory Locked · BookGuard Saga Active
                  </div>
                  {hold?.bookingId && <div style={{ color: '#cbd5e1' }}>Ref: <code style={{ fontSize: '0.75rem' }}>{hold.bookingId.slice(0, 14)}…</code></div>}
                </div>

                {onChangeTravellers && (
                  <div data-testid="traveller-stepper" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '10px 14px', borderRadius: 10, background: 'rgba(56,189,248,0.07)', border: '1px solid rgba(56,189,248,0.25)' }}>
                    <div>
                      <div style={{ color: '#f8fafc', fontWeight: 800, fontSize: '0.88rem' }}>Number of travellers</div>
                      <div style={{ color: '#94a3b8', fontSize: '0.74rem' }}>Changing this re-reserves the package for the new group (new 1-minute timer).</div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <button type="button" aria-label="Fewer travellers" disabled={changingTravellers || peopleCount <= 1 || !canAct} onClick={() => void changeTravellers(peopleCount - 1)}
                        style={{ width: 34, height: 34, borderRadius: 8, border: '1px solid rgba(255,255,255,0.2)', background: 'transparent', color: '#f8fafc', fontSize: '1.1rem', cursor: 'pointer' }}>−</button>
                      <span style={{ minWidth: 34, textAlign: 'center', color: '#f8fafc', fontWeight: 900, fontSize: '1.1rem' }}>{changingTravellers ? '…' : peopleCount}</span>
                      <button type="button" aria-label="More travellers" disabled={changingTravellers || peopleCount >= 6 || !canAct} onClick={() => void changeTravellers(peopleCount + 1)}
                        style={{ width: 34, height: 34, borderRadius: 8, border: '1px solid rgba(255,255,255,0.2)', background: 'transparent', color: '#f8fafc', fontSize: '1.1rem', cursor: 'pointer' }}>+</button>
                    </div>
                  </div>
                )}

                <div style={{ color: '#38bdf8', fontWeight: 800, fontSize: '0.85rem' }}>Traveller 1 of {peopleCount} · primary contact</div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <label style={lbl}>Full Name (as per Govt ID) *</label>
                    <input type="text" required value={fullName} onChange={e => setFullName(e.target.value)} aria-invalid={!!fullNameError} style={inp(fullNameError)} />
                    {fullNameError && <Err>{fullNameError}</Err>}
                  </div>
                  <div>
                    <label style={lbl}>Email (for e-tickets) *</label>
                    <input type="email" required value={email} onChange={e => setEmail(e.target.value)} aria-invalid={!!emailError} style={inp(emailError)} />
                    {emailError && <Err>{emailError}</Err>}
                  </div>
                  <div>
                    <label style={lbl}>Mobile (SMS alerts) *</label>
                    <input type="tel" required value={phone} onChange={e => setPhone(e.target.value)} aria-invalid={!!phoneError} style={inp(phoneError)} />
                    {phoneError && <Err>{phoneError}</Err>}
                  </div>
                  <div>
                    <label style={lbl}>Age *</label>
                    <input type="number" required min={1} max={120} value={age} onChange={e => setAge(e.target.value)} aria-invalid={!!ageError} style={inp(ageError)} />
                    {ageError && <Err>{ageError}</Err>}
                  </div>
                  <div>
                    <label style={lbl}>Gender</label>
                    <select value={gender} onChange={e => setGender(e.target.value as any)} style={inp()}>
                      <option value="Female">Female</option>
                      <option value="Male">Male</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <label style={lbl}><MapPin size={12} style={{ marginRight: 6, verticalAlign: '-2px' }} />Billing Address *</label>
                    <input type="text" required value={address} onChange={e => setAddress(e.target.value)} aria-invalid={!!addressError} style={inp(addressError)} />
                    {addressError && <Err>{addressError}</Err>}
                  </div>
                  <div>
                    <label style={lbl}>Govt ID Type</label>
                    <select value={idType} onChange={e => setIdType(e.target.value as any)} style={inp()}>
                      <option>Aadhaar Card</option>
                      <option>Passport</option>
                      <option>Voter ID</option>
                      <option>Driving License</option>
                    </select>
                  </div>
                  <div>
                    <label style={lbl}>ID Number *</label>
                    <input type="text" required value={idNumber} onChange={e => setIdNumber(e.target.value)} aria-invalid={!!idNumberError} style={inp(idNumberError)} />
                    {idNumberError && <Err>{idNumberError}</Err>}
                  </div>
                </div>

                {extras.map((x, i) => (
                  <fieldset key={i} data-testid={`co-traveller-${i + 2}`} style={{ border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '12px 14px', margin: 0 }}>
                    <legend style={{ color: '#38bdf8', fontWeight: 800, fontSize: '0.85rem', padding: '0 8px' }}>Traveller {i + 2} of {peopleCount}</legend>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                      <div style={{ gridColumn: '1 / -1' }}>
                        <label style={lbl}>Full Name (as per Govt ID) *</label>
                        <input type="text" required value={x.name} onChange={e => updateExtra(i, { name: e.target.value })} aria-invalid={!!extraErrors[i].name} style={inp(extraErrors[i].name)} />
                        {extraErrors[i].name && <Err>{extraErrors[i].name}</Err>}
                      </div>
                      <div>
                        <label style={lbl}>Age</label>
                        <input type="number" value={x.age} onChange={e => updateExtra(i, { age: e.target.value })} aria-invalid={!!extraErrors[i].age} style={inp(extraErrors[i].age)} />
                        {extraErrors[i].age && <Err>{extraErrors[i].age}</Err>}
                      </div>
                      <div>
                        <label style={lbl}>Gender</label>
                        <select value={x.gender} onChange={e => updateExtra(i, { gender: e.target.value })} style={inp()}>
                          <option>Female</option><option>Male</option><option>Other</option>
                        </select>
                      </div>
                      <div>
                        <label style={lbl}>Govt ID Type</label>
                        <select value={x.idType} onChange={e => updateExtra(i, { idType: e.target.value })} style={inp()}>
                          <option>Aadhaar Card</option><option>Passport</option><option>Voter ID</option><option>Driving License</option>
                        </select>
                      </div>
                      <div>
                        <label style={lbl}>ID Number *</label>
                        <input type="text" required value={x.idNumber} onChange={e => updateExtra(i, { idNumber: e.target.value })} aria-invalid={!!extraErrors[i].idNumber} style={inp(extraErrors[i].idNumber)} />
                        {extraErrors[i].idNumber && <Err>{extraErrors[i].idNumber}</Err>}
                      </div>
                    </div>
                  </fieldset>
                ))}

                <button
                  type="submit"
                  disabled={!detailsValid || !canAct}
                  title={!detailsValid ? 'Fix the highlighted fields.' : undefined}
                  style={{
                    padding: '14px', borderRadius: 12,
                    background: !detailsValid || !canAct ? '#334155' : 'linear-gradient(135deg, #0ea5e9, #2563eb)',
                    color: '#fff', fontWeight: 800, fontSize: '1rem', border: 'none',
                    cursor: !detailsValid || !canAct ? 'not-allowed' : 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                    boxShadow: !detailsValid || !canAct ? 'none' : '0 6px 18px rgba(14,165,233,0.35)'
                  }}
                >
                  Proceed to Secure Payment <ArrowRight size={18} />
                </button>
              </div>

              {/* RIGHT SIDE: PACKAGE SUMMARY */}
              <aside style={{
                background: 'rgba(15,23,42,0.6)',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: 16, padding: '18px 18px 16px',
                position: 'sticky', top: 10, alignSelf: 'flex-start'
              }}>
                <div style={{ fontSize: '0.82rem', color: '#38bdf8', fontWeight: 800, letterSpacing: 0.4 }}>PACKAGE SUMMARY</div>
                <div style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1.1rem', margin: '2px 0 12px' }}>
                  {trip.destination?.name ?? 'Your Trip'} · {numDays} Days
                </div>
                {trip.transport && (
                  <Row icon={<Plane size={13} />} title={`${trip.transport.operator} (${trip.transport.code})`} subtitle={`${trip.origin?.name ?? 'Origin'} ⇄ ${trip.destination?.name} · Round trip · ${numTravellers} pax`} price={transportCost} />
                )}
                {trip.hotel && (
                  <Row icon={<HotelIcon size={13} />} title={trip.hotel.name} subtitle={`${trip.hotel.area} · ${Math.max(1, numDays - 1)} night(s) · ${trip.hotel.tier.toUpperCase()}`} price={hotelCost} />
                )}
                {trip.places.length > 0 && (
                  <Row icon={<MapPinIcon size={13} />} title={`${trip.places.length} Activities`} subtitle={trip.places.slice(0, 3).map(p => p.name).join(' · ') + (trip.places.length > 3 ? ` +${trip.places.length - 3}` : '')} price={placesCost} free={placesCost === 0} />
                )}
                <div style={{ height: 1, background: 'rgba(255,255,255,0.08)', margin: '12px 0' }} />
                <Row plain title="Subtotal" price={subtotal} />
                <Row plain title="GST (5%)" price={gst} />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, paddingTop: 10, borderTop: '1px solid rgba(56,189,248,0.25)' }}>
                  <span style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1rem' }}>Total Payable</span>
                  <span style={{ color: '#38bdf8', fontWeight: 900, fontSize: '1.5rem' }}>{formatInr(payable)}</span>
                </div>
                <div style={{ color: '#10b981', fontSize: '0.78rem', marginTop: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <ShieldCheck size={13} /> Zero-Oversell Guarantee included free · No hidden fees
                </div>
              </aside>
            </form>
          )}

          {/* STEP 2: PAYMENT */}
          {stage === 'payment' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1.15fr 1fr', gap: 24 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                {/* Payment method tabs */}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingBottom: 8, borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                  {[
                    { id: 'upi_qr', label: 'UPI', icon: <QrCode size={15} /> },
                    { id: 'upi_id', label: 'UPI ID', icon: <Smartphone size={15} /> },
                    { id: 'card', label: 'Card', icon: <CreditCard size={15} /> },
                    { id: 'netbanking', label: 'Net Banking', icon: <Building size={15} /> },
                    { id: 'wallet', label: 'Wallet', icon: <Wallet size={15} /> }
                  ].map(m => (
                    <button
                      key={m.id} type="button"
                      onClick={() => setPaymentMethod(m.id as any)}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 6,
                        padding: '8px 14px', borderRadius: 10,
                        background: paymentMethod === m.id ? 'rgba(56,189,248,0.15)' : 'rgba(255,255,255,0.03)',
                        border: paymentMethod === m.id ? '1px solid rgba(56,189,248,.55)' : '1px solid rgba(255,255,255,0.08)',
                        color: paymentMethod === m.id ? '#38bdf8' : '#94a3b8',
                        fontWeight: 700, fontSize: '0.86rem', cursor: 'pointer'
                      }}
                    >
                      {m.icon}{m.label}
                    </button>
                  ))}
                </div>

                <div style={{ color: '#94a3b8', fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Lock size={13} /> Prototype checkout — no real money is processed. Backend holds inventory during the timer.
                </div>

                {paymentMethod === 'wallet' && (
                  <div style={methodBox}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div style={{
                        width: 44, height: 44, borderRadius: 10,
                        background: 'linear-gradient(135deg,#6366f1,#8b5cf6)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff'
                      }}>
                        <Wallet size={20} />
                      </div>
                      <div>
                        <div style={{ color: '#f8fafc', fontWeight: 800 }}>BookGuard Demo Wallet</div>
                        <div style={{ color: '#94a3b8', fontSize: '0.82rem' }}>Balance: <span style={{ color: '#10b981', fontWeight: 800 }}>₹25,000.00</span> (demo credits)</div>
                      </div>
                    </div>
                  </div>
                )}

                {paymentMethod === 'upi_qr' && (
                  <div style={methodBox}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 20, flexWrap: 'wrap', justifyContent: 'center' }}>
                      <div style={{
                        width: 170, height: 170, background: '#fff',
                        borderRadius: 12, padding: 10, display: 'flex', alignItems: 'center', justifyContent: 'center',
                        boxShadow: '0 8px 24px rgba(0,0,0,0.4)', position: 'relative'
                      }}>
                        <QrCode size={130} color="#000" />
                        <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', background: '#0ea5e9', color: '#fff', padding: '3px 7px', borderRadius: 4, fontSize: '0.6rem', fontWeight: 900 }}>UPI</div>
                      </div>
                      <div style={{ maxWidth: 300 }}>
                        <div style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1.05rem' }}>Scan & Pay via Any UPI App</div>
                        <div style={{ color: '#94a3b8', fontSize: '0.82rem', lineHeight: 1.5, margin: '8px 0 12px' }}>
                          Open <strong style={{ color: '#cbd5e1' }}>GPay, PhonePe, Paytm, BHIM,</strong> or any UPI app, scan the QR, and approve the collect request for <strong style={{ color: '#f8fafc' }}>{formatInr(payable)}</strong>.
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {['GPay', 'PhonePe', 'Paytm', 'BHIM', 'WhatsApp Pay'].map(a => (
                            <span key={a} style={{ background: 'rgba(255,255,255,0.06)', padding: '3px 9px', borderRadius: 5, fontSize: '0.72rem', color: '#cbd5e1' }}>{a}</span>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {paymentMethod === 'upi_id' && (
                  <div style={methodBox}>
                    <label style={lbl}>Enter UPI ID / VPA</label>
                    <input type="text" value={upiId} onChange={e => setUpiId(e.target.value)} placeholder="yourname@okhdfcbank" aria-invalid={!!upiIdError} style={inp(upiIdError)} />
                    {upiIdError && <Err>{upiIdError}</Err>}
                    <div style={{ color: '#94a3b8', fontSize: '0.78rem', marginTop: 6 }}>A collect request will be sent to your UPI app. Accept it to complete payment.</div>
                  </div>
                )}

                {paymentMethod === 'card' && (
                  <div style={{ ...methodBox, display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <div>
                      <label style={lbl}>Card Number</label>
                      <input type="text" inputMode="numeric" value={cardNumber} onChange={e => setCardNumber(e.target.value)} aria-invalid={!!cardNumberError} style={inp(cardNumberError)} />
                      {cardNumberError && <Err>{cardNumberError}</Err>}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                      <div>
                        <label style={lbl}>Expiry (MM/YY)</label>
                        <input type="text" inputMode="numeric" value={cardExpiry} onChange={e => setCardExpiry(e.target.value)} aria-invalid={!!cardExpiryError} style={inp(cardExpiryError)} />
                        {cardExpiryError && <Err>{cardExpiryError}</Err>}
                      </div>
                      <div>
                        <label style={lbl}>CVV / CVC</label>
                        <input type="password" inputMode="numeric" value={cardCvv} onChange={e => setCardCvv(e.target.value)} aria-invalid={!!cardCvvError} style={inp(cardCvvError)} />
                        {cardCvvError && <Err>{cardCvvError}</Err>}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', color: '#94a3b8', fontSize: '0.78rem' }}>
                      <CreditCard size={14} />
                      Visa, Mastercard, RuPay, Amex accepted · 3-D Secure 2.0
                    </div>
                  </div>
                )}

                {paymentMethod === 'netbanking' && (
                  <div style={methodBox}>
                    <label style={lbl}>Select Your Bank</label>
                    <select value={bankName} onChange={e => setBankName(e.target.value)} style={inp()}>
                      <option>HDFC Bank</option>
                      <option>State Bank of India (SBI)</option>
                      <option>ICICI Bank</option>
                      <option>Axis Bank</option>
                      <option>Kotak Mahindra Bank</option>
                      <option>Yes Bank</option>
                    </select>
                    <div style={{ color: '#94a3b8', fontSize: '0.78rem', marginTop: 6 }}>You will be redirected to your bank's portal to complete the payment.</div>
                  </div>
                )}

                {errorMessage && <div role="alert" style={{ background: 'rgba(248,113,113,0.08)', border: '1px solid rgba(248,113,113,0.3)', color: '#FCA5A5', padding: '10px 14px', borderRadius: 10, fontSize: '0.85rem' }}>{errorMessage}</div>}

                {/* ACTIONS */}
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button" onClick={() => setStage('details')}
                    style={{ padding: '12px 18px', borderRadius: 12, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', color: '#cbd5e1', fontWeight: 700, cursor: 'pointer' }}
                  >
                    ← Back
                  </button>
                  <button
                    type="button" onClick={handleSimulateFailure} disabled={!canAct}
                    style={{ padding: '12px 16px', borderRadius: 12, background: 'transparent', border: '1px solid rgba(248,113,113,.45)', color: '#FCA5A5', fontWeight: 700, cursor: canAct ? 'pointer' : 'not-allowed' }}
                  >
                    Simulate failure
                  </button>
                  <button
                    type="button" onClick={handleCancel} disabled={!canAct}
                    style={{ padding: '12px 16px', borderRadius: 12, background: 'transparent', border: '1px solid rgba(255,255,255,0.15)', color: '#cbd5e1', fontWeight: 700, cursor: canAct ? 'pointer' : 'not-allowed' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button" onClick={handlePay} disabled={!canAct || !paymentValid}
                    title={!paymentValid ? 'Fix the highlighted payment details.' : undefined}
                    style={{
                      flex: 1, padding: '14px', borderRadius: 12,
                      background: !canAct || !paymentValid ? '#334155' : 'linear-gradient(135deg, #10b981, #059669)',
                      color: '#fff', fontWeight: 900, fontSize: '1rem', border: 'none',
                      cursor: !canAct || !paymentValid ? 'not-allowed' : 'pointer',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                      boxShadow: !canAct || !paymentValid ? 'none' : '0 8px 22px rgba(16, 185, 129, 0.4)'
                    }}
                  >
                    <Lock size={16} /> Pay {formatInr(payable)} &amp; Confirm Package
                  </button>
                </div>
              </div>

              {/* Right: Order Summary */}
              <aside style={{
                background: 'rgba(15,23,42,0.6)',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: 16, padding: '18px 18px 16px',
                position: 'sticky', top: 10, alignSelf: 'flex-start'
              }}>
                <div style={{ fontSize: '0.82rem', color: '#38bdf8', fontWeight: 800, letterSpacing: 0.4 }}>REVIEW &amp; PAY</div>
                <div style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1.1rem', margin: '2px 0 10px' }}>
                  {trip.destination?.name ?? 'Curated Package'}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.8rem', color: '#94a3b8', marginBottom: 10 }}>
                  <Users size={13} /> {numTravellers} traveller{numTravellers > 1 ? 's' : ''}
                  <span style={{ opacity: 0.4 }}>·</span>
                  <Clock size={13} /> {numDays} days
                </div>
                {trip.transport && <div style={itemLine}><span style={{ color: MODE_ICON[trip.transport.mode] ?? '#94a3b8' }}>{MODE_ICON[trip.transport.mode] ?? '🧭'} {trip.transport.operator} · R/T</span><span>{formatInr(transportCost)}</span></div>}
                {trip.hotel && <div style={itemLine}><span>🏨 {trip.hotel.name}</span><span>{formatInr(hotelCost)}</span></div>}
                {trip.places.length > 0 && <div style={itemLine}><span>📍 {trip.places.length} places</span><span>{placesCost === 0 ? 'Free' : formatInr(placesCost)}</span></div>}
                <div style={{ height: 1, background: 'rgba(255,255,255,0.08)', margin: '10px 0' }} />
                <div style={itemLine}><span style={{ color: '#94a3b8' }}>Subtotal</span><span>{formatInr(subtotal)}</span></div>
                <div style={itemLine}><span style={{ color: '#94a3b8' }}>GST (5%)</span><span>{formatInr(gst)}</span></div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 10, marginTop: 10, borderTop: '1px solid rgba(56,189,248,0.25)' }}>
                  <span style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1rem' }}>Total</span>
                  <span style={{ color: '#38bdf8', fontWeight: 900, fontSize: '1.5rem' }}>{formatInr(payable)}</span>
                </div>
                <div style={{ color: '#64748b', fontSize: '0.75rem', marginTop: 10, lineHeight: 1.5 }}>
                  By completing this payment you agree to BookGuard's Booking Terms. Inventory is held for exactly 1 minute; after the timer it is released automatically.
                </div>
              </aside>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// --- shared small UI helpers ---
const lbl: React.CSSProperties = { display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, marginBottom: 6 };
const inp = (err?: string): React.CSSProperties => ({
  width: '100%',
  background: 'rgba(15,23,42,0.85)',
  border: `1px solid ${err ? '#f87171' : 'rgba(255,255,255,0.14)'}`,
  borderRadius: 10,
  padding: '10px 13px',
  color: '#f8fafc',
  fontSize: '0.92rem',
  outline: 'none',
  boxSizing: 'border-box'
});
const Err: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div role="alert" style={{ color: '#f87171', fontSize: '0.76rem', marginTop: 4 }}>{children}</div>
);
const methodBox: React.CSSProperties = {
  background: 'rgba(15,23,42,0.8)',
  border: '1px solid rgba(255,255,255,0.08)',
  borderRadius: 14,
  padding: 18
};
const itemLine: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  fontSize: '0.84rem',
  color: '#cbd5e1',
  padding: '3px 0'
};

function Row({
  icon, title, subtitle, price, plain, free
}: {
  icon?: React.ReactNode;
  title: string;
  subtitle?: string;
  price: number;
  plain?: boolean;
  free?: boolean;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: plain ? '2px 0' : '7px 0' }}>
      {!plain && (
        <div style={{
          width: 28, height: 28, flexShrink: 0,
          borderRadius: 8,
          background: 'rgba(56,189,248,0.1)',
          color: '#38bdf8',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          marginTop: 2
        }}>
          {icon}
        </div>
      )}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ color: plain ? '#94a3b8' : '#e2e8f0', fontSize: plain ? '0.84rem' : '0.88rem', fontWeight: plain ? 600 : 700 }}>{title}</div>
        {subtitle && <div style={{ color: '#64748b', fontSize: '0.75rem', marginTop: 1 }}>{subtitle}</div>}
      </div>
      <div style={{ color: plain ? '#e2e8f0' : '#e2e8f0', fontWeight: plain ? 600 : 800, fontSize: '0.88rem', whiteSpace: 'nowrap' }}>
        {free ? <span style={{ color: '#10b981' }}>FREE</span> : formatInr(price)}
      </div>
    </div>
  );
}
