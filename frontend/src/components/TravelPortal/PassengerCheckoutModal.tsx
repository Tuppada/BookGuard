import React, { useEffect, useRef, useState } from 'react';
import { convertCurrency } from '../../services/api';
import { getStoredUser } from '../../services/auth';
import { 
  X, 
  ShieldCheck, 
  CreditCard, 
  QrCode, 
  Smartphone, 
  Building, 
  CheckCircle2, 
  Lock, 
  ArrowRight,
  User,
  Mail,
  Phone,
  Calendar,
  AlertTriangle,
  Zap,
  Wallet
} from 'lucide-react';

interface Pax {
  name: string; email: string; phone: string; age: string; gender: string;
  seatPreference: string; idType: string; idNumber: string;
}

interface PassengerCheckoutModalProps {
  item: any;
  hold: any;
  isOpen: boolean;
  onClose: () => void;
  onConfirmPayment: (passengerDetails: any, paymentDetails: any) => Promise<void>;
  onHoldExpired: () => Promise<void>;
  onPaymentFailure: () => Promise<void>;
  isProcessing: boolean;
}

export const PassengerCheckoutModal: React.FC<PassengerCheckoutModalProps> = ({
  item,
  hold,
  isOpen,
  onClose,
  onConfirmPayment,
  onHoldExpired,
  onPaymentFailure,
  isProcessing
}) => {
  const quantity = Math.max(1, Number(hold?.quantity ?? 1));
  const [step, setStep] = useState<'details' | 'payment'>('details');
  const [secondsRemaining, setSecondsRemaining] = useState(0);
  const [expiryMessage, setExpiryMessage] = useState('');
  const expiryHandled = useRef(false);
  const [currency, setCurrency] = useState<'INR' | 'USD' | 'EUR' | 'GBP'>('INR');
  const [converted, setConverted] = useState<{ convertedAmount: number; symbol: string } | null>(null);

  useEffect(() => {
    if (!isOpen || !item) return;
    const amount = Number(item.price) * quantity * 1.05;
    convertCurrency(amount, currency)
      .then(result => setConverted(result.success ? { convertedAmount: result.convertedAmount, symbol: result.symbol } : null))
      .catch(() => setConverted(null));
  }, [isOpen, item, currency, quantity]);

  useEffect(() => {
    if (!isOpen || !hold?.expiresAt) return;
    expiryHandled.current = false;
    setExpiryMessage('');
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((new Date(hold.expiresAt).getTime() - Date.now()) / 1000));
      setSecondsRemaining(remaining);
      if (remaining === 0 && !expiryHandled.current) {
        expiryHandled.current = true;
        setExpiryMessage('Payment session expired. Verifying hold release…');
        void onHoldExpired();
      }
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [isOpen, hold?.expiresAt]);

  // One form per seat/room held. Passenger 1 is the primary contact (email + phone for the e-ticket).
  const blankPax = (i: number): Pax => i === 0
    ? { name: getStoredUser()?.name ?? 'Priya Sharma', email: getStoredUser()?.email ?? 'priya.sharma@gmail.com', phone: '+91 98765 43210', age: '28', gender: 'Female', seatPreference: 'Window Seat', idType: 'Aadhaar Card', idNumber: 'XXXX-XXXX-4091' }
    : { name: '', email: '', phone: '', age: '', gender: 'Female', seatPreference: 'Window Seat', idType: 'Aadhaar Card', idNumber: '' };
  const [pax, setPax] = useState<Pax[]>(() => Array.from({ length: quantity }, (_, i) => blankPax(i)));
  useEffect(() => {
    setPax(prev => Array.from({ length: quantity }, (_, i) => prev[i] ?? blankPax(i)));
  }, [quantity, hold?.holdId]);
  const updatePax = (i: number, patch: Partial<Pax>) =>
    setPax(prev => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));

  // Payment Form State
  const [paymentMethod, setPaymentMethod] = useState<'wallet' | 'upi_qr' | 'upi_id' | 'card' | 'netbanking'>('upi_qr');
  const [upiId, setUpiId] = useState('priyasharma@okhdfcbank');
  const [cardNumber, setCardNumber] = useState('4532 1234 5678 8821');
  const [cardExpiry, setCardExpiry] = useState('08/29');
  const [cardCvv, setCardCvv] = useState('123');
  const [bankName, setBankName] = useState('HDFC Bank');

  // Passenger fields must match their expected shape (letters for name, digits for phone, etc.);
  // wrong input is rejected with an inline error until corrected.
  const paxErrors = pax.map((p, i) => {
    const name = p.name.trim();
    const phoneDigits = p.phone.replace(/[\s()-]/g, '');
    const ageNum = Number(p.age.trim());
    return {
      name: name.length === 0 ? 'Full name is required.'
        : !/^[A-Za-z][A-Za-z .'-]*$/.test(name) ? 'Name must contain letters only, no numbers or symbols.' : '',
      email: i > 0 ? '' : p.email.trim().length === 0 ? 'Email is required.'
        : !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(p.email.trim()) ? 'Enter a valid email address (e.g. name@example.com).' : '',
      phone: i > 0 ? '' : phoneDigits.length === 0 ? 'Phone number is required.'
        : !/^\+?\d{10,13}$/.test(phoneDigits) ? 'Phone number must contain digits only (10-13 digits, optional country code).' : '',
      age: p.age.trim().length === 0 ? ''
        : (!/^\d+$/.test(p.age.trim()) || ageNum < 1 || ageNum > 120) ? 'Age must be a number between 1 and 120.' : '',
      idNumber: p.idNumber.trim().length === 0 ? 'ID number is required.' : ''
    };
  });
  const detailsValid = paxErrors.every(e => !e.name && !e.email && !e.phone && !e.age && !e.idNumber);

  // Card fields must be numeric; letters or other characters are rejected until corrected.
  const cardNumberDigits = cardNumber.replace(/\s/g, '');
  const cardNumberError = cardNumberDigits.length === 0
    ? 'Card number is required.'
    : !/^\d+$/.test(cardNumberDigits)
      ? 'Card number must contain digits only, no letters or symbols.'
      : (cardNumberDigits.length < 13 || cardNumberDigits.length > 19)
        ? 'Card number must be 13-19 digits.'
        : '';
  const cardExpiryError = cardExpiry.length === 0
    ? 'Expiry date is required.'
    : !/^(0[1-9]|1[0-2])\/\d{2}$/.test(cardExpiry)
      ? 'Enter expiry as MM/YY using digits only.'
      : '';
  const cardCvvError = cardCvv.length === 0
    ? 'CVV is required.'
    : !/^\d{3,4}$/.test(cardCvv)
      ? 'CVV must be 3-4 digits, no letters.'
      : '';
  const cardDetailsValid = !cardNumberError && !cardExpiryError && !cardCvvError;
  const upiIdTrimmed = upiId.trim();
  const upiIdError = upiIdTrimmed.length === 0
    ? 'UPI ID is required.'
    : !/^[\w.-]{2,256}@[A-Za-z]{2,64}$/.test(upiIdTrimmed)
      ? 'Enter a valid UPI ID (e.g. name@bank).'
      : '';
  const paymentMethodValid =
    (paymentMethod !== 'card' || cardDetailsValid) &&
    (paymentMethod !== 'upi_id' || !upiIdError);

  if (!isOpen || !item) return null;

  const unitPrice = parseFloat(item.price);
  const basePrice = unitPrice * quantity;
  const taxAmount = Math.round(basePrice * 0.05); // 5% GST
  const totalAmount = basePrice + taxAmount;
  const timerText = `${String(Math.floor(secondsRemaining / 60)).padStart(2, '0')}:${String(secondsRemaining % 60).padStart(2, '0')}`;

  const handleProceedToPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailsValid) return;
    setStep('payment');
  };

  const handleFinalPayment = async () => {
    if (!paymentMethodValid) return;
    // Top-level fields describe the primary passenger (existing contract); `passengers` carries everyone.
    const passengerData = { ...pax[0], passengers: pax, quantity };

    const paymentData = {
      method: paymentMethod === 'upi_qr' ? 'UPI (QR Scan)' : 
              paymentMethod === 'upi_id' ? `UPI (${upiId})` : 
              paymentMethod === 'card' ? 'Visa Credit Card (•••• 8821)' : 
              paymentMethod === 'wallet' ? 'Demo Wallet' : `NetBanking (${bankName})`,
      amount: totalAmount,
      transactionRef: `TXN_RZP_${Date.now().toString().slice(-8)}`,
      paidAt: new Date().toISOString()
    };

    await onConfirmPayment(passengerData, paymentData);
  };

  return (
    <div style={{
      position: 'fixed',
      inset: 0,
      background: 'rgba(2, 6, 23, 0.85)',
      backdropFilter: 'blur(10px)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 1000,
      padding: 16
    }}>
      <div style={{
        background: '#090d16',
        border: '1px solid rgba(56, 189, 248, 0.3)',
        borderRadius: 20,
        maxWidth: 760,
        width: '100%',
        maxHeight: '90vh',
        overflowY: 'auto',
        boxShadow: '0 25px 60px rgba(0,0,0,0.6)',
        display: 'flex',
        flexDirection: 'column'
      }}>
        {/* Modal Header */}
        <div style={{
          padding: '20px 24px',
          borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          background: 'rgba(255, 255, 255, 0.02)'
        }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{
                background: 'rgba(14, 165, 233, 0.2)',
                color: '#38bdf8',
                fontWeight: 800,
                fontSize: '0.72rem',
                padding: '3px 8px',
                borderRadius: 4
              }}>
                STEP {step === 'details' ? '1 OF 2' : '2 OF 2'}
              </span>
              <h2 style={{ margin: 0, fontSize: '1.25rem', color: '#f8fafc', fontWeight: 800 }}>
                {step === 'details' ? 'Passenger & Travel Details' : 'Secure Payment Checkout'}
              </h2>
            </div>
            <div style={{ color: '#94a3b8', fontSize: '0.8rem', marginTop: 4 }}>
              Reserving: <strong>{item.code}</strong> - {item.name} ({item.origin} ➔ {item.destination})
            </div>
          </div>

          <button
            onClick={onClose}
            disabled={isProcessing}
            style={{
              background: 'transparent',
              border: 'none',
              color: '#94a3b8',
              cursor: 'pointer',
              padding: 6
            }}
          >
            <X size={20} />
          </button>
        </div>

        {/* Hold countdown: visible on both steps */}
        {(() => {
          const total = Math.max(1, Number(hold?.ttlSeconds ?? 60));
          const pct = Math.min(100, Math.max(0, (secondsRemaining / total) * 100));
          const danger = secondsRemaining <= 10;
          const color = danger ? '#F87171' : secondsRemaining <= 20 ? '#FBBF24' : '#10b981';
          return (
            <div role="timer" aria-live="off" data-testid="hold-timer" style={{
              position: 'sticky', top: 0, zIndex: 5, padding: '12px 24px 10px',
              background: danger ? 'rgba(127, 29, 29, 0.55)' : 'rgba(6, 78, 59, 0.45)',
              borderBottom: `1px solid ${color}55`, backdropFilter: 'blur(6px)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div style={{ color: '#e2e8f0', fontSize: '0.85rem', fontWeight: 700 }}>
                  ⏱ Your {quantity > 1 ? `${quantity} seats are` : 'seat is'} held — complete payment before the timer ends
                </div>
                <div style={{ color, fontWeight: 900, fontSize: '1.6rem', fontVariantNumeric: 'tabular-nums', lineHeight: 1 }}>
                  {timerText}
                </div>
              </div>
              <div style={{ height: 6, borderRadius: 4, background: 'rgba(255,255,255,0.12)', marginTop: 8, overflow: 'hidden' }}>
                <div style={{ width: `${pct}%`, height: '100%', background: color, transition: 'width 0.25s linear' }} />
              </div>
              {expiryMessage && <div role="status" style={{ color: '#fca5a5', fontSize: '0.8rem', marginTop: 6 }}>{expiryMessage}</div>}
            </div>
          );
        })()}

        {/* Modal Body */}
        <div style={{ padding: '24px 28px', flex: 1 }}>
          {step === 'details' ? (
            <form onSubmit={handleProceedToPayment} style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Hold Expiry Banner */}
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '10px 16px',
                borderRadius: 10,
                background: 'rgba(16, 185, 129, 0.1)',
                border: '1px solid rgba(16, 185, 129, 0.25)',
                fontSize: '0.82rem'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#10b981', fontWeight: 700 }}>
                  <ShieldCheck size={16} />
                  BookGuard Atomic Lock Active
                </div>
                <div style={{ color: '#cbd5e1' }}>
                  Hold ID: <code>{hold?.holdId?.substring(0, 14)}...</code>
                </div>
              </div>

              {/* One details block per passenger */}
              {pax.map((p, i) => {
                const err = paxErrors[i];
                const label = { display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, marginBottom: 6 } as const;
                const box = (bad?: string) => ({
                  width: '100%', background: 'rgba(15, 23, 42, 0.8)',
                  border: `1px solid ${bad ? '#f87171' : 'rgba(255, 255, 255, 0.15)'}`,
                  borderRadius: 10, padding: '10px 14px', color: '#f8fafc', fontSize: '0.9rem', outline: 'none'
                }) as const;
                const showErr = (m: string) => m && <div role="alert" style={{ color: '#f87171', fontSize: '0.78rem', marginTop: 4 }}>{m}</div>;
                return (
                  <fieldset key={i} data-testid={`passenger-${i + 1}`} style={{ border: '1px solid rgba(255,255,255,0.08)', borderRadius: 14, padding: '14px 16px', margin: 0 }}>
                    <legend style={{ color: '#38bdf8', fontWeight: 800, fontSize: '0.85rem', padding: '0 8px' }}>
                      {item.resource_type === 'hotel' ? `Guest ${i + 1} of ${quantity}` : `Passenger ${i + 1} of ${quantity}`}{i === 0 ? ' · primary contact' : ''}
                    </legend>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 }}>
                      <div>
                        <label style={label}>Full Legal Name (as per Govt ID) *</label>
                        <input type="text" required value={p.name} onChange={e => updatePax(i, { name: e.target.value })} aria-invalid={!!err.name} style={box(err.name)} />
                        {showErr(err.name)}
                      </div>
                      {i === 0 && (
                        <>
                          <div>
                            <label style={label}>Email Address (for E-Ticket) *</label>
                            <input type="email" required value={p.email} onChange={e => updatePax(i, { email: e.target.value })} aria-invalid={!!err.email} style={box(err.email)} />
                            {showErr(err.email)}
                          </div>
                          <div>
                            <label style={label}>Mobile Number (SMS Updates) *</label>
                            <input type="tel" required value={p.phone} onChange={e => updatePax(i, { phone: e.target.value })} aria-invalid={!!err.phone} style={box(err.phone)} />
                            {showErr(err.phone)}
                          </div>
                        </>
                      )}
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                        <div>
                          <label style={label}>Age</label>
                          <input type="number" value={p.age} onChange={e => updatePax(i, { age: e.target.value })} aria-invalid={!!err.age} style={box(err.age)} />
                          {showErr(err.age)}
                        </div>
                        <div>
                          <label style={label}>Gender</label>
                          <select value={p.gender} onChange={e => updatePax(i, { gender: e.target.value })} style={box()}>
                            <option value="Female">Female</option>
                            <option value="Male">Male</option>
                            <option value="Other">Other</option>
                          </select>
                        </div>
                      </div>
                      <div>
                        <label style={label}>Seat / Berth Preference</label>
                        <select value={p.seatPreference} onChange={e => updatePax(i, { seatPreference: e.target.value })} style={box()}>
                          <option value="Window Seat">Window Seat (Aviation)</option>
                          <option value="Aisle Seat">Aisle Seat</option>
                          <option value="Lower Berth">Lower Berth (IRCTC / Bus)</option>
                          <option value="Upper Berth">Upper Berth</option>
                          <option value="Ocean View Balcony">Ocean View (Hotel Room)</option>
                        </select>
                      </div>
                      <div>
                        <label style={label}>Govt ID Proof Type</label>
                        <select value={p.idType} onChange={e => updatePax(i, { idType: e.target.value })} style={box()}>
                          <option value="Aadhaar Card">Aadhaar Card</option>
                          <option value="Passport">Passport</option>
                          <option value="Voter ID">Voter ID</option>
                          <option value="Driving License">Driving License</option>
                        </select>
                      </div>
                      <div>
                        <label style={label}>ID Number *</label>
                        <input type="text" required value={p.idNumber} onChange={e => updatePax(i, { idNumber: e.target.value })} aria-invalid={!!err.idNumber} style={box(err.idNumber)} />
                        {showErr(err.idNumber)}
                      </div>
                    </div>
                  </fieldset>
                );
              })}

              {/* Price Summary */}
              <div style={{
                background: 'rgba(255, 255, 255, 0.02)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                borderRadius: 14,
                padding: '16px 20px',
                marginTop: 8
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', color: '#94a3b8', marginBottom: 6 }}>
                  <span>{quantity > 1 ? `Base Fare (₹${unitPrice.toLocaleString('en-IN')} × ${quantity})` : 'Base Ticket Fare'}</span>
                  <span>₹{basePrice.toLocaleString('en-IN')}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', color: '#94a3b8', marginBottom: 6 }}>
                  <span>GST & Airport/Station Toll (5%)</span>
                  <span>₹{taxAmount.toLocaleString('en-IN')}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', color: '#10b981', fontWeight: 600, marginBottom: 12 }}>
                  <span>BookGuard Zero-Oversell Protection Guarantee</span>
                  <span>₹0.00 (Free)</span>
                </div>
                <div style={{ borderTop: '1px solid rgba(255, 255, 255, 0.1)', paddingTop: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1rem' }}>Total Amount Payable</span>
                  <span style={{ color: '#38bdf8', fontWeight: 900, fontSize: '1.4rem' }}>
                    ₹{totalAmount.toLocaleString('en-IN')}
                  </span>
                </div>
                <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, color: '#CBD5E1' }}>
                  <label htmlFor="checkout-currency">Display currency</label>
                  <select id="checkout-currency" value={currency} onChange={e => setCurrency(e.target.value as typeof currency)} style={{ padding: '7px 10px', borderRadius: 8, color: '#F8FAFC', background: '#0F172A', border: '1px solid rgba(255,255,255,.18)' }}>
                    <option value="INR">INR ₹</option><option value="USD">USD $</option><option value="EUR">EUR €</option><option value="GBP">GBP £</option>
                  </select>
                </div>
                {converted && <div className="opt-meta" style={{ marginTop: 6, textAlign: 'right' }}>Estimate: {converted.symbol}{converted.convertedAmount.toLocaleString()} {currency} · fixed demo rate (not live FX)</div>}
              </div>

              {/* Action Button */}
              <button
                type="submit"
                disabled={!detailsValid}
                title={!detailsValid ? 'Fix the highlighted fields before continuing.' : undefined}
                style={{
                  padding: '14px',
                  borderRadius: 12,
                  background: !detailsValid ? '#334155' : 'linear-gradient(135deg, #0ea5e9, #2563eb)',
                  color: '#fff',
                  fontWeight: 800,
                  fontSize: '1rem',
                  border: 'none',
                  cursor: !detailsValid ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  boxShadow: !detailsValid ? 'none' : '0 4px 16px rgba(14, 165, 233, 0.35)'
                }}
              >
                <span>Proceed to Payment</span>
                <ArrowRight size={18} />
              </button>
            </form>
          ) : (
            /* STEP 2: PAYMENT GATEWAY */
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Payment Methods Tabs */}
              <div style={{ display: 'flex', gap: 8, borderBottom: '1px solid rgba(255, 255, 255, 0.08)', paddingBottom: 10 }}>
                {[
                  { id: 'wallet', label: 'Wallet', icon: <Wallet size={16} /> },
                  { id: 'upi_qr', label: 'UPI', icon: <QrCode size={16} /> },
                  { id: 'upi_id', label: 'UPI ID / VPA', icon: <Smartphone size={16} /> },
                  { id: 'card', label: 'Credit / Debit Card', icon: <CreditCard size={16} /> },
                  { id: 'netbanking', label: 'Net Banking', icon: <Building size={16} /> }
                ].map(m => (
                  <button
                    key={m.id}
                    onClick={() => setPaymentMethod(m.id as any)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '8px 14px',
                      borderRadius: 8,
                      background: paymentMethod === m.id ? 'rgba(56, 189, 248, 0.15)' : 'transparent',
                      border: paymentMethod === m.id ? '1px solid #38bdf8' : '1px solid transparent',
                      color: paymentMethod === m.id ? '#38bdf8' : '#94a3b8',
                      fontWeight: 700,
                      fontSize: '0.84rem',
                      cursor: 'pointer'
                    }}
                  >
                    {m.icon}
                    {m.label}
                  </button>
                ))}
              </div>

              <div className="opt-meta">Prototype checkout only. No real payment is processed; inventory is held by the backend until its expiry.</div>

              {paymentMethod === 'wallet' && <div className="glass-panel" style={{ padding: 18, color: '#CBD5E1' }}>Demo wallet selected. This prototype does not connect to a wallet or move money.</div>}

              {/* UPI QR Code Interface */}
              {paymentMethod === 'upi_qr' && (
                <div style={{
                  background: 'rgba(15, 23, 42, 0.8)',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  borderRadius: 16,
                  padding: 24,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-around',
                  flexWrap: 'wrap',
                  gap: 20
                }}>
                  {/* Mock QR Code Graphic */}
                  <div style={{
                    width: 170,
                    height: 170,
                    background: '#fff',
                    borderRadius: 12,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
                    position: 'relative'
                  }}>
                    <QrCode size={130} color="#000" />
                    <div style={{
                      position: 'absolute',
                      top: '50%',
                      left: '50%',
                      transform: 'translate(-50%, -50%)',
                      background: '#0ea5e9',
                      color: '#fff',
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontSize: '0.6rem',
                      fontWeight: 900
                    }}>
                      UPI
                    </div>
                  </div>

                  <div style={{ maxWidth: 300 }}>
                    <div style={{ color: '#f8fafc', fontWeight: 800, fontSize: '1.1rem', marginBottom: 6 }}>
                      Scan & Pay with Any UPI App
                    </div>
                    <div style={{ color: '#94a3b8', fontSize: '0.82rem', lineHeight: 1.5, marginBottom: 14 }}>
                      Scan using <strong>Google Pay, PhonePe, Paytm, or BHIM</strong>. Your payment is verified instantly with zero latency.
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <span style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '4px 8px', borderRadius: 4, fontSize: '0.75rem' }}>GPay</span>
                      <span style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '4px 8px', borderRadius: 4, fontSize: '0.75rem' }}>PhonePe</span>
                      <span style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '4px 8px', borderRadius: 4, fontSize: '0.75rem' }}>Paytm</span>
                    </div>
                  </div>
                </div>
              )}

              {/* UPI ID Input */}
              {paymentMethod === 'upi_id' && (
                <div style={{ padding: '16px 0' }}>
                  <label style={{ display: 'block', color: '#cbd5e1', fontSize: '0.82rem', fontWeight: 700, marginBottom: 6 }}>
                    Enter UPI ID / VPA
                  </label>
                  <input
                    type="text"
                    value={upiId}
                    onChange={(e) => setUpiId(e.target.value)}
                    placeholder="username@okhdfcbank"
                    aria-invalid={!!upiIdError}
                    style={{
                      width: '100%',
                      background: 'rgba(15, 23, 42, 0.8)',
                      border: `1px solid ${upiIdError ? '#f87171' : 'rgba(255, 255, 255, 0.15)'}`,
                      borderRadius: 10,
                      padding: '12px 14px',
                      color: '#f8fafc',
                      fontSize: '0.95rem',
                      outline: 'none'
                    }}
                  />
                  {upiIdError && <div role="alert" style={{ color: '#f87171', fontSize: '0.78rem', marginTop: 4 }}>{upiIdError}</div>}
                  <div style={{ color: '#94a3b8', fontSize: '0.75rem', marginTop: 6 }}>
                    A collect request will be sent to your UPI mobile application.
                  </div>
                </div>
              )}

              {/* Card Input */}
              {paymentMethod === 'card' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div>
                    <label style={{ display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, marginBottom: 6 }}>
                      Card Number
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={cardNumber}
                      onChange={(e) => setCardNumber(e.target.value)}
                      aria-invalid={!!cardNumberError}
                      style={{
                        width: '100%',
                        background: 'rgba(15, 23, 42, 0.8)',
                        border: `1px solid ${cardNumberError ? '#f87171' : 'rgba(255, 255, 255, 0.15)'}`,
                        borderRadius: 10,
                        padding: '10px 14px',
                        color: '#f8fafc',
                        fontSize: '0.9rem',
                        outline: 'none'
                      }}
                    />
                    {cardNumberError && <div role="alert" style={{ color: '#f87171', fontSize: '0.78rem', marginTop: 4 }}>{cardNumberError}</div>}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <div>
                      <label style={{ display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, marginBottom: 6 }}>
                        Expiry (MM/YY)
                      </label>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={cardExpiry}
                        onChange={(e) => setCardExpiry(e.target.value)}
                        aria-invalid={!!cardExpiryError}
                        style={{
                          width: '100%',
                          background: 'rgba(15, 23, 42, 0.8)',
                          border: `1px solid ${cardExpiryError ? '#f87171' : 'rgba(255, 255, 255, 0.15)'}`,
                          borderRadius: 10,
                          padding: '10px 14px',
                          color: '#f8fafc',
                          fontSize: '0.9rem',
                          outline: 'none'
                        }}
                      />
                      {cardExpiryError && <div role="alert" style={{ color: '#f87171', fontSize: '0.78rem', marginTop: 4 }}>{cardExpiryError}</div>}
                    </div>
                    <div>
                      <label style={{ display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, marginBottom: 6 }}>
                        CVV / CVC
                      </label>
                      <input
                        type="password"
                        inputMode="numeric"
                        value={cardCvv}
                        onChange={(e) => setCardCvv(e.target.value)}
                        aria-invalid={!!cardCvvError}
                        style={{
                          width: '100%',
                          background: 'rgba(15, 23, 42, 0.8)',
                          border: `1px solid ${cardCvvError ? '#f87171' : 'rgba(255, 255, 255, 0.15)'}`,
                          borderRadius: 10,
                          padding: '10px 14px',
                          color: '#f8fafc',
                          fontSize: '0.9rem',
                          outline: 'none'
                        }}
                      />
                      {cardCvvError && <div role="alert" style={{ color: '#f87171', fontSize: '0.78rem', marginTop: 4 }}>{cardCvvError}</div>}
                    </div>
                  </div>
                </div>
              )}

              {/* NetBanking */}
              {paymentMethod === 'netbanking' && (
                <div>
                  <label style={{ display: 'block', color: '#cbd5e1', fontSize: '0.8rem', fontWeight: 700, marginBottom: 6 }}>
                    Select Your Bank
                  </label>
                  <select
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    style={{
                      width: '100%',
                      background: 'rgba(15, 23, 42, 0.8)',
                      border: '1px solid rgba(255, 255, 255, 0.15)',
                      borderRadius: 10,
                      padding: '12px 14px',
                      color: '#f8fafc',
                      fontSize: '0.95rem',
                      outline: 'none'
                    }}
                  >
                    <option value="HDFC Bank">HDFC Bank</option>
                    <option value="State Bank of India">State Bank of India (SBI)</option>
                    <option value="ICICI Bank">ICICI Bank</option>
                    <option value="Axis Bank">Axis Bank</option>
                    <option value="Kotak Mahindra Bank">Kotak Mahindra Bank</option>
                  </select>
                </div>
              )}

              {/* Bottom Buttons */}
              <div style={{ display: 'flex', gap: 12, marginTop: 10 }}>
                <button
                  type="button"
                  onClick={() => setStep('details')}
                  disabled={isProcessing}
                  style={{
                    padding: '14px 20px',
                    borderRadius: 12,
                    background: 'rgba(255, 255, 255, 0.08)',
                    border: '1px solid rgba(255, 255, 255, 0.15)',
                    color: '#e2e8f0',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  Back
                </button>

                <button type="button" onClick={onPaymentFailure} disabled={isProcessing || secondsRemaining <= 0} style={{ padding: '12px 14px', borderRadius: 12, border: '1px solid rgba(248,113,113,.5)', background: 'transparent', color: '#FCA5A5', fontWeight: 700 }}>
                  Simulate payment failure
                </button>

                <button
                  type="button"
                  onClick={handleFinalPayment}
                  disabled={isProcessing || secondsRemaining <= 0 || !paymentMethodValid}
                  title={!paymentMethodValid ? 'Fix the highlighted payment details before paying.' : undefined}
                  style={{
                    flex: 1,
                    padding: '14px',
                    borderRadius: 12,
                    background: isProcessing || !paymentMethodValid ? '#334155' : 'linear-gradient(135deg, #10b981, #059669)',
                    color: '#fff',
                    fontWeight: 900,
                    fontSize: '1rem',
                    border: 'none',
                    cursor: isProcessing || !paymentMethodValid ? 'not-allowed' : 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    boxShadow: isProcessing || !paymentMethodValid ? 'none' : '0 6px 20px rgba(16, 185, 129, 0.4)'
                  }}
                >
                  <Lock size={16} />
                  {isProcessing ? 'Verifying with BookGuard Engine...' : `Pay ₹${totalAmount.toLocaleString('en-IN')} & Confirm ${quantity > 1 ? quantity + ' Tickets' : 'Ticket'}`}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
