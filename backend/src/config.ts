import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || '',
  redisUrl: process.env.REDIS_URL || '',
  mockProviderUrl: process.env.MOCK_PROVIDER_URL || 'http://localhost:3002',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  defaultHoldTtlSeconds: parseInt(process.env.DEFAULT_HOLD_TTL_SECONDS || '600', 10), // 10 minutes
  demoHoldTtlSeconds: parseInt(process.env.DEMO_HOLD_TTL_SECONDS || '60', 10), // short prototype payment window
  // SerpApi (Google Flights / Hotels live search). Empty key = local inventory only.
  // Never call SerpApi from the automated tests (node's test runner sets NODE_TEST_CONTEXT): keeps them deterministic and free.
  serpApiKey: process.env.NODE_TEST_CONTEXT ? '' : process.env.SERPAPI_KEY || '',
  serpSimulatedStock: parseInt(process.env.SERPAPI_SIMULATED_STOCK || '10', 10),
  // Checkout hold shared by manual search booking and the AI planner: 1 minute to pay, then seats return to stock.
  checkoutHoldTtlSeconds: parseInt(process.env.CHECKOUT_HOLD_TTL_SECONDS || '60', 10),
  dbSchemaPath: path.resolve(__dirname, '../../../db/schema.sql'),
  dbSeedPath: path.resolve(__dirname, '../../../db/seed.sql')
};

/**
 * Fault-injection and telemetry override fields in /api/transactions/* are disabled by default
 * and can never be enabled in production. Only explicit non-production configuration
 * (BOOKGUARD_ALLOW_FAULT_INJECTION=true with NODE_ENV !== 'production') authorizes them.
 */
export function isFaultInjectionEnabled(): boolean {
  if ((process.env.NODE_ENV || config.nodeEnv) === 'production') {
    return false;
  }
  return process.env.BOOKGUARD_ALLOW_FAULT_INJECTION === 'true';
}
