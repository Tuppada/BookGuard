/**
 * Stage 1 Regression Tests for C-2: Transaction API Authentication, Authorization,
 * Server-Controlled Identity, Secret Configuration Safety & Fault-Injection Gating.
 *
 * Tests all actual HTTP routes on /api/transactions/* and /api/auth/*.
 */
import { describe, test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { config, isFaultInjectionEnabled } from '../config.js';
import { closeDb, initDb, query } from '../db/client.js';
import { buildApp } from '../server.js';
import { assertAuthConfig, AuthConfigurationError, issueToken } from '../auth/session.js';

let app: FastifyInstance;
let prevNodeEnv: string | undefined;
let prevAuthSecret: string | undefined;
let prevFaultInjection: string | undefined;

before(async () => {
  prevNodeEnv = process.env.NODE_ENV;
  prevAuthSecret = process.env.AUTH_SECRET;
  prevFaultInjection = process.env.BOOKGUARD_ALLOW_FAULT_INJECTION;

  delete process.env.BOOKGUARD_ALLOW_FAULT_INJECTION;
  config.databaseUrl = '';
  await initDb();
  app = await buildApp();
});

beforeEach(async () => {
  await query('DELETE FROM booking_transactions');
  await query('DELETE FROM idempotency_keys');
  delete process.env.BOOKGUARD_ALLOW_FAULT_INJECTION;
});

after(async () => {
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prevNodeEnv;

  if (prevAuthSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = prevAuthSecret;

  if (prevFaultInjection === undefined) delete process.env.BOOKGUARD_ALLOW_FAULT_INJECTION;
  else process.env.BOOKGUARD_ALLOW_FAULT_INJECTION = prevFaultInjection;

  await app?.close();
  await closeDb();
});

async function registerCustomer(username: string, email: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { username, name: username, email, password: 'password123', role: 'operator' }
  });
  assert.equal(res.statusCode, 201, `Failed registering ${username}: ${res.body}`);
  const body = res.json();
  // Registration must never allow self-escalation to operator
  assert.equal(body.user.role, 'customer');
  return { token: body.token as string, user: body.user as { id: string; username: string; role: string } };
}

async function firstAvailableResources() {
  const room = (await query<{ id: string }>(`SELECT room_inventory_id AS id FROM dataset_room_inventory WHERE currency='INR' AND available_rooms >= 2 ORDER BY room_inventory_id LIMIT 1`)).rows[0].id;
  const flight = (await query<{ id: string }>(`SELECT flight_id AS id FROM dataset_flights WHERE currency='INR' AND available_seats >= 2 ORDER BY flight_id LIMIT 1`)).rows[0].id;
  const transport = (await query<{ id: string }>(`SELECT i.transport_inventory_id AS id FROM dataset_transport_inventory i JOIN dataset_vehicles v ON v.vehicle_id=i.vehicle_id WHERE v.currency='INR' AND i.available_units >= 2 ORDER BY i.transport_inventory_id LIMIT 1`)).rows[0].id;
  return { room, flight, transport };
}

