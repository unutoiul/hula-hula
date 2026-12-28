// Payso's side of event payments: what we send it, how its answers are read,
// and that its unsigned postback can never mark an order paid by itself.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { invoiceNoFor, PAYMENT_REF_PATTERN, sha256Hex } from '../api/_lib/ids.ts';
import { createPayment, isConfigured, isTestMode, PAID, paymentInquiry, PaysoError } from '../api/_lib/payso.ts';
import postback from '../api/payment/payso-postback.ts';
import paymentReturn from '../api/payment/payso-return.ts';
import reservations from '../api/reservations.ts';
import { buildSheet, rulesFrom } from '../src/booking/availability.ts';
import { DEFAULT_SITE } from '../src/booking/config.ts';
import { addDays, krabiNow } from '../src/booking/dates.ts';

const REF = invoiceNoFor('HE7K3M9Q');
const realFetch = globalThis.fetch;
const ENV = {
  PAYSO_API_KEY: 'the-api-key',
  PAYSO_SECRET_KEY: 'the-secret',
  PAYSO_MERCHANT_ID: '12345678',
  PAYSO_TERMINAL_ID: 'TID00001',
  SUPABASE_URL: 'https://db.test',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_x',
};
let sent: { url: string; init?: RequestInit }[];

const answerWith = (body: string, status = 200) => {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), init });
    return new Response(body, { status });
  }) as typeof fetch;
};
const paidRow = (overrides = {}) => ({
  ReferenceNo: REF,
  OrderNo: '1',
  MerchantID: '12345678',
  Total: 3000.0,
  CardType: 'V',
  Status: 'CP',
  StatusName: 'COMPLETE',
  ...overrides,
});

