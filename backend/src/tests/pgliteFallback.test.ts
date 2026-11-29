/**
 * Stage 1 Regression Tests for C-1: PGlite Fallback Initialization & /api/health Readiness.
 *
 * Exercises real zero-configuration embedded PGlite startup (no manual CREATE TABLE dataset_*),
 * real HTTP routes (/api/health, /api/transactions/demo-scenarios, POST/GET /api/transactions),
 * degraded readiness when required tables or CSV initialization fail, and PostgreSQL fallback safety.
 */
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { closeDb, getDatasetBootstrapState, initDb, isEnginePGlite, query } from '../db/client.js';
import { ALL_REQUIRED_DATASET_TABLES } from '../db/pgliteDatasets.js';
import { buildApp } from '../server.js';
import { issueToken } from '../auth/session.js';

let activeApp: FastifyInstance | null = null;

async function resetAppAndDb() {
  if (activeApp) {
    await activeApp.close();
    activeApp = null;
  }
  await closeDb();
}

after(async () => {
  await resetAppAndDb();
});

describe('C-1: PGlite Zero-Configuration Fallback & Readiness', () => {
  test('1. Fresh zero-config PGlite startup initializes all required dataset_* tables and reports READY', async () => {
    await resetAppAndDb();
    config.databaseUrl = '';
    await initDb();

    assert.equal(isEnginePGlite(), true);
    assert.deepEqual(getDatasetBootstrapState(), { pending: false, error: null });

    // Verify all 10 required dataset_* tables exist and are populated from checked-in CSVs
    for (const table of ALL_REQUIRED_DATASET_TABLES) {
      const countRes = await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      assert.ok(countRes.rows[0].n > 0, `Expected ${table} to be seeded from CSVs`);
    }

    activeApp = await buildApp();
    const healthRes = await activeApp.inject({ method: 'GET', url: '/api/health' });
    assert.equal(healthRes.statusCode, 200);
    const body = healthRes.json();
    assert.equal(body.status, 'healthy');
    assert.deepEqual(body.checks, {
      database: 'CONNECTED',
      transactionEngine: 'READY',
      riskEngine: 'READY',
      recoveryEngine: 'READY'
    });
  });

  test('2. Demo-scenarios endpoint and transaction creation succeed out-of-the-box in PGlite mode', async () => {
    assert.ok(activeApp, 'Expected app initialized from test 1');
    const operatorToken = issueToken('pglite-smoke-operator', 'operator');

    const catalogRes = await activeApp.inject({
      method: 'GET',
      url: '/api/transactions/demo-scenarios',
      headers: { Authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(catalogRes.statusCode, 200);
    const catalog = catalogRes.json();
    assert.equal(catalog.success, true);
    assert.equal(catalog.scenarios.length, 4);

    const baselineScenario = catalog.scenarios.find((s: any) => s.id === 'SUCCESSFUL_BOOKING');
    assert.ok(baselineScenario, 'SUCCESSFUL_BOOKING scenario must be present');

    // Submit the baseline scenario without enabling fault injection (normal booking path)
    const txRes = await activeApp.inject({
      method: 'POST',
      url: '/api/transactions',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        'Idempotency-Key': 'pglite-zero-config-tx-1'
      },
      payload: baselineScenario.request
    });
    assert.equal(txRes.statusCode, 201);
    const txBody = txRes.json();
    assert.equal(txBody.success, true);
    assert.equal(txBody.state, 'COMPLETED');
    assert.equal(txBody.items.length, 3);
    assert.ok(txBody.riskAssessment, 'Risk assessment should evaluate against seeded dataset_providers');

    const detailRes = await activeApp.inject({
      method: 'GET',
      url: `/api/transactions/${txBody.transactionId}`,
      headers: { Authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(detailRes.statusCode, 200);
    const details = detailRes.json();
    assert.equal(details.state, 'COMPLETED');
    assert.equal(details.locks.length, 3);
    assert.ok(details.locks.every((l: any) => l.status === 'CONFIRMED'));
  });

  test('3. Missing required dataset table causes /api/health to report degraded / UNAVAILABLE instead of false READY', async () => {
    assert.ok(activeApp, 'Expected app initialized from test 1');

    // Drop dataset_providers first: transactionEngine stays READY, risk/recovery become UNAVAILABLE
    await query('DROP TABLE dataset_event_logs');
    await query('DROP TABLE dataset_providers');

    const partialRes = await activeApp.inject({ method: 'GET', url: '/api/health' });
    assert.equal(partialRes.statusCode, 200);
    const partialBody = partialRes.json();
    assert.equal(partialBody.status, 'degraded');
    assert.equal(partialBody.checks.database, 'CONNECTED');
    assert.equal(partialBody.checks.transactionEngine, 'READY');
    assert.equal(partialBody.checks.riskEngine, 'UNAVAILABLE');
    assert.equal(partialBody.checks.recoveryEngine, 'UNAVAILABLE');

    // Drop dataset_customers: transactionEngine must now report UNAVAILABLE
    await query('DROP TABLE dataset_customers');

    const brokenRes = await activeApp.inject({ method: 'GET', url: '/api/health' });
    assert.equal(brokenRes.statusCode, 200);
    const brokenBody = brokenRes.json();
    assert.equal(brokenBody.status, 'degraded');
    assert.equal(brokenBody.checks.database, 'CONNECTED');
    assert.equal(brokenBody.checks.transactionEngine, 'UNAVAILABLE');
    assert.equal(brokenBody.checks.riskEngine, 'UNAVAILABLE');
    assert.equal(brokenBody.checks.recoveryEngine, 'UNAVAILABLE');
  });

  test('4. Failed PGlite dataset initialization fails safely and never reports false READY', async () => {
    await resetAppAndDb();
    config.databaseUrl = '';
    const invalidDir = path.resolve(process.cwd(), 'does-not-exist-dataset-dir');

    // Default behavior: throws instead of silently fabricating data
    await assert.rejects(
      () => initDb({ datasetDir: invalidDir }),
      /Dataset directory does not exist/
    );
    await closeDb();

    // Degraded boot inspection: /api/health reports degraded & UNAVAILABLE
    await initDb({ datasetDir: invalidDir, allowDegradedDatasetBootstrap: true });
    assert.ok(getDatasetBootstrapState().error, 'Bootstrap error must be recorded');

    activeApp = await buildApp();
    const healthRes = await activeApp.inject({ method: 'GET', url: '/api/health' });
    assert.equal(healthRes.statusCode, 200);
    const body = healthRes.json();
    assert.equal(body.status, 'degraded');
    assert.equal(body.checks.database, 'CONNECTED');
    assert.equal(body.checks.transactionEngine, 'UNAVAILABLE');
    assert.equal(body.checks.riskEngine, 'UNAVAILABLE');
    assert.equal(body.checks.recoveryEngine, 'UNAVAILABLE');
  });

  test('5. Unreachable native PostgreSQL URL falls back cleanly to ready PGlite without breaking initialization', async () => {
    await resetAppAndDb();
    // Local unused port: verifies native Postgres connect path still falls back cleanly without leaking pool.
    config.databaseUrl = 'postgresql://postgres:postgres@127.0.0.1:5439/bookguard';
    try {
      await initDb();
      assert.equal(isEnginePGlite(), true);
      activeApp = await buildApp();
      const healthRes = await activeApp.inject({ method: 'GET', url: '/api/health' });
      assert.equal(healthRes.statusCode, 200);
      assert.equal(healthRes.json().status, 'healthy');
    } finally {
      config.databaseUrl = '';
    }
  });

  test('6. Reinitializing PGlite repairs previously missing or partial dataset tables', async () => {
    await resetAppAndDb();
    config.databaseUrl = '';
    await initDb();

    await query('DROP TABLE dataset_event_logs');
    await query('DROP TABLE dataset_providers');

    await initDb();

    for (const table of ALL_REQUIRED_DATASET_TABLES) {
      const countRes = await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      assert.ok(countRes.rows[0].n > 0, `Expected ${table} to be repaired and seeded`);
    }

    activeApp = await buildApp();
    const healthRes = await activeApp.inject({ method: 'GET', url: '/api/health' });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.json().status, 'healthy');
  });
});
