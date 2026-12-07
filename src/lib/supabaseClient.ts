import { SUPABASE_ANON_KEY, SUPABASE_URL } from './env';
import { DEFAULT_BARBER_ID, SHOP_SCOPE, type ScheduleScope } from '../constants/barbers';
import type {
  Booking,
  BookingStatus,
  DayScheduleOverride,
  PaymentMethod,
  Service,
  ShopContent,
} from '../types';

/**
 * Minimal Supabase data client built on `fetch` against PostgREST.
 *
 * We deliberately avoid the `@supabase/supabase-js` dependency: the REST surface is tiny, this
 * keeps the bundle lean, and it can be fully type-checked and built without installing anything.
 * The trade-off is that we poll for changes instead of using the Realtime WebSocket — see
 * SupabaseBookingRepository. Auth is the anon key; the database's Row Level Security is the real
 * gatekeeper.
 */

const REST_URL = `${SUPABASE_URL}/rest/v1`;

const baseHeaders: Record<string, string> = {
  apikey: SUPABASE_ANON_KEY,
  Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
  'Content-Type': 'application/json',
};

const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const url = `${REST_URL}${path}`;

  const response = await fetch(url, {
    ...init,
    headers: { ...baseHeaders, ...(init.headers as Record<string, string> | undefined) },
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    // The full URL (not just the path) is included: a malformed VITE_SUPABASE_URL is invisible
    // otherwise, and it is the most common cause of a 404 here.
    throw new Error(
      `Supabase ${init.method ?? 'GET'} ${url} failed (${response.status}): ${detail}`
    );
  }

  return response;
};

// --- Row shapes (snake_case, as stored) --------------------------------------------------------

/** Exported so lib/bookingLookupApi.ts can type the row shape the lookup Edge Functions return
 *  (they hand back the same PostgREST row shape) without redeclaring it. */
export interface BookingRow {
  id: string;
  client_name: string;
  client_phone: string;
  service_id: string;
  barber_id: string;
  duration_minutes: number;
  date: string;
  time: string;
  created_at: string;
  payment_method: PaymentMethod;
  is_paid: boolean;
  payment_claimed_at: string | null;
  status: BookingStatus;
  completed_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  rescheduled_at: string | null;
  original_date: string | null;
  original_time: string | null;
  cancelled_by: 'admin' | 'client' | null;
}

interface OverrideRow {
  date: string;
  /** 'shop' for a shop-wide exception, or a barber id for that barber's own. See migration 0017. */
  barber_id: string;
  is_closed: boolean;
  start_hour: number | null;
  end_hour: number | null;
}

interface ServiceRow {
  id: string;
  name: string;
  price_cents: number;
  duration_minutes: number;
  description: string | null;
  active: boolean;
  sort_order: number;
}

// --- Mappers -----------------------------------------------------------------------------------

/** Exported so lib/bookingLookupApi.ts can map the row shape returned by the lookup Edge Functions
 *  without duplicating this mapping — those functions return the same PostgREST row shape. */
export const rowToBooking = (row: BookingRow): Booking => ({
  id: row.id,
  clientName: row.client_name,
  clientPhone: row.client_phone,
  serviceId: row.service_id,
  // Rows written before migration 0017 have no barber; they are all the owner's.
  barberId: row.barber_id ?? DEFAULT_BARBER_ID,
  durationMinutes: row.duration_minutes ?? 30,
  date: row.date,
  time: (row.time ?? '').slice(0, 5), // Postgres `time` may come back as HH:mm:ss
  createdAt: row.created_at,
  paymentMethod: row.payment_method ?? 'local',
  isPaid: row.is_paid ?? false,
  paymentClaimedAt: row.payment_claimed_at,
  status: row.status ?? 'active',
  completedAt: row.completed_at,
  cancelledAt: row.cancelled_at,
  cancellationReason: row.cancellation_reason,
  rescheduledAt: row.rescheduled_at ?? null,
  originalDate: row.original_date ?? null,
  originalTime: row.original_time ? row.original_time.slice(0, 5) : null,
  cancelledBy: row.cancelled_by ?? null,
});

const bookingToRow = (booking: Booking): BookingRow => ({
  id: booking.id,
  client_name: booking.clientName,
  client_phone: booking.clientPhone,
  service_id: booking.serviceId,
  barber_id: booking.barberId,
  duration_minutes: booking.durationMinutes,
  date: booking.date,
  time: booking.time,
  created_at: booking.createdAt,
  payment_method: booking.paymentMethod,
  is_paid: booking.isPaid,
  payment_claimed_at: booking.paymentClaimedAt,
  status: booking.status,
  completed_at: booking.completedAt,
  cancelled_at: booking.cancelledAt,
  cancellation_reason: booking.cancellationReason,
  rescheduled_at: booking.rescheduledAt,
  original_date: booking.originalDate,
  original_time: booking.originalTime,
  cancelled_by: booking.cancelledBy,
});

/** Cents -> reais. The database stores integers so no float rounding can alter a Pix charge. */
const rowToService = (row: ServiceRow): Service => ({
  id: row.id,
  name: row.name,
  price: row.price_cents / 100,
  duration: row.duration_minutes,
  description: row.description ?? '',
});

