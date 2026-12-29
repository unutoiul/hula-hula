/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Supabase project URL and public (anon/publishable) key — used only by the staff app at /admin. */
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /** Meta (Facebook) Pixel ID, from Events Manager — switches the Pixel on (metaPixel.ts). The server reads it too, for the Conversions API. */
  readonly VITE_META_PIXEL_ID?: string;
  /** Google Maps key for the map on the Visit page (maps.ts) — must be limited to the club's website in Google Cloud. */
  readonly VITE_GOOGLE_MAPS_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
