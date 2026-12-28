import type { VercelRequest, VercelResponse } from '@vercel/node';
import { buildSheet, closedMessage, fits, isBookableDay, playsInGroups, readFlights, rulesFrom } from '../src/booking/availability.ts';
import { contactLinks, EXPERIENCE_LEVELS, findActivity, pickupFor, rentalsFor } from '../src/booking/config.ts';
import type { ErrorResponse, Guest, ReservationStarted } from '../src/booking/contract.ts';
import { isISODate, timeLabel } from '../src/booking/dates.ts';
import { depositFor, priceLines, totalOf } from '../src/booking/pricing.ts';
import { normaliseRentalSelection, rentalSelectionError } from '../src/booking/rentals.ts';
import { DbError, rest } from './_lib/db.ts';
import { allowMethods, queryString, readJsonBody, siteUrl } from './_lib/http.ts';
import { ACCESS_KEY_PATTERN, BOOKING_REF_PATTERN, invoiceNoFor, newAccessKey, sameHash, sha256Hex } from './_lib/ids.ts';
import { createPayment, customerEmailFor, isConfigured as paymentConfigured, isTestMode } from './_lib/payso.ts';
import { readAdMatch, readCampaign } from './_lib/meta.ts';
import { loadDay } from './_lib/sheet.ts';
import { loadSite } from './_lib/site.ts';
import { confirmBookingPayment, getBooking, reportPurchase, sendBookingEmails, updateBookings, viewOf } from './_lib/teeTimes.ts';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^[+()\d\s.-]{6,30}$/;
const HOLD_MINUTES = 20;
const INQUIRY_EVERY_MS = 5_000;

// /api/reservations
//   POST — books a tee time. Everything the browser sends is checked again
//          here against the club's current settings and priced here (never
//          trusted from the page), then saved through golf_book(), which takes
//          the last place atomically and holds it for HOLD_MINUTES while the
//          guest pays the activity's deposit on Payso's page; the rest is paid
//          at the club. Something with nothing to pay is booked straight away.
//   GET ?ref&key — the booking for /book/confirmation. While it's pending this
//          asks Payso directly (at most every few seconds), so a confirmation
//          never depends on Payso's notification arriving.
// The guest and the club are emailed once it's confirmed, from the Resend
// templates in emails/ (RESEND_API_KEY; `npm run email:publish`).
// GOLF_EMAIL_FROM (an address on a domain verified in Resend), GOLF_BOOKINGS_TO
// (default the club's email from its settings), GOLF_BOOKINGS_BCC and SITE_URL
// are optional overrides.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!allowMethods(req, res, ['GET', 'POST'])) return;
  res.setHeader('Cache-Control', 'no-store');
  return req.method === 'POST' ? book(req, res) : status(req, res);
}

