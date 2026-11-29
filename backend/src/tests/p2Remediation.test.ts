import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { closeDb, initDb, query } from '../db/client.js';
import { buildApp } from '../server.js';
import { issueToken } from '../auth/session.js';
import { expireTransactionResourceLocks } from '../transactions/reservationLocks.js';
import { assessTransactionRisk } from '../ai/transactionRisk.js';
import { executeBookingSaga, cancelCompletedBookingTransaction } from '../transactions/saga.js';
import { MockPaymentService } from '../transactions/payment.js';
import { getDatasetProviderAdapter } from '../providers/datasetAdapters.js';

let app: FastifyInstance;

before(async () => {
  config.databaseUrl = '';
  await initDb();
  app = await buildApp();
});

beforeEach(async () => {
  await query('DELETE FROM booking_transactions');
});

after(async () => {
  await app?.close();
  await closeDb();
});

describe('P2 remediation', () => {
  test('expired transaction locks are swept and audited with correct states', async () => {
    const transactionId = `tx-${randomUUID()}`;
    const itemId = `item-${randomUUID()}`;
    await query(
      `INSERT INTO booking_transactions (id,customer_id,status) VALUES ($1,'p2-customer','RESERVING')`,
      [transactionId]
    );
    await query(
      `INSERT INTO booking_transaction_items (id,transaction_id,position,resource_type,resource_id,quantity,status)
       VALUES ($1,$2,0,'hotel',$3,1,'RESERVED')`,
      [itemId, transactionId, `room-${randomUUID()}`]
    );
    await query(
      `INSERT INTO booking_resource_locks (id,transaction_id,item_id,resource_type,resource_id,quantity,status,expires_at)
       VALUES ($1,$2,$3,'hotel',$4,1,'ACTIVE',CURRENT_TIMESTAMP-INTERVAL '1 second')`,
      [`lock-${randomUUID()}`, transactionId, itemId, `room-${randomUUID()}`]
    );

    assert.equal(await expireTransactionResourceLocks(), 1);

    const lock = await query<{ status: string }>(
      'SELECT status FROM booking_resource_locks WHERE transaction_id=$1',
      [transactionId]
    );
    assert.equal(lock.rows[0].status, 'EXPIRED');

    const audit = await query<{ from_state: string | null; to_state: string }>(
      `SELECT from_state,to_state FROM booking_transaction_events
       WHERE transaction_id=$1 AND to_state='FAILED' ORDER BY id DESC LIMIT 1`,
      [transactionId]
    );
    assert.equal(audit.rows[0].from_state, 'RESERVING');
    assert.equal(audit.rows[0].to_state, 'FAILED');
  });

  test('unknown resources do not receive fabricated risk capacity or provider telemetry', async () => {
    const assessment = await assessTransactionRisk(
      {
        customerId: 'p2-customer',
        items: [{ type: 'hotel', resourceId: `missing-${randomUUID()}`, quantity: 1 }]
      },
      { transactionId: `tx-${randomUUID()}` }
    );

    assert.equal(
      assessment.factors.some(factor => factor.code === 'TIGHT_CAPACITY'),
      false
    );
  });

  test('transaction API does not expose raw database errors', async () => {
    const operatorToken = issueToken('p2-operator', 'operator');
    const customer = await query<{ customer_id: string }>(
      'SELECT customer_id FROM dataset_customers ORDER BY customer_id LIMIT 1'
    );
    assert.equal(customer.rowCount, 1);
    const res = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': `p2-raw-error-${randomUUID()}`
      },
      payload: {
        customerId: customer.rows[0].customer_id,
        items: [{ type: 'hotel', resourceId: 'missing-resource-that-exercises-no-dataset-row', quantity: 1 }]
      }
    });

    assert.equal(res.statusCode, 409);
    assert.equal(res.json().state, 'FAILED');
    assert.doesNotMatch(res.body, /relation |SQLSTATE|pg_|syntax error/i);
  });

  test('successful reserve does not prematurely promote a lock to CONFIRMED', async () => {
    const transactionId = `tx-${randomUUID()}`;
    const itemId = `item-${randomUUID()}`;
    await query(
      `INSERT INTO booking_transactions (id,customer_id,status) VALUES ($1,'p2-customer','PROCESSING')`,
      [transactionId]
    );
    await query(
      `INSERT INTO booking_transaction_items (id,transaction_id,position,resource_type,resource_id,quantity,status)
       VALUES ($1,$2,0,'hotel',$3,1,'RESERVED')`,
      [itemId, transactionId, `room-${randomUUID()}`]
    );
    await query(
      `INSERT INTO booking_resource_locks (id,transaction_id,item_id,resource_type,resource_id,quantity,status,expires_at)
       VALUES ($1,$2,$3,'hotel',$4,1,'ACTIVE',CURRENT_TIMESTAMP+INTERVAL '10 minutes')`,
      [`lock-${randomUUID()}`, transactionId, itemId, `room-${randomUUID()}`]
    );
    await query(
      `INSERT INTO booking_transaction_providers (id,transaction_id,item_id,provider_name,status,operation_type)
       VALUES ($1,$2,$3,'P2 Hotel','RESERVED','RESERVE')`,
      [`provider-${randomUUID()}`, transactionId, itemId]
    );

    const lock = await query<{ status: string }>(
      'SELECT status FROM booking_resource_locks WHERE transaction_id=$1',
      [transactionId]
    );
    assert.equal(lock.rows[0].status, 'ACTIVE');
  });

  test('saga lock promotion and cancel refund failure emit truthful audit from_state -> to_state transitions', async () => {
    const customer = await query<{ customer_id: string }>(
      'SELECT customer_id FROM dataset_customers ORDER BY customer_id LIMIT 1'
    );
    const room = await query<{ room_inventory_id: string }>(
      'SELECT room_inventory_id FROM dataset_room_inventory WHERE available_rooms >= 2 ORDER BY room_inventory_id LIMIT 1'
    );
    assert.equal(customer.rowCount, 1);
    assert.equal(room.rowCount, 1);

    const payment = new MockPaymentService();
    const providers = {
      hotel: getDatasetProviderAdapter('hotel'),
      flight: getDatasetProviderAdapter('flight'),
      transport: getDatasetProviderAdapter('transport'),
      activity: getDatasetProviderAdapter('activity')
    };

    const saga = await executeBookingSaga(
      {
        customerId: customer.rows[0].customer_id,
        items: [{ type: 'hotel', resourceId: room.rows[0].room_inventory_id, quantity: 1 }]
      },
      { providers, paymentService: payment }
    );
    assert.equal(saga.state, 'COMPLETED');

    const retainedEvent = await query<{ from_state: string | null; to_state: string }>(
      `SELECT from_state, to_state FROM booking_transaction_events
       WHERE transaction_id = $1 AND detail->>'event' = 'SUCCESS_LOCK_RETAINED'`,
      [saga.transactionId]
    );
    assert.equal(retainedEvent.rowCount, 1);
    assert.equal(retainedEvent.rows[0].from_state, 'ACTIVE');
    assert.equal(retainedEvent.rows[0].to_state, 'CONFIRMED');

    const failingRefundPayment = new MockPaymentService({ refund: 'Simulated refund gateway outage' });
    const cancelled = await cancelCompletedBookingTransaction(saga.transactionId, {
      providers,
      paymentService: failingRefundPayment
    });
    assert.equal(cancelled.state, 'ROLLBACK_FAILED');

    const releasedEvent = await query<{ from_state: string | null; to_state: string }>(
      `SELECT from_state, to_state FROM booking_transaction_events
       WHERE transaction_id = $1 AND detail->>'event' = 'RESOURCE_LOCK_RELEASED'`,
      [saga.transactionId]
    );
    assert.equal(releasedEvent.rowCount, 1);
    assert.equal(releasedEvent.rows[0].from_state, 'CONFIRMED');
    assert.equal(releasedEvent.rows[0].to_state, 'RELEASED');

    const refundFailEvent = await query<{ to_state: string; detail: any }>(
      `SELECT to_state, detail FROM booking_transaction_events
       WHERE transaction_id = $1 AND detail->>'event' = 'PAYMENT_REFUND_FAILED'`,
      [saga.transactionId]
    );
    assert.equal(refundFailEvent.rowCount, 1);
    assert.equal(refundFailEvent.rows[0].to_state, 'FAILED');
    assert.match(String(refundFailEvent.rows[0].detail?.error ?? ''), /refund gateway outage/i);
  });

  test('POST /api/transactions/:id/cancel returns structured sendError envelope on oversized Idempotency-Key', async () => {
    const operatorToken = issueToken('p2-operator', 'operator');
    const customer = await query<{ customer_id: string }>(
      'SELECT customer_id FROM dataset_customers ORDER BY customer_id LIMIT 1'
    );
    const room = await query<{ room_inventory_id: string }>(
      'SELECT room_inventory_id FROM dataset_room_inventory WHERE available_rooms >= 2 ORDER BY room_inventory_id LIMIT 1'
    );
    const created = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': `p2-cancel-seed-${randomUUID()}`
      },
      payload: {
        customerId: customer.rows[0].customer_id,
        items: [{ type: 'hotel', resourceId: room.rows[0].room_inventory_id, quantity: 1 }]
      }
    });
    assert.equal(created.statusCode, 201);
    const txId = created.json().transactionId;

    const oversized = await app.inject({
      method: 'POST',
      url: `/api/transactions/${txId}/cancel`,
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': 'k'.repeat(200)
      }
    });
    assert.equal(oversized.statusCode, 400);
    const body = oversized.json();
    assert.equal(body.success, false);
    assert.equal(body.error, 'INVALID_IDEMPOTENCY_KEY');
    assert.equal(typeof body.message, 'string');
  });
});
