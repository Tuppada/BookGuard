import Fastify from 'fastify';
import cors from '@fastify/cors';
import { config } from './config.js';
import { getDatasetBootstrapState, initDb, query } from './db/client.js';
import {
  TELEMETRY_DATASET_TABLES,
  TRANSACTION_CORE_TABLES,
  TRANSACTION_DATASET_TABLES
} from './db/pgliteDatasets.js';
import { initRedis } from './redis/client.js';
import { startHoldSweeper } from './redis/holdManager.js';
import inventoryRoutes from './routes/inventory.js';
import bookingRoutes from './routes/bookings.js';
import reconciliationRoutes from './routes/reconciliation.js';
import compensationRoutes from './routes/compensation.js';
import demoRoutes from './routes/demo.js';
import sseRoutes from './routes/sse.js';
import pluginSdkRoutes from './routes/pluginSdk.js';
import preparedBookingRoutes from './routes/preparedBookings.js';
import chatRoutes from './routes/chat.js';
import referenceDataRoutes from './routes/referenceData.js';
import currencyRoutes from './routes/currency.js';
import datasetRoutes from './routes/datasets.js';
import transactionRoutes from './routes/transactions.js';
import translateRoutes from './routes/translate.js';
import authRoutes, { ensureDevOperatorAccount } from './routes/auth.js';
import { assertAuthConfig, bearerFrom, runWithSession, verifySessionToken } from './auth/session.js';
import { stopHoldSweeper } from './redis/holdManager.js';
import { closeRedis } from './redis/client.js';
import trapPackRoutes from './routes/trapPack.js';

export async function buildApp() {
  // Validate authentication configuration before accepting any requests (fails safely in production).
  assertAuthConfig();

  const fastify = Fastify({
    logger: {
      level: config.nodeEnv === 'production' ? 'info' : 'warn'
    }
  });

  // Enable CORS
  await fastify.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true
  });

  // Identify the logged-in user and role (if any) for the whole request async chain.
  fastify.addHook('onRequest', (req, _reply, done) => {
    runWithSession(verifySessionToken(bearerFrom(req.headers.authorization)), done);
  });

  // Health check
  // Read-only probes: database reachability plus presence of all required transaction, dataset, risk, and recovery tables.
  fastify.get('/api/health', async () => {
    let checks: Record<'database' | 'transactionEngine' | 'riskEngine' | 'recoveryEngine', 'CONNECTED' | 'READY' | 'UNAVAILABLE'>;
    try {
      const bootstrap = getDatasetBootstrapState();
      const requiredTables = [
        ...TRANSACTION_CORE_TABLES,
        ...TRANSACTION_DATASET_TABLES,
        ...TELEMETRY_DATASET_TABLES,
        'booking_transaction_risk_assessments',
        'booking_transaction_recovery_advisories'
      ];
      const probe = await query<{ table_name: string; reg: string | null }>(
        `SELECT t AS table_name, to_regclass('public.' || t)::text AS reg
         FROM unnest($1::text[]) AS t`,
        [requiredTables]
      );
      const present = new Set(probe.rows.filter(r => r.reg !== null).map(r => r.table_name));
      const allPresent = (names: readonly string[]) => names.every(n => present.has(n));

      const coreTablesOk = allPresent(TRANSACTION_CORE_TABLES);
      const datasetTablesOk = allPresent(TRANSACTION_DATASET_TABLES);
      const telemetryTablesOk = allPresent(TELEMETRY_DATASET_TABLES);

      let hasCustomerSeed = false;
      if (datasetTablesOk) {
        const custCheck = await query<{ ok: number }>('SELECT 1 AS ok FROM dataset_customers LIMIT 1');
        hasCustomerSeed = custCheck.rowCount > 0;
      }

      const bootstrapOk = !bootstrap.pending && bootstrap.error === null;
      const txReady = bootstrapOk && coreTablesOk && datasetTablesOk && hasCustomerSeed;
      const riskReady = txReady && present.has('booking_transaction_risk_assessments') && telemetryTablesOk;
      const recoveryReady = txReady && present.has('booking_transaction_recovery_advisories') && telemetryTablesOk;

      checks = {
        database: 'CONNECTED',
        transactionEngine: txReady ? 'READY' : 'UNAVAILABLE',
        riskEngine: riskReady ? 'READY' : 'UNAVAILABLE',
        recoveryEngine: recoveryReady ? 'READY' : 'UNAVAILABLE'
      };
    } catch {
      checks = { database: 'UNAVAILABLE', transactionEngine: 'UNAVAILABLE', riskEngine: 'UNAVAILABLE', recoveryEngine: 'UNAVAILABLE' };
    }
    const healthy = Object.values(checks).every(v => v !== 'UNAVAILABLE');
    return { status: healthy ? 'healthy' : 'degraded', timestamp: new Date().toISOString(), checks };
  });

  // Register feature routes
  await fastify.register(inventoryRoutes);
  await fastify.register(bookingRoutes);
  await fastify.register(reconciliationRoutes);
  await fastify.register(compensationRoutes);
  await fastify.register(demoRoutes);
  await fastify.register(sseRoutes);
  await fastify.register(pluginSdkRoutes);
  await fastify.register(preparedBookingRoutes);
  await fastify.register(chatRoutes);
  await fastify.register(referenceDataRoutes);
  await fastify.register(currencyRoutes);
  await fastify.register(datasetRoutes);
  await fastify.register(transactionRoutes);
  await fastify.register(translateRoutes);
  await fastify.register(authRoutes);
  await fastify.register(trapPackRoutes);

  fastify.addHook('onClose', async () => {
    stopHoldSweeper();
    await closeRedis();
  });

  return fastify;
}

export async function startServer() {
  try {
    console.log('--- Starting BookGuard Backend Engine ---');
    assertAuthConfig();
    await initDb();
    await ensureDevOperatorAccount();
    await initRedis();
    startHoldSweeper();

    const app = await buildApp();
    const address = await app.listen({ port: config.port, host: '0.0.0.0' });
    console.log(`[Server] BookGuard API listening on ${address}`);
    return app;
  } catch (err) {
    console.error('[Server] Fatal bootstrap error:', err);
    process.exit(1);
  }
}

// Auto start if executed directly
if (process.argv[1]?.endsWith('server.ts') || process.argv[1]?.endsWith('server.js')) {
  startServer();
}
