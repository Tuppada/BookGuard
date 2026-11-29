import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { withTransaction, type TransactionClient } from './client.js';

/** Core transaction-engine tables created by BOOKING_ENGINE_MIGRATION. */
export const TRANSACTION_CORE_TABLES = [
  'booking_transactions',
  'booking_transaction_items',
  'booking_resource_locks',
  'booking_transaction_providers',
  'booking_transaction_events',
  'idempotency_keys'
] as const;

/** Catalog/customer dataset tables required by transaction, lock, demo-scenario, and resolution routes. */
export const TRANSACTION_DATASET_TABLES = [
  'dataset_customers',
  'dataset_flights',
  'dataset_hotels',
  'dataset_room_inventory',
  'dataset_vehicles',
  'dataset_transport_inventory',
  'dataset_activities',
  'dataset_activity_inventory'
] as const;

/** Dataset telemetry tables required by risk assessment and recovery advisor services. */
export const TELEMETRY_DATASET_TABLES = [
  'dataset_providers',
  'dataset_event_logs'
] as const;

export const ALL_REQUIRED_DATASET_TABLES = [
  ...TRANSACTION_DATASET_TABLES,
  ...TELEMETRY_DATASET_TABLES
] as const;

/**
 * DDL for the 10 dataset_* tables required by the transaction, risk, recovery,
 * demo-scenario, and customer-resolution engines. Matches the authoritative Prisma
 * migration (20260924000000_dataset_layer/migration.sql).
 */
const PGLITE_DATASET_DDL = `
CREATE TABLE IF NOT EXISTS dataset_customers (
  customer_id VARCHAR(32) PRIMARY KEY,
  customer_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  phone VARCHAR(32),
  preferred_currency VARCHAR(8) NOT NULL,
  account_status VARCHAR(24) NOT NULL,
  total_bookings INTEGER NOT NULL,
  successful_bookings INTEGER NOT NULL,
  cancelled_bookings INTEGER NOT NULL,
  created_at DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_providers (
  provider_id VARCHAR(32) PRIMARY KEY,
  provider_name VARCHAR(255) NOT NULL,
  provider_type VARCHAR(32) NOT NULL,
  api_endpoint TEXT,
  response_time_ms INTEGER NOT NULL,
  reliability_score DECIMAL(4,3) NOT NULL,
  supports_rollback BOOLEAN NOT NULL,
  supports_idempotency BOOLEAN NOT NULL,
  status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_flights (
  flight_id VARCHAR(32) PRIMARY KEY,
  airline VARCHAR(128) NOT NULL,
  flight_number VARCHAR(32) NOT NULL,
  origin_airport VARCHAR(8) NOT NULL,
  origin_city VARCHAR(128) NOT NULL,
  destination_airport VARCHAR(8) NOT NULL,
  destination_city VARCHAR(128) NOT NULL,
  departure_date DATE NOT NULL,
  departure_time VARCHAR(8) NOT NULL,
  arrival_time VARCHAR(8) NOT NULL,
  available_seats INTEGER NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  currency VARCHAR(8) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_hotels (
  hotel_id VARCHAR(32) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  city VARCHAR(128) NOT NULL,
  location TEXT NOT NULL,
  rating DECIMAL(3,1) NOT NULL,
  reviews INTEGER NOT NULL,
  price_per_night DECIMAL(12,2) NOT NULL,
  currency VARCHAR(8) NOT NULL,
  hotel_type VARCHAR(64) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_vehicles (
  vehicle_id VARCHAR(32) PRIMARY KEY,
  provider VARCHAR(128) NOT NULL,
  vehicle_type VARCHAR(64) NOT NULL,
  city VARCHAR(128) NOT NULL,
  state VARCHAR(128) NOT NULL,
  pickup_location TEXT NOT NULL,
  drop_location TEXT NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  currency VARCHAR(8) NOT NULL,
  capacity INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_activities (
  activity_id VARCHAR(32) PRIMARY KEY,
  provider VARCHAR(128) NOT NULL,
  activity_name VARCHAR(255) NOT NULL,
  city VARCHAR(128) NOT NULL,
  date DATE NOT NULL,
  start_time VARCHAR(8) NOT NULL,
  duration_hours DECIMAL(5,2) NOT NULL,
  capacity INTEGER NOT NULL,
  price_per_person DECIMAL(12,2) NOT NULL,
  currency VARCHAR(8) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_room_inventory (
  room_inventory_id VARCHAR(32) PRIMARY KEY,
  hotel_id VARCHAR(32) NOT NULL REFERENCES dataset_hotels(hotel_id),
  room_type VARCHAR(128) NOT NULL,
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  total_rooms INTEGER NOT NULL,
  available_rooms INTEGER NOT NULL,
  price_per_night DECIMAL(12,2) NOT NULL,
  currency VARCHAR(8) NOT NULL,
  status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_activity_inventory (
  activity_inventory_id VARCHAR(32) PRIMARY KEY,
  activity_id VARCHAR(32) NOT NULL REFERENCES dataset_activities(activity_id),
  date DATE NOT NULL,
  start_time VARCHAR(8) NOT NULL,
  total_capacity INTEGER NOT NULL,
  booked_slots INTEGER NOT NULL,
  available_slots INTEGER NOT NULL,
  price_per_person DECIMAL(12,2) NOT NULL,
  status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_transport_inventory (
  transport_inventory_id VARCHAR(32) PRIMARY KEY,
  vehicle_id VARCHAR(32) NOT NULL REFERENCES dataset_vehicles(vehicle_id),
  date DATE NOT NULL,
  time_slot VARCHAR(32) NOT NULL,
  total_capacity INTEGER NOT NULL,
  booked_units INTEGER NOT NULL,
  available_units INTEGER NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  status VARCHAR(24) NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_event_logs (
  event_id VARCHAR(32) PRIMARY KEY,
  transaction_id VARCHAR(32) NOT NULL,
  booking_id VARCHAR(32) NOT NULL,
  provider_id VARCHAR(32) NOT NULL REFERENCES dataset_providers(provider_id),
  event_type VARCHAR(64) NOT NULL,
  resource_type VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL,
  message TEXT NOT NULL,
  timestamp TIMESTAMP(3) NOT NULL
);

CREATE INDEX IF NOT EXISTS dataset_event_logs_provider_id_idx ON dataset_event_logs (provider_id);
CREATE INDEX IF NOT EXISTS dataset_providers_type_status_idx ON dataset_providers (provider_type, status);
`;

