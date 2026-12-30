import type { BookingStatusResponse } from '../../shared/bookingContract';

// Mirai metasearch (Google hotel search → /book?checkIn=…&checkOut=…&adults=…&children=…).
// Mirai's tracking script attributes a booking to the Google click from this
// "purchase" event in window.dataLayer, in the shape Mirai asked for. It's
// pushed once per booking: a mark in localStorage keeps a reload or a later
// visit to /book/confirmation from counting the same booking again (and the
// confirmation only opens in the browser that booked — the key that unlocks
// it is never emailed). No guest details are sent.

declare global {
  interface Window {
    dataLayer?: unknown[];
  }
}

const SENT_KEY = (ref: string) => `hh-purchase-sent:${ref}`;
// For a browser that won't store anything: at least this page won't push twice.
const sentThisPage = new Set<string>();

function alreadySent(ref: string) {
  if (sentThisPage.has(ref)) return true;
  try {
    return window.localStorage.getItem(SENT_KEY(ref)) !== null;
  } catch {
    return false;
  }
}

function markSent(ref: string) {
  sentThisPage.add(ref);
  try {
    window.localStorage.setItem(SENT_KEY(ref), new Date().toISOString());
  } catch {
    /* private mode */
  }
}

/** Call when the confirmation page has the booking's status; pushes only a confirmed booking, and only once. */
export function pushPurchase(booking: BookingStatusResponse) {
  if (booking.status !== 'confirmed' || alreadySent(booking.ref)) return;
  markSent(booking.ref);
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({
    event: 'purchase',
    ecommerce: {
      transaction_id: booking.ref,
      // The whole stay, taxes and fees included — not what was paid today.
      value: Math.round(booking.total * 100) / 100,
      currency: booking.currency,
      check_in: booking.checkIn,
      check_out: booking.checkOut,
      rooms: booking.lines.reduce((sum, line) => sum + line.quantity, 0),
    },
  });
}
