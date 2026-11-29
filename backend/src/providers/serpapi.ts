/**
 * SerpApi live search (Google Flights + Google Hotels).
 *
 * SerpApi supplies real listings and prices. It has no seat/room counts, so each listing is
 * mirrored into BookGuard's `inventory` table (id prefix `serp_`) with a simulated stock level.
 * From there the normal hold -> pay -> confirm / expire -> restock engine applies unchanged.
 * Without SERPAPI_KEY every function is a no-op and the app keeps serving local inventory.
 */
import crypto from 'crypto';
import { query } from '../db/client.js';
import { config } from '../config.js';
import type { HotelOption, TransportOption } from '../chat/types.js';

const ENDPOINT = 'https://serpapi.com/search.json';
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_RESULTS = 8;

export const SERP_ID_PREFIX = 'serp_';
export const isSerpConfigured = () => Boolean(config.serpApiKey);

const cache = new Map<string, { at: number; value: any }>();
const hash = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

async function serpGet(params: Record<string, string>): Promise<any> {
  const cacheKey = new URLSearchParams(params).toString();
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value; // protect the SerpApi credit quota
  const qs = new URLSearchParams({ ...params, api_key: config.serpApiKey });
  const res = await fetch(`${ENDPOINT}?${qs}`, { signal: AbortSignal.timeout(20000) });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`SerpApi ${res.status}: ${body.error ?? res.statusText}`);
  cache.set(cacheKey, { at: Date.now(), value: body });
  return body;
}

async function upsert(row: {
  id: string; type: 'flight' | 'hotel' | 'airbnb'; code: string; name: string; origin: string; destination: string;
  date: string; dep: string; arr: string; price: number; qty: number;
}) {
  // Quantities are only set on first insert: later searches must never reset live holds/confirmations.
  await query(
    `INSERT INTO inventory (id, resource_type, code, name, origin, destination, travel_date,
        departure_time, arrival_time, price, total_quantity, available_quantity, held_quantity, confirmed_quantity)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,0,0)
     ON CONFLICT (id) DO UPDATE SET price = EXCLUDED.price, name = EXCLUDED.name,
        departure_time = EXCLUDED.departure_time, arrival_time = EXCLUDED.arrival_time, updated_at = CURRENT_TIMESTAMP`,
    [row.id, row.type, row.code.slice(0, 64), row.name.slice(0, 255), row.origin.toUpperCase(), row.destination.toUpperCase(),
     row.date, row.dep, row.arr, row.price, row.qty]
  );
}

/** Google Flights -> inventory. Returns the number of listings mirrored. */
export async function syncFlights(origin: string, destination: string, date: string): Promise<number> {
  if (!isSerpConfigured() || !/^[A-Za-z]{3}$/.test(origin) || !/^[A-Za-z]{3}$/.test(destination) || origin === destination) return 0;
  try {
    const body = await serpGet({
      engine: 'google_flights', departure_id: origin.toUpperCase(), arrival_id: destination.toUpperCase(),
      outbound_date: date, type: '2', currency: 'INR', hl: 'en', gl: 'in'
    });
    const options: any[] = [...(body.best_flights ?? []), ...(body.other_flights ?? [])].slice(0, MAX_RESULTS);
    let n = 0;
    for (const o of options) {
      const segs: any[] = o.flights ?? [];
      if (!segs.length || !o.price) continue;
      const first = segs[0], last = segs[segs.length - 1];
      const code = segs.map(s => s.flight_number).filter(Boolean).join(' + ') || 'FLIGHT';
      await upsert({
        id: `${SERP_ID_PREFIX}f_${hash(`${origin}|${destination}|${date}|${code}`)}`,
        type: 'flight', code,
        name: `${first.airline ?? 'Airline'}${segs.length > 1 ? ` (${segs.length - 1} stop${segs.length > 2 ? 's' : ''})` : ''}`,
        origin, destination, date,
        dep: String(first.departure_airport?.time ?? '').slice(11, 16) || '00:00',
        arr: String(last.arrival_airport?.time ?? '').slice(11, 16) || '00:00',
        price: Number(o.price), qty: config.serpSimulatedStock
      });
      n++;
    }
    return n;
  } catch (err) {
    console.warn('[SerpApi] flight search failed, using local inventory:', (err as Error).message);
    return 0;
  }
}

