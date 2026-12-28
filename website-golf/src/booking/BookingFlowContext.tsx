import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { bookingCampaign } from '../campaign';
import { useSite } from '../context/SiteDataContext';
import { adMatch } from '../metaPixel';
import { createReservation, ApiError, type Guest, type ReservationStarted } from './api';
import { isBookableDay, type Flight } from './availability';
import { findActivity, onlineActivities, pickupFor, rentalsFor, type Activity, type ActivityOption, type SiteData } from './config';
import { isISODate, krabiNow } from './dates';
import { depositFor, priceLines, totalOf, type PriceLine } from './pricing';
import { normaliseRentalSelection } from './rentals';

// The booking in progress, shared by every step: what's being booked and when,
// the picked time (or a big party's tee times, one per group) and how long
// it's held, extras and the guest's details. Kept
// in this tab's sessionStorage, so a reload carries on where it was and closing
// the tab forgets it. Activities, prices and rules are the live ones staff set
// in /admin (useSite).

export interface Search {
  activity: string;
  option: string;
  date: string;
  players: number;
}
export interface Extras {
  rentals: Record<string, number>;
  transfer: string | null;
  privateTransfer: boolean;
  pickupFrom: string;
  experience: string;
}
export type GuestForm = Guest & { acceptedPolicies: boolean };

interface FlowState {
  search: Search;
  /** The picked tee time as one group, or a big party's groups so far, in time order. Empty: nothing picked. */
  flights: Flight[];
  heldUntil: number | null;
  extras: Extras;
  guest: GuestForm;
}

const STORE = 'hhg-booking';
const emptyExtras: Extras = { rentals: {}, transfer: null, privateTransfer: false, pickupFrom: '', experience: '' };
const emptyGuest: GuestForm = {
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  country: '',
  handicap: '',
  notes: '',
  acceptedPolicies: false,
};

/** A search from a link (/book?activity=footgolf&option=18&date=…&players=3), with anything unknown dropped. */
export function searchFromQuery(query: URLSearchParams): Partial<Search> {
  const found: Partial<Search> = {};
  if (query.get('activity')) found.activity = query.get('activity')!;
  if (query.get('option')) found.option = query.get('option')!;
  const date = query.get('date');
  if (isISODate(date)) found.date = date;
  const players = Number(query.get('players'));
  if (Number.isInteger(players) && players > 0) found.players = players;
  return found;
}

/** Keeps a search valid: a live activity and one of its options, players within the group size, a bookable day. */
export function normalise(search: Partial<Search>, site: SiteData): Search {
  const online = onlineActivities(site);
  const activity = findActivity({ activities: online }, search.activity ?? '') ?? online[0];
  const option = activity.options.some((o) => o.id === search.option) ? search.option! : activity.options[0].id;
  const players = Math.min(activity.maxPlayers, Math.max(activity.minPlayers, search.players ?? 2));
  const date = search.date && isBookableDay(search.date, site.club.booking.windowDays) ? search.date : krabiNow().date;
  return { activity: activity.id, option, date, players };
}

export const bookHref = (search: Partial<Search>) => {
  const params = new URLSearchParams(
    Object.entries(search)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  );
  return `/book${params.size ? `?${params}` : ''}`;
};

function load(site: SiteData): FlowState {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE) ?? 'null') as (FlowState & { time?: string | null }) | null;
    if (saved?.search) {
      const held = !!saved.heldUntil && saved.heldUntil > Date.now();
      // Saved before parties could play in groups: one time.
      const flights = Array.isArray(saved.flights)
        ? saved.flights
        : saved.time
          ? [{ time: saved.time, players: saved.search.players }]
          : [];
      const { time: _old, ...rest } = saved;
      return { ...rest, search: normalise(saved.search, site), heldUntil: held ? saved.heldUntil : null, flights: held ? flights : [] };
    }
  } catch {
    /* start fresh */
  }
  return { search: normalise({}, site), flights: [], heldUntil: null, extras: emptyExtras, guest: emptyGuest };
}

interface BookingFlow extends FlowState {
  /** The first (or only) picked tee time. */
  time: string | null;
  /** Everyone in the party has a tee time. */
  ready: boolean;
  activity: Activity;
  option: ActivityOption;
  lines: PriceLine[];
  total: number;
  /** What's paid online to book; the rest of the total is paid at the club. */
  deposit: number;
  /** Set when a held time ran out, until the guest picks another. */
  holdExpired: boolean;
  setSearch: (change: Partial<Search>) => void;
  selectTime: (time: string) => void;
  /** A big party's tee times, each with its group: what's picked so far, held together. */
  selectFlights: (flights: Flight[]) => void;
  releaseTime: () => void;
  updateExtras: (change: Partial<Extras>) => void;
  updateGuest: (change: Partial<GuestForm>) => void;
  confirm: (meta: { hp: string; elapsedMs: number }) => Promise<{ error: string; taken?: boolean } | ReservationStarted>;
  startOver: () => void;
  /** Once it's booked, the guest's details don't need to stay in the browser. */
  forgetGuest: () => void;
}

const BookingFlowContext = createContext<BookingFlow | null>(null);

