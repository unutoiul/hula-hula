import DirectionsCarRounded from '@mui/icons-material/DirectionsCarRounded';
import MapOutlined from '@mui/icons-material/MapOutlined';
import { Autocomplete, Box, Button, CircularProgress, Link, Stack, TextField, Typography } from '@mui/material';
import { useCallback, useEffect, useRef, useState } from 'react';
import { durationLabel } from '../../booking/dates';
import { cookiesAccepted } from '../../consent';
import { useContact } from '../../context/SiteDataContext';
import { CLUB_PLACE, directionsUrl, loadGoogleMaps, mapsConfigured } from '../../maps';
import { MetaLabel } from '../common/MetaLabel';

interface PlaceOption {
  id: string;
  name: string;
  area: string;
}

type Trip = { from: PlaceOption; minutes: number; km: number };

const SEARCH_AFTER_MS = 300;
const MIN_LETTERS = 3;

// "How far are we from you?": the guest types where they're staying and sees
// the drive to the club on a Google map. Google is only contacted once the map
// scrolls into view for visitors who accepted cookies, and otherwise when they
// ask for it (the button on the map, or using the search).
export function GettingHere() {
  const contact = useContact();
  const mapBox = useRef<HTMLDivElement>(null);
  const map = useRef<google.maps.Map | null>(null);
  const line = useRef<google.maps.Polyline | null>(null);
  const start = useRef<google.maps.Marker | null>(null);
  const session = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const latestTrip = useRef(0);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [typed, setTyped] = useState('');
  const [options, setOptions] = useState<PlaceOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [place, setPlace] = useState<PlaceOption | null>(null);
  const [trip, setTrip] = useState<Trip | null>(null);
  const [problem, setProblem] = useState('');

  const showMap = useCallback(async () => {
    if (map.current) return;
    setState((s) => (s === 'ready' ? s : 'loading'));
    try {
      await loadGoogleMaps(() => setState('failed'));
      const [{ Map: GoogleMap }, { Marker }] = await Promise.all([
        google.maps.importLibrary('maps') as Promise<google.maps.MapsLibrary>,
        google.maps.importLibrary('marker') as Promise<google.maps.MarkerLibrary>,
      ]);
      if (map.current || !mapBox.current) return;
      map.current = new GoogleMap(mapBox.current, {
        center: CLUB_PLACE,
        zoom: 13,
        mapTypeControl: false,
        streetViewControl: false,
        // One finger scrolls the page past the map; two move the map.
        gestureHandling: 'cooperative',
      });
      new Marker({ map: map.current, position: CLUB_PLACE, title: CLUB_PLACE.name });
      setState((s) => (s === 'failed' ? s : 'ready'));
    } catch (error) {
      console.error('Google Maps', error);
      setState('failed');
    }
  }, []);

  useEffect(() => {
    if (!mapBox.current) return;
    const seen = new IntersectionObserver(
      (changes) => {
        // A quick scroll can report "not yet" and "in view" together.
        if (!changes.some((change) => change.isIntersecting) || !cookiesAccepted()) return;
        seen.disconnect();
        void showMap();
      },
      { rootMargin: '200px' },
    );
    seen.observe(mapBox.current);
    return () => seen.disconnect();
  }, [showMap]);

  // Suggestions as they type, near the club first and only in Thailand.
  useEffect(() => {
    const input = typed.trim();
    if (state !== 'ready' || input.length < MIN_LETTERS || input === place?.name) {
      setOptions([]);
      setSearching(false);
      return;
    }
    let stale = false;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const { AutocompleteSuggestion, AutocompleteSessionToken } = (await google.maps.importLibrary(
          'places',
        )) as google.maps.PlacesLibrary;
        session.current ??= new AutocompleteSessionToken();
        const { suggestions } = await AutocompleteSuggestion.fetchAutocompleteSuggestions({
          input,
          sessionToken: session.current,
          includedRegionCodes: ['th'],
          locationBias: { center: CLUB_PLACE, radius: 50_000 },
        });
        if (stale) return;
        setOptions(
          suggestions.flatMap(({ placePrediction: p }) =>
            p ? [{ id: p.placeId, name: p.mainText?.text ?? p.text.text, area: p.secondaryText?.text ?? '' }] : [],
          ),
        );
      } catch (error) {
        if (stale) return;
        console.error('Google Maps search', error);
        setOptions([]);
        setProblem('The search isn’t working right now. “Get directions” still opens the route in Google Maps.');
      } finally {
        if (!stale) setSearching(false);
      }
    }, SEARCH_AFTER_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [typed, state, place]);

  const clearRoute = () => {
    line.current?.setMap(null);
    start.current?.setMap(null);
    setTrip(null);
    setProblem('');
  };

  const choose = async (from: PlaceOption | null) => {
    const turn = ++latestTrip.current;
    setPlace(from);
    session.current = null;
    clearRoute();
    if (!from || !map.current) return;
    try {
      const [{ Route }, { Place }] = await Promise.all([
        google.maps.importLibrary('routes') as Promise<google.maps.RoutesLibrary>,
        google.maps.importLibrary('places') as Promise<google.maps.PlacesLibrary>,
      ]);
      const { routes } = await Route.computeRoutes({
        origin: new Place({ id: from.id }),
        destination: new Place({ id: CLUB_PLACE.id }),
        travelMode: 'DRIVING',
        fields: ['path', 'distanceMeters', 'durationMillis'],
      });
      if (turn !== latestTrip.current) return;
      const route = routes?.[0];
      if (!route?.path?.length || !route.durationMillis || !route.distanceMeters) {
        setProblem('We couldn’t find a road from there — it may need a boat first. Ask us and we’ll help you plan it.');
        return;
      }
      const path = route.path;
      line.current = new google.maps.Polyline({ map: map.current, path, strokeColor: '#006d8a', strokeOpacity: 0.95, strokeWeight: 5 });
      start.current = new google.maps.Marker({
        map: map.current,
        position: path[0],
        label: { text: 'A', color: '#ffffff' },
        title: from.name,
      });
      const bounds = new google.maps.LatLngBounds();
      path.forEach((point) => bounds.extend(point));
      map.current.fitBounds(bounds, 48);
      setTrip({ from, minutes: Math.max(1, Math.round(route.durationMillis / 60_000)), km: route.distanceMeters / 1000 });
    } catch (error) {
      if (turn !== latestTrip.current) return;
      console.error('Google Maps route', error);
      setProblem('We couldn’t work out the drive just now. “Get directions” opens it in Google Maps.');
    }
  };

  if (!mapsConfigured) return null;

  return (
    <Box
      sx={{
        mt: { xs: 5, md: 7 },
        display: 'grid',
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 5fr) minmax(0, 7fr)' },
        borderRadius: '28px',
        overflow: 'hidden',
        bgcolor: 'background.paper',
        border: '1px solid rgba(23,60,44,.10)',
        boxShadow: '0 8px 22px rgba(23,60,44,.06)',
      }}
    >
      <Box sx={{ p: { xs: 3, md: 5 } }}>
        <MetaLabel>Getting here</MetaLabel>
        <Typography variant="h3" sx={{ mt: 1.5, fontSize: { xs: 30, md: 36 }, lineHeight: 1.1 }}>
          How far are we from you?
        </Typography>
        <Typography sx={{ mt: 1.5, fontSize: 15, lineHeight: 1.7, color: 'text.secondary' }}>
          Tell us where you’re staying and we’ll show you the drive.
        </Typography>
        <Autocomplete
          sx={{ mt: 3 }}
          options={options}
          value={place}
          inputValue={typed}
          onInputChange={(_, value) => setTyped(value)}
          onChange={(_, value) => void choose(value)}
          onOpen={() => void showMap()}
          autoHighlight
          // Google has already matched and ordered them.
          filterOptions={(all) => all}
          getOptionLabel={(option) => option.name}
          getOptionKey={(option) => option.id}
          isOptionEqualToValue={(a, b) => a.id === b.id}
          loading={searching || state === 'loading'}
          loadingText="Looking…"
          noOptionsText={typed.trim().length < MIN_LETTERS ? 'Type your hotel or area' : 'Nothing found. Try the hotel’s full name.'}
          disabled={state === 'failed'}
          renderOption={({ key, ...props }, option) => (
            <Box component="li" key={key} {...props}>
              <Box sx={{ minWidth: 0 }}>
                <Typography sx={{ fontSize: 15, fontWeight: 700 }}>{option.name}</Typography>
                <Typography sx={{ fontSize: 13, color: 'text.secondary' }}>{option.area}</Typography>
              </Box>
            </Box>
          )}
          renderInput={(params) => <TextField {...params} label="Your hotel or area" placeholder="e.g. Ao Nang" />}
        />
        <Box aria-live="polite">
          {trip && (
            <Box sx={{ mt: 3 }}>
              <Stack direction="row" spacing={1.25} alignItems="center">
                <DirectionsCarRounded sx={{ color: 'primary.main' }} />
                <Typography variant="h3" component="p" sx={{ fontSize: 28 }}>
                  About {durationLabel(trip.minutes)}
                </Typography>
              </Stack>
              <Typography sx={{ mt: 0.5, fontSize: 14, color: 'text.secondary' }}>
                {trip.km < 10 ? trip.km.toFixed(1) : Math.round(trip.km)} km by car from {trip.from.name}. Allow a little extra for traffic.
              </Typography>
            </Box>
          )}
          {(problem || state === 'failed') && (
            <Typography sx={{ mt: 2.5, fontSize: 14, lineHeight: 1.7 }}>
              {problem || 'The map isn’t available right now. “Get directions” still opens the route in Google Maps.'}{' '}
              <Link href={contact.whatsapp} target="_blank" rel="noopener noreferrer" sx={{ fontWeight: 700 }}>
                WhatsApp us
              </Link>
            </Typography>
          )}
        </Box>
        <Button
          href={directionsUrl(trip?.from)}
          target="_blank"
          rel="noopener noreferrer"
          variant="contained"
          startIcon={<MapOutlined />}
          sx={{ mt: 3 }}
        >
          Get directions
        </Button>
      </Box>
      {/* Set in from the card: its big corners would cut off Google's credits, which must stay readable. */}
      <Box
        sx={{
          position: 'relative',
          minHeight: { xs: 320, md: 460 },
          m: { xs: '0 12px 12px', md: '12px' },
          borderRadius: '18px 18px 6px 6px',
          overflow: 'hidden',
          bgcolor: 'success.light',
        }}
      >
        <Box ref={mapBox} role="region" aria-label="Map of Hula Hula Golf Club" sx={{ position: 'absolute', inset: 0 }} />
        {state !== 'ready' && (
          <Stack
            alignItems="center"
            justifyContent="center"
            spacing={1.5}
            sx={{ position: 'absolute', inset: 0, p: 3, bgcolor: 'success.light', textAlign: 'center' }}
          >
            {state === 'loading' && <CircularProgress aria-label="Loading the map" />}
            {state === 'idle' && (
              <>
                <Button variant="contained" onClick={() => void showMap()} startIcon={<MapOutlined />}>
                  Show the map
                </Button>
                <Typography sx={{ fontSize: 13, color: 'text.secondary' }}>The map comes from Google.</Typography>
              </>
            )}
            {state === 'failed' && <Typography sx={{ fontWeight: 700 }}>Map unavailable</Typography>}
          </Stack>
        )}
      </Box>
    </Box>
  );
}
