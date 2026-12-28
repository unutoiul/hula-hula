// Where online bookings came from: the campaign tags saved with a booking, what
// goes to Meta's Conversions API, and how /admin/campaigns adds them up.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { sha256Hex } from '../api/_lib/ids.ts';
import { phoneForMeta, purchaseEvent, readAdMatch, readCampaign } from '../api/_lib/meta.ts';
import { campaignLabel, campaignTotals, periodRange } from '../src/admin/campaigns.ts';

const NOW = Date.parse('2026-12-28T05:00:00Z');

describe('readCampaign', () => {
  it('keeps the tags, trimmed and cut to size', () => {
    const c = readCampaign(
      {
        source: ' facebook ',
        medium: 'paid_social',
        campaign: 'Golf\u0000 - Dec',
        content: 'x'.repeat(300),
        landing: '/book',
        at: '2026-12-27T10:00:00Z',
      },
      NOW,
    );
    assert.deepEqual(c, {
      source: 'facebook',
      medium: 'paid_social',
      campaign: 'Golf - Dec',
      content: 'x'.repeat(100),
      term: '',
      landing: '/book',
      at: '2026-12-27T10:00:00.000Z',
    });
  });
  it('says nothing when there is nothing to say', () => {
    for (const value of [undefined, null, 'facebook', [], {}, { medium: 'cpc' }, { source: 3 }])
      assert.equal(readCampaign(value, NOW), null);
  });
  it('drops a landing page that isn’t one of ours, and an arrival time that can’t be right', () => {
    const c = readCampaign({ source: 'facebook', landing: 'https://evil.test/', at: '2020-01-01T00:00:00Z' }, NOW)!;
    assert.equal(c.landing, '');
    assert.equal(c.at, new Date(NOW).toISOString());
  });
});

describe('readAdMatch', () => {
  afterEach(() => {
    delete process.env.VITE_META_PIXEL_ID;
    delete process.env.META_CAPI_TOKEN;
  });
  const headers = { 'x-forwarded-for': '2001:db8::1', 'user-agent': 'UA' };
  it('keeps nothing until the Conversions API is set up', () => {
    assert.equal(readAdMatch({ fbp: 'fb.1.1766900000000.123' }, headers), null);
    process.env.VITE_META_PIXEL_ID = '1';
    assert.equal(readAdMatch({ fbp: 'fb.1.1766900000000.123' }, headers), null, 'needs the token too');
  });
  it('keeps well-formed ids and the request’s address and browser', () => {
    process.env.VITE_META_PIXEL_ID = '1';
    process.env.META_CAPI_TOKEN = 't';
    assert.deepEqual(readAdMatch({ fbp: 'fb.1.1766900000000.123', fbc: 'not an id' }, headers), {
      fbp: 'fb.1.1766900000000.123',
      ip: '2001:db8::1',
      ua: 'UA',
    });
    assert.equal(readAdMatch(undefined, headers), null, 'cookies not accepted');
  });
});

describe('purchaseEvent', () => {
  const booking = {
    ref: 'HHG-ABC234',
    activity: 'golf',
    players: 3,
    total: 1500,
    email: ' Bo@Example.com ',
    phone: '0066 89-000-1111',
    first_name: 'Mary-Ann',
    last_name: 'Chan',
    country: 'GB',
  };
  it('hashes personal details the way Meta matches them', () => {
    const e = purchaseEvent(booking, { fbp: 'fb.1.1.2' }, 'Golf', 'https://www.hulahulagolfclub.com/', NOW);
    assert.equal(e.event_time, NOW / 1000);
    assert.equal(e.event_source_url, 'https://www.hulahulagolfclub.com/book');
    assert.deepEqual(e.user_data, {
      em: [sha256Hex('bo@example.com')],
      ph: [sha256Hex('66890001111')],
      fn: [sha256Hex('maryann')],
      ln: [sha256Hex('chan')],
      country: [sha256Hex('gb')],
      fbp: 'fb.1.1.2',
    });
    assert.deepEqual(e.custom_data, {
      currency: 'THB',
      value: 1500,
      order_id: 'HHG-ABC234',
      content_ids: ['golf'],
      content_name: 'Golf',
      content_type: 'product',
      num_items: 3,
    });
  });
  it('leaves out a phone number without its country code', () => {
    assert.equal(phoneForMeta('089 000 1111'), '');
    assert.equal(phoneForMeta('+44 7700 900123'), '447700900123');
    assert.equal(purchaseEvent({ ...booking, phone: '089 000 1111' }, {}, 'Golf', 'https://x', NOW).user_data.ph, undefined);
  });
});

describe('campaign totals', () => {
  const tagged = (campaign: string, content: string, players: number, paid: boolean) => ({
    players,
    total: players * 500,
    deposit: players * 500,
    paid_at: paid ? '2026-12-20T00:00:00Z' : null,
    paid_amount: paid ? players * 500 : null,
    balance_paid_at: null,
    campaign: { source: 'facebook', medium: 'paid_social', campaign, content, term: '', landing: '/book', at: '2026-12-20T00:00:00Z' },
  });
  it('adds bookings up by campaign, then by ad, most bookings first', () => {
    const rows = campaignTotals([
      tagged('Golf - Dec', 'Video 1', 2, true),
      tagged('FootGolf - Dec', 'Photo', 4, true),
      tagged('Golf - Dec', 'Photo', 3, false),
      tagged('Golf - Dec', 'Video 1', 1, true),
      { ...tagged('x', 'y', 9, true), campaign: null },
    ]);
    assert.deepEqual(
      rows.map((r) => [r.source, r.campaign, r.bookings, r.players, r.value, r.paidOnline]),
      [
        ['Facebook', 'Golf - Dec', 3, 6, 3000, 1500],
        ['Facebook', 'FootGolf - Dec', 1, 4, 2000, 2000],
      ],
    );
    assert.deepEqual(
      rows[0].ads.map((a) => [a.ad, a.bookings]),
      [
        ['Video 1', 2],
        ['Photo', 1],
      ],
    );
  });
  it('labels a booking’s campaign for staff', () => {
    assert.equal(campaignLabel(tagged('Golf - Dec', 'Video 1', 1, true).campaign), 'Facebook · Golf - Dec · ad Video 1');
    assert.equal(campaignLabel({ ...tagged('', '', 1, true).campaign, source: 'newsletter' }), 'Newsletter · (no campaign name)');
  });
  it('counts periods in Krabi time', () => {
    const now = new Date('2026-12-31T20:00:00Z'); // 1 January, 3 am in Krabi
    assert.deepEqual(periodRange('month', now), { from: '2027-01-01T00:00:00+07:00', to: null });
    assert.deepEqual(periodRange('last-month', now), { from: '2026-12-01T00:00:00+07:00', to: '2027-01-01T00:00:00+07:00' });
    assert.deepEqual(periodRange('30d', now), { from: '2026-12-03T00:00:00+07:00', to: null });
    assert.deepEqual(periodRange('all', now), { from: null, to: null });
  });
});