const rowToOverride = (row: OverrideRow): DayScheduleOverride => ({
  date: row.date,
  barberId: row.barber_id ?? SHOP_SCOPE,
  isClosed: row.is_closed,
  startHour: row.start_hour,
  endHour: row.end_hour,
});

const overrideToRow = (override: DayScheduleOverride): OverrideRow => ({
  date: override.date,
  barber_id: override.barberId,
  is_closed: override.isClosed,
  start_hour: override.startHour,
  end_hour: override.endHour,
});

// --- Public data operations --------------------------------------------------------------------

/** Must not exceed the project's PostgREST `max_rows`, or a full page reads as the last one. */
const BOOKINGS_PAGE_SIZE = 1000;

export const supabaseApi = {
  async fetchBookings(): Promise<Booking[]> {
    // Deliberately NOT ordered by barber_id. PostgREST rejects the whole query with a 400 if a
    // column in `order` does not exist, so naming it here would blank the entire booking list on
    // any database that has not had migration 0017 applied — the public calendar would then show
    // every slot as free. `select=*` has no such problem: it returns whatever columns exist, and
    // `rowToBooking` backfills a missing barber to the owner. That keeps a frontend deployed
    // ahead of its migration merely barber-less rather than broken.
    //
    // Paged: PostgREST caps every response at `max_rows` (1000, Supabase's default and ours in
    // config.toml) and truncates SILENTLY. Rows are only removed by the yearly purge, so a busy
    // year outgrows one page — and with ascending order the rows cut off are the furthest-future
    // ones, i.e. exactly the bookings a two-month window adds. Their slots would then render as
    // free. `id` makes the order total so two chairs at the same date/time never straddle a page
    // boundary twice or not at all.
    const rows: BookingRow[] = [];
    for (let offset = 0; ; offset += BOOKINGS_PAGE_SIZE) {
      const response = await request(
        `/bookings?select=*&order=date.asc,time.asc,id.asc&limit=${BOOKINGS_PAGE_SIZE}&offset=${offset}`
      );
      const page = (await response.json()) as BookingRow[];
      rows.push(...page);
      if (page.length < BOOKINGS_PAGE_SIZE) break;
    }
    return rows.map(rowToBooking);
  },

  /**
   * The service catalogue as the database has it — the same rows Pix prices from, so the site
   * can never advertise a price different from the one that gets charged. RLS returns only
   * `active` rows.
   */
  async fetchServices(): Promise<Service[]> {
    // sort_order is the admin panel's display order; id breaks ties deterministically.
    const response = await request('/services?select=*&order=sort_order.asc,id.asc');
    const rows = (await response.json()) as ServiceRow[];
    return rows.map(rowToService);
  },

  async fetchOverrides(): Promise<DayScheduleOverride[]> {
    const response = await request('/day_overrides?select=*');
    const rows = (await response.json()) as OverrideRow[];
    return rows.map(rowToOverride);
  },

  /**
   * The shared site content (owner, carousel, shop info) as the admin last saved it, or null if
   * no admin has saved yet — in which case every device falls back to its identical local
   * defaults, so they still agree.
   */
  async fetchShopContent(): Promise<Partial<ShopContent> | null> {
    const response = await request('/shop_content?select=content&id=eq.default');
    const rows = (await response.json()) as { content: Partial<ShopContent> }[];
    return rows.length > 0 ? rows[0].content : null;
  },

  async insertBooking(booking: Booking): Promise<void> {
    await request('/bookings', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(bookingToRow(booking)),
    });
  },

  async patchBooking(id: string, patch: Partial<Booking>): Promise<void> {
    // Translate only the provided camelCase fields to their snake_case columns.
    const columnMap: Record<string, string> = {
      isPaid: 'is_paid',
      paymentClaimedAt: 'payment_claimed_at',
      status: 'status',
      completedAt: 'completed_at',
      cancelledAt: 'cancelled_at',
      cancellationReason: 'cancellation_reason',
      barberId: 'barber_id',
      date: 'date',
      time: 'time',
      rescheduledAt: 'rescheduled_at',
      originalDate: 'original_date',
      originalTime: 'original_time',
      cancelledBy: 'cancelled_by',
    };

    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      const column = columnMap[key];
      if (column) body[column] = value;
    }
    if (Object.keys(body).length === 0) return;

    await request(`/bookings?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(body),
    });
  },

  async deleteBooking(id: string): Promise<void> {
    await request(`/bookings?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async upsertOverride(override: DayScheduleOverride): Promise<void> {
    await request('/day_overrides', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(overrideToRow(override)),
    });
  },

  /**
   * Both columns are matched: the primary key is (date, barber_id) since 0017, so filtering on
   * the date alone would delete every barber's exception for that day as well as the shop's.
   */
  async deleteOverride(scope: ScheduleScope, date: string): Promise<void> {
    await request(
      `/day_overrides?date=eq.${encodeURIComponent(date)}&barber_id=eq.${encodeURIComponent(scope)}`,
      { method: 'DELETE' }
    );
  },
};
