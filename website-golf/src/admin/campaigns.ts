import type { BookingCampaign } from '../booking/contract.ts';
import { addDays, krabiNow } from '../booking/dates.ts';
import { onlineAmount, type SavedBooking } from '../booking/pricing.ts';

// Adding up online bookings by the campaign and ad they came from
// (golf_bookings.campaign, from the utm_… tags on the guest's link).

const SOURCES: Record<string, string> = { facebook: 'Facebook', fb: 'Facebook', instagram: 'Instagram', ig: 'Instagram', google: 'Google' };

export const sourceName = (source: string) =>
  SOURCES[source.toLowerCase()] ?? (source ? source.charAt(0).toUpperCase() + source.slice(1) : 'Unknown');

/** "Facebook · Golf - Dec · ad Video 1", for a booking. */
export const campaignLabel = (c: BookingCampaign) =>
  [sourceName(c.source), c.campaign || '(no campaign name)', c.content && `ad ${c.content}`].filter(Boolean).join(' · ');

export interface Tally {
  bookings: number;
  players: number;
  /** What the bookings are worth (their totals). */
  value: number;
  /** Paid online so far (deposits and full payments). */
  paidOnline: number;
}

export interface CampaignTotal extends Tally {
  source: string;
  campaign: string;
  ads: (Tally & { ad: string })[];
}

type Counted = SavedBooking & { players: number; campaign?: BookingCampaign | null };

const empty = (): Tally => ({ bookings: 0, players: 0, value: 0, paidOnline: 0 });
const add = (t: Tally, b: Counted) => {
  t.bookings++;
  t.players += b.players;
  t.value += b.total;
  t.paidOnline += b.paid_at ? onlineAmount(b) : 0;
};

/** Bookings grouped by source and campaign, then by ad; most bookings first. */
export function campaignTotals(bookings: Counted[]): CampaignTotal[] {
  const byCampaign = new Map<string, CampaignTotal>();
  for (const b of bookings) {
    if (!b.campaign) continue;
    const source = sourceName(b.campaign.source);
    const key = `${source}\u0000${b.campaign.campaign}`;
    let row = byCampaign.get(key);
    if (!row) byCampaign.set(key, (row = { source, campaign: b.campaign.campaign, ...empty(), ads: [] }));
    add(row, b);
    let ad = row.ads.find((a) => a.ad === b.campaign!.content);
    if (!ad) row.ads.push((ad = { ad: b.campaign.content, ...empty() }));
    add(ad, b);
  }
  const rows = [...byCampaign.values()];
  for (const row of rows) row.ads.sort((a, b) => b.bookings - a.bookings || a.ad.localeCompare(b.ad));
  return rows.sort((a, b) => b.bookings - a.bookings || a.campaign.localeCompare(b.campaign));
}

export type Period = '30d' | 'month' | 'last-month' | 'all';

/** Where a period starts and ends (booked at, Krabi time); null for no limit. */
export function periodRange(period: Period, now = new Date()): { from: string | null; to: string | null } {
  const today = krabiNow(now).date;
  const monthStart = `${today.slice(0, 7)}-01`;
  const at = (date: string) => `${date}T00:00:00+07:00`;
  switch (period) {
    case '30d':
      return { from: at(addDays(today, -29)), to: null };
    case 'month':
      return { from: at(monthStart), to: null };
    case 'last-month':
      return { from: at(`${addDays(monthStart, -1).slice(0, 7)}-01`), to: at(monthStart) };
    default:
      return { from: null, to: null };
  }
}