const REQUIRED_CSV_FILES = [
  'bookguard_customers.csv',
  'bookguard_providers.csv',
  'bookguard_flights.csv',
  'bookguard_hotels(1).csv',
  'bookguard_transport(1).csv',
  'bookguard_activities.csv',
  'bookguard_room_inventory.csv',
  'bookguard_activity_inventory.csv',
  'bookguard_transport_inventory.csv',
  'bookguard_event_logs.csv'
] as const;

type CsvRow = Record<string, string>;

function locateDatasetDir(overrideDir?: string): string {
  if (overrideDir) {
    const resolved = path.resolve(overrideDir);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Dataset directory does not exist: ${resolved}`);
    }
    return resolved;
  }
  const candidates = [
    process.env.DATASET_DIR ? path.resolve(process.env.DATASET_DIR) : '',
    path.resolve(process.cwd(), '../dataset'),
    path.resolve(process.cwd(), './dataset'),
    path.resolve(__dirname, '../../../dataset'),
    path.resolve(__dirname, '../../../../dataset')
  ].filter(Boolean);

  const found = candidates.find(dir => fs.existsSync(path.join(dir, 'bookguard_customers.csv')));
  if (!found) {
    throw new Error(`Could not locate BookGuard CSV dataset directory (checked: ${candidates.join(', ')})`);
  }
  return found;
}

function readCsv(datasetDir: string, file: string): CsvRow[] {
  const fullPath = path.join(datasetDir, file);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Required dataset CSV missing: ${fullPath}`);
  }
  const content = fs.readFileSync(fullPath, 'utf8');
  const records = parse(content, { columns: true, bom: true, skip_empty_lines: true, trim: true }) as CsvRow[];
  if (records.length === 0) {
    throw new Error(`Required dataset CSV is empty: ${file}`);
  }
  return records;
}

function req(row: CsvRow, key: string, file: string): string {
  const v = row[key]?.trim();
  if (!v) throw new Error(`${file}: missing required field "${key}"`);
  return v;
}