beforeEach(() => {
  sent = [];
  Object.assign(process.env, ENV);
  delete process.env.PAYSO_DEMO;
  delete process.env.RESEND_API_KEY;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('payment reference', () => {
  it('fits Payso: 12 digits, no leading zero, the same for the same order', () => {
    for (const ref of ['HE000000', 'HEZZZZZZ', 'HE7K3M9Q', 'HE1A2B3C']) assert.match(invoiceNoFor(ref), PAYMENT_REF_PATTERN);
    assert.equal(invoiceNoFor('HE7K3M9Q'), REF);
    assert.notEqual(invoiceNoFor('HE7K3M9R'), REF);
  });
});

describe('settings', () => {
  it('needs all four values before payments switch on', () => {
    assert.ok(isConfigured());
    delete process.env.PAYSO_TERMINAL_ID;
    assert.ok(!isConfigured());
  });
  it('treats every payment as real money unless this is a demo account', () => {
    assert.equal(isTestMode(), false);
    process.env.PAYSO_DEMO = 'true';
    assert.equal(isTestMode(), true);
  });
});

describe('createPayment', () => {
  const request = {
    referenceNo: REF,
    description: 'Pro <Day> & "dinner"',
    amount: 3000,
    email: 'bo@example.com',
    returnUrl: 'https://site/return',
    postbackUrl: 'https://site/postback?refno=1',
  };
  const ok = JSON.stringify({
    status: { statusCode: '2A002', message: 'request successful.' },
    transactionId: 'T1',
    redirectUrl: 'https://apis.paysolutions.asia/landing/view/redirect/T1',
  });

  it('sends what Payso asks for and returns its payment page', async () => {
    answerWith(ok);
    assert.deepEqual(await createPayment(request), {
      redirectUrl: 'https://apis.paysolutions.asia/landing/view/redirect/T1',
      transactionId: 'T1',
    });
    const [{ url, init }] = sent;
    assert.equal(url, 'https://apis.paysolutions.asia/payment/gateway/v2/ui-payments');
    const headers = new Headers(init!.headers);
    assert.equal(headers.get('apiKey'), 'the-api-key');
    assert.equal(headers.get('secretKey'), 'the-secret');
    assert.deepEqual(JSON.parse(String(init!.body)), {
      merchantId: '12345678',
      terminalId: 'TID00001',
      keyVersion: 1,
      customerEmail: 'bo@example.com',
      referenceNo: REF,
      description: 'Pro Day dinner',
      amount: 3000,
      paymentChannel: 'ALL',
      paymentGateway: '',
      installmentTerm: '',
      currencyCode: '00',
      lang: 'EN',
      returnUrl: 'https://site/return',
      postbackUrl: 'https://site/postback?refno=1',
    });
  });

  it('accepts either of Payso’s success codes', async () => {
    answerWith(ok.replace('2A002', '2A001'));
    assert.equal((await createPayment(request)).transactionId, 'T1');
  });

  it('keeps the description within Payso’s 100 characters', async () => {
    answerWith(ok);
    await createPayment({ ...request, description: 'x'.repeat(300) });
    assert.equal(JSON.parse(String(sent[0].init!.body)).description.length, 100);
  });

  it('reports Payso’s own refusal code', async () => {
    answerWith(JSON.stringify({ status: { statusCode: '4A003', message: 'invalid secretKey.' } }), 400);
    await assert.rejects(createPayment(request), (error: PaysoError) => error.code === '4A003');
  });

  it('fails cleanly when the answer isn’t JSON', async () => {
    answerWith('<html>Bad gateway</html>', 502);
    await assert.rejects(createPayment(request), (error: PaysoError) => error.code === '502');
  });
});

describe('paymentInquiry', () => {
  it('reads a completed payment, sending only the last 5 merchant digits', async () => {
    answerWith(JSON.stringify(paidRow()));
    assert.deepEqual(await paymentInquiry(REF), { status: PAID, statusName: 'COMPLETE', referenceNo: REF, amount: 3000, cardType: 'V' });
    const [{ url, init }] = sent;
    assert.equal(url, 'https://apis.paysolutions.asia/order/orderdetailpost');
    assert.equal(new Headers(init!.headers).get('merchantID'), '45678');
    assert.deepEqual(JSON.parse(String(init!.body)), { merchantID: '45678', orderNo: 'X', refno: REF, productDetail: 'QWERTY' });
  });

  it('also reads an answer wrapped in a list', async () => {
    answerWith(JSON.stringify([paidRow({ ReferenceNo: 'other', Status: 'XX' }), paidRow()]));
    assert.equal((await paymentInquiry(REF)).status, PAID);
  });

  it('counts an empty answer or a 404 as "not paid"', async () => {
    answerWith('');
    assert.deepEqual(await paymentInquiry(REF), {});
    answerWith('{"status":{"statusCode":"4A008"}}', 404);
    assert.deepEqual(await paymentInquiry(REF), {});
  });

  it('ignores an answer about a different payment', async () => {
    answerWith(JSON.stringify(paidRow({ ReferenceNo: '999999999999' })));
    assert.deepEqual(await paymentInquiry(REF), {});
  });

  it('throws on server and credential errors, so nothing is decided on them', async () => {
    answerWith('oops', 500);
    await assert.rejects(paymentInquiry(REF), PaysoError);
    answerWith('{"message":"Invalid authentication credentials"}', 401);
    await assert.rejects(paymentInquiry(REF), PaysoError);
  });
});

describe('postback', () => {
  const pendingOrder = {
    id: 'o1',
    ref: 'HE7K3M9Q',
    invoice_no: REF,
    status: 'pending',
    flags: [],
    total: 3000,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    resp_code: null,
    emailed_at: null,
  };
  let patches: Record<string, unknown>[];

  // Supabase holds one pending order; Payso answers the inquiry with `inquiry`.
  const world = (inquiry: string) => {
    patches = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), init });
      if (String(url).includes('orderdetailpost')) return new Response(inquiry);
      if (init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(patch);
        return Response.json([{ ...pendingOrder, ...patch }]);
      }
      return Response.json(String(url).includes('/golf_bookings') ? [] : [pendingOrder]);
    }) as typeof fetch;
  };
  const deliver = async (request: Partial<VercelRequest>) => {
    const result = { status: 0 };
    const res = {
      setHeader() {
        return res;
      },
      status(code: number) {
        result.status = code;
        return res;
      },
      json() {
        return res;
      },
      end() {
        return res;
      },
    };
    await postback({ method: 'GET', query: {}, headers: {}, ...request } as VercelRequest, res as unknown as VercelResponse);
    return result.status;
  };

  it('marks the order paid once Payso’s inquiry confirms it', async () => {
    world(JSON.stringify(paidRow()));
    assert.equal(await deliver({ query: { refno: REF } }), 200);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].status, 'paid');
    assert.equal(patches[0].tran_ref, REF);
    assert.equal(patches[0].test_payment, false);
    assert.deepEqual(patches[0].flags, []);
  });

  it('accepts the control panel’s form POST too', async () => {
    world(JSON.stringify(paidRow()));
    assert.equal(await deliver({ method: 'POST', body: { refno: REF, total: '3000' } }), 200);
    assert.equal(patches[0].status, 'paid');
  });

  it('changes nothing on a forged postback for an unpaid order', async () => {
    world('');
    assert.equal(await deliver({ query: { refno: REF, total: '3000' } }), 200);
    assert.deepEqual(patches, []);
  });

  it('flags a payment for the wrong amount', async () => {
    world(JSON.stringify(paidRow({ Total: 1 })));
    await deliver({ query: { refno: REF } });
    assert.deepEqual(patches[0].flags, ['amount_mismatch']);
  });

  it('turns away anything that isn’t one of our references, without touching the database', async () => {
    world('');
    for (const refno of ['', 'GEVHE7K3M9Q', '012345678901', `${REF}&status=eq.paid`])
      assert.equal(await deliver({ query: { refno } }), 400);
    assert.deepEqual(sent, []);
  });

  it('asks Payso to retry when the inquiry can’t be made', async () => {
    globalThis.fetch = (async (url: string) =>
      String(url).includes('orderdetailpost') ? new Response('oops', { status: 500 }) : Response.json([pendingOrder])) as typeof fetch;
    const error = console.error;
    console.error = () => {};
    try {
      assert.equal(await deliver({ query: { refno: REF } }), 500);
    } finally {
      console.error = error;
    }
  });
});

