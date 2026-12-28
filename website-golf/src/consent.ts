// The cookie banner's answer (components/layout/CookieConsent.tsx), shared by
// Microsoft Clarity (clarity.ts) and the Meta Pixel (metaPixel.ts).
export const COOKIE_CONSENT_KEY = 'hulahula-golf-cookie-consent';

/** The live site: analytics and ad tags stay off on previews and local builds. */
export const LIVE_HOSTS = ['www.hulahulagolfclub.com', 'hulahulagolfclub.com'];

/** 'accepted', 'settings' (declined) or null when the visitor hasn't answered yet. */
export function cookieChoice(): string | null {
  try {
    return window.localStorage.getItem(COOKIE_CONSENT_KEY);
  } catch {
    return null;
  }
}

export const cookiesAccepted = () => cookieChoice() === 'accepted';

/** Pages that never load a tag: the staff app, and any link carrying a private booking key (?key=…, from emails and payment returns). */
export function isPrivatePage() {
  const { pathname, search } = window.location;
  return pathname.startsWith('/admin') || new URLSearchParams(search).has('key');
}
