-- Hula Hula Golf Club: which ad or campaign each online booking came from.
-- Run once in the golf club's Supabase project (axazsljvxwdusntcnrev): SQL
-- Editor → New query → paste → Run. Run it BEFORE deploying the code that
-- needs it. It only adds two empty columns; the current website keeps working.
--
--   campaign  → the utm_… tags on the link the guest arrived by (the last one in
--               the past 30 days), e.g. {"source":"facebook","medium":"paid_social",
--               "campaign":"Golf - Dec","content":"Video 1","landing":"/book",
--               "at":"2026-12-28T03:12:00Z"}. Null when they came in some other way.
--               Shown on the booking in /admin and added up in /admin/campaigns.
--   ad_match  → only for guests who accepted cookies, and only while the Conversions
--               API is set up: the Meta browser ids (fbc, fbp), IP address and browser,
--               kept just until the paid booking has been reported to Meta, then
--               cleared (also cleared once an unpaid hold has expired).

alter table public.golf_bookings
  add column if not exists campaign jsonb,
  add column if not exists ad_match jsonb;

alter table public.golf_bookings
  add constraint golf_bookings_campaign_check check (campaign is null or jsonb_typeof(campaign) = 'object'),
  add constraint golaf_bookings_ad_match_check check (ad_match is null or jsonb_typeof(ad_match) = 'object');

create index if not exists golf_bookings_campaign_idx on public.golf_bookings (created_at) where campaign is not null;
