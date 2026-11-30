import type { ShopInfo } from '../types';

/** Every bookable slot occupies exactly this many minutes. */
export const SLOT_INTERVAL_MINUTES = 30;

/** Hour of day (24h) after which the current day's finished bookings are purged from the active list. */
export const DAILY_PURGE_HOUR = 22;

/**
 * A barber's daily lunch break. Nothing is bookable inside it, on any day the shop is open.
 *
 * Half-open [startHour, endHour): with a 12–13 break a slot at 12:30 is inside, 13:00 is not.
 * Each barber has their own (see `lunchBreak` in constants/barbers.ts), so the two chairs can eat
 * at different times and the shop never fully stops. It lives in code rather than in `ShopInfo` —
 * the admin's hour editor only exposes opening and closing hours, and a break that changes this
 * rarely doesn't earn a migration plus new controls.
 */
export interface LunchBreak {
  startHour: number;
  endHour: number;
}

/** For a barber id no longer on the roster: the break everyone had before it was per barber. */
export const DEFAULT_LUNCH_BREAK: LunchBreak = { startHour: 12, endHour: 13 };

/** Display form, e.g. "13:00 – 14:00", so UI copy never re-derives it and drifts. */
export const formatLunchBreak = ({ startHour, endHour }: LunchBreak): string =>
  `${minutesToTime(startHour * 60)} – ${minutesToTime(endHour * 60)}`;

/** Converts "09:30" to the number of minutes since midnight (570). */
export const timeToMinutes = (time: string): number => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

/** Converts 570 to "09:30". */
export const minutesToTime = (totalMinutes: number): string => {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
};

/**
 * Does a 30-minute slot marker fall inside the lunch break?
 *
 * Applied to every marker a booking would consume, not just its start, so a 60-min service at
 * 11:30 (which would run to 12:30) is refused rather than quietly eating into the break.
 */
export const isDuringLunchBreak = (time: string, lunchBreak: LunchBreak): boolean => {
  const minutes = timeToMinutes(time);
  return minutes >= lunchBreak.startHour * 60 && minutes < lunchBreak.endHour * 60;
};

/**
 * Builds the day's bookable slots at 30-minute granularity.
 *
 * Each generated slot is an independent unit: booking 09:30 consumes 09:30 alone and
 * leaves 09:00, 10:00 and 10:30 open. The final slot starts one interval before closing
 * time, so a shop open 09:00–18:00 offers 09:00 through 17:30.
 *
 * Slots inside the barber's lunch break are omitted entirely, so with a 13–14 break the grid
 * jumps from 12:30 to 14:00.
 */
export const generateTimeSlots = (
  workingHours: ShopInfo['workingHours'],
  lunchBreak: LunchBreak
): string[] => {
  const openingMinutes = workingHours.start * 60;
  const closingMinutes = workingHours.end * 60;
  const slots: string[] = [];

  for (let m = openingMinutes; m + SLOT_INTERVAL_MINUTES <= closingMinutes; m += SLOT_INTERVAL_MINUTES) {
    const slot = minutesToTime(m);
    if (isDuringLunchBreak(slot, lunchBreak)) continue;
    slots.push(slot);
  }

  return slots;
};

/**
 * A slot is in the past once the clock has reached its starting minute, so a 09:30 slot
 * stops being offered at 09:30 sharp rather than at the top of the next hour.
 */
export const isSlotInPast = (slot: string, referenceDate: Date = new Date()): boolean => {
  const nowMinutes = referenceDate.getHours() * 60 + referenceDate.getMinutes();
  return timeToMinutes(slot) <= nowMinutes;
};

// --- Duration-aware blocking -------------------------------------------------------------------

/**
 * How many consecutive 30-min slots a service consumes.
 * A 60-min service needs 2 slots, a 90-min service 3, a 45-min service (rounded up) 2.
 */
export const slotsRequired = (durationMinutes: number): number =>
  Math.max(1, Math.ceil(durationMinutes / SLOT_INTERVAL_MINUTES));

/**
 * The exact 30-min slot markers a booking occupies. A 60-min service at 13:30 returns
 * ["13:30", "14:00"], so the next free start for anyone else is 14:30.
 */
export const occupiedSlotsFor = (startTime: string, durationMinutes: number): string[] => {
  const start = timeToMinutes(startTime);
  return Array.from({ length: slotsRequired(durationMinutes) }, (_, i) =>
    minutesToTime(start + i * SLOT_INTERVAL_MINUTES)
  );
};

interface RangeAvailabilityArgs {
  startTime: string;
  durationMinutes: number;
  workingHours: ShopInfo['workingHours'];
  /** 30-min slot markers already taken by existing (non-cancelled) bookings that day. */
  occupied: Set<string>;
  /** True only for the day currently being viewed if it is today. */
  isToday: boolean;
  /** The barber's own break. Required, so no caller can silently fall back to someone else's. */
  lunchBreak: LunchBreak;
  now?: Date;
  /**
   * Slot markers to treat as free even if `occupied` has them — namely the booking currently being
   * RESCHEDULED. Without this, a booking always collides with itself: its own current slots are in
   * `occupied` (nothing removed them), so moving it to the same time it already has — or to an
   * overlapping one — would be refused as "taken" by nothing other than itself.
   */
  ignoreSlots?: Set<string>;
}

/**
 * Can a service of the given duration START at `startTime`?
 *
 * It fits only when every slot it would consume (a) ends by closing time, (b) is free of any
 * existing booking (other than one explicitly ignored via `ignoreSlots`), (c) is not already in
 * the past, and (d) does not touch the lunch break. This is what disables 16:30 for a 90-min
 * service when 17:30 is booked, or when the shop closes at 18:00, and what stops a 60-min service
 * starting at 11:30 from running into the break.
 */
export const isRangeAvailable = ({
  startTime,
  durationMinutes,
  workingHours,
  occupied,
  isToday,
  lunchBreak,
  now = new Date(),
  ignoreSlots,
}: RangeAvailabilityArgs): boolean => {
  const slots = occupiedSlotsFor(startTime, durationMinutes);
  const lastSlotStart = timeToMinutes(slots[slots.length - 1]);

  // The final slot must finish within the working window.
  if (lastSlotStart + SLOT_INTERVAL_MINUTES > workingHours.end * 60) return false;

  for (const slot of slots) {
    if (isDuringLunchBreak(slot, lunchBreak)) return false;
    if (occupied.has(slot) && !ignoreSlots?.has(slot)) return false;
    if (isToday && isSlotInPast(slot, now)) return false;
  }

  return true;
};
