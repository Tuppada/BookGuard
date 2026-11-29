import { randomUUID } from 'node:crypto';
import { query, withTransaction, type TransactionClient } from '../db/client.js';

export type PaymentStatus =
  | 'PENDING'
  | 'AUTHORIZED'
  | 'CAPTURED'
  | 'REFUNDED'
  | 'VOIDED'
  | 'FAILED';

export interface PaymentRecord {
  paymentId: string;
  transactionId: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  paymentMethod: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAuthorizeInput {
  transactionId: string;
  amount: number;
  currency: string;
  paymentMethod?: string;
}

export interface PaymentResult {
  ok: boolean;
  paymentId: string;
  status: PaymentStatus;
  amount?: number;
  currency?: string;
  error?: string;
}

export interface PaymentFailureConfig {
  authorize?: string | boolean;
  capture?: string | boolean;
  refund?: string | boolean;
}

interface PaymentRow {
  payment_id: string;
  transaction_id: string;
  amount: string | number;
  currency: string;
  status: PaymentStatus;
  payment_method: string;
  error_message: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function mapRow(row: PaymentRow): PaymentRecord {
  return {
    paymentId: row.payment_id,
    transactionId: row.transaction_id,
    amount: Number(row.amount),
    currency: row.currency,
    status: row.status,
    paymentMethod: row.payment_method,
    error: row.error_message ?? undefined,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

async function selectForUpdate(tx: TransactionClient, transactionId: string): Promise<PaymentRecord | undefined> {
  const res = await tx.query<PaymentRow>(
    'SELECT * FROM booking_transaction_payments WHERE transaction_id = $1 FOR UPDATE',
    [transactionId]
  );
  return res.rows[0] ? mapRow(res.rows[0]) : undefined;
}

/**
 * Deterministic durable mock payment service for BookGuard transaction lifecycle.
 * Persists payment state in PostgreSQL (`booking_transaction_payments`) with row-level
 * locking (`FOR UPDATE`) so authorize, capture, and void/refund are atomic, durable across
 * server restarts, and idempotent under concurrent calls.
 */
export class MockPaymentService {
  private failureConfig: PaymentFailureConfig = {};
  private callLog: string[] = [];

  constructor(initialFailures: PaymentFailureConfig = {}) {
    this.failureConfig = { ...initialFailures };
  }

  setFailureConfig(config: PaymentFailureConfig): void {
    this.failureConfig = { ...config };
  }

  getCalls(): string[] {
    return [...this.callLog];
  }

  clearCalls(): void {
    this.callLog = [];
  }

  async authorize(input: PaymentAuthorizeInput): Promise<PaymentResult> {
    this.callLog.push(`authorize:${input.transactionId}`);
    return withTransaction(async tx => {
      const existing = await selectForUpdate(tx, input.transactionId);
      if (existing) {
        if (existing.status === 'AUTHORIZED' || existing.status === 'CAPTURED') {
          return { ok: true, paymentId: existing.paymentId, status: existing.status, amount: existing.amount, currency: existing.currency };
        }
        if (existing.status === 'FAILED') {
          return { ok: false, paymentId: existing.paymentId, status: 'FAILED', error: existing.error };
        }
        if (existing.status === 'VOIDED' || existing.status === 'REFUNDED') {
          return { ok: false, paymentId: existing.paymentId, status: existing.status, error: 'Payment transaction is already reversed' };
        }
      }

      const now = new Date().toISOString();
      const paymentId = `pay-${randomUUID()}`;
      const paymentMethod = input.paymentMethod ?? 'card_mock';

      if (this.failureConfig.authorize) {
        const err = typeof this.failureConfig.authorize === 'string'
          ? this.failureConfig.authorize
          : 'Payment authorization declined';
        const inserted = await tx.query<PaymentRow>(
          `INSERT INTO booking_transaction_payments
           (payment_id, transaction_id, amount, currency, status, payment_method, error_message, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'FAILED',$5,$6,$7,$8)
           ON CONFLICT (transaction_id) DO NOTHING
           RETURNING *`,
          [paymentId, input.transactionId, input.amount, input.currency, paymentMethod, err, now, now]
        );
        if (inserted.rows[0]) {
          return { ok: false, paymentId, status: 'FAILED', error: err };
        }
        const concurrent = await selectForUpdate(tx, input.transactionId);
        if (concurrent) {
          return {
            ok: concurrent.status === 'AUTHORIZED' || concurrent.status === 'CAPTURED',
            paymentId: concurrent.paymentId,
            status: concurrent.status,
            amount: concurrent.amount,
            currency: concurrent.currency,
            error: concurrent.error
          };
        }
        return { ok: false, paymentId, status: 'FAILED', error: err };
      }

      const inserted = await tx.query<PaymentRow>(
        `INSERT INTO booking_transaction_payments
         (payment_id, transaction_id, amount, currency, status, payment_method, error_message, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'AUTHORIZED',$5,NULL,$6,$7)
         ON CONFLICT (transaction_id) DO NOTHING
         RETURNING *`,
        [paymentId, input.transactionId, input.amount, input.currency, paymentMethod, now, now]
      );
      if (inserted.rows[0]) {
        return { ok: true, paymentId, status: 'AUTHORIZED', amount: input.amount, currency: input.currency };
      }
      const concurrent = await selectForUpdate(tx, input.transactionId);
      if (concurrent) {
        return {
          ok: concurrent.status === 'AUTHORIZED' || concurrent.status === 'CAPTURED',
          paymentId: concurrent.paymentId,
          status: concurrent.status,
          amount: concurrent.amount,
          currency: concurrent.currency,
          error: concurrent.error
        };
      }
      return { ok: true, paymentId, status: 'AUTHORIZED', amount: input.amount, currency: input.currency };
    });
  }

  async capture(transactionId: string): Promise<PaymentResult> {
    this.callLog.push(`capture:${transactionId}`);
    return withTransaction(async tx => {
      const record = await selectForUpdate(tx, transactionId);
      if (!record) {
        return { ok: false, paymentId: '', status: 'FAILED', error: 'Payment authorization not found' };
      }
      if (record.status === 'CAPTURED') {
        return { ok: true, paymentId: record.paymentId, status: 'CAPTURED', amount: record.amount, currency: record.currency };
      }
      if (record.status !== 'AUTHORIZED') {
        return { ok: false, paymentId: record.paymentId, status: record.status, error: record.error ?? `Cannot capture payment in ${record.status} state` };
      }

      const now = new Date().toISOString();
      if (this.failureConfig.capture) {
        const err = typeof this.failureConfig.capture === 'string'
          ? this.failureConfig.capture
          : 'Payment capture failed';
        await tx.query(
          `UPDATE booking_transaction_payments
           SET status = 'FAILED', error_message = $2, updated_at = $3
           WHERE transaction_id = $1`,
          [transactionId, err, now]
        );
        return { ok: false, paymentId: record.paymentId, status: 'FAILED', error: err };
      }

      await tx.query(
        `UPDATE booking_transaction_payments
         SET status = 'CAPTURED', error_message = NULL, updated_at = $2
         WHERE transaction_id = $1`,
        [transactionId, now]
      );
      return { ok: true, paymentId: record.paymentId, status: 'CAPTURED', amount: record.amount, currency: record.currency };
    });
  }

  async refund(transactionId: string): Promise<PaymentResult> {
    this.callLog.push(`refund:${transactionId}`);
    return withTransaction(async tx => {
      const record = await selectForUpdate(tx, transactionId);
      if (!record) {
        return { ok: false, paymentId: '', status: 'FAILED', error: 'Payment record not found for refund' };
      }
      if (record.status === 'VOIDED' || record.status === 'REFUNDED') {
        return { ok: true, paymentId: record.paymentId, status: record.status, amount: record.amount, currency: record.currency };
      }
      if (record.status !== 'AUTHORIZED' && record.status !== 'CAPTURED' && record.status !== 'FAILED') {
        return { ok: false, paymentId: record.paymentId, status: record.status, error: `Cannot reverse payment in ${record.status} state` };
      }
      if (this.failureConfig.refund) {
        const err = typeof this.failureConfig.refund === 'string'
          ? this.failureConfig.refund
          : 'Payment refund failed';
        return { ok: false, paymentId: record.paymentId, status: 'FAILED', error: err };
      }

      // Only captured payments can be REFUNDED; authorized or capture-failed payments are VOIDED.
      const targetStatus: PaymentStatus = record.status === 'CAPTURED' ? 'REFUNDED' : 'VOIDED';
      const now = new Date().toISOString();
      await tx.query(
        `UPDATE booking_transaction_payments
         SET status = $2, updated_at = $3
         WHERE transaction_id = $1`,
        [transactionId, targetStatus, now]
      );
      return { ok: true, paymentId: record.paymentId, status: targetStatus, amount: record.amount, currency: record.currency };
    });
  }

  async getRecord(transactionId: string): Promise<PaymentRecord | undefined> {
    const res = await query<PaymentRow>(
      'SELECT * FROM booking_transaction_payments WHERE transaction_id = $1',
      [transactionId]
    );
    return res.rows[0] ? mapRow(res.rows[0]) : undefined;
  }
}

export const defaultPaymentService = new MockPaymentService();
