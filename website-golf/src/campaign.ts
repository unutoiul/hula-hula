import type { BookingCampaign } from './booking/contract';

// Which ad or campaign brought a guest here, from the utm_… tags on the link
// they arrived by (Facebook ads add them through each ad's URL parameters, and
// Meta adds its own fbclid). Read once on arrival, from main.tsx, before the
// booking pages tidy their address; the last tagged visit in the past 30 days
// is sent with a booking, so /admin can show and add up where bookings came
// from. Only the tags are kept, in this browser — nothing about the visitor.
const STORAGE_KEY = 'hulahula-golf-campaign';
const KEEP_MS = 30 * 24 * 60 * 60_000;
const TAGS = ['source', 'medium', 'campaign', 'content', 'term'] as const;

interface Stored extends BookingCampaign {
  /** Meta's click id, for its fbc; only ever sent to Meta when cookies were accepted. */
  fbclid: string;
}

const clip = (value: string | null, max = 100) => (value ?? '').trim().slice(0, max);

export function captureCampaign() {
  const { pathname, search } = window.location;
  if (pathname.startsWith('/admin')) return;
  const query = new URLSearchParams(search);
  const fbclid = clip(query.get('fbclid'), 500);
  const tag = (name: (typeof TAGS)[number]) => clip(query.get(`utm_${name}`));
  if (!fbclid && !TAGS.some((name) => tag(name))) return;
  const stored: Stored = {
    // Meta's click id without tags still says it came from Facebook.
    source: tag('source') || (fbclid ? 'facebook' : ''),
    medium: tag('medium'),
    campaign: tag('campaign'),
    content: tag('content'),
    term: tag('term'),
    landing: pathname.slice(0, 200),
    at: new Date().toISOString(),
    fbclid,
  };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Private mode or storage full: the booking just won't say where it came from.
  }
}

function read(): Stored | null {
  try {
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Stored | null;
    return stored && typeof stored === 'object' && Date.now() - Date.parse(stored.at) < KEEP_MS ? stored : null;
  } catch {
    return null;
  }
}

/** What to save with a booking: the campaign the guest last arrived by, if it was in the past 30 days. */
export function bookingCampaign(): BookingCampaign | undefined {
  const stored = read();
  if (!stored) return undefined;
  const { fbclid: _click, ...campaign } = stored;
  return campaign;
}

/** The last Facebook ad click (its id and when), for Meta's fbc. */
export function lastAdClick(): { fbclid: string; at: number } | null {
  const stored = read();
  return stored?.fbclid ? { fbclid: stored.fbclid, at: Date.parse(stored.at) } : null;
}