/** Render only once the live site data is in (BookingApp waits for it). */
export function BookingFlowProvider({ initial, children }: { initial: Partial<Search>; children: ReactNode }) {
  const site = useSite();
  const [state, setState] = useState<FlowState>(() => {
    const loaded = load(site);
    // A link's search wins over the one saved in this tab.
    if (!Object.keys(initial).length) return loaded;
    const search = normalise({ ...loaded.search, ...initial }, site);
    const same = (Object.keys(search) as (keyof Search)[]).every((k) => search[k] === loaded.search[k]);
    return same ? loaded : { ...loaded, search, flights: [], heldUntil: null };
  });
  const [holdExpired, setHoldExpired] = useState(false);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORE, JSON.stringify(state));
    } catch {
      /* still works for this page view */
    }
  }, [state]);

  // Let the time go when its hold runs out.
  useEffect(() => {
    if (!state.heldUntil) return;
    const id = window.setTimeout(
      () => {
        setState((s) => ({ ...s, flights: [], heldUntil: null }));
        setHoldExpired(true);
      },
      Math.max(0, state.heldUntil - Date.now()),
    );
    return () => window.clearTimeout(id);
  }, [state.heldUntil]);

  const time = state.flights[0]?.time ?? null;
  const ready = state.flights.length > 0 && state.flights.reduce((sum, f) => sum + f.players, 0) === state.search.players;

  const online = onlineActivities(site);
  const activity = findActivity({ activities: online }, state.search.activity) ?? online[0];
  const option = activity.options.find((o) => o.id === state.search.option) ?? activity.options[0];

  const setSearch = useCallback(
    (change: Partial<Search>) =>
      setState((s) => {
        const search = normalise({ ...s.search, ...change }, site);
        const changedActivity = search.activity !== s.search.activity;
        // A different activity, option, day or group size means picking a time again.
        return { ...s, search, flights: [], heldUntil: null, extras: changedActivity ? emptyExtras : { ...s.extras, transfer: null } };
      }),
    [site],
  );

  const selectFlights = useCallback(
    (picked: Flight[]) => {
      const flights = [...picked].sort((a, b) => a.time.localeCompare(b.time));
      const first = flights[0]?.time;
      setHoldExpired(false);
      setState((s) => ({
        ...s,
        flights,
        heldUntil: first ? Date.now() + site.club.booking.holdMinutes * 60_000 : null,
        // The shuttle goes with the first tee time.
        extras: {
          ...s.extras,
          transfer: first && s.extras.transfer && pickupFor(first, site.club) === s.extras.transfer ? s.extras.transfer : null,
        },
      }));
    },
    [site],
  );
  const selectTime = useCallback(
    (time: string) => selectFlights([{ time, players: state.search.players }]),
    [selectFlights, state.search.players],
  );
  const releaseTime = useCallback(() => setState((s) => ({ ...s, flights: [], heldUntil: null })), []);
  const updateExtras = useCallback((change: Partial<Extras>) => setState((s) => ({ ...s, extras: { ...s.extras, ...change } })), []);
  const updateGuest = useCallback((change: Partial<GuestForm>) => setState((s) => ({ ...s, guest: { ...s.guest, ...change } })), []);
  const startOver = useCallback(() => setState((s) => ({ ...s, flights: [], heldUntil: null, extras: emptyExtras })), []);
  const forgetGuest = useCallback(
    () => setState((s) => ({ ...s, flights: [], heldUntil: null, extras: emptyExtras, guest: emptyGuest })),
    [],
  );

  // Equipment types have independent allowances; alternatives can share one.
  const rentals = useMemo(
    () => normaliseRentalSelection(rentalsFor(activity, site.rentals), state.search.players, state.extras.rentals),
    [activity, site.rentals, state.extras.rentals, state.search.players],
  );
  const lines = useMemo(
    () => priceLines(activity, option, state.search.players, rentals, site.rentals),
    [activity, option, state.search.players, rentals, site.rentals],
  );

  const confirm = useCallback(
    async ({ hp, elapsedMs }: { hp: string; elapsedMs: number }) => {
      if (!ready) return { error: 'Please pick a time first.' };
      try {
        const { acceptedPolicies: _accepted, ...guest } = state.guest;
        return await createReservation({
          ...state.search,
          time: state.flights[0].time,
          ...(state.flights.length > 1 && { flights: state.flights }),
          rentals,
          transfer: state.extras.transfer,
          privateTransfer: !!state.extras.privateTransfer,
          pickupFrom: state.extras.transfer || state.extras.privateTransfer ? state.extras.pickupFrom.trim() : '',
          experience: state.extras.experience,
          guest,
          hp,
          elapsedMs,
          campaign: bookingCampaign(),
          adMatch: adMatch(),
        });
      } catch (error) {
        return {
          error: error instanceof ApiError ? error.message : 'We couldn’t reach the booking system. Please try again, or WhatsApp us.',
          taken: error instanceof ApiError && (error.code === 'taken' || error.code === 'closed'),
        };
      }
    },
    [state, rentals, ready],
  );

  const total = totalOf(lines);
  const value: BookingFlow = {
    ...state,
    time,
    ready,
    extras: { ...state.extras, rentals },
    activity,
    option,
    lines,
    total,
    deposit: depositFor(activity, state.search.players, total),
    holdExpired,
    setSearch,
    selectTime,
    selectFlights,
    releaseTime,
    updateExtras,
    updateGuest,
    confirm,
    startOver,
    forgetGuest,
  };
  return <BookingFlowContext.Provider value={value}>{children}</BookingFlowContext.Provider>;
}

export function useBookingFlow(): BookingFlow {
  const flow = useContext(BookingFlowContext);
  if (!flow) throw new Error('useBookingFlow must be used inside BookingFlowProvider');
  return flow;
}

/** Seconds left on the hold, ticking once a second (null when nothing's held). */
export function useHoldSecondsLeft(): number | null {
  const { heldUntil } = useBookingFlow();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!heldUntil) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [heldUntil]);
  return heldUntil ? Math.max(0, Math.ceil((heldUntil - now) / 1000)) : null;
}