describe('paying for a tee time', () => {
  const key = 'k'.repeat(43);
  const day = addDays(krabiNow().date, 3);
  const activity = DEFAULT_SITE.activities.find((a) => a.id === 'golf')!;
  const option = activity.options[0];
  const time = buildSheet(activity, option, day, [], [], { rules: rulesFrom(DEFAULT_SITE.club) })[0].time;
  const BOOKING = 'HHG-ABC234';
  const INVOICE = invoiceNoFor(BOOKING);
  const pending = {
    id: 'b1',
    ref: BOOKING,
    invoice_no: INVOICE,
    access_key_hash: sha256Hex(key),
    activity: 'golf',
    option: option.id,
    play_date: day,
    start_time: `${time}:00`,
    minutes: option.minutes,
    players: 2,
    rentals: {},
    transfer: null,
    pickup_from: '',
    experience: '',
    first_name: 'Bo',
    last_name: 'Chan',
    email: 'bo@example.com',
    phone: '+66 89 000 1111',
    country: 'GB',
    handicap: '',
    notes: '',
    lines: [],
    total: 3000,
    deposit: 3000,
    paid_amount: null,
    balance_paid_at: null,
    status: 'pending',
    test_payment: false,
    flags: [],
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    paid_at: null,
    resp_code: null,
    emailed_at: null,
    emails_claimed_at: null,
    campaign: null as Record<string, string> | null,
    ad_match: null as Record<string, string> | null,
  };
  const paysoOk = JSON.stringify({
    status: { statusCode: '2A002', message: 'ok' },
    transactionId: 'T9',
    redirectUrl: 'https://pay.test/T9',
  });
  let rpc: { p_booking: Record<string, unknown> } | null;
  let patches: Record<string, unknown>[];
  let paysoBody: Record<string, unknown> | null;
  let toMeta: Record<string, unknown>[];

  const world = ({
    payso = paysoOk,
    inquiry = '',
    row = pending,
    activities = DEFAULT_SITE.activities,
    settings = [],
    refuse = '',
  }: {
    payso?: string;
    inquiry?: string;
    row?: typeof pending;
    activities?: typeof DEFAULT_SITE.activities;
    settings?: unknown[];
    /** A column the database doesn't have (yet): patches that set it fail. */
    refuse?: string;
  } = {}) => {
    rpc = null;
    patches = [];
    paysoBody = null;
    toMeta = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, init });
      if (url.includes('/rpc/golf_book')) {
        rpc = JSON.parse(String(init!.body));
        return Response.json(BOOKING);
      }
      if (url.includes('ui-payments')) {
        paysoBody = JSON.parse(String(init!.body));
        return new Response(payso);
      }
      if (url.includes('orderdetailpost')) return new Response(inquiry);
      if (url.startsWith('https://graph.facebook.com/')) {
        toMeta.push(JSON.parse(String(init!.body)));
        return Response.json({ events_received: 1 });
      }
      if (url.includes('/golf_activities')) return Response.json(activities.map((a) => ({ id: a.id, data: a })));
      if (url.includes('/golf_settings')) return Response.json(settings);
      if (url.includes('/golf_blocks') || url.includes('select=start_time')) return Response.json([]);
      if (init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (refuse && refuse in patch) return Response.json({ message: `column ${refuse} does not exist` }, { status: 400 });
        patches.push(patch);
        return Response.json([{ ...row, ...patch }]);
      }
      return Response.json([row]);
    }) as typeof fetch;
  };
  const call = async (handler: (req: VercelRequest, res: VercelResponse) => unknown, request: Partial<VercelRequest>) => {
    const result = { status: 0, body: {} as Record<string, unknown>, location: '' };
    const res = {
      setHeader(name: string, value: string) {
        if (name === 'Location') result.location = value;
        return res;
      },
      status(code: number) {
        result.status = code;
        return res;
      },
      json(body: Record<string, unknown>) {
        result.body = body;
        return res;
      },
      end() {
        return res;
      },
    };
    await handler(
      { method: 'GET', query: {}, headers: { host: 'golf.test' }, ...request } as VercelRequest,
      res as unknown as VercelResponse,
    );
    return result;
  };
  const book = (rentals: Record<string, number> = {}, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    call(reservations, {
      method: 'POST',
      headers: { host: 'golf.test', ...headers },
      body: {
        ...extra,
        activity: 'golf',
        option: option.id,
        date: day,
        time,
        players: 2,
        rentals,
        transfer: null,
        pickupFrom: '',
        experience: '',
        hp: '',
        elapsedMs: 5000,
        guest: {
          firstName: 'Bo',
          lastName: 'Chan',
          email: 'bo@example.com',
          phone: '+66 89 000 1111',
          country: 'GB',
          handicap: '',
          notes: '',
        },
      },
    });
  const quietly = async <T>(work: () => Promise<T>) => {
    const error = console.error;
    console.error = () => {};
    try {
      return await work();
    } finally {
      console.error = error;
    }
  };

  it('holds the time and sends the guest to Payso for the server’s own price', async () => {
    world();
    const { status, body } = await book();
    assert.equal(status, 200);
    assert.equal(body.webPaymentUrl, 'https://pay.test/T9');
    assert.equal(rpc!.p_booking.status, 'pending');
    const held = Date.parse(String(rpc!.p_booking.expires_at)) - Date.now();
    assert.ok(held > 19 * 60_000 && held <= 20 * 60_000);
    assert.equal(rpc!.p_booking.total, option.price * 2);
    assert.equal(paysoBody!.amount, 1000, '฿500 for each of the 2 players');
    assert.equal(rpc!.p_booking.deposit, 1000);
    assert.equal(patches[0].paid_amount, undefined);
    assert.equal(paysoBody!.referenceNo, INVOICE);
    assert.equal(paysoBody!.returnUrl, `http://golf.test/api/payment/payso-return?booking=${BOOKING}&key=${body.key}`);
    assert.equal(patches[0].invoice_no, INVOICE);
    assert.equal(patches[0].access_key_hash, sha256Hex(String(body.key)));
    assert.equal(patches[1].payment_token, 'T9');
    assert.ok(!patches.some((p) => p.status === 'booked'));
  });

  it('charges only for rentals offered on the sport being booked', async () => {
    world({
      settings: [
        {
          key: 'rentals',
          value: [
            { id: 'p-a', label: 'Set A', price: 500, group: 'Premium', activities: ['golf'] },
            { id: 'paddle', label: 'Paddle', price: 100, group: 'Gear', activities: ['pickleball'] },
          ],
        },
      ],
    });
    const unavailable = await book({ 'p-a': 1, paddle: 1 });
    assert.equal(unavailable.status, 400);
    assert.equal(rpc, null);
    assert.equal(paysoBody, null);
    const allowed = await book({ 'p-a': 1 });
    assert.equal(allowed.status, 200);
    assert.equal(rpc!.p_booking.total, option.price * 2 + 500);
  });

  it('charges independent equipment types together using their database allowances', async () => {
    world({
      settings: [
        {
          key: 'rentals',
          value: [
            { id: 'racket', label: 'Racket', price: 100, unit: 'racket', activities: ['golf'] },
            { id: 'ball', label: 'Ball', price: 20, unit: 'ball', maxPerPlayer: 3, activities: ['golf'] },
          ],
        },
      ],
    });
    const result = await book({ racket: 2, ball: 6 });
    assert.equal(result.status, 200);
    assert.equal(rpc!.p_booking.total, option.price * 2 + 200 + 120);
    assert.deepEqual(rpc!.p_booking.rentals, { racket: 2, ball: 6 });
  });

  it('takes the full price online when an activity has no deposit', async () => {
    world({ activities: DEFAULT_SITE.activities.map((a) => (a.id === 'golf' ? { ...a, deposit: 0 } : a)) });
    assert.equal((await book()).status, 200);
    assert.equal(paysoBody!.amount, option.price * 2);
    assert.equal(rpc!.p_booking.deposit, option.price * 2);
  });

  it('never asks for more than the booking costs', async () => {
    world({ activities: DEFAULT_SITE.activities.map((a) => (a.id === 'golf' ? { ...a, deposit: 99_999 } : a)) });
    assert.equal((await book()).status, 200);
    assert.equal(paysoBody!.amount, option.price * 2);
  });

  it('flags a payment that differs from the deposit, not from the total', async () => {
    world({ row: { ...pending, deposit: 500 }, inquiry: JSON.stringify(paidRow({ ReferenceNo: INVOICE, Total: '500.00' })) });
    await call(postback, { query: { refno: INVOICE } });
    assert.deepEqual(patches[0].flags, []);
    assert.equal(patches[0].paid_amount, 500);
    world({ row: { ...pending, deposit: 500 }, inquiry: JSON.stringify(paidRow({ ReferenceNo: INVOICE, Total: '3000.00' })) });
    await call(postback, { query: { refno: INVOICE } });
    assert.deepEqual(patches[0].flags, ['amount_mismatch']);
  });

  it('saves a private transfer as a pick-up address with no shuttle time', async () => {
    world();
    const request = (extra: Record<string, unknown>) =>
      call(reservations, {
        method: 'POST',
        body: {
          activity: 'golf',
          option: option.id,
          date: day,
          time,
          players: 2,
          rentals: {},
          experience: '',
          hp: '',
          elapsedMs: 5000,
          guest: {
            firstName: 'Bo',
            lastName: 'Chan',
            email: 'bo@example.com',
            phone: '+66 89 000 1111',
            country: 'GB',
            handicap: '',
            notes: '',
          },
          ...extra,
        },
      });
    assert.equal((await request({ privateTransfer: true, transfer: null, pickupFrom: '' })).status, 400);
    assert.equal((await request({ privateTransfer: true, transfer: null, pickupFrom: 'Railay Beach' })).status, 200);
    assert.equal(rpc!.p_booking.transfer, null);
    assert.equal(rpc!.p_booking.pickup_from, 'Railay Beach');
  });

  it('lets the time go at once when Payso refuses', async () => {
    world({ payso: JSON.stringify({ status: { statusCode: '4A003', message: 'invalid' } }) });
    const { status } = await quietly(() => book());
    assert.equal(status, 502);
    assert.equal(patches.at(-1)!.status, 'expired');
  });

  it('books something free straight away, with no payment page', async () => {
    world({
      row: { ...pending, status: 'booked', total: 0 },
      activities: DEFAULT_SITE.activities.map((a) => (a.id === 'golf' ? { ...a, options: a.options.map((o) => ({ ...o, price: 0 })) } : a)),
    });
    const { status, body } = await book();
    assert.equal(status, 200);
    assert.equal(body.webPaymentUrl, null);
    assert.equal(rpc!.p_booking.status, undefined);
    assert.equal(paysoBody, null);
  });

  it('confirms the booking only once Payso’s inquiry says it’s paid', async () => {
    world({ inquiry: JSON.stringify(paidRow({ ReferenceNo: INVOICE })) });
    assert.equal((await call(postback, { query: { refno: INVOICE } })).status, 200);
    assert.equal(patches[0].status, 'booked');
    assert.equal(patches[0].tran_ref, INVOICE);

    world();
    assert.equal((await call(postback, { query: { refno: INVOICE } })).status, 200);
    assert.deepEqual(patches, []);
  });

  it('shows the confirmation only to the browser holding the key', async () => {
    world({ inquiry: JSON.stringify(paidRow({ ReferenceNo: INVOICE })) });
    assert.equal((await call(reservations, { query: { ref: BOOKING, key: 'x'.repeat(43) } })).status, 404);
    const { status, body } = await call(reservations, { query: { ref: BOOKING, key } });
    assert.equal(status, 200);
    assert.equal(body.status, 'confirmed');
    assert.equal(body.time, time);
  });

  it('reports an unpaid hold as pending, then expired once its time has passed', async () => {
    world();
    assert.equal((await call(reservations, { query: { ref: BOOKING, key } })).body.status, 'pending');
    world({ row: { ...pending, expires_at: new Date(Date.now() - 120_000).toISOString() } });
    assert.equal((await call(reservations, { query: { ref: BOOKING, key } })).body.status, 'expired');
  });

  describe('ad campaigns and Meta', () => {
    const campaign = {
      source: 'facebook',
      medium: 'paid_social',
      campaign: 'Golf - Dec',
      content: 'Video 1',
      term: '',
      landing: '/book',
      at: new Date().toISOString(),
    };
    const browser = { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'user-agent': 'Mozilla/5.0 Test' };
    const fbp = 'fb.1.1766900000000.1234567890';
    const fbc = 'fb.1.1766900000000.IwAR2abc_DEF-123';
    const META = { VITE_META_PIXEL_ID: '111222333', META_CAPI_TOKEN: 'synthetic-token' };
    beforeEach(() => Object.assign(process.env, META));
    afterEach(() => {
      for (const name of [...Object.keys(META), 'META_PIXEL_ID', 'META_TEST_EVENT_CODE']) delete process.env[name];
    });

    it('saves the campaign, and Meta’s ids only when the guest accepted cookies', async () => {
      world();
      assert.equal((await book({}, { campaign, adMatch: { fbp, fbc } }, browser)).status, 200);
      const saved = patches.find((p) => 'campaign' in p)!;
      assert.equal((saved.campaign as typeof campaign).campaign, 'Golf - Dec');
      assert.deepEqual(saved.ad_match, { fbc, fbp, ip: '203.0.113.9', ua: 'Mozilla/5.0 Test' });
      assert.equal(paysoBody!.amount, 1000, 'still sent to pay');

      world();
      await book({}, { campaign }, browser);
      assert.ok(!('ad_match' in patches.find((p) => 'campaign' in p)!), 'no cookies, no ids');

      delete process.env.META_CAPI_TOKEN;
      world();
      await book({}, { campaign, adMatch: { fbp } }, browser);
      assert.ok(!('ad_match' in patches.find((p) => 'campaign' in p)!), 'nothing kept while Meta isn’t set up');
    });

    it('still books when the campaign can’t be saved', async () => {
      world({ refuse: 'campaign' });
      const { status, body } = await quietly(() => book({}, { campaign }));
      assert.equal(status, 200);
      assert.equal(body.webPaymentUrl, 'https://pay.test/T9');
    });

    it('reports a paid booking to Meta once, with personal details hashed', async () => {
      const match = { fbc, fbp, ip: '203.0.113.9', ua: 'Mozilla/5.0 Test' };
      world({ row: { ...pending, ad_match: match }, inquiry: JSON.stringify(paidRow({ ReferenceNo: INVOICE })) });
      assert.equal((await call(postback, { query: { refno: INVOICE } })).status, 200);
      assert.equal(toMeta.length, 1);
      const [event] = toMeta[0].data as Record<string, any>[];
      assert.equal(toMeta[0].access_token, 'synthetic-token');
      assert.ok(sent.some((s) => s.url === 'https://graph.facebook.com/v24.0/111222333/events'));
      assert.ok(!sent.some((s) => s.url.includes('synthetic-token')), 'the token never goes in a URL');
      assert.equal(event.event_name, 'Purchase');
      assert.equal(event.event_id, `golf-booking-${BOOKING}`);
      assert.equal(event.custom_data.value, 3000);
      assert.equal(event.custom_data.currency, 'THB');
      assert.deepEqual(event.user_data.em, [sha256Hex('bo@example.com')]);
      assert.deepEqual(event.user_data.ph, [sha256Hex('66890001111')]);
      assert.equal(event.user_data.fbc, fbc);
      assert.equal(event.user_data.client_ip_address, '203.0.113.9');
      assert.ok(!JSON.stringify(event).includes('bo@example.com'));
      assert.ok(
        patches.some((p) => 'ad_match' in p && p.ad_match === null),
        'ids cleared once reported',
      );

      // No ids (cookies declined, or already reported): nothing goes to Meta.
      world({ inquiry: JSON.stringify(paidRow({ ReferenceNo: INVOICE })) });
      await call(postback, { query: { refno: INVOICE } });
      assert.equal(toMeta.length, 0);
    });

    it('reports a booking with nothing to pay straight away', async () => {
      world({
        row: { ...pending, status: 'booked', total: 0, ad_match: { fbp } },
        activities: DEFAULT_SITE.activities.map((a) =>
          a.id === 'golf' ? { ...a, options: a.options.map((o) => ({ ...o, price: 0 })) } : a,
        ),
      });
      await book({}, { campaign, adMatch: { fbp } }, browser);
      assert.equal(toMeta.length, 1);
    });
  });

  it('sends the guest back to the right confirmation page', async () => {
    assert.equal(
      (await call(paymentReturn, { query: { booking: BOOKING, key } })).location,
      `/book/confirmation?ref=${BOOKING}&key=${key}`,
    );
    assert.equal((await call(paymentReturn, { query: { ref: 'HE7K3M9Q', key } })).location, `/events/order?ref=HE7K3M9Q&key=${key}`);
  });
});
