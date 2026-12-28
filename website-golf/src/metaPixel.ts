import { lastAdClick } from './campaign';
import type { AdMatch } from './booking/contract';
import { cookiesAccepted, isPrivatePage, LIVE_HOSTS } from './consent';

// Meta (Facebook) Pixel: tells Meta which ad visitors went on to look at a tee
// sheet and start booking, so Ads Manager can show results per ad and find
// more people like them. Paid bookings are reported from the server instead
// (Conversions API, api/_lib/meta.ts), so a private booking link never
// reaches Meta and ad blockers don't hide them.
//
// - Off unless VITE_META_PIXEL_ID is set (Vercel → Settings → Environment
//   Variables, then redeploy), and only on the live domain.
// - Loads only once the visitor clicks "Accept all cookies".
// - Never on /admin, and nothing is sent while the address carries a private
//   booking key (?key=…).
// - Page views are sent from here on each page change (the Pixel's own history
//   tracking is off), and its automatic button and page-data collection is off.
const PIXEL_ID = (import.meta.env.VITE_META_PIXEL_ID ?? '').trim();
const NINETY_DAYS = 90 * 24 * 60 * 60;

type Fbq = ((...args: unknown[]) => void) & {
  callMethod?: (...args: unknown[]) => void;
  queue: unknown[];
  push: Fbq;
  loaded: boolean;
  version: string;
  disablePushState?: boolean;
};

declare global {
  interface Window {
    fbq?: Fbq;
    _fbq?: Fbq;
  }
}

let loaded = false;
let lastPath = '';

const enabled = () => !!PIXEL_ID && LIVE_HOSTS.includes(window.location.hostname);

function cookie(name: string): string {
  const match = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

/** Meta's fbc, from the last ad click this browser arrived by (the Pixel only sees one on the page it was clicked to). */
function clickId(): string {
  const click = lastAdClick();
  return click ? `fb.1.${click.at}.${click.fbclid}` : '';
}

function load() {
  if (loaded) return;
  loaded = true;
  // Meta's loader: calls queue up until fbevents.js arrives.
  const fbq = function (this: unknown) {
    if (fbq.callMethod) fbq.callMethod.apply(fbq, arguments as unknown as unknown[]);
    else fbq.queue.push(arguments);
  } as unknown as Fbq;
  fbq.push = fbq;
  fbq.loaded = true;
  fbq.version = '2.0';
  fbq.queue = [];
  fbq.disablePushState = true;
  window.fbq = fbq;
  if (!window._fbq) window._fbq = fbq;
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://connect.facebook.net/en_US/fbevents.js';
  document.head.appendChild(script);

  // The ad click, for the Pixel to read, on the whole domain as the Pixel keeps it.
  const fbc = clickId();
  if (fbc && !cookie('_fbc').endsWith(`.${lastAdClick()?.fbclid}`)) {
    const domain = window.location.hostname.split('.').slice(-2).join('.');
    document.cookie = `_fbc=${fbc}; max-age=${NINETY_DAYS}; path=/; domain=.${domain}; SameSite=Lax; Secure`;
  }
  fbq('set', 'autoConfig', false, PIXEL_ID);
  fbq('init', PIXEL_ID);
  window.addEventListener('popstate', pageView);
  window.addEventListener('hh:navigate', pageView);
}

function pageView() {
  // The booking pages rewrite their address as the guest changes the date or
  // party size: one page view per page, not per change.
  if (!loaded || isPrivatePage() || window.location.pathname === lastPath) return;
  lastPath = window.location.pathname;
  window.fbq?.('track', 'PageView');
}

/** From main.tsx: loads the Pixel when this visitor accepted cookies before. */
export function startMetaPixel() {
  if (enabled() && cookiesAccepted() && !isPrivatePage()) {
    load();
    pageView();
  }
}

/** From the cookie banner. */
export function setMetaConsent(granted: boolean) {
  if (granted) startMetaPixel();
}

/** A standard event (ViewContent, InitiateCheckout…), when the Pixel is on. */
export function trackMeta(event: string, params?: Record<string, unknown>) {
  if (loaded && !isPrivatePage()) window.fbq?.('track', event, params);
}

/** Meta's ids for the server's report of a paid booking — only when the Pixel is on and the guest accepted cookies. */
export function adMatch(): AdMatch | undefined {
  if (!enabled() || !cookiesAccepted()) return undefined;
  const fbp = cookie('_fbp');
  const fbc = cookie('_fbc') || clickId();
  return { ...(fbp && { fbp }), ...(fbc && { fbc }) };
}
