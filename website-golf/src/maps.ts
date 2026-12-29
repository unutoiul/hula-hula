/// <reference types="google.maps" />

// Google Maps for the Visit page (components/sections/GettingHere.tsx): loaded
// only when it's needed, because every map shown counts towards the club's
// Google bill (the first 10,000 a month are free).
//
//   VITE_GOOGLE_MAPS_KEY  Google Cloud → Google Maps Platform → Keys. It ends up
//                         in the page, where anyone can read it, so it must be
//                         limited there to the club's website and to three APIs:
//                         Maps JavaScript, Places (New) and Routes. Without it
//                         the Visit page simply has no map.
const KEY = (import.meta.env.VITE_GOOGLE_MAPS_KEY ?? '').trim();
export const mapsConfigured = !!KEY;

/** Where the club is, from its Google listing. */
export const CLUB_PLACE = { id: 'ChIJoXpql9y6UTARlRKEUfb2Tb8', name: 'Hula Hula Golf Club', lat: 8.1069905, lng: 98.9566416 };

/** Google Maps with the drive to the club, from a chosen place or (left out) from wherever the guest is. No key needed. */
export function directionsUrl(from?: { id: string; name: string }) {
  const query = new URLSearchParams({ api: '1', destination: CLUB_PLACE.name, destination_place_id: CLUB_PLACE.id, travelmode: 'driving' });
  if (from) {
    query.set('origin', from.name);
    query.set('origin_place_id', from.id);
  }
  return `https://www.google.com/maps/dir/?${query}`;
}

type MapsWindow = Window & { gm_authFailure?: () => void; hhMapsReady?: () => void };

let loading: Promise<void> | null = null;

/** Loads Google Maps once. `onRefused` runs if Google turns the key down, which it only says after the map has started. */
export function loadGoogleMaps(onRefused: () => void): Promise<void> {
  const w = window as MapsWindow;
  w.gm_authFailure = onRefused;
  loading ??= new Promise<void>((resolve, reject) => {
    w.hhMapsReady = () => resolve();
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?${new URLSearchParams({ key: KEY, v: 'weekly', loading: 'async', language: 'en', region: 'TH', callback: 'hhMapsReady' })}`;
    script.async = true;
    script.onerror = () => {
      script.remove();
      loading = null; // so a second try can work once the connection is back
      reject(new Error('Google Maps did not load'));
    };
    document.head.append(script);
  });
  return loading;
}