/** Google Hotels -> inventory (one row per property per check-in date). `rentals` pulls vacation rentals (Airbnb-style) instead. */
export async function syncHotels(cityName: string, cityCode: string, checkIn: string, checkOut: string, rentals = false): Promise<number> {
  if (!isSerpConfigured() || !checkIn || !checkOut) return 0;
  try {
    const body = await serpGet({
      engine: 'google_hotels', q: rentals ? `vacation rentals in ${cityName}` : `hotels in ${cityName}`, check_in_date: checkIn, check_out_date: checkOut,
      adults: '2', currency: 'INR', gl: 'in', hl: 'en', ...(rentals ? { vacation_rentals: 'true' } : {})
    });
    const nights = Math.max(1, Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86400000));
    let n = 0;
    for (const p of ((body.properties ?? []) as any[]).slice(0, MAX_RESULTS)) {
      const rate = p.rate_per_night?.extracted_lowest ?? (p.total_rate?.extracted_lowest ? p.total_rate.extracted_lowest / nights : null);
      if (!p.name || !rate) continue;
      await upsert({
        id: `${SERP_ID_PREFIX}${rentals ? 'a' : 'h'}_${hash(`${cityCode}|${checkIn}|${p.property_token ?? p.name}`)}`,
        type: rentals ? 'airbnb' : 'hotel', code: String(p.property_token ?? p.name).slice(0, 32), name: p.name,
        origin: cityCode, destination: cityCode, date: checkIn, dep: '14:00', arr: '11:00',
        price: Math.round(rate), qty: rentals ? 2 : Math.max(3, Math.floor(config.serpSimulatedStock / 2))
      });
      n++;
    }
    return n;
  } catch (err) {
    console.warn('[SerpApi] hotel search failed, using local inventory:', (err as Error).message);
    return 0;
  }
}

interface InternationalHub {
  code: string;
  city: string;
  country: string;
  aliases: string[];
}

