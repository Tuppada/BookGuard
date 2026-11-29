import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { closeDb, initDb, query } from '../db/client.js';
import { buildApp } from '../server.js';
import { issueToken } from '../auth/session.js';
import { hashPayload, beginTransactionIdempotency, completeTransactionIdempotency } from '../transactions/idempotency.js';
import { MockPaymentService } from '../transactions/payment.js';
import { cancelCompletedBookingTransaction } from '../transactions/saga.js';
import { generateRecoveryAdvisory, persistRecoveryAdvisory, getRecoveryAdvisoryByTransactionId } from '../ai/recoveryAdvisor.js';

let app: FastifyInstance;
let prevFaultInjection: string | undefined;

before(async () => {
  prevFaultInjection = process.env.BOOKGUARD_ALLOW_FAULT_INJECTION;
  process.env.BOOKGUARD_ALLOW_FAULT_INJECTION = 'true';
  config.databaseUrl = '';
  await initDb();
  app = await buildApp();
});

beforeEach(async () => {
  await query('DELETE FROM booking_transactions');
  await query('DELETE FROM idempotency_keys');
});

after(async () => {
  if (prevFaultInjection === undefined) delete process.env.BOOKGUARD_ALLOW_FAULT_INJECTION;
  else process.env.BOOKGUARD_ALLOW_FAULT_INJECTION = prevFaultInjection;
  await app?.close();
  await closeDb();
});

async function createTransaction(status: 'COMPLETED' | 'ROLLING_BACK' | 'ROLLED_BACK' | 'ROLLBACK_FAILED', customerId = `p1-${randomUUID()}`) {
  const id = `tx-${randomUUID()}`;
  await query(
    `INSERT INTO booking_transactions (id, customer_id, status)
     VALUES ($1,$2,$3)`,
    [id, customerId, status]
  );
  return id;
}