function num(row: CsvRow, key: string, file: string): number {
  const raw = req(row, key, file);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${file}: "${key}" is not numeric: ${raw}`);
  return parsed;
}

function bool(row: CsvRow, key: string, file: string): boolean {
  const raw = req(row, key, file).toLowerCase();
  if (raw === 'yes' || raw === 'true') return true;
  if (raw === 'no' || raw === 'false') return false;
  throw new Error(`${file}: "${key}" must be yes/no or true/false, got "${raw}"`);
}

function isoDate(row: CsvRow, key: string, file: string): string {
  const raw = req(row, key, file).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error(`${file}: "${key}" is not YYYY-MM-DD: ${raw}`);
  return raw;
}

async function batchInsert(
  tx: TransactionClient,
  table: string,
  columns: readonly string[],
  rows: unknown[][],
  batchSize = 250
): Promise<void> {
  const colSql = columns.join(', ');
  for (let start = 0; start < rows.length; start += batchSize) {
    const chunk = rows.slice(start, start + batchSize);
    const params: unknown[] = [];
    const tuples = chunk.map(r => {
      const offset = params.length;
      params.push(...r);
      return `(${r.map((_, i) => `$${offset + i + 1}`).join(', ')})`;
    });
    await tx.query(
      `INSERT INTO ${table} (${colSql}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
      params
    );
  }
}

export interface PgliteDatasetSeedSummary {
  datasetDir: string;
  tablesSeeded: number;
  rowsLoaded: Record<string, number>;
}

/**
 * Deterministically initializes the required dataset_* tables in embedded PGlite mode
 * from the repository's checked-in research CSV files (never fabricating business data).
 * Idempotent: safe to run multiple times without duplicating rows.
 */