describe('C-2: Transaction API Authentication & Authorization', () => {
  test('1. Anonymous requests are rejected with 401 across all /api/transactions/* endpoints', async () => {
    const endpoints: Array<{ method: 'GET' | 'POST'; url: string; payload?: unknown }> = [
      { method: 'GET', url: '/api/transactions' },
      { method: 'GET', url: '/api/transactions/demo-scenarios' },
      { method: 'GET', url: '/api/transactions/some-tx-id' },
      { method: 'GET', url: '/api/transactions/some-tx-id/resolution' },
      { method: 'POST', url: '/api/transactions', payload: { items: [] } },
      { method: 'POST', url: '/api/transactions/some-tx-id/replacement', payload: { alternativeResourceId: 'X' } },
      { method: 'POST', url: '/api/transactions/some-tx-id/cancel', payload: {} }
    ];

    for (const ep of endpoints) {
      const res = await app.inject({ method: ep.method, url: ep.url, payload: ep.payload as any });
      assert.equal(res.statusCode, 401, `Expected 401 for anonymous ${ep.method} ${ep.url}, got ${res.statusCode}`);
      assert.equal(res.json().error, 'UNAUTHENTICATED');
    }

    // Forged/invalid bearer tokens are also rejected
    const forged = await app.inject({
      method: 'GET',
      url: '/api/transactions',
      headers: { Authorization: 'Bearer invalid.forgedtoken' }
    });
    assert.equal(forged.statusCode, 401);
  });

  test('2. Authenticated customers use server-controlled identity and cannot spoof another customerId', async () => {
    const alice = await registerCustomer('alice_sec_1', 'alice_sec_1@example.com');
    const bob = await registerCustomer('bob_sec_1', 'bob_sec_1@example.com');
    const { room } = await firstAvailableResources();

    // Omitting customerId derives ownership from authenticated session
    const createOwn = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${alice.token}`,
        'Idempotency-Key': 'sec-alice-own-1'
      },
      payload: {
        items: [{ type: 'hotel', resourceId: room, quantity: 1 }]
      }
    });
    assert.equal(createOwn.statusCode, 201);
    const txId = createOwn.json().transactionId;

    const dbOwner = await query<{ customer_id: string }>('SELECT customer_id FROM booking_transactions WHERE id = $1', [txId]);
    assert.equal(dbOwner.rows[0].customer_id, alice.user.id);

    // Attempting to create a transaction specifying another customerId is rejected with 403
    const spoof = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${alice.token}`,
        'Idempotency-Key': 'sec-alice-spoof-bob'
      },
      payload: {
        customerId: bob.user.id,
        items: [{ type: 'hotel', resourceId: room, quantity: 1 }]
      }
    });
    assert.equal(spoof.statusCode, 403);
    assert.equal(spoof.json().error, 'CUSTOMER_ID_MISMATCH');
  });

  test('3. Customers can access only their own transactions and cannot access, replace, or cancel another customer transaction', async () => {
    const alice = await registerCustomer('alice_sec_2', 'alice_sec_2@example.com');
    const bob = await registerCustomer('bob_sec_2', 'bob_sec_2@example.com');
    const { room } = await firstAvailableResources();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${alice.token}`,
        'Idempotency-Key': 'sec-alice-tx-2'
      },
      payload: {
        items: [{ type: 'hotel', resourceId: room, quantity: 1 }]
      }
    });
    assert.equal(createRes.statusCode, 201);
    const aliceTxId = createRes.json().transactionId;

    // Alice can read her own transaction and resolution
    const aliceGet = await app.inject({
      method: 'GET',
      url: `/api/transactions/${aliceTxId}`,
      headers: { Authorization: `Bearer ${alice.token}` }
    });
    assert.equal(aliceGet.statusCode, 200);
    assert.equal(aliceGet.json().transactionId, aliceTxId);

    const aliceRes = await app.inject({
      method: 'GET',
      url: `/api/transactions/${aliceTxId}/resolution`,
      headers: { Authorization: `Bearer ${alice.token}` }
    });
    assert.equal(aliceRes.statusCode, 200);

    // Bob cannot view, resolve, replace, or cancel Alice's transaction
    const bobGet = await app.inject({
      method: 'GET',
      url: `/api/transactions/${aliceTxId}`,
      headers: { Authorization: `Bearer ${bob.token}` }
    });
    assert.equal(bobGet.statusCode, 403);
    assert.equal(bobGet.json().error, 'FORBIDDEN');

    const bobResolution = await app.inject({
      method: 'GET',
      url: `/api/transactions/${aliceTxId}/resolution`,
      headers: { Authorization: `Bearer ${bob.token}` }
    });
    assert.equal(bobResolution.statusCode, 403);

    const bobReplace = await app.inject({
      method: 'POST',
      url: `/api/transactions/${aliceTxId}/replacement`,
      headers: {
        Authorization: `Bearer ${bob.token}`,
        'Idempotency-Key': 'sec-bob-replace-alice'
      },
      payload: { alternativeResourceId: room }
    });
    assert.equal(bobReplace.statusCode, 403);

    const bobCancel = await app.inject({
      method: 'POST',
      url: `/api/transactions/${aliceTxId}/cancel`,
      headers: { Authorization: `Bearer ${bob.token}` },
      payload: {}
    });
    assert.equal(bobCancel.statusCode, 403);
    assert.equal(bobCancel.json().error, 'FORBIDDEN');

    // Confirm Alice's transaction is still COMPLETED and untouched
    const verifyAlice = await app.inject({
      method: 'GET',
      url: `/api/transactions/${aliceTxId}`,
      headers: { Authorization: `Bearer ${alice.token}` }
    });
    assert.equal(verifyAlice.statusCode, 200);
    assert.equal(verifyAlice.json().state, 'COMPLETED');

    // Alice CAN cancel her own transaction
    const aliceCancel = await app.inject({
      method: 'POST',
      url: `/api/transactions/${aliceTxId}/cancel`,
      headers: { Authorization: `Bearer ${alice.token}` },
      payload: {}
    });
    assert.equal(aliceCancel.statusCode, 200);
    assert.equal(aliceCancel.json().state, 'ROLLED_BACK');

    // GET /api/transactions/mine strictly scopes results to the authenticated customer
    const aliceMine = await app.inject({
      method: 'GET',
      url: '/api/transactions/mine',
      headers: { Authorization: `Bearer ${alice.token}` }
    });
    assert.equal(aliceMine.statusCode, 200);
    assert.equal(aliceMine.json().total, 1);
    assert.equal(aliceMine.json().transactions[0].transactionId, aliceTxId);

    const bobMine = await app.inject({
      method: 'GET',
      url: '/api/transactions/mine',
      headers: { Authorization: `Bearer ${bob.token}` }
    });
    assert.equal(bobMine.statusCode, 200);
    assert.equal(bobMine.json().total, 0);
    assert.deepEqual(bobMine.json().transactions, []);
  });

  test('4. Operator-only endpoints reject ordinary customer sessions and allow authenticated operators', async () => {
    const customer = await registerCustomer('cust_sec_3', 'cust_sec_3@example.com');
    const operatorToken = issueToken('ops_sec_admin', 'operator');

    for (const url of ['/api/transactions', '/api/transactions/demo-scenarios']) {
      const custRes = await app.inject({
        method: 'GET',
        url,
        headers: { Authorization: `Bearer ${customer.token}` }
      });
      assert.equal(custRes.statusCode, 403, `Customer must be rejected from ${url}`);
      assert.equal(custRes.json().error, 'OPERATOR_REQUIRED');

      const opRes = await app.inject({
        method: 'GET',
        url,
        headers: { Authorization: `Bearer ${operatorToken}` }
      });
      assert.equal(opRes.statusCode, 200, `Operator must be allowed on ${url}`);
    }
  });

  test('5. Fault-injection and override fields are rejected by default and for customers, and work only when explicitly enabled for operators in non-production', async () => {
    const customer = await registerCustomer('cust_sec_4', 'cust_sec_4@example.com');
    const operatorToken = issueToken('ops_sec_4', 'operator');
    const { room, flight } = await firstAvailableResources();

    const faultPayloads = [
      { failureSimulation: { reserve: { flight: 'injected' } } },
      { paymentFailureSimulation: { authorize: 'declined' } },
      { riskOverrides: { flight: { status: 'maintenance' } } },
      { simulateRiskError: true },
      { recoveryOverrides: { flight: { status: 'maintenance' } } },
      { simulateRecoveryError: true }
    ];

    // Disabled by default: even operator requests carrying any fault-injection field are rejected
    assert.equal(isFaultInjectionEnabled(), false);
    for (let i = 0; i < faultPayloads.length; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/transactions',
        headers: {
          Authorization: `Bearer ${operatorToken}`,
          'Idempotency-Key': `sec-disabled-fi-${i}`
        },
        payload: {
          customerId: 'CUST00001',
          items: [{ type: 'flight', resourceId: flight, quantity: 1 }],
          ...faultPayloads[i]
        }
      });
      assert.equal(res.statusCode, 403, `Expected 403 when fault injection disabled for payload #${i}`);
      assert.equal(res.json().error, 'FAULT_INJECTION_DISABLED');
    }

    // Cancel paymentFailureSimulation is also rejected when fault injection is disabled
    const cancelFi = await app.inject({
      method: 'POST',
      url: '/api/transactions/nonexistent-tx/cancel',
      headers: { Authorization: `Bearer ${operatorToken}` },
      payload: { paymentFailureSimulation: { refund: 'injected refund fail' } }
    });
    assert.equal(cancelFi.statusCode, 403);
    assert.equal(cancelFi.json().error, 'FAULT_INJECTION_DISABLED');

    // Explicitly enabled in non-production: customers are STILL rejected (OPERATOR_REQUIRED), operators succeed
    process.env.BOOKGUARD_ALLOW_FAULT_INJECTION = 'true';
    assert.equal(isFaultInjectionEnabled(), true);

    const custAttempt = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': 'sec-cust-fi-attempt'
      },
      payload: {
        items: [{ type: 'flight', resourceId: flight, quantity: 1 }],
        failureSimulation: { reserve: { flight: 'injected' } }
      }
    });
    assert.equal(custAttempt.statusCode, 403);
    assert.equal(custAttempt.json().error, 'OPERATOR_REQUIRED');

    const opAttempt = await app.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': 'sec-op-fi-allowed'
      },
      payload: {
        customerId: 'CUST00001',
        items: [
          { type: 'hotel', resourceId: room, quantity: 1 },
          { type: 'flight', resourceId: flight, quantity: 1 }
        ],
        failureSimulation: { reserve: { flight: 'authorized test failure' } }
      }
    });
    assert.equal(opAttempt.statusCode, 409);
    assert.equal(opAttempt.json().state, 'ROLLED_BACK');

    // Even if BOOKGUARD_ALLOW_FAULT_INJECTION=true, NODE_ENV=production MUST disable fault injection
    const savedNodeEnv = process.env.NODE_ENV;
    const savedSecret = process.env.AUTH_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      process.env.AUTH_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
      assert.equal(isFaultInjectionEnabled(), false);

      const prodOpToken = issueToken('ops_prod', 'operator');
      const prodAttempt = await app.inject({
        method: 'POST',
        url: '/api/transactions',
        headers: {
          Authorization: `Bearer ${prodOpToken}`,
          'Idempotency-Key': 'sec-prod-fi-blocked'
        },
        payload: {
          customerId: 'CUST00001',
          items: [{ type: 'flight', resourceId: flight, quantity: 1 }],
          failureSimulation: { reserve: { flight: 'must be blocked in prod' } }
        }
      });
      assert.equal(prodAttempt.statusCode, 403);
      assert.equal(prodAttempt.json().error, 'FAULT_INJECTION_DISABLED');
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedSecret === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = savedSecret;
    }
  });

  test('6. Missing, weak, or placeholder AUTH_SECRET fails safely in production startup', async () => {
    const savedNodeEnv = process.env.NODE_ENV;
    const savedSecret = process.env.AUTH_SECRET;
    try {
      process.env.NODE_ENV = 'production';

      // Missing secret
      delete process.env.AUTH_SECRET;
      assert.throws(() => assertAuthConfig(), AuthConfigurationError);
      await assert.rejects(() => buildApp(), AuthConfigurationError);

      // Too short (< 32 chars)
      process.env.AUTH_SECRET = 'short-secret-123';
      assert.throws(() => assertAuthConfig(), AuthConfigurationError);
      await assert.rejects(() => buildApp(), AuthConfigurationError);

      // Known insecure placeholder
      process.env.AUTH_SECRET = 'bookguard-prototype-secret-change-me';
      assert.throws(() => assertAuthConfig(), AuthConfigurationError);
      await assert.rejects(() => buildApp(), AuthConfigurationError);

      // Valid strong production secret succeeds
      process.env.AUTH_SECRET = 'prod-strong-random-key-9f8e7d6c5b4a3210fedcba9876543210';
      assert.doesNotThrow(() => assertAuthConfig());
      const prodApp = await buildApp();
      await prodApp.close();
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedSecret === undefined) delete process.env.AUTH_SECRET;
      else process.env.AUTH_SECRET = savedSecret;
    }
  });
});
