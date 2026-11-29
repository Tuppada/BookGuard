import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { query } from '../db/client.js';
import { checkInvariants, sweepExpiredHolds } from '../booking/engine.js';
import { syncFlights, syncHotels, isSerpConfigured } from '../providers/serpapi.js';

const CITY_NAMES: Record<string, string> = {
  GOI: 'Goa', BLR: 'Bengaluru', BOM: 'Mumbai', DEL: 'Delhi', JAI: 'Jaipur', COK: 'Kochi', MAA: 'Chennai',
  HYD: 'Hyderabad', CCU: 'Kolkata', PNQ: 'Pune', AMD: 'Ahmedabad', TRV: 'Thiruvananthapuram'
};

export default async function inventoryRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  // Historical Kaggle fares are for route-price context only; they are never inventory.
  fastify.get('/api/analytics/historical-fares', async (req, reply) => {
    const { origin, destination } = req.query as { origin?: string; destination?: string };
    const params: string[] = [];
    let where = '';
    if (origin) { params.push(origin.trim().toUpperCase()); where += ` AND origin = $${params.length}`; }
    if (destination) { params.push(destination.trim().toUpperCase()); where += ` AND destination = $${params.length}`; }
    const summary = await query(`
      SELECT origin, destination, COUNT(*)::int AS observations,
             ROUND(AVG(price_inr), 0)::int AS average_price_inr,
             MIN(price_inr)::int AS min_price_inr, MAX(price_inr)::int AS max_price_inr,
             MIN(travel_date)::text AS first_travel_date, MAX(travel_date)::text AS last_travel_date,
             MIN(source) AS source
      FROM historical_flight_fares WHERE 1=1 ${where}
      GROUP BY origin, destination ORDER BY origin, destination
    `, params);
    return reply.send({
      success: true,
      dataType: 'historical_reference_only',
      currentAvailability: false,
      currency: 'INR',
      items: summary.rows
    });
  });

  // Get all inventory items with invariant verification
  fastify.get('/api/inventory', async (_req, reply) => {
    await sweepExpiredHolds(); // release lapsed holds now so stock is never stale
    const res = await query(`
      SELECT
        id, resource_type, code, name, origin, destination,
        travel_date::text AS travel_date, departure_time, arrival_time, price,
        total_quantity, available_quantity, held_quantity, confirmed_quantity,
        (available_quantity + held_quantity + confirmed_quantity = total_quantity) AS invariant_valid,
        CASE WHEN available_quantity < 0 THEN 1 ELSE 0 END AS oversold
      FROM inventory
      ORDER BY resource_type ASC, departure_time ASC
    `);

    return reply.send({
      success: true,
      items: res.rows
    });
  });

  // Comprehensive Multi-Modal Search (Flights, Trains, Buses, Hotels, Packages)
  fastify.get('/api/inventory/search', async (req, reply) => {
    const { 
      resource_type, 
      origin, 
      destination, 
      date,
      min_price,
      max_price,
      check_out,
      live,
      sort_by = 'departure_asc'
    } = req.query as {
      check_out?: string;
      live?: string;
      resource_type?: string;
      origin?: string;
      destination?: string;
      date?: string;
      min_price?: string;
      max_price?: string;
      sort_by?: string;
    };

    await sweepExpiredHolds();
    // Live SerpApi results are mirrored into inventory first, so holds/expiry apply to them too.
    let liveCount = 0;
    if (live === '1' && date) {
      const t = resource_type ?? 'all';
      if ((t === 'all' || t === 'flight') && origin && destination) liveCount += await syncFlights(origin, destination, date);
      if ((t === 'all' || t === 'hotel') && (destination || origin)) {
        const city = (destination || origin)!.toUpperCase();
        const out = check_out || new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
        liveCount += await syncHotels(CITY_NAMES[city] ?? city, city, date, out);
        liveCount += await syncHotels(CITY_NAMES[city] ?? city, city, date, out, true); // vacation rentals (Airbnb-style)
      }
    }
    let sql = `
      SELECT
        id, resource_type, code, name, origin, destination,
        travel_date::text AS travel_date, departure_time, arrival_time, price,
        total_quantity, available_quantity, held_quantity, confirmed_quantity,
        (available_quantity + held_quantity + confirmed_quantity = total_quantity) AS invariant_valid,
        CASE WHEN available_quantity < 0 THEN 1 ELSE 0 END AS oversold
      FROM inventory
      WHERE 1=1
    `;
    const params: any[] = [];

    if (resource_type && resource_type !== 'all') {
      params.push(resource_type);
      sql += ` AND resource_type = $${params.length}`;
    }

    if (origin) {
      params.push(origin.toUpperCase());
      sql += ` AND UPPER(origin) = $${params.length}`;
    }

    if (destination) {
      params.push(destination.toUpperCase());
      sql += ` AND UPPER(destination) = $${params.length}`;
    }

    if (date) {
      params.push(date);
      sql += ` AND travel_date = $${params.length}`;
    }

    if (min_price) {
      params.push(parseFloat(min_price));
      sql += ` AND price >= $${params.length}`;
    }

    if (max_price) {
      params.push(parseFloat(max_price));
      sql += ` AND price <= $${params.length}`;
    }

    if (sort_by === 'price_asc') {
      sql += ` ORDER BY price ASC`;
    } else if (sort_by === 'price_desc') {
      sql += ` ORDER BY price DESC`;
    } else if (sort_by === 'departure_desc') {
      sql += ` ORDER BY departure_time DESC`;
    } else {
      sql += ` ORDER BY resource_type ASC, departure_time ASC`;
    }

    const res = await query(sql, params);

    return reply.send({
      success: true,
      query: { resource_type, origin, destination, date, sort_by },
      totalResults: res.rows.length,
      live: { requested: live === '1', configured: isSerpConfigured(), source: 'serpapi', listingsSynced: liveCount },
      items: res.rows
    });
  });

  // Real-Time Live Activity Ticker (Simulated Live Consumer Traffic Across India)
  fastify.get('/api/inventory/live-activity', async (_req, reply) => {
    return reply.send({
      success: true,
      timestamp: new Date().toISOString(),
      activeViewersOnline: Math.floor(Math.random() * 45) + 312,
      tickerFeed: [
        { id: 'act_1', message: 'A traveller from Mumbai just booked Vistara UK 879 (DEL ➔ BOM)', timeAgo: '2m ago', icon: '✈️' },
        { id: 'act_2', message: '⚠️ Royal Heritage Oceanfront Suite has ONLY 1 room remaining', timeAgo: 'Just now', icon: '🏨' },
        { id: 'act_3', message: 'IRCTC Vande Bharat (VB 20641) Executive Car booked from Bengaluru', timeAgo: '4m ago', icon: '🚆' },
        { id: 'act_4', message: 'RedBus SRS Volvo AC Sleeper confirmed for Goa night departure', timeAgo: '7m ago', icon: '🚌' },
        { id: 'act_5', message: '🛡️ BookGuard Protection Reserve verified 0 oversold inventory across 18 routes', timeAgo: '1m ago', icon: '⚡' }
      ],
      popularRoutes: [
        { origin: 'BLR', destination: 'GOI', label: 'Bengaluru ➔ Goa', startingPrice: 1120, modes: ['flight', 'train', 'bus'] },
        { origin: 'DEL', destination: 'BOM', label: 'Delhi ➔ Mumbai', startingPrice: 2420, modes: ['flight', 'train'] },
        { origin: 'BOM', destination: 'GOI', label: 'Mumbai ➔ Goa', startingPrice: 1480, modes: ['flight', 'train'] },
        { origin: 'DEL', destination: 'JAI', label: 'Delhi ➔ Jaipur', startingPrice: 780, modes: ['bus', 'hotel'] },
        { origin: 'BLR', destination: 'COK', label: 'Bengaluru ➔ Kerala', startingPrice: 8900, modes: ['package', 'hotel'] }
      ]
    });
  });

  // Global Invariant and Health Metrics
  fastify.get('/api/inventory/invariants', async (_req, reply) => {
    const invRes = await query(`
      SELECT 
        SUM(total_quantity) AS total_units,
        SUM(available_quantity) AS available_units,
        SUM(held_quantity) AS held_units,
        SUM(confirmed_quantity) AS confirmed_units,
        SUM(CASE WHEN available_quantity < 0 THEN 1 ELSE 0 END) AS oversold_count,
        BOOL_AND(available_quantity + held_quantity + confirmed_quantity = total_quantity) AS all_invariants_valid
      FROM inventory
    `);

    const bookingStatsRes = await query(`
      SELECT 
        status, 
        COUNT(*) AS count 
      FROM bookings 
      GROUP BY status
    `);

    const duplicateKeysRes = await query(`
      SELECT 
        COUNT(*) - COUNT(DISTINCT booking_id) AS duplicate_bookings_prevented
      FROM idempotency_keys
      WHERE booking_id IS NOT NULL
    `);

    const counts: Record<string, number> = {
      PENDING: 0,
      HELD: 0,
      RECONCILING: 0,
      CONFIRMED: 0,
      FAILED: 0,
      EXPIRED: 0,
      RELEASED: 0,
      CANCELLED: 0
    };

    for (const row of bookingStatsRes.rows) {
      counts[row.status] = parseInt(row.count, 10);
    }

    const row = invRes.rows[0];
    const oversoldCount = parseInt(row?.oversold_count || '0', 10);
    const duplicatesPrevented = parseInt(duplicateKeysRes.rows[0]?.duplicate_bookings_prevented || '0', 10);
    const engineCheck = await checkInvariants();

    return reply.send({
      success: true,
      timestamp: new Date().toISOString(),
      inventory: {
        totalUnits: parseInt(row?.total_units || '0', 10),
        availableUnits: parseInt(row?.available_units || '0', 10),
        heldUnits: parseInt(row?.held_units || '0', 10),
        confirmedUnits: parseInt(row?.confirmed_units || '0', 10),
        invariantValid: Boolean(row?.all_invariants_valid) && engineCheck.invariantValid,
        equation: `${row?.available_units || 0} (avail) + ${row?.held_units || 0} (held) + ${row?.confirmed_units || 0} (conf) = ${row?.total_units || 0} (total)`
      },
      auditCounters: {
        oversold: oversoldCount,
        duplicateBookings: engineCheck.duplicateConfirmations, // measured, must stay 0
        duplicatesPrevented,
        activeHolds: counts.HELD,
        reconcilingBookings: counts.RECONCILING,
        confirmedBookings: counts.CONFIRMED,
        failedBookings: counts.FAILED,
        expiredHolds: counts.EXPIRED,
        releasedHolds: counts.RELEASED,
        cancelledBookings: counts.CANCELLED,
        overdueActiveHolds: engineCheck.overdueActiveHolds
      },
      statusDistribution: counts,
      violations: engineCheck.violations,
      ledger: engineCheck.ledger
    });
  });

  // Booking activity feed for the Inventory page: one row per booking with its current status.
  fastify.get('/api/inventory/bookings', async (req, reply) => {
    await sweepExpiredHolds();
    const { limit = '100' } = req.query as { limit?: string };
    const res = await query(
      `SELECT b.id AS "bookingId", b.status, b.total_amount AS "totalAmount",
              b.created_at AS "createdAt", b.updated_at AS "updatedAt",
              h.quantity, h.expires_at AS "expiresAt", h.status AS "holdStatus",
              i.id AS "inventoryId", i.name, i.code, i.resource_type AS "resourceType", i.origin, i.destination,
              e.reason AS "lastReason", COALESCE(t.username, t.name) AS "bookedBy", b.traveller_id AS "travellerId"
       FROM bookings b
       LEFT JOIN travellers t ON t.id = b.traveller_id
       LEFT JOIN holds h ON h.booking_id = b.id
       LEFT JOIN inventory i ON i.id = h.inventory_id
       LEFT JOIN LATERAL (
         SELECT reason FROM booking_events WHERE booking_id = b.id ORDER BY created_at DESC LIMIT 1
       ) e ON TRUE
       ORDER BY b.created_at DESC LIMIT $1`,
      [Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500)]
    );
    return reply.send({ success: true, bookings: res.rows });
  });

  // Every active hold with its expiry, so the Inventory page can show live release countdowns.
  fastify.get('/api/inventory/holds/active', async (_req, reply) => {
    await sweepExpiredHolds();
    const res = await query(
      `SELECT h.hold_id AS "holdId", h.booking_id AS "bookingId", h.inventory_id AS "inventoryId", h.quantity,
              h.expires_at AS "expiresAt", COALESCE(t.username, t.name) AS "heldBy"
       FROM v_active_holds h
       JOIN bookings b ON b.id = h.booking_id
       JOIN travellers t ON t.id = b.traveller_id
       ORDER BY h.expires_at ASC`
    );
    return reply.send({ success: true, holds: res.rows });
  });

  // Single inventory item with live counters and active holds
  fastify.get('/api/inventory/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await query(`SELECT * FROM v_inventory WHERE id = $1`, [id]);
    if (res.rows.length === 0) {
      return reply.status(404).send({ success: false, error: 'INVENTORY_NOT_FOUND', message: `Inventory ${id} not found` });
    }
    const holds = await query(
      `SELECT hold_id AS "holdId", booking_id AS "bookingId", quantity, expires_at AS "expiresAt",
              FLOOR(seconds_remaining) AS "secondsRemaining"
       FROM v_active_holds WHERE inventory_id = $1 ORDER BY expires_at ASC`,
      [id]
    );
    return reply.send({ success: true, item: res.rows[0], activeHolds: holds.rows });
  });
}