const INTERNATIONAL_HUBS: InternationalHub[] = [
  // Major Indian cities beyond the 7 seeded chat destinations
  { code: 'BOM', city: 'Mumbai', country: 'India', aliases: ['mumbai', 'bombay', 'bom'] },
  { code: 'MAA', city: 'Chennai', country: 'India', aliases: ['chennai', 'madras', 'maa'] },
  { code: 'CCU', city: 'Kolkata', country: 'India', aliases: ['kolkata', 'calcutta', 'ccu'] },
  { code: 'PNQ', city: 'Pune', country: 'India', aliases: ['pune', 'pnq'] },
  { code: 'AMD', city: 'Ahmedabad', country: 'India', aliases: ['ahmedabad', 'amd'] },
  { code: 'IXE', city: 'Mangaluru', country: 'India', aliases: ['mangaluru', 'mangalore', 'ixe'] },
  { code: 'UDR', city: 'Udaipur', country: 'India', aliases: ['udaipur', 'udr'] },
  { code: 'VNS', city: 'Varanasi', country: 'India', aliases: ['varanasi', 'banaras', 'kashi', 'vns'] },
  { code: 'ATQ', city: 'Amritsar', country: 'India', aliases: ['amritsar', 'atq'] },
  { code: 'SXR', city: 'Srinagar', country: 'India', aliases: ['srinagar', 'kashmir', 'sxr'] },
  { code: 'IXL', city: 'Leh', country: 'India', aliases: ['leh', 'ladakh', 'ixl'] },
  { code: 'LKO', city: 'Lucknow', country: 'India', aliases: ['lucknow', 'lko'] },
  { code: 'IXC', city: 'Chandigarh', country: 'India', aliases: ['chandigarh', 'shimla', 'ixc'] },
  { code: 'CJB', city: 'Coimbatore', country: 'India', aliases: ['coimbatore', 'ooty', 'cjb'] },
  { code: 'MYQ', city: 'Mysuru', country: 'India', aliases: ['mysuru', 'mysore', 'coorg', 'myq'] },
  // Major International hubs
  { code: 'HND', city: 'Tokyo', country: 'Japan', aliases: ['japan', 'tokyo', 'kyoto', 'shinjuku', 'haneda', 'narita'] },
  { code: 'KIX', city: 'Osaka', country: 'Japan', aliases: ['osaka', 'kansai'] },
  { code: 'DXB', city: 'Dubai', country: 'UAE', aliases: ['dubai', 'uae', 'united arab emirates', 'abu dhabi'] },
  { code: 'SIN', city: 'Singapore', country: 'Singapore', aliases: ['singapore'] },
  { code: 'BKK', city: 'Bangkok', country: 'Thailand', aliases: ['thailand', 'bangkok', 'phuket', 'krabi'] },
  { code: 'DPS', city: 'Bali', country: 'Indonesia', aliases: ['bali', 'indonesia', 'denpasar', 'ubud'] },
  { code: 'LHR', city: 'London', country: 'UK', aliases: ['london', 'uk', 'united kingdom', 'england', 'britain'] },
  { code: 'CDG', city: 'Paris', country: 'France', aliases: ['paris', 'france'] },
  { code: 'JFK', city: 'New York', country: 'USA', aliases: ['new york', 'nyc', 'usa', 'us', 'united states', 'america'] },
  { code: 'LAX', city: 'Los Angeles', country: 'USA', aliases: ['los angeles', 'california', 'la'] },
  { code: 'SFO', city: 'San Francisco', country: 'USA', aliases: ['san francisco', 'sf'] },
  { code: 'ZRH', city: 'Zurich', country: 'Switzerland', aliases: ['switzerland', 'zurich', 'swiss', 'interlaken'] },
  { code: 'FCO', city: 'Rome', country: 'Italy', aliases: ['italy', 'rome', 'milan', 'venice', 'florence'] },
  { code: 'ICN', city: 'Seoul', country: 'South Korea', aliases: ['south korea', 'korea', 'seoul'] },
  { code: 'SYD', city: 'Sydney', country: 'Australia', aliases: ['australia', 'sydney', 'melbourne'] },
  { code: 'KUL', city: 'Kuala Lumpur', country: 'Malaysia', aliases: ['malaysia', 'kuala lumpur'] },
  { code: 'MLE', city: 'Malé', country: 'Maldives', aliases: ['maldives', 'male'] },
  { code: 'HAN', city: 'Hanoi', country: 'Vietnam', aliases: ['vietnam', 'hanoi', 'ho chi minh', 'da nang'] },
  { code: 'CMB', city: 'Colombo', country: 'Sri Lanka', aliases: ['sri lanka', 'colombo'] },
  { code: 'KTM', city: 'Kathmandu', country: 'Nepal', aliases: ['nepal', 'kathmandu'] },
  { code: 'YYZ', city: 'Toronto', country: 'Canada', aliases: ['canada', 'toronto', 'vancouver'] },
  { code: 'AMS', city: 'Amsterdam', country: 'Netherlands', aliases: ['netherlands', 'amsterdam'] },
  { code: 'FRA', city: 'Frankfurt', country: 'Germany', aliases: ['germany', 'frankfurt', 'berlin', 'munich'] },
  { code: 'IST', city: 'Istanbul', country: 'Turkey', aliases: ['turkey', 'istanbul'] },
  { code: 'DOH', city: 'Doha', country: 'Qatar', aliases: ['qatar', 'doha'] }
];

