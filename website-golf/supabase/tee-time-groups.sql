-- Hula Hula Golf Club: big parties play in groups on several tee times. Run
-- once, after deposits.sql, in the golf club's Supabase project
-- (axazsljvxwdusntcnrev): SQL Editor → New query → paste → Run. Run it BEFORE
-- deploying the code that needs it. It only adds to what's there, and the
-- current website keeps working with it.
--
-- A tee time takes up to four people. A party bigger than that (nine
-- players, say) now picks several tee times and goes out in groups — 3 + 3 + 3.
-- It stays one booking: one guest, one payment, one reference.
--   flights → null for one group (as before), or each group's tee time and
--             size, in time order: [{"time": "08:00", "players": 3}, …].
--             start_time is the first group's time and players the whole party.

alter table public.golf_bookings add column flights jsonb;
alter table public.golf_bookings add constraint golf_bookings_flights_check
  check (flights is null or (jsonb_typeof(flights) = 'array' and jsonb_array_length(flights) between 2 and 40));

-- How many of a booking's people tee off at a time: all of them at its start
-- for one group, or that group's size for a party in groups.
create or replace function public.golf_players_at(p_start time, p_players int, p_flights jsonb, p_time time)
returns int language sql immutable set search_path = public as $$
  select case
    when p_flights is null then case when p_start = p_time then p_players else 0 end
    else coalesce((select sum((f ->> 'players')::int) from jsonb_array_elements(p_flights) f where (f ->> 'time')::time = p_time), 0)::int
  end
$$;

-- The same as in deposits.sql, and it also takes a party's groups: each one's
-- tee time has to have room for it (and not be blocked), and every booking
-- already there counts the group it has at that time.
create or replace function public.golf_book(p_booking jsonb, p_capacity int, p_units int, p_private boolean, p_force boolean default false)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_activity text := p_booking ->> 'activity';
  v_date date := (p_booking ->> 'play_date')::date;
  v_start time := (p_booking ->> 'start_time')::time;
  v_minutes int := (p_booking ->> 'minutes')::int;
  v_players int := (p_booking ->> 'players')::int;
  v_flights jsonb := case when jsonb_typeof(p_booking -> 'flights') = 'array' and jsonb_array_length(p_booking -> 'flights') > 1
                          then p_booking -> 'flights' end;
  v_staff boolean := public.is_golf_staff();
  v_pending boolean := coalesce(auth.role(), '') = 'service_role' and p_booking ->> 'status' = 'pending';
  v_used int;
  v_groups int;
  v_hour time;
  v_flight jsonb;
  v_time time;
  v_need int;
  v_ref text;
begin
  -- The website's server comes in as service_role; any signed-in account must be staff.
  if coalesce(auth.role(), '') <> 'service_role' and not v_staff then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  -- Groups only on a shared course, and they have to add up to the party, starting at its start.
  if v_flights is not null then
    if p_units > 1 or p_private
       or (select sum((f ->> 'players')::int) from jsonb_array_elements(v_flights) f) <> v_players
       or (select min((f ->> 'time')::time) from jsonb_array_elements(v_flights) f) <> v_start
       or exists (select 1 from jsonb_array_elements(v_flights) f where coalesce((f ->> 'players')::int, 0) < 1) then
      raise exception 'invalid: groups';
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtext('golf:' || v_activity || ':' || v_date::text));

  update golf_bookings set status = 'expired'
    where activity = v_activity and play_date = v_date and status = 'pending' and expires_at <= now();

  if not (p_force and v_staff) then
    if p_units > 1 then
      if exists (select 1 from golf_blocks b where b.play_date = v_date and (b.activity is null or b.activity = v_activity)
                 and b.start_time <= v_start and v_start < b.end_time) then
        raise exception 'taken: blocked';
      end if;
      -- The range: a bay has to be free for every hour of the booking.
      for i in 0 .. greatest(ceil(v_minutes / 60.0)::int - 1, 0) loop
        v_hour := v_start + make_interval(hours => i);
        select count(*) into v_used from golf_bookings g
          where g.activity = v_activity and g.play_date = v_date and g.status not in ('cancelled', 'expired')
            and g.start_time <= v_hour and v_hour < g.start_time + make_interval(mins => g.minutes);
        if v_used >= p_units then raise exception 'taken: no bay'; end if;
      end loop;
    else
      -- Each tee time the booking takes: its start for one group, or every group's.
      for v_flight in select f from jsonb_array_elements(coalesce(v_flights, jsonb_build_array(jsonb_build_object('time', v_start, 'players', v_players)))) f loop
        v_time := (v_flight ->> 'time')::time;
        v_need := (v_flight ->> 'players')::int;
        if exists (select 1 from golf_blocks b where b.play_date = v_date and (b.activity is null or b.activity = v_activity)
                   and b.start_time <= v_time and v_time < b.end_time) then
          raise exception 'taken: blocked';
        end if;
        select coalesce(sum(public.golf_players_at(g.start_time, g.players, g.flights, v_time)), 0),
               count(*) filter (where public.golf_players_at(g.start_time, g.players, g.flights, v_time) > 0)
          into v_used, v_groups from golf_bookings g
          where g.activity = v_activity and g.play_date = v_date and g.status not in ('cancelled', 'expired')
            and (g.start_time = v_time or g.flights is not null);
        if (p_private and v_groups > 0) or v_used + v_need > p_capacity then raise exception 'taken: full'; end if;
      end loop;
    end if;
  end if;

  -- HHG- and six characters with no 0/O or 1/I, so it reads well over the phone.
  loop
    select 'HHG-' || string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '') into v_ref from generate_series(1, 6);
    exit when not exists (select 1 from golf_bookings where ref = v_ref);
  end loop;

  insert into golf_bookings (ref, activity, option, play_date, start_time, minutes, players, flights, rentals, transfer, pickup_from, experience,
    first_name, last_name, email, phone, country, handicap, notes, lines, total, source, status, expires_at, deposit)
  values (v_ref, v_activity, p_booking ->> 'option', v_date, v_start, v_minutes, v_players, v_flights, coalesce(p_booking -> 'rentals', '{}'),
    nullif(p_booking ->> 'transfer', '')::time, coalesce(p_booking ->> 'pickup_from', ''), coalesce(p_booking ->> 'experience', ''),
    p_booking ->> 'first_name', coalesce(p_booking ->> 'last_name', ''), coalesce(p_booking ->> 'email', ''), coalesce(p_booking ->> 'phone', ''),
    coalesce(p_booking ->> 'country', ''), coalesce(p_booking ->> 'handicap', ''), coalesce(p_booking ->> 'notes', ''),
    coalesce(p_booking -> 'lines', '[]'), (p_booking ->> 'total')::int, coalesce(p_booking ->> 'source', 'online'),
    case when v_pending then 'pending' else 'booked' end,
    case when v_pending then (p_booking ->> 'expires_at')::timestamptz else null end,
    case when v_pending then coalesce((p_booking ->> 'deposit')::int, (p_booking ->> 'total')::int) else 0 end);
  return v_ref;
end $$;

-- Golf and Fling Golf: up to nine players online (three tee times). Staff can
-- change this in /admin → Activities & prices; bigger parties book by WhatsApp.
update public.golf_activities set data = jsonb_set(data, '{maxPlayers}', '9') where id in ('golf', 'fling-golf');