async function book(req: VercelRequest, res: VercelResponse) {
  const fail = (code: number, error: string, kind?: ErrorResponse['code']) =>
    res.status(code).json({ error, ...(kind && { code: kind }) } satisfies ErrorResponse);

  const body = readJsonBody(req);
  if (body.hp) return fail(400, 'Please try again.');
  // Timed in the browser, so a guest's clock being off doesn't matter.
  if (typeof body.elapsedMs === 'number' && body.elapsedMs < 3000) return fail(429, 'Please wait a few seconds and try again.');

  const site = await loadSite();
  const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  // Only what's switched on for online booking; the others are booked by message.
  const found = findActivity(site, text(body.activity, 40));
  const activity = found?.bookOnline ? found : undefined;
  const option = activity?.options.find((o) => o.id === text(body.option, 10));
  const date = text(body.date, 10);
  const players = Number(body.players);
  // One group, or a big party's groups on several tee times; the first is the booking's start.
  const flights = Number.isInteger(players) && players > 0 ? readFlights(body.flights, text(body.time, 5), players) : null;
  const time = flights?.[0].time ?? '';
  // Usually a page left open while the start, or the whole day, went by.
  const closed = isISODate(date) && /^\d\d:\d\d$/.test(time) ? closedMessage(date, time, site.club.booking.minLeadMinutes) : null;
  if (closed) return fail(409, closed, 'closed');
  if (
    !activity ||
    !option ||
    !flights ||
    !isISODate(date) ||
    !isBookableDay(date, site.club.booking.windowDays) ||
    !/^\d\d:\d\d$/.test(time) ||
    players < activity.minPlayers ||
    players > activity.maxPlayers ||
    (flights.length > 1 && (!playsInGroups(activity, players) || flights.some((f) => f.players > activity.capacity)))
  ) {
    return fail(400, 'Something about this booking doesn’t add up. Please pick your time again.', 'invalid');
  }
  const grouped = flights.length > 1;

  const g = (body.guest ?? {}) as Record<string, unknown>;
  const guest: Guest = {
    firstName: text(g.firstName, 60),
    lastName: text(g.lastName, 60),
    email: text(g.email, 120).toLowerCase(),
    phone: text(g.phone, 30),
    country: text(g.country, 2).toUpperCase(),
    handicap: activity.askHandicap ? text(g.handicap, 5) : '',
    notes: text(g.notes, 1000),
  };
  if (!guest.firstName || !guest.lastName || !EMAIL.test(guest.email) || !PHONE.test(guest.phone) || !/^[A-Z]{2}$/.test(guest.country)) {
    return fail(400, 'Please check your name, email, phone and country.', 'invalid');
  }

  // Validate against this sport?s live equipment and per-type quantity limits.
  const sentRentals = body.rentals ?? {};
  if (typeof sentRentals !== 'object' || Array.isArray(sentRentals)) return fail(400, 'Please choose your equipment again.', 'invalid');
  const offered = rentalsFor(activity, site.rentals);
  const rentalError = rentalSelectionError(offered, players, sentRentals as Record<string, unknown>);
  if (rentalError) return fail(400, rentalError, 'invalid');
  const rentals = normaliseRentalSelection(offered, players, sentRentals as Record<string, number>);

  const privateTransfer = body.privateTransfer === true;
  const transfer = privateTransfer ? null : text(body.transfer, 5) || null;
  const pickupFrom = text(body.pickupFrom, 160);
  if (transfer && transfer !== pickupFor(time, site.club)) return fail(400, 'Please check the shuttle pick-up.', 'invalid');
  if ((transfer || privateTransfer) && !pickupFrom) return fail(400, 'Please tell us where to pick you up.', 'invalid');
  const experience = activity.askExperience && EXPERIENCE_LEVELS.includes(text(body.experience, 60)) ? text(body.experience, 60) : '';
  // Which ad or campaign it came from, and (cookies accepted) Meta's ids for reporting it once paid.
  const campaign = readCampaign(body.campaign);
  const adMatch = readAdMatch(body.adMatch, req.headers);

  try {
    // Real starts on the day's sheet, each still with room for its group (golf_book() checks again, atomically).
    const { bookings, blocks } = await loadDay(activity.id, date);
    const sheet = buildSheet(activity, option, date, bookings, blocks, { rules: rulesFrom(site.club) });
    const gone = flights.find((f) => {
      const slot = sheet.find((s) => s.time === f.time);
      return !slot || (grouped ? slot.spotsLeft < f.players : !fits(slot, players));
    });
    if (gone)
      return fail(
        409,
        grouped
          ? `Sorry — ${timeLabel(gone.time)} was just taken. Please pick your tee times again.`
          : 'Sorry — that time was just taken. Please pick another.',
        'taken',
      );

    const lines = priceLines(activity, option, players, rentals, site.rentals);
    const total = totalOf(lines);
    const deposit = depositFor(activity, players, total);
    const needsPayment = deposit > 0;
    if (needsPayment && !paymentConfigured())
      return fail(503, 'Online payment isn’t switched on yet — please WhatsApp us and we’ll book you in.', 'unavailable');

    const ref = await rest<string>('/rpc/golf_book', {
      method: 'POST',
      body: {
        p_booking: {
          activity: activity.id,
          option: option.id,
          play_date: date,
          start_time: time,
          minutes: option.minutes,
          players,
          ...(grouped && { flights }),
          rentals,
          transfer,
          pickup_from: transfer || privateTransfer ? pickupFrom : '',
          experience,
          first_name: guest.firstName,
          last_name: guest.lastName,
          email: guest.email,
          phone: guest.phone,
          country: guest.country,
          handicap: guest.handicap,
          notes: guest.notes,
          lines,
          total,
          source: 'online',
          ...(needsPayment && { status: 'pending', expires_at: new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString(), deposit }),
        },
        p_capacity: activity.capacity,
        p_units: activity.units,
        p_private: activity.privateGroup,
        p_force: false,
      },
    });

    const origin = siteUrl(req);
    const key = newAccessKey();
    const invoiceNo = invoiceNoFor(ref);
    const [saved] = await updateBookings(`ref=eq.${ref}`, {
      access_key_hash: sha256Hex(key),
      ...(needsPayment && { invoice_no: invoiceNo, test_payment: isTestMode() }),
    });
    // On its own, so a problem with it never stops the booking.
    const tracking = { ...(campaign && { campaign }), ...(adMatch && { ad_match: adMatch }) };
    const booking = Object.keys(tracking).length
      ? await updateBookings(`id=eq.${saved.id}`, tracking).then(
          ([row]) => row ?? saved,
          (error) => {
            console.error('Booking campaign not saved', ref, error);
            return saved;
          },
        )
      : saved;
    const times = flights.map((f) => f.time).join('/');
    console.info('Golf booking saved', ref, activity.id, date, times, players, needsPayment ? 'awaiting payment' : 'nothing to pay');

    if (!needsPayment) {
      // Never fails the booking — it's saved, and staff see it in /admin either way.
      await Promise.all([
        sendBookingEmails(booking, origin).catch((error) => console.error('Booking emails failed', ref, error)),
        reportPurchase(booking),
      ]);
      return res.status(200).json({ ref, key, webPaymentUrl: null } satisfies ReservationStarted);
    }

    try {
      const { redirectUrl, transactionId } = await createPayment({
        referenceNo: invoiceNo,
        description: `Hula Hula Golf ${ref} - ${deposit < total ? 'Deposit - ' : ''}${activity.name} ${option.label} x${players} - ${date} ${times}`,
        amount: deposit,
        email: customerEmailFor(guest.email, contactLinks(site.club.contact).email),
        returnUrl: `${origin}/api/payment/payso-return?booking=${ref}&key=${key}`,
        postbackUrl: `${origin}/api/payment/payso-postback?refno=${invoiceNo}`,
      });
      await updateBookings(`id=eq.${booking.id}`, { payment_token: transactionId });
      return res.status(200).json({ ref, key, webPaymentUrl: redirectUrl } satisfies ReservationStarted);
    } catch (error) {
      console.error('Tee time: Payso create payment failed', ref, error);
      await updateBookings(`id=eq.${booking.id}`, { status: 'expired' }).catch(() => {});
      return fail(502, 'Our payment provider isn’t responding — please try again in a few minutes.', 'unavailable');
    }
  } catch (error) {
    if (error instanceof DbError && error.message.includes('taken'))
      return fail(409, 'Sorry — that time was just taken. Please pick another.', 'taken');
    console.error('Golf booking failed', error);
    return fail(500, 'We couldn’t save your booking just now. Please try again, or WhatsApp us.');
  }
}

