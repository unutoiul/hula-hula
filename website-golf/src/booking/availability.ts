import { weekdayIndex, type Activity, type ActivityOption, type ClubSettings } from './config.ts';
import { addDays, daysBetween, durationLabel, fromMinutes, krabiNow, timeLabel, toMinutes } from './dates.ts';

// The tee sheet for one activity on one day, built from the bookings and
// blocked times already in the database and the club's booking rules. The
// same code runs in the browser (staff's "add booking"), on the server (the
// public sheet, and the check before a booking is saved) and in the tests.

/** One start on the sheet. `spotsLeft` is people for the course, bays × capacity on the range. */
export interface Slot {
  time: string;
  capacity: number;
  spotsLeft: number;
  /** Range only: bays free for the whole booked duration. */
  baysLeft?: number;
  /** Staff closed this time (maintenance, a tournament…). */
  blocked?: boolean;
}

/** A booking already on the sheet (not cancelled): its start, how long it runs and how many people. */
export interface SheetBooking {
  time: string;
  minutes: number;
  players: number;
}
/** Staff-blocked starts, from `start` up to (not including) `end`. */
export interface SheetBlock {
  start: string;
  end: string;
}

// ── Big groups ──────────────────────────────────────────────────────────────
// A tee time takes `capacity` people (four on the course). A party bigger than
// that plays in groups, each on its own tee time: nine players pick three
// times and go out 3 + 3 + 3. The booking stays one booking — one guest, one
// payment, one reference — with its groups saved in golf_bookings.flights.

/** One group of a party and its tee time. */
export interface Flight {
  time: string;
  players: number;
}

/** Whether a party this size has to play in groups on several tee times. Not for bays (the range) or private sessions. */
export const playsInGroups = (activity: Pick<Activity, 'units' | 'privateGroup' | 'capacity'>, players: number) =>
  activity.units === 1 && !activity.privateGroup && players > activity.capacity;

/** The fewest tee times a party needs when they're empty. */
export const groupsNeeded = (activity: Pick<Activity, 'capacity'>, players: number) => Math.ceil(players / activity.capacity);

/**
 * Shares a party out over the picked times, as evenly as each time's room
 * allows: nine over three empty times is 3, 3, 3; over times with 1, 4 and 4
 * left it's 1, 4, 4. In the order given. While the times can't hold everyone
 * each is filled to its room, so the counts add up to less than `players`.
 */
export function splitParty(players: number, rooms: number[]): number[] {
  const counts = rooms.map(() => 0);
  for (let left = players; left > 0; left--) {
    let next = -1;
    rooms.forEach((room, i) => {
      if (counts[i] < room && (next < 0 || counts[i] < counts[next])) next = i;
    });
    if (next < 0) break;
    counts[next]++;
  }
  return counts;
}

/**
 * The groups a booking asks for, checked: real, different times in order,
 * each with someone in it, adding up to the party. A request without groups
 * is one group at `time`. Null when they don't add up.
 */
export function readFlights(raw: unknown, time: string, players: number): Flight[] | null {
  if (raw === undefined || raw === null) return [{ time, players }];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > players) return null;
  const flights: Flight[] = [];
  for (const item of raw as { time?: unknown; players?: unknown }[]) {
    const at = typeof item?.time === 'string' ? item.time : '';
    const size = Number(item?.players);
    if (!/^\d\d:\d\d$/.test(at) || !Number.isInteger(size) || size < 1) return null;
    flights.push({ time: at, players: size });
  }
  flights.sort((a, b) => a.time.localeCompare(b.time));
  if (new Set(flights.map((f) => f.time)).size !== flights.length) return null;
  return flights.reduce((sum, f) => sum + f.players, 0) === players ? flights : null;
}

/** Each booking's room on the sheet: a party in groups takes room at each of its tee times. Times as "HH:MM[:SS]". */
export function sheetBookingsOf(
  rows: { start_time: string; minutes: number; players: number; flights?: Flight[] | null }[],
): SheetBooking[] {
  return rows.flatMap((b) =>
    b.flights?.length
      ? b.flights.map((f) => ({ time: f.time.slice(0, 5), minutes: b.minutes, players: f.players }))
      : [{ time: b.start_time.slice(0, 5), minutes: b.minutes, players: b.players }],
  );
}

/** A booking's tee times, one group or several: "8:00 am", or "8:00 am, 8:10 am & 8:20 am". */
export function teeTimesLabel(flights: { time: string }[]): string {
  const times = flights.map((f) => timeLabel(f.time));
  return times.length > 1 ? `${times.slice(0, -1).join(', ')} & ${times.at(-1)}` : (times[0] ?? '');
}

