import { sheetBookingsOf, type Flight, type SheetBlock, type SheetBooking } from '../../src/booking/availability.ts';
import { rest } from './db.ts';

// What's already on one activity's sheet for one day: live bookings (including
// guests still paying, until their hold runs out; a big party once at each of
// its tee times), and the times staff have blocked (for this activity or for
// everything).

const hhmm = (time: string) => time.slice(0, 5);

export async function loadDay(activity: string, date: string): Promise<{ bookings: SheetBooking[]; blocks: SheetBlock[] }> {
  const [bookings, blocks] = await Promise.all([
    rest<{ start_time: string; minutes: number; players: number; flights: Flight[] | null }[]>(
      `/golf_bookings?select=start_time,minutes,players,flights&activity=eq.${activity}&play_date=eq.${date}&status=not.in.(cancelled,expired)&or=(status.neq.pending,expires_at.gt.${new Date().toISOString()})`,
    ),
    rest<{ start_time: string; end_time: string }[]>(
      `/golf_blocks?select=start_time,end_time&play_date=eq.${date}&or=(activity.is.null,activity.eq.${activity})`,
    ),
  ]);
  return {
    bookings: sheetBookingsOf(bookings),
    blocks: blocks.map((b) => ({ start: hhmm(b.start_time), end: hhmm(b.end_time) })),
  };
}
