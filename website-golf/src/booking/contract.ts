import type { Flight, Slot } from './availability.ts';
import type { PriceLine } from './pricing.ts';

// What the website and the server (api/) send each other.

export interface Guest {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  /** ISO 3166 code, e.g. "TH". */
  country: string;
  handicap: string;
  notes: string;
}

/** POST /api/reservations */
export interface ReservationRequest {
  activity: string;
  option: string;
  date: string;
  /** The first (or only) tee time. */
  time: string;
  players: number;
  /** A party bigger than a tee time takes: each group's time and size, adding up to `players`. Left out for one group. */
  flights?: Flight[];
  rentals: Record<string, number>;
  /** Free shuttle pick-up time ("08:00"), or null when the guest makes their own way. */
  transfer: string | null;
  /** The club arranges a private car from `pickupFrom`; the price is agreed with the guest afterwards. */
  privateTransfer: boolean;
  pickupFrom: string;
  /** How much golf they've played, for activities that ask (lessons). */
  experience: string;
  guest: Guest;
  /** Bot traps: a hidden field people never fill, and how long the form took. */
  hp: string;
  elapsedMs: number;
  /** The tagged link (ad or campaign) the guest arrived by in the past 30 days, if any. */
  campaign?: BookingCampaign;
  /** Meta's browser ids — sent only when the guest accepted cookies and the Meta Pixel is on. */
  adMatch?: AdMatch;
}

/** The utm_… tags on the link a guest arrived by, saved with their booking. Empty strings when a tag wasn't there. */
export interface BookingCampaign {
  source: string;
  medium: string;
  campaign: string;
  /** The ad, when the link says (utm_content). */
  content: string;
  term: string;
  /** The page they landed on, e.g. "/book". */
  landing: string;
  /** When they arrived (ISO). */
  at: string;
}

/** Meta's ad-click id (fbc) and browser id (fbp), from its cookies, for reporting a paid booking to Meta. */
export interface AdMatch {
  fbc?: string;
  fbp?: string;
}

/** The booking as saved, priced by the server. */
export interface Reservation {
  ref: string;
  activity: string;
  activityName: string;
  optionLabel: string;
  date: string;
  /** The first (or only) tee time. */
  time: string;
  /** Every group's tee time: one entry unless the party plays in groups. */
  flights: Flight[];
  minutes: number;
  players: number;
  rentals: Record<string, number>;
  transfer: string | null;
  privateTransfer: boolean;
  pickupFrom: string;
  lines: PriceLine[];
  total: number;
  /** What's paid online: the deposit, or the whole price when there's no balance. */
  deposit: number;
  /** Left to pay at the club. */
  balance: number;
  email: string;
  /** Whether the confirmation email went out. */
  emailed: boolean;
  /** Paid on a Payso demo account: nothing was charged. */
  testPayment?: boolean;
}

/** POST /api/reservations: the page to pay on, or null when there's nothing to pay and it's already booked. */
export interface ReservationStarted {
  ref: string;
  key: string;
  webPaymentUrl: string | null;
}

/** GET /api/reservations?ref&key */
export interface ReservationView extends Reservation {
  status: 'pending' | 'confirmed' | 'expired' | 'cancelled';
}

/** GET /api/tee-sheet */
export interface TeeSheetResponse {
  slots: Slot[];
}

export interface ErrorResponse {
  error: string;
  /** `closed`: the day or start has passed, or is too soon to book online. */
  code?: 'taken' | 'closed' | 'invalid' | 'sold_out' | 'unavailable';
}

// ── Events ─────────────────────────────────────────────────────────────────

export interface ScheduleItem {
  time: string;
  text: string;
}

export interface PublicPackage {
  id: string;
  name: string;
  description: string;
  includes: string[];
  price: number;
  maxPerOrder: number;
  /** Places still for sale (0 = sold out). */
  left: number;
}

export interface PublicEvent {
  slug: string;
  title: string;
  tagline: string;
  startsOn: string;
  endsOn: string | null;
  startTime: string | null;
  endTime: string | null;
  description: string;
  highlights: string[];
  schedule: ScheduleItem[];
  coverImage: string | null;
  /** More photos, video files and YouTube links for the event's page, in order. */
  gallery: string[];
  salesOpen: boolean;
  packages: PublicPackage[];
}

/** GET /api/events (list) or /api/events?slug=… (one). `testPayments`: Payso is on a demo account, nothing is charged. */
export interface EventsResponse {
  events: PublicEvent[];
  testPayments: boolean;
}

/** POST /api/event-order */
export interface EventOrderRequest {
  slug: string;
  packageId: string;
  quantity: number;
  guest: Omit<Guest, 'handicap'>;
  hp: string;
  elapsedMs: number;
}
export interface EventOrderStarted {
  ref: string;
  key: string;
  webPaymentUrl: string;
}

export type EventOrderStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'cancelled' | 'refunded';
/** GET /api/event-order?ref&key */
export interface EventOrderView {
  ref: string;
  status: EventOrderStatus;
  eventTitle: string;
  eventSlug: string;
  startsOn: string;
  startTime: string | null;
  endTime: string | null;
  packageName: string;
  quantity: number;
  total: number;
  email: string;
  testPayment: boolean;
}