export function resolveInternationalHub(text: string | null | undefined): InternationalHub | null {
  if (!text) return null;
  const norm = ` ${text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  return INTERNATIONAL_HUBS.find(h => h.aliases.some(a => norm.includes(` ${a} `))) ?? null;
}

export interface InternationalOptionMeta {
  kind: 'hotel' | 'transport';
  destinationName: string;
  destinationCode: string;
  originCode: string | null;
  startDate: string;
  endDate: string;
  option: HotelOption | TransportOption;
}

const intlOptionStore = new Map<string, InternationalOptionMeta>();

export function getInternationalOptionById(id: string): InternationalOptionMeta | null {
  return intlOptionStore.get(id) ?? null;
}

/**
 * Live Google Flights + Google Hotels lookup for international destinations.
 * Mirrors fetched listings into BookGuard's `inventory` table with simulated stock
 * so the user can test BookGuard's demo hold/payment/lock flow (no real payment).
 */
export async function searchInternationalReferenceOptions(params: {
  originCode: string | null;
  destinationName: string;
  destinationCode: string | null;
  startDate: string;
  endDate: string;
}): Promise<{ hotels: HotelOption[]; transport: TransportOption[] }> {
  if (!isSerpConfigured()) return { hotels: [], transport: [] };
  const hotels: HotelOption[] = [];
  const transport: TransportOption[] = [];

  const [flightRes, hotelRes] = await Promise.allSettled([
    params.originCode && params.destinationCode && params.originCode !== params.destinationCode
      ? serpGet({
          engine: 'google_flights',
          departure_id: params.originCode.toUpperCase(),
          arrival_id: params.destinationCode.toUpperCase(),
          outbound_date: params.startDate,
          type: '2',
          currency: 'INR',
          hl: 'en',
          gl: 'in'
        })
      : Promise.resolve(null),
    serpGet({
      engine: 'google_hotels',
      q: `hotels in ${params.destinationName}`,
      check_in_date: params.startDate,
      check_out_date: params.endDate,
      adults: '2',
      currency: 'INR',
      gl: 'in',
      hl: 'en'
    })
  ]);

  if (flightRes.status === 'fulfilled' && flightRes.value) {
    const body = flightRes.value;
    const options: any[] = [...(body.best_flights ?? []), ...(body.other_flights ?? [])].slice(0, MAX_RESULTS);
    for (const o of options) {
      const segs: any[] = o.flights ?? [];
      if (!segs.length || !o.price) continue;
      const first = segs[0];
      const last = segs[segs.length - 1];
      const code = segs.map((s: any) => s.flight_number).filter(Boolean).join(' + ') || 'FLIGHT';
      const id = `intl-ref-f-${hash(`${params.originCode}|${params.destinationCode}|${params.startDate}|${code}`)}`;
      const operator = `${first.airline ?? 'Airline'}${segs.length > 1 ? ` (${segs.length - 1} stop${segs.length > 2 ? 's' : ''})` : ' (Nonstop)'}`;
      const dep = String(first.departure_airport?.time ?? '').slice(11, 16) || '09:00';
      const arr = String(last.arrival_airport?.time ?? '').slice(11, 16) || '18:00';
      const price = Math.round(Number(o.price));
      await upsert({
        id,
        type: 'flight',
        code,
        name: operator,
        origin: params.originCode!,
        destination: params.destinationCode!,
        date: params.startDate,
        dep,
        arr,
        price,
        qty: config.serpSimulatedStock
      });
      const opt: TransportOption = {
        id,
        mode: 'flight',
        operator,
        code,
        fromCode: params.originCode!.toUpperCase(),
        toCode: params.destinationCode!.toUpperCase(),
        departure: dep,
        arrival: arr,
        pricePerPerson: price,
        seatsAvailable: config.serpSimulatedStock,
        inventoryId: id,
        source: 'inventory'
      };
      transport.push(opt);
      intlOptionStore.set(id, {
        kind: 'transport',
        destinationName: params.destinationName,
        destinationCode: params.destinationCode!.toUpperCase(),
        originCode: params.originCode!.toUpperCase(),
        startDate: params.startDate,
        endDate: params.endDate,
        option: opt
      });
    }
  }

  if (hotelRes.status === 'fulfilled' && hotelRes.value) {
    const body = hotelRes.value;
    const nights = Math.max(1, Math.round((Date.parse(params.endDate) - Date.parse(params.startDate)) / 86400000));
    const destCode = (params.destinationCode || params.destinationName.slice(0, 3)).toUpperCase();
    for (const p of ((body.properties ?? []) as any[]).slice(0, MAX_RESULTS)) {
      const rate = p.rate_per_night?.extracted_lowest ?? (p.total_rate?.extracted_lowest ? p.total_rate.extracted_lowest / nights : null);
      if (!p.name || !rate) continue;
      const price = Math.round(Number(rate));
      const id = `intl-ref-h-${hash(`${params.destinationName}|${params.startDate}|${p.property_token ?? p.name}`)}`;
      const qty = Math.max(3, Math.floor(config.serpSimulatedStock / 2));
      await upsert({
        id,
        type: 'hotel',
        code: String(p.property_token ?? p.name).slice(0, 32),
        name: p.name,
        origin: destCode,
        destination: destCode,
        date: params.startDate,
        dep: '14:00',
        arr: '11:00',
        price,
        qty
      });
      const opt: HotelOption = {
        id,
        name: p.name,
        tier: price >= 12000 ? 'luxury' : price >= 5000 ? 'medium' : 'budget',
        pricePerNight: price,
        rating: typeof p.overall_rating === 'number' ? p.overall_rating : 4.5,
        area: params.destinationName,
        amenities: ['Google Hotels live', `${qty} demo room(s) left`],
        inventoryId: id,
        source: 'inventory'
      };
      hotels.push(opt);
      intlOptionStore.set(id, {
        kind: 'hotel',
        destinationName: params.destinationName,
        destinationCode: destCode,
        originCode: params.originCode ? params.originCode.toUpperCase() : null,
        startDate: params.startDate,
        endDate: params.endDate,
        option: opt
      });
    }
  }

  return { hotels, transport };
}
