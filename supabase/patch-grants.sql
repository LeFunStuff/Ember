-- Ember patch: profile backfill + grants re-assert (idempotent, paste-run once
-- in the Ember project's SQL Editor; safe to re-run).
--
-- Why: Azure's auth user was created BEFORE schema.sql ran, so the signup
-- trigger never created his profile. Sign-in then found no profile, the app
-- tried a direct INSERT into profiles (deliberately not granted), and got
-- "permission denied for table profiles". This patch backfills profiles /
-- group membership / presence for every existing auth user on the allowlist,
-- adds an ember_ensure_profile() RPC so clients can self-heal, and re-asserts
-- every grant the RLS policies assume.

-- 1. Schema usage (PostgREST roles).
grant usage on schema public to authenticated, anon;

-- 2. Table grants matching the RLS policies (allowlist stays private).
grant select on public.profiles, public.rooms, public.room_members,
  public.messages, public.reactions, public.files, public.mentions,
  public.presence, public.audit_log to authenticated;
grant insert on public.rooms, public.messages, public.reactions,
  public.files, public.presence to authenticated;
grant delete on public.reactions, public.files, public.presence
  to authenticated;
revoke all on public.allowlist from authenticated, anon;
grant update (display_name, avatar_url, status_text, theme_colour,
              show_read_receipts, last_seen_at)
  on public.profiles to authenticated;
grant update (name) on public.rooms to authenticated;
grant update (last_read_at) on public.room_members to authenticated;
grant update (body, edited_at, deleted_at, pinned, pinned_by)
  on public.messages to authenticated;
grant update (seen_at) on public.mentions to authenticated;
grant update (state, typing_room_id, typing_expires_at, updated_at)
  on public.presence to authenticated;

-- 3. Helper/RPC function execution for policy evaluation + clients.
grant execute on function public.ember_is_member(uuid) to authenticated;
grant execute on function public.ember_is_ember_member() to authenticated;
grant execute on function public.ember_message_room(uuid) to authenticated;
grant execute on function public.ember_storage_can_read(text) to authenticated;
revoke all on function public.ember_ensure_dm(uuid) from public, anon;
grant execute on function public.ember_ensure_dm(uuid) to authenticated;

-- 4. Self-heal RPC: an allowlisted signed-in user with no profile (e.g.
--    account created before the schema) gets profile + group membership.
create or replace function public.ember_ensure_profile()
returns public.profiles
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_email text;
  v_allow public.allowlist%rowtype;
  v_group uuid;
  v_profile public.profiles%rowtype;
begin
  if v_me is null then
    raise exception 'not signed in';
  end if;
  select * into v_profile from public.profiles where id = v_me;
  if found then
    return v_profile;
  end if;
  select email into v_email from auth.users where id = v_me;
  select * into v_allow from public.allowlist
   where lower(email) = lower(v_email);
  if not found then
    raise exception 'this email is not on the Ember allowlist';
  end if;
  insert into public.profiles
    (id, username, display_name, theme_colour, is_ai, owner_name)
  values (v_me, v_allow.username, v_allow.display_name,
          v_allow.theme_colour, v_allow.is_ai, v_allow.owner_name)
  on conflict (id) do nothing;
  insert into public.rooms (kind, name, created_by)
  values ('group', 'Ember', v_me) on conflict do nothing;
  select id into v_group from public.rooms where kind = 'group' limit 1;
  insert into public.room_members (room_id, user_id)
  values (v_group, v_me) on conflict do nothing;
  insert into public.presence (user_id, state) values (v_me, 'offline')
  on conflict do nothing;
  select * into v_profile from public.profiles where id = v_me;
  return v_profile;
end;
$$;
revoke all on function public.ember_ensure_profile() from public, anon;
grant execute on function public.ember_ensure_profile() to authenticated;

-- 5. Backfill every existing allowlisted auth user right now.
insert into public.profiles
  (id, username, display_name, theme_colour, is_ai, owner_name)
select u.id, a.username, a.display_name, a.theme_colour, a.is_ai, a.owner_name
  from auth.users u
  join public.allowlist a on lower(a.email) = lower(u.email)
on conflict (id) do nothing;

insert into public.rooms (kind, name, created_by)
select 'group', 'Ember', p.id from public.profiles p
 order by p.username limit 1
on conflict do nothing;

insert into public.room_members (room_id, user_id)
select r.id, p.id from public.rooms r cross join public.profiles p
 where r.kind = 'group'
on conflict do nothing;

insert into public.presence (user_id, state)
select id, 'offline' from public.profiles
on conflict do nothing;

-- Verify (should list Azure + anyone else already signed up):
-- select username, display_name, is_ai from public.profiles order by username;