/** The booking rules from the club settings that shape the sheet. */
export interface SheetRules {
  windowDays: number;
  minLeadMinutes: number;
  closedWeekdays: number[];
}
export const rulesFrom = (club: ClubSettings): SheetRules => ({
  windowDays: club.booking.windowDays,
  minLeadMinutes: club.booking.minLeadMinutes,
  closedWeekdays: club.hours.flatMap((day, i) => (day.closed ? [i] : [])),
});

/** The days a booking can be made for: today (Krabi time) up to the booking window. */
export function bookableDays(windowDays: number, now = krabiNow()): string[] {
  return Array.from({ length: windowDays + 1 }, (_, i) => addDays(now.date, i));
}

export function isBookableDay(date: string, windowDays: number, now = krabiNow()): boolean {
  const ahead = daysBetween(now.date, date);
  return ahead >= 0 && ahead <= windowDays;
}

/**
 * Why a start can no longer be booked online — its day has gone, or it starts
 * sooner than the club's lead time — or null while it still can be. Says
 * nothing about how full it is.
 */
export function closedMessage(date: string, time: string, minLeadMinutes: number, now = krabiNow()): string | null {
  if (date < now.date) return 'That day has already passed. Please pick another day.';
  if (date > now.date || toMinutes(time) >= now.minutes + minLeadMinutes) return null;
  return toMinutes(time) <= now.minutes
    ? `${timeLabel(time)} has already gone. Please pick a later time.`
    : `Online booking for ${timeLabel(time)} has closed — we take bookings up to ${durationLabel(minLeadMinutes)} before the start. Please pick a later time.`;
}

/**
 * Every start for an activity, option and day. Online, starts that are past
 * or too soon, and days the club is closed, are left out; staff
 * (`includePast`) see the whole day whatever it is.
 */
export function buildSheet(
  activity: Activity,
  option: ActivityOption,
  date: string,
  bookings: SheetBooking[],
  blocks: SheetBlock[],
  { rules, now = krabiNow(), includePast = false }: { rules: SheetRules; now?: { date: string; minutes: number }; includePast?: boolean },
): Slot[] {
  if (!includePast && (!isBookableDay(date, rules.windowDays, now) || rules.closedWeekdays.includes(weekdayIndex(date)))) return [];
  const earliest = !includePast && date === now.date ? now.minutes + rules.minLeadMinutes : 0;
  const slots: Slot[] = [];
  for (let start = toMinutes(activity.firstStart); start <= toMinutes(option.lastStart); start += activity.interval) {
    if (start < earliest) continue;
    const time = fromMinutes(start);
    const blocked = blocks.some((b) => toMinutes(b.start) <= start && start < toMinutes(b.end));

    if (activity.units > 1) {
      // A bay is free for the booking only if one is free in every hour it covers.
      const hours = Array.from({ length: Math.ceil(option.minutes / 60) }, (_, i) => start + i * 60);
      const busiest = Math.max(
        ...hours.map((hour) => bookings.filter((b) => toMinutes(b.time) <= hour && hour < toMinutes(b.time) + b.minutes).length),
      );
      const baysLeft = blocked ? 0 : Math.max(0, activity.units - busiest);
      slots.push({ time, capacity: activity.capacity, spotsLeft: baysLeft * activity.capacity, baysLeft, ...(blocked && { blocked }) });
      continue;
    }

    const here = bookings.filter((b) => b.time === time);
    const booked = here.reduce((sum, b) => sum + b.players, 0);
    const full = blocked || (activity.privateGroup ? here.length > 0 : booked >= activity.capacity);
    slots.push({
      time,
      capacity: activity.capacity,
      spotsLeft: full ? 0 : Math.max(0, activity.capacity - booked),
      ...(blocked && { blocked }),
    });
  }
  return slots;
}

/** Whether a group of `players` fits in a slot (a whole bay on the range). */
export const fits = (slot: Slot, players: number) => (slot.baysLeft !== undefined ? slot.baysLeft > 0 : slot.spotsLeft >= players);

export type DayPart = 'morning' | 'midday' | 'afternoon';
export const DAY_PARTS: { id: DayPart; label: string; hint: string }[] = [
  { id: 'morning', label: 'Morning', hint: 'before 11' },
  { id: 'midday', label: 'Midday', hint: '11 – 2' },
  { id: 'afternoon', label: 'Afternoon', hint: 'from 2' },
];
export function dayPartOf(time: string): DayPart {
  const minutes = toMinutes(time);
  return minutes < 11 * 60 ? 'morning' : minutes < 14 * 60 ? 'midday' : 'afternoon';
}