export async function initPgliteDatasets(options: { datasetDir?: string } = {}): Promise<PgliteDatasetSeedSummary> {
  const datasetDir = locateDatasetDir(options.datasetDir);

  // Validate all required CSVs exist before touching the database.
  for (const file of REQUIRED_CSV_FILES) {
    const fullPath = path.join(datasetDir, file);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Required dataset CSV missing: ${fullPath}`);
    }
  }

  const customers = readCsv(datasetDir, 'bookguard_customers.csv');
  const providers = readCsv(datasetDir, 'bookguard_providers.csv');
  const flights = readCsv(datasetDir, 'bookguard_flights.csv');
  const hotels = readCsv(datasetDir, 'bookguard_hotels(1).csv');
  const vehicles = readCsv(datasetDir, 'bookguard_transport(1).csv');
  const activities = readCsv(datasetDir, 'bookguard_activities.csv');
  const roomInv = readCsv(datasetDir, 'bookguard_room_inventory.csv');
  const actInv = readCsv(datasetDir, 'bookguard_activity_inventory.csv');
  const trnInv = readCsv(datasetDir, 'bookguard_transport_inventory.csv');
  const eventLogs = readCsv(datasetDir, 'bookguard_event_logs.csv');

  const ddlStatements = PGLITE_DATASET_DDL
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);

  await withTransaction(async tx => {
    for (const stmt of ddlStatements) {
      await tx.query(stmt);
    }

    // A persistent PGlite directory or a prior partial bootstrap may contain one
    // or more tables without all dependent dataset tables. Reset only the
    // immutable catalog tables and rebuild them transactionally.
    await tx.query(`
      TRUNCATE TABLE
        dataset_event_logs,
        dataset_activity_inventory,
        dataset_transport_inventory,
        dataset_room_inventory,
        dataset_flights,
        dataset_hotels,
        dataset_vehicles,
        dataset_activities,
        dataset_providers,
        dataset_customers
      RESTART IDENTITY CASCADE
    `);

    await batchInsert(
      tx,
      'dataset_customers',
      ['customer_id', 'customer_name', 'email', 'phone', 'preferred_currency', 'account_status', 'total_bookings', 'successful_bookings', 'cancelled_bookings', 'created_at'],
      customers.map(r => [
        req(r, 'customer_id', 'bookguard_customers.csv'),
        req(r, 'customer_name', 'bookguard_customers.csv'),
        req(r, 'email', 'bookguard_customers.csv'),
        r.phone?.trim() || null,
        req(r, 'preferred_currency', 'bookguard_customers.csv'),
        req(r, 'account_status', 'bookguard_customers.csv'),
        num(r, 'total_bookings', 'bookguard_customers.csv'),
        num(r, 'successful_bookings', 'bookguard_customers.csv'),
        num(r, 'cancelled_bookings', 'bookguard_customers.csv'),
        isoDate(r, 'created_at', 'bookguard_customers.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_providers',
      ['provider_id', 'provider_name', 'provider_type', 'api_endpoint', 'response_time_ms', 'reliability_score', 'supports_rollback', 'supports_idempotency', 'status'],
      providers.map(r => [
        req(r, 'provider_id', 'bookguard_providers.csv'),
        req(r, 'provider_name', 'bookguard_providers.csv'),
        req(r, 'provider_type', 'bookguard_providers.csv'),
        r.api_endpoint?.trim() || null,
        num(r, 'response_time_ms', 'bookguard_providers.csv'),
        req(r, 'reliability_score', 'bookguard_providers.csv'),
        bool(r, 'supports_rollback', 'bookguard_providers.csv'),
        bool(r, 'supports_idempotency', 'bookguard_providers.csv'),
        req(r, 'status', 'bookguard_providers.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_flights',
      ['flight_id', 'airline', 'flight_number', 'origin_airport', 'origin_city', 'destination_airport', 'destination_city', 'departure_date', 'departure_time', 'arrival_time', 'available_seats', 'price', 'currency'],
      flights.map(r => [
        req(r, 'flight_id', 'bookguard_flights.csv'),
        req(r, 'airline', 'bookguard_flights.csv'),
        req(r, 'flight_number', 'bookguard_flights.csv'),
        req(r, 'origin_airport', 'bookguard_flights.csv'),
        req(r, 'origin_city', 'bookguard_flights.csv'),
        req(r, 'destination_airport', 'bookguard_flights.csv'),
        req(r, 'destination_city', 'bookguard_flights.csv'),
        isoDate(r, 'departure_date', 'bookguard_flights.csv'),
        req(r, 'departure_time', 'bookguard_flights.csv'),
        req(r, 'arrival_time', 'bookguard_flights.csv'),
        num(r, 'available_seats', 'bookguard_flights.csv'),
        req(r, 'price', 'bookguard_flights.csv'),
        req(r, 'currency', 'bookguard_flights.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_hotels',
      ['hotel_id', 'name', 'city', 'location', 'rating', 'reviews', 'price_per_night', 'currency', 'hotel_type'],
      hotels.map(r => [
        req(r, 'hotel_id', 'bookguard_hotels(1).csv'),
        req(r, 'name', 'bookguard_hotels(1).csv'),
        req(r, 'city', 'bookguard_hotels(1).csv'),
        req(r, 'location', 'bookguard_hotels(1).csv'),
        req(r, 'rating', 'bookguard_hotels(1).csv'),
        num(r, 'reviews', 'bookguard_hotels(1).csv'),
        req(r, 'price_per_night', 'bookguard_hotels(1).csv'),
        req(r, 'currency', 'bookguard_hotels(1).csv'),
        req(r, 'hotel_type', 'bookguard_hotels(1).csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_vehicles',
      ['vehicle_id', 'provider', 'vehicle_type', 'city', 'state', 'pickup_location', 'drop_location', 'price', 'currency', 'capacity'],
      vehicles.map(r => [
        req(r, 'vehicle_id', 'bookguard_transport(1).csv'),
        req(r, 'provider', 'bookguard_transport(1).csv'),
        req(r, 'vehicle_type', 'bookguard_transport(1).csv'),
        req(r, 'city', 'bookguard_transport(1).csv'),
        req(r, 'state', 'bookguard_transport(1).csv'),
        req(r, 'pickup_location', 'bookguard_transport(1).csv'),
        req(r, 'drop_location', 'bookguard_transport(1).csv'),
        req(r, 'price', 'bookguard_transport(1).csv'),
        req(r, 'currency', 'bookguard_transport(1).csv'),
        num(r, 'capacity', 'bookguard_transport(1).csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_activities',
      ['activity_id', 'provider', 'activity_name', 'city', 'date', 'start_time', 'duration_hours', 'capacity', 'price_per_person', 'currency'],
      activities.map(r => [
        req(r, 'activity_id', 'bookguard_activities.csv'),
        req(r, 'provider', 'bookguard_activities.csv'),
        req(r, 'activity_name', 'bookguard_activities.csv'),
        req(r, 'city', 'bookguard_activities.csv'),
        isoDate(r, 'date', 'bookguard_activities.csv'),
        req(r, 'start_time', 'bookguard_activities.csv'),
        req(r, 'duration_hours', 'bookguard_activities.csv'),
        num(r, 'capacity', 'bookguard_activities.csv'),
        req(r, 'price_per_person', 'bookguard_activities.csv'),
        req(r, 'currency', 'bookguard_activities.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_room_inventory',
      ['room_inventory_id', 'hotel_id', 'room_type', 'check_in', 'check_out', 'total_rooms', 'available_rooms', 'price_per_night', 'currency', 'status'],
      roomInv.map(r => [
        req(r, 'room_inventory_id', 'bookguard_room_inventory.csv'),
        req(r, 'hotel_id', 'bookguard_room_inventory.csv'),
        req(r, 'room_type', 'bookguard_room_inventory.csv'),
        isoDate(r, 'check_in', 'bookguard_room_inventory.csv'),
        isoDate(r, 'check_out', 'bookguard_room_inventory.csv'),
        num(r, 'total_rooms', 'bookguard_room_inventory.csv'),
        num(r, 'available_rooms', 'bookguard_room_inventory.csv'),
        req(r, 'price_per_night', 'bookguard_room_inventory.csv'),
        req(r, 'currency', 'bookguard_room_inventory.csv'),
        req(r, 'status', 'bookguard_room_inventory.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_activity_inventory',
      ['activity_inventory_id', 'activity_id', 'date', 'start_time', 'total_capacity', 'booked_slots', 'available_slots', 'price_per_person', 'status'],
      actInv.map(r => [
        req(r, 'activity_inventory_id', 'bookguard_activity_inventory.csv'),
        req(r, 'activity_id', 'bookguard_activity_inventory.csv'),
        isoDate(r, 'date', 'bookguard_activity_inventory.csv'),
        req(r, 'start_time', 'bookguard_activity_inventory.csv'),
        num(r, 'total_capacity', 'bookguard_activity_inventory.csv'),
        num(r, 'booked_slots', 'bookguard_activity_inventory.csv'),
        num(r, 'available_slots', 'bookguard_activity_inventory.csv'),
        req(r, 'price_per_person', 'bookguard_activity_inventory.csv'),
        req(r, 'status', 'bookguard_activity_inventory.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_transport_inventory',
      ['transport_inventory_id', 'vehicle_id', 'date', 'time_slot', 'total_capacity', 'booked_units', 'available_units', 'price', 'status'],
      trnInv.map(r => [
        req(r, 'transport_inventory_id', 'bookguard_transport_inventory.csv'),
        req(r, 'vehicle_id', 'bookguard_transport_inventory.csv'),
        isoDate(r, 'date', 'bookguard_transport_inventory.csv'),
        req(r, 'time_slot', 'bookguard_transport_inventory.csv'),
        num(r, 'total_capacity', 'bookguard_transport_inventory.csv'),
        num(r, 'booked_units', 'bookguard_transport_inventory.csv'),
        num(r, 'available_units', 'bookguard_transport_inventory.csv'),
        req(r, 'price', 'bookguard_transport_inventory.csv'),
        req(r, 'status', 'bookguard_transport_inventory.csv')
      ])
    );

    await batchInsert(
      tx,
      'dataset_event_logs',
      ['event_id', 'transaction_id', 'booking_id', 'provider_id', 'event_type', 'resource_type', 'status', 'message', 'timestamp'],
      eventLogs.map(r => [
        req(r, 'event_id', 'bookguard_event_logs.csv'),
        req(r, 'transaction_id', 'bookguard_event_logs.csv'),
        req(r, 'booking_id', 'bookguard_event_logs.csv'),
        req(r, 'provider_id', 'bookguard_event_logs.csv'),
        req(r, 'event_type', 'bookguard_event_logs.csv'),
        req(r, 'resource_type', 'bookguard_event_logs.csv'),
        req(r, 'status', 'bookguard_event_logs.csv'),
        req(r, 'message', 'bookguard_event_logs.csv'),
        req(r, 'timestamp', 'bookguard_event_logs.csv')
      ])
    );
  });

  const rowsLoaded = {
    dataset_customers: customers.length,
    dataset_providers: providers.length,
    dataset_flights: flights.length,
    dataset_hotels: hotels.length,
    dataset_vehicles: vehicles.length,
    dataset_activities: activities.length,
    dataset_room_inventory: roomInv.length,
    dataset_activity_inventory: actInv.length,
    dataset_transport_inventory: trnInv.length,
    dataset_event_logs: eventLogs.length
  };
  const totalRows = Object.values(rowsLoaded).reduce((a, b) => a + b, 0);
  console.log(`[DB] Initialized ${ALL_REQUIRED_DATASET_TABLES.length} PGlite dataset_* tables (${totalRows} rows from ${datasetDir}).`);

  return {
    datasetDir,
    tablesSeeded: ALL_REQUIRED_DATASET_TABLES.length,
    rowsLoaded
  };
}