async function status(req: VercelRequest, res: VercelResponse) {
  const notFound = () => res.status(404).json({ error: 'We couldn’t find that booking.' });
  const ref = queryString(req, 'ref');
  const key = queryString(req, 'key');
  if (!BOOKING_REF_PATTERN.test(ref) || !ACCESS_KEY_PATTERN.test(key)) return notFound();
  try {
    let booking = await getBooking(`ref=eq.${ref}`);
    if (!booking?.access_key_hash || !sameHash(sha256Hex(key), booking.access_key_hash)) return notFound();
    if (booking.status === 'pending' && booking.invoice_no) {
      const [won] = await updateBookings(
        `id=eq.${booking.id}&status=eq.pending&or=(last_inquiry_at.is.null,last_inquiry_at.lt.${new Date(Date.now() - INQUIRY_EVERY_MS).toISOString()})`,
        { last_inquiry_at: new Date().toISOString() },
      );
      if (won)
        booking =
          (await confirmBookingPayment(booking.invoice_no, 'status').catch((error) => {
            console.error('Booking status: inquiry failed', ref, error);
            return null;
          })) ?? booking;
    }
    return res.status(200).json(viewOf(booking, await loadSite()));
  } catch (error) {
    console.error('Booking status failed', ref, error);
    return res.status(502).json({ error: 'Could not check your booking right now.' });
  }
}
