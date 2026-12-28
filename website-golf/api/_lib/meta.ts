import type { AdMatch, BookingCampaign } from '../../src/booking/contract.ts';
import { sha256Hex } from './ids.ts';

// Meta (Facebook) ads: which campaign a booking came from, and the Conversions
// API, which tells Meta about each paid website booking from here rather than
// from the guest's browser — so ad blockers don't hide it and the private
// booking link never reaches Meta. Purchases are only reported for guests who
// accepted cookies (the browser sends adMatch only then).
//
//   META_CAPI_TOKEN       Events Manager → the pixel → Settings → Conversions API
//                         → Generate access token. Without it nothing is sent.
//   META_PIXEL_ID         the pixel's ID; defaults to VITE_META_PIXEL_ID (the
//                         same ID, which also switches the Pixel on in the browser)
//   META_TEST_EVENT_CODE  optional: from Events Manager → Test events, to watch
//                         bookings arrive there while testing. Remove it after.
//   META_GRAPH_VERSION    optional, default v24.0

/** Meta's ids for one booking, kept only until its purchase has been reported. */
export interface AdMatchRow extends AdMatch {
  ip?: string;
  ua?: string;
}

/** What's needed from a booking to report it. */
export interface PurchaseBooking {
  ref: string;
  activity: string;
  players: number;
  total: number;
  email: string;
  phone: string;
  first_name: string;
  last_name: string;
  country: string;
}

const pixelId = () => (process.env.META_PIXEL_ID || process.env.VITE_META_PIXEL_ID || '').trim();
export const metaConfigured = () => !!pixelId() && !!process.env.META_CAPI_TOKEN?.trim();

const TAG_MAX = 100;
const CONTROL = /[\u0000-\u001f\u007f]/g;
const tag = (value: unknown, max = TAG_MAX) => (typeof value === 'string' ? value.replace(CONTROL, '').trim().slice(0, max) : '');

/** The campaign the browser says the guest arrived by, cleaned up; null when there's nothing to say. */
export function readCampaign(value: unknown, now = Date.now()): BookingCampaign | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const campaign: BookingCampaign = {
    source: tag(v.source),
    medium: tag(v.medium),
    campaign: tag(v.campaign),
    content: tag(v.content),
    term: tag(v.term),
    landing: tag(v.landing, 200).startsWith('/') ? tag(v.landing, 200) : '',
    at: '',
  };
  if (!campaign.source && !campaign.campaign) return null;
  const at = Date.parse(tag(v.at, 40));
  // Within the 30 days the browser keeps it (and a day's slack for a wrong clock).
  campaign.at = new Date(Number.isFinite(at) && at < now + 86_400_000 && at > now - 31 * 86_400_000 ? at : now).toISOString();
  return campaign;
}

/** Meta's ids from the browser plus this request's IP address and browser — null unless the guest accepted cookies and the Conversions API is set up. */
export function readAdMatch(value: unknown, headers: Record<string, string | string[] | undefined>): AdMatchRow | null {
  if (!metaConfigured() || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const header = (name: string) => {
    const h = headers[name];
    return (Array.isArray(h) ? h[0] : h) ?? '';
  };
  const fbc = tag(v.fbc, 700);
  const fbp = tag(v.fbp, 80);
  const ip = header('x-forwarded-for').split(',')[0].trim();
  const ua = header('user-agent').replace(CONTROL, '').slice(0, 500);
  return {
    ...(/^fb\.\d\.\d{10,16}\.[^\s;,]{1,600}$/.test(fbc) && { fbc }),
    ...(/^fb\.\d\.\d{10,16}\.\d{1,30}$/.test(fbp) && { fbp }),
    ...(/^[\da-fA-F:.]{3,45}$/.test(ip) && { ip }),
    ...(ua && { ua }),
  };
}

const hash = (value: string) => (value ? [sha256Hex(value)] : undefined);

/** Meta wants the country code in a phone number: only one typed with + or 00 has it for sure. */
export function phoneForMeta(phone: string): string {
  const trimmed = phone.trim();
  if (!/^(\+|00)/.test(trimmed)) return '';
  const digits = trimmed.replace(/\D/g, '').replace(/^00/, '');
  return digits.length >= 8 ? digits : '';
}

const nameForMeta = (name: string) => name.toLowerCase().replace(/[\s\p{P}]/gu, '');

/** A Conversions API Purchase for a booking: what Ads Manager counts as a result. Personal details go hashed, as Meta asks. */
export function purchaseEvent(b: PurchaseBooking, match: AdMatchRow, activityName: string, siteUrl: string, now = Date.now()) {
  const userData = Object.fromEntries(
    Object.entries({
      em: hash(b.email.trim().toLowerCase()),
      ph: hash(phoneForMeta(b.phone)),
      fn: hash(nameForMeta(b.first_name)),
      ln: hash(nameForMeta(b.last_name)),
      country: hash(/^[A-Za-z]{2}$/.test(b.country) ? b.country.toLowerCase() : ''),
      client_ip_address: match.ip,
      client_user_agent: match.ua,
      fbc: match.fbc,
      fbp: match.fbp,
    }).filter(([, value]) => value !== undefined),
  );
  return {
    event_name: 'Purchase',
    event_time: Math.floor(now / 1000),
    // The same booking can't be counted twice.
    event_id: `golf-booking-${b.ref}`,
    action_source: 'website',
    event_source_url: `${siteUrl.replace(/\/$/, '')}/book`,
    user_data: userData,
    custom_data: {
      currency: 'THB',
      value: b.total,
      order_id: b.ref,
      content_ids: [b.activity],
      content_name: activityName,
      content_type: 'product',
      num_items: b.players,
    },
  };
}

/** Sends events to Meta. The token goes in the body, so it never shows in a URL or a log. */
export async function sendToMeta(events: ReturnType<typeof purchaseEvent>[]) {
  const version = process.env.META_GRAPH_VERSION?.trim() || 'v24.0';
  const testCode = process.env.META_TEST_EVENT_CODE?.trim();
  const response = await fetch(`https://graph.facebook.com/${version}/${pixelId()}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data: events,
      access_token: process.env.META_CAPI_TOKEN?.trim(),
      ...(testCode && { test_event_code: testCode }),
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Meta Conversions API ${response.status}: ${(await response.text()).slice(0, 300)}`);
}
