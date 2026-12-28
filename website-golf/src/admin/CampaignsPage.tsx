import {
  Alert,
  Box,
  CircularProgress,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { Fragment, useEffect, useState } from 'react';
import { money } from '../booking/pricing';
import { campaignTotals, periodRange, type CampaignTotal, type Period } from './campaigns';
import { supabase, type StaffBooking } from './supabase';
import { EmptyState, PageTitle, Section } from './ui';

const PERIODS: { value: Period; label: string }[] = [
  { value: '30d', label: 'Last 30 days' },
  { value: 'month', label: 'This month' },
  { value: 'last-month', label: 'Last month' },
  { value: 'all', label: 'All time' },
];

type Loaded = { rows: CampaignTotal[]; tagged: number; online: number };

// /admin/campaigns — online bookings added up by the ad campaign and ad they
// came from (the utm_… tags on the guest's link, saved with the booking), by
// when they were booked. Cancelled bookings and unpaid holds don't count.
// Meta's own figures are in Ads Manager; these are the bookings themselves.
export function CampaignsPage() {
  const [period, setPeriod] = useState<Period>('30d');
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setData(null);
    setError(null);
    const { from, to } = periodRange(period);
    const counted = '(pending,expired,cancelled)';
    let tagged = supabase!
      .from('golf_bookings')
      .select('players, total, deposit, paid_at, paid_amount, balance_paid_at, campaign')
      .eq('source', 'online')
      .not('status', 'in', counted)
      .not('campaign', 'is', null);
    let online = supabase!
      .from('golf_bookings')
      .select('id', { count: 'exact', head: true })
      .eq('source', 'online')
      .not('status', 'in', counted);
    if (from) {
      tagged = tagged.gte('created_at', from);
      online = online.gte('created_at', from);
    }
    if (to) {
      tagged = tagged.lt('created_at', to);
      online = online.lt('created_at', to);
    }
    void Promise.all([tagged, online]).then(([taggedResult, onlineResult]) => {
      if (!current) return;
      const failed = taggedResult.error ?? onlineResult.error;
      if (failed) {
        setError(failed.message);
        return;
      }
      const bookings = (taggedResult.data ?? []) as Pick<
        StaffBooking,
        'players' | 'total' | 'deposit' | 'paid_at' | 'paid_amount' | 'balance_paid_at' | 'campaign'
      >[];
      setData({ rows: campaignTotals(bookings), tagged: bookings.length, online: onlineResult.count ?? 0 });
    });
    return () => {
      current = false;
    };
  }, [period]);

  return (
    <>
      <PageTitle
        title="Campaigns"
        hint="Online bookings by the ad campaign and ad the guest came from, counted by when they booked."
        action={
          <ToggleButtonGroup
            size="small"
            exclusive
            value={period}
            onChange={(_, next: Period | null) => next && setPeriod(next)}
            aria-label="Period"
            sx={{ flexWrap: 'wrap' }}
          >
            {PERIODS.map((p) => (
              <ToggleButton key={p.value} value={p.value} sx={{ px: 1.5, textTransform: 'none' }}>
                {p.label}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
        }
      />
      {error ? (
        <Alert severity="error">
          Could not load the campaigns: {error}. If it mentions “campaign”, supabase/campaigns.sql hasn’t been run yet.
        </Alert>
      ) : !data ? (
        <Box sx={{ textAlign: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      ) : data.rows.length === 0 ? (
        <EmptyState title="No campaign bookings yet">
          {data.online > 0
            ? `${data.online} online ${data.online === 1 ? 'booking' : 'bookings'} in this period, none from a tagged ad link.`
            : 'No online bookings in this period.'}{' '}
          Bookings show here when the guest arrived by a link with utm_ tags, like the ones in each Facebook ad.
        </EmptyState>
      ) : (
        <Section
          title={`${data.tagged} of ${data.online} online ${data.online === 1 ? 'booking' : 'bookings'} came from a campaign`}
          hint="Value is what the bookings are worth; paid online is the deposits taken so far."
        >
          <Box sx={{ overflowX: 'auto', mx: { xs: -2, sm: 0 } }}>
            <Table size="small" sx={{ minWidth: 560, '& td, & th': { whiteSpace: 'nowrap' } }}>
              <TableHead>
                <TableRow>
                  <TableCell>Campaign / ad</TableCell>
                  <TableCell align="right">Bookings</TableCell>
                  <TableCell align="right">People</TableCell>
                  <TableCell align="right">Value</TableCell>
                  <TableCell align="right">Paid online</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.rows.map((row) => (
                  <Fragment key={`${row.source}|${row.campaign}`}>
                    <TableRow sx={{ '& td': { fontWeight: 700, bgcolor: 'action.hover' } }}>
                      <TableCell>
                        {row.campaign || '(no campaign name)'}
                        <Typography component="span" sx={{ ml: 1, fontSize: 12.5, color: 'text.secondary', fontWeight: 400 }}>
                          {row.source}
                        </Typography>
                      </TableCell>
                      <TableCell align="right">{row.bookings}</TableCell>
                      <TableCell align="right">{row.players}</TableCell>
                      <TableCell align="right">{money(row.value)}</TableCell>
                      <TableCell align="right">{money(row.paidOnline)}</TableCell>
                    </TableRow>
                    {(row.ads.length > 1 || row.ads[0]?.ad) &&
                      row.ads.map((ad) => (
                        <TableRow key={ad.ad}>
                          <TableCell sx={{ pl: 4, color: 'text.secondary' }}>{ad.ad || '(no ad name)'}</TableCell>
                          <TableCell align="right">{ad.bookings}</TableCell>
                          <TableCell align="right">{ad.players}</TableCell>
                          <TableCell align="right">{money(ad.value)}</TableCell>
                          <TableCell align="right">{money(ad.paidOnline)}</TableCell>
                        </TableRow>
                      ))}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          </Box>
        </Section>
      )}
    </>
  );
}