describe('P1 recovery, payment, and idempotency remediation', () => {
  test('canonical idempotency hashing ignores object key order', () => {
    const first = hashPayload('transaction', { items: [{ quantity: 1, type: 'hotel' }], customerId: 'C1' });
    const second = hashPayload('transaction', { customerId: 'C1', items: [{ type: 'hotel', quantity: 1 }] });
    assert.equal(first, second);
  });

  test('completed idempotency keys expire after 24 hours', async () => {
    const key = `p1-ttl-${randomUUID()}`;
    await beginTransactionIdempotency(key, { customerId: 'C1' });
    await completeTransactionIdempotency(key, 201, { transactionId: 'cached' });
    await query('UPDATE idempotency_keys SET expires_at=CURRENT_TIMESTAMP-INTERVAL \'1 second\' WHERE key=$1', [key]);

    const afterExpiry = await beginTransactionIdempotency(key, { customerId: 'C2' });
    assert.equal(afterExpiry.kind, 'new');
  });

  test('successful payment authorization and capture are durable and repeated calls do not duplicate', async () => {
    const transactionId = await createTransaction('COMPLETED');
    const payment = new MockPaymentService();

    const firstAuth = await payment.authorize({
      transactionId,
      amount: 100,
      currency: 'INR',
      paymentMethod: 'card_mock'
    });
    const replayAuth = await payment.authorize({
      transactionId,
      amount: 100,
      currency: 'INR',
      paymentMethod: 'card_mock'
    });
    assert.equal(firstAuth.ok, true);
    assert.equal(replayAuth.paymentId, firstAuth.paymentId);
    assert.equal(replayAuth.status, 'AUTHORIZED');

    const firstCapture = await payment.capture(transactionId);
    const replayCapture = await payment.capture(transactionId);
    assert.equal(firstCapture.status, 'CAPTURED');
    assert.equal(replayCapture.status, 'CAPTURED');
    assert.equal(replayCapture.paymentId, firstCapture.paymentId);

    const calls = payment.getCalls();
    assert.equal(calls.filter(c => c === `authorize:${transactionId}`).length, 2);
    assert.equal(calls.filter(c => c === `capture:${transactionId}`).length, 2);

    const durable = await query<{ status: string; payment_id: string }>(
      'SELECT status,payment_id FROM booking_transaction_payments WHERE transaction_id=$1',
      [transactionId]
    );
    assert.equal(durable.rows[0].status, 'CAPTURED');
  });

  test('capture failure never reports a successful capture as refunded', async () => {
    const transactionId = await createTransaction('ROLLING_BACK');
    const payment = new MockPaymentService({ capture: 'capture declined', refund: false });

    await payment.authorize({ transactionId, amount: 100, currency: 'INR' });
    const capture = await payment.capture(transactionId);
    assert.equal(capture.ok, false);
    assert.equal(capture.status, 'FAILED');

    const reversal = await payment.refund(transactionId);
    assert.equal(reversal.ok, true);
    assert.equal(reversal.status, 'VOIDED');
    assert.notEqual(reversal.status, 'REFUNDED');

    const durable = await payment.getRecord(transactionId);
    assert.equal(durable?.status, 'VOIDED');
  });

  test('healthy completed transactions receive no recovery advisory', async () => {
    const transactionId = await createTransaction('COMPLETED');
    assert.equal(await generateRecoveryAdvisory(transactionId), null);
  });

  test('suspended or non-idempotent providers cannot receive automatic retry', async () => {
    const suspendedId = await createTransaction('ROLLED_BACK');
    const suspendedItemId = `item-${randomUUID()}`;
    await query(
      `INSERT INTO booking_transaction_items (id,transaction_id,position,resource_type,resource_id,quantity,status,provider_name)
       VALUES ($1,$2,0,'flight',$3,1,'FAILED','Suspended Airline')`,
      [suspendedItemId, suspendedId, `flight-${randomUUID()}`]
    );
    await query(
      `INSERT INTO booking_transaction_providers (id,transaction_id,item_id,provider_name,status,operation_type,error_message)
       VALUES ($1,$2,$3,'Suspended Airline','FAILED','RESERVE','Timeout from suspended provider')`,
      [`provider-${randomUUID()}`, suspendedId, suspendedItemId]
    );

    const suspended = await generateRecoveryAdvisory(suspendedId, {
      providerOverrides: { 'Suspended Airline': { status: 'suspended', supportsRollback: true, supportsIdempotency: true } }
    });
    assert.ok(suspended);
    assert.notEqual(suspended.recommendation, 'AUTOMATIC_RETRY');

    const nonIdempotentId = await createTransaction('ROLLED_BACK');
    const nonIdempotentItemId = `item-${randomUUID()}`;
    await query(
      `INSERT INTO booking_transaction_items (id,transaction_id,position,resource_type,resource_id,quantity,status,provider_name)
       VALUES ($1,$2,0,'hotel',$3,1,'FAILED','Non Idempotent Hotel')`,
      [nonIdempotentItemId, nonIdempotentId, `hotel-${randomUUID()}`]
    );
    await query(
      `INSERT INTO booking_transaction_providers (id,transaction_id,item_id,provider_name,status,operation_type,error_message)
       VALUES ($1,$2,$3,'Non Idempotent Hotel','FAILED','RESERVE','Temporary timeout')`,
      [`provider-${randomUUID()}`, nonIdempotentId, nonIdempotentItemId]
    );

    const nonIdempotent = await generateRecoveryAdvisory(nonIdempotentId, {
      providerOverrides: { 'Non Idempotent Hotel': { status: 'active', supportsRollback: true, supportsIdempotency: false } }
    });
    assert.ok(nonIdempotent);
    assert.notEqual(nonIdempotent.recommendation, 'AUTOMATIC_RETRY');
  });

  test('recovery advisory persistence replaces the record atomically', async () => {
    const transactionId = await createTransaction('ROLLBACK_FAILED');
    const advisory = {
      recommendation: 'MANUAL_OPERATOR_REVIEW' as const,
      severity: 'HIGH' as const,
      confidence: 98,
      reasons: [{ code: 'TEST', severity: 'HIGH' as const, explanation: 'test', evidenceIds: ['test'] }],
      suggestedActions: ['Operator review'],
      affectedItems: [],
      generatedAt: new Date().toISOString()
    };

    await persistRecoveryAdvisory(transactionId, advisory);
    await persistRecoveryAdvisory(transactionId, advisory);

    const res = await query<{ n: number }>(
      'SELECT count(*)::int AS n FROM booking_transaction_recovery_advisories WHERE transaction_id=$1',
      [transactionId]
    );
    assert.equal(res.rows[0].n, 1);
    assert.deepEqual((await getRecoveryAdvisoryByTransactionId(transactionId))?.reasons, advisory.reasons);
  });

  test('HTTP capture failure voids authorization (never orphaned or misreported as REFUNDED)', async () => {
    const operatorToken = issueToken('p1-http-operator', 'operator');
    const res = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': `p1-cap-void-${randomUUID()}`
      },
      payload: {
        customerId: 'CUST00001',
        items: [{ type: 'flight', resourceId: 'FLT00001', quantity: 1 }],
        paymentFailureSimulation: { capture: 'Gateway capture declined' }
      }
    });

    assert.equal(res.statusCode, 409);
    const body = res.json();
    assert.equal(body.state, 'ROLLED_BACK');
    assert.equal(body.payment.status, 'VOIDED');

    const dbPay = await query<{ status: string }>(
      'SELECT status FROM booking_transaction_payments WHERE transaction_id = $1',
      [body.transactionId]
    );
    assert.equal(dbPay.rows[0]?.status, 'VOIDED');

    const events = await query<{ detail: any }>(
      `SELECT detail FROM booking_transaction_events WHERE transaction_id = $1 ORDER BY id ASC`,
      [body.transactionId]
    );
    const paymentEvents = events.rows.map(r => r.detail).filter(d => String(d?.event ?? '').startsWith('PAYMENT_'));
    assert.deepEqual(
      paymentEvents.map(e => [e.event, e.status ?? null]),
      [
        ['PAYMENT_AUTHORIZED', null],
        ['PAYMENT_CAPTURE_FAILED', null],
        ['PAYMENT_REFUNDED', 'VOIDED']
      ]
    );
  });

  test('completed booking cancels cleanly across simulated server restart with fresh MockPaymentService', async () => {
    const operatorToken = issueToken('p1-restart-operator', 'operator');
    const created = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': `p1-restart-${randomUUID()}`
      },
      payload: {
        customerId: 'CUST00001',
        items: [{ type: 'flight', resourceId: 'FLT00001', quantity: 1 }]
      }
    });
    assert.equal(created.statusCode, 201);
    const txId = created.json().transactionId;

    // Healthy COMPLETED transaction with CONFIRMED locks must still return null from generateRecoveryAdvisory
    assert.equal(await generateRecoveryAdvisory(txId), null);

    // Fresh MockPaymentService instance simulates process restart (empty RAM)
    const cancelled = await cancelCompletedBookingTransaction(txId, {
      paymentService: new MockPaymentService()
    });
    assert.equal(cancelled.state, 'ROLLED_BACK');
    assert.equal(cancelled.payment?.status, 'REFUNDED');

    const dbPay = await query<{ status: string }>(
      'SELECT status FROM booking_transaction_payments WHERE transaction_id = $1',
      [txId]
    );
    assert.equal(dbPay.rows[0]?.status, 'REFUNDED');
  });

  test('concurrent authorize and capture calls on MockPaymentService are atomically idempotent', async () => {
    const transactionId = await createTransaction('COMPLETED');
    const payment = new MockPaymentService();

    const auths = await Promise.all(
      Array.from({ length: 8 }, () =>
        payment.authorize({ transactionId, amount: 500, currency: 'INR', paymentMethod: 'card_mock' })
      )
    );
    assert.ok(auths.every(a => a.ok && a.status === 'AUTHORIZED'));
    assert.equal(new Set(auths.map(a => a.paymentId)).size, 1);

    const captures = await Promise.all(
      Array.from({ length: 8 }, () => payment.capture(transactionId))
    );
    assert.ok(captures.every(c => c.ok && c.status === 'CAPTURED'));
    assert.equal(new Set(captures.map(c => c.paymentId)).size, 1);
  });

  test('HTTP idempotency replays identically when JSON object keys are reordered or undefined omitted', async () => {
    const operatorToken = issueToken('p1-idem-operator', 'operator');
    const key = `p1-canon-http-${randomUUID()}`;

    const first = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Idempotency-Key': key },
      payload: {
        customerId: 'CUST00001',
        items: [{ type: 'flight', resourceId: 'FLT00001', quantity: 1 }],
        paymentMethod: 'card_mock',
        idempotencyKey: key
      }
    });
    assert.equal(first.statusCode, 201);

    const second = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Idempotency-Key': key },
      payload: {
        paymentMethod: 'card_mock',
        items: [{ quantity: 1, resourceId: 'FLT00001', type: 'flight' }],
        customerId: 'CUST00001'
      }
    });
    assert.equal(second.statusCode, 201);
    assert.equal(second.json().transactionId, first.json().transactionId);

    const countRes = await query<{ n: number }>('SELECT count(*)::int AS n FROM booking_transactions');
    assert.equal(countRes.rows[0].n, 1);
  });

  test('suspended and non-idempotent providers include explicit reason codes when blocking AUTOMATIC_RETRY', async () => {
    const txId = await createTransaction('ROLLED_BACK');
    const itemId = `item-${randomUUID()}`;
    await query(
      `INSERT INTO booking_transaction_items (id,transaction_id,position,resource_type,resource_id,quantity,status,provider_name)
       VALUES ($1,$2,0,'flight',$3,1,'FAILED','Suspended NonIdem Air')`,
      [itemId, txId, `flt-${randomUUID()}`]
    );
    await query(
      `INSERT INTO booking_transaction_providers (id,transaction_id,item_id,provider_name,status,operation_type,error_message)
       VALUES ($1,$2,$3,'Suspended NonIdem Air','FAILED','RESERVE','ETIMEDOUT gateway timeout')`,
      [`prov-${randomUUID()}`, txId, itemId]
    );

    const advisory = await generateRecoveryAdvisory(txId, {
      providerOverrides: {
        'Suspended NonIdem Air': { status: 'suspended', supportsRollback: true, supportsIdempotency: false }
      }
    });
    assert.ok(advisory);
    assert.equal(advisory.recommendation, 'MANUAL_OPERATOR_REVIEW');
    assert.equal(advisory.severity, 'HIGH');
    assert.ok(advisory.reasons.some(r => r.code === 'PROVIDER_INACTIVE'));
    assert.ok(advisory.reasons.some(r => r.code === 'UNSUPPORTED_IDEMPOTENCY'));
  });
});
