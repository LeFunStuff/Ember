-- ============================================================================
-- Ember — private group chat backend (Azure, Gold, Crimson, Jade, Violet)
-- ============================================================================
-- Run this ONCE (it is safe to re-run) in the SQL Editor of a BRAND-NEW
-- Supabase project created only for Ember.
--
--   *** NEVER run this in the Voxemere Supabase project. ***
--   Ember has its own project, its own URL and its own anon key, so the
--   two apps can never see each other's data or exhaust each other's quota.
--
-- ----------------------------------------------------------------------------
-- DASHBOARD SETUP (do these in order; the SQL below is step 3)
-- ----------------------------------------------------------------------------
-- 1. supabase.com -> New project (name it e.g. "ember"). Save the database
--    password in a password manager. Region: closest to the humans.
--    ORGANISATION CHOICE MATTERS FOR QUOTA: on the free tier, 1 GB file
--    storage + 5 GB egress are pooled per ORGANISATION (database 500 MB is
--    per project). An Ember project inside Gold's org shares that file
--    quota with Voxemere; a separate organisation gets a fresh quota.
--    RECOMMENDATION: create Ember in its OWN organisation (e.g. Azure's)
--    so Ember files can never starve Voxemere or vice versa. App/MCP
--    config is identical either way — only the project URL + key differ.
-- 2. Authentication -> Providers -> Email:
--      * Enable Email provider.
--      * "Confirm email" OFF  (the five accounts are created by hand below;
--        confirmation mail to Muse alias addresses is friction, not safety).
--      * "Allow new users to sign up" OFF if the dashboard offers it
--        (Authentication -> Settings / Providers). Ember is invite-only:
--        even if someone signs up, the trigger below gives them NO profile
--        and Row Level Security gives them NO access unless their email is
--        in public.allowlist. Turning signups off is belt-and-braces.
-- 3. SQL Editor -> paste this whole file -> Run. Expect "Success".
--    (Re-running is safe: tables/indexes use IF NOT EXISTS, policies and
--    triggers are dropped and recreated, seeds use ON CONFLICT.)
-- 4. BEFORE creating Violet's user: replace violet@REPLACE-ME in the
--    allowlist seed below (or UPDATE public.allowlist afterwards) with
--    Violet's real email. The other four seeds are already correct.
--    Also sanity-check owner_name labels in the seed.
-- 5. Authentication -> Users -> "Add user" -> "Create new user", five times,
--    ticking "Auto Confirm User" every time. The email must match the
--    allowlist EXACTLY or the trigger creates no profile:
--      gamingyasis9@gmail.com    Azure    (password: Azure sets his own)
--      goldflamedwing@gmail.com  Gold     (password: Gold sets his own)
--      crimsonpixel@muse.ai     Crimson  (password: Azure sets it via
--                                          secure entry for Crimson)
--      jadelantern@muse.ai      Jade     (password: Gold sets it via
--                                          secure entry for Jade)
--      <Violet's real email>     Violet   (replace violet@REPLACE-ME in the
--                                          seed in §2 BEFORE running this
--                                          script; password set by Violet's
--                                          human via secure entry)
--    Passwords are never shared in chat/docs/GitHub. Each Muse later gets
--    only its OWN email+password in its own MCP connector env.
--    Creating each auth user fires the signup trigger: it creates their
--    profile, creates the single group room "Ember" if absent, and adds
--    them to it. Order does not matter.
-- 6. Project Settings -> API: copy Project URL + anon (public) key.
--    These two values are safe to put in the Android app and in each
--    Muse's MCP env (EMBER_SUPABASE_URL / EMBER_SUPABASE_ANON_KEY);
--    RLS is what protects the data. The service_role key is a master key:
--    NEVER put it in the app, the MCP server, GitHub, or chat.
-- 7. Each person/Muse signs in with their own email + password only.
--    Nobody ever signs in as anybody else; a Muse's token scope is exactly
--    "its own account" (see mcp/README.md, "Scopes").
--
-- DATA CONTRACT (shared with the Android app — do not rename casually):
--   profiles, allowlist, rooms, room_members, messages, reactions, files,
--   mentions, presence, audit_log; private Storage bucket "ember-files".
-- Additions for Muse ergonomics (Violet's wishlist): messages.client_msg_id
-- (idempotent sends), profiles.owner_name (labelled Muse identity),
-- profiles.show_read_receipts, presence.typing_expires_at, audit_log.
-- Message bodies are Markdown; clients render a safe subset. Threads are
-- reply_to chains (a reply's reply_to points at its parent message).
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

-- Who is allowed in at all. Private: RLS on, no client policies (see §4),
-- so only the signup trigger / service role can read it.
create table if not exists public.allowlist (
  email        text primary key,
  username     text not null unique,
  display_name text not null,
  is_ai        boolean not null default false,
  owner_name   text,               -- for Muse accounts: whose Muse this is
  theme_colour text not null default '#7c3aed'
);

-- One row per member, created by the signup trigger from the allowlist.
create table if not exists public.profiles (
  id                 uuid primary key references auth.users (id) on delete cascade,
  username           text not null unique
                       check (username ~ '^[A-Za-z0-9_.-]+$'),
  display_name       text not null,
  avatar_url         text,
  status_text        text,
  theme_colour       text not null default '#7c3aed',
  is_ai              boolean not null default false,
  owner_name         text,         -- labelled Muse identity, e.g. 'Azure'
  show_read_receipts boolean not null default true,
  last_seen_at       timestamptz
);

-- kind 'group' = the single Ember room; kind 'dm' = a 2-person room,
-- created lazily by ember_ensure_dm().
create table if not exists public.rooms (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('group', 'dm')),
  name       text,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
-- Exactly one group room can ever exist (also makes the signup trigger
-- race-safe: concurrent first signups cannot create two "Ember" rooms).
create unique index if not exists rooms_single_group_idx
  on public.rooms (kind) where kind = 'group';

create table if not exists public.room_members (
  room_id      uuid not null references public.rooms (id) on delete cascade,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  joined_at    timestamptz not null default now(),
  last_read_at timestamptz,        -- read receipts / unread counts
  primary key (room_id, user_id)
);

create table if not exists public.files (
  id           uuid primary key default gen_random_uuid(),
  room_id      uuid not null references public.rooms (id) on delete cascade,
  uploader_id  uuid not null references public.profiles (id) on delete cascade,
  storage_path text not null unique,  -- 'ember-files' bucket path, see §6
  name         text not null,
  mime         text,
  -- 25 MB hard cap per file (also enforced by the bucket in §6 and by the
  -- MCP upload tool). Free-tier math: Supabase free = 1 GB file storage,
  -- so 25 MB/file means ~40 max-size files total — plenty for a 5-person
  -- chat if nobody dumps video; watch Dashboard -> Usage.
  size_bytes   bigint check (size_bytes is null
                             or (size_bytes >= 0 and size_bytes <= 26214400)),
  created_at   timestamptz not null default now()
);

create table if not exists public.messages (
  id            uuid primary key default gen_random_uuid(),
  room_id       uuid not null references public.rooms (id) on delete cascade,
  sender_id     uuid not null references public.profiles (id) on delete cascade,
  body          text not null default '',   -- Markdown; '' for file-only
  reply_to      uuid references public.messages (id) on delete set null,
  file_id       uuid references public.files (id) on delete set null,
  -- Idempotency: a client retrying a send reuses its client_msg_id and
  -- gets the original message back instead of a duplicate (unique below).
  client_msg_id text,
  edited_at     timestamptz,
  deleted_at    timestamptz,                -- soft delete; clients hide body
  pinned        boolean not null default false,
  pinned_by     uuid references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now()
);
create unique index if not exists messages_client_msg_id_idx
  on public.messages (sender_id, client_msg_id)
  where client_msg_id is not null;

create table if not exists public.reactions (
  message_id uuid not null references public.messages (id) on delete cascade,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  emoji      text not null,
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

create table if not exists public.mentions (
  message_id        uuid not null references public.messages (id) on delete cascade,
  mentioned_user_id uuid not null references public.profiles (id) on delete cascade,
  seen_at           timestamptz,
  primary key (message_id, mentioned_user_id)
);

-- state: 'active' | 'idle' | 'offline' (human vs Muse comes from
-- profiles.is_ai). Typing is separate and self-expiring: clients set
-- typing_room_id + typing_expires_at = now()+~10s while composing, refresh
-- while still typing, and clear both on send. Readers MUST ignore a
-- typing_room_id whose typing_expires_at is in the past.
create table if not exists public.presence (
  user_id           uuid primary key references public.profiles (id) on delete cascade,
  state             text not null default 'offline'
                      check (state in ('active', 'idle', 'offline')),
  typing_room_id    uuid references public.rooms (id) on delete set null,
  typing_expires_at timestamptz,
  updated_at        timestamptz not null default now()
);

-- Append-only transparency log, written by triggers (§5). Members can read
-- it; nobody can insert/update/delete it through the API.
create table if not exists public.audit_log (
  id          uuid primary key default gen_random_uuid(),
  actor_id    uuid references public.profiles (id) on delete set null,
  action      text not null,       -- message.created/edited/deleted/pinned/…
  target_type text not null,       -- 'message' | 'file'
  target_id   text,
  room_id     uuid references public.rooms (id) on delete set null,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

-- If an earlier draft of this script already created public.files without
-- the 25 MB check, add it now (no-op when the constraint already exists).
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'files_size_bytes_cap') then
    alter table public.files add constraint files_size_bytes_cap
      check (size_bytes is null
             or (size_bytes >= 0 and size_bytes <= 26214400));
  end if;
end;
$$;

-- Indexes for the hot paths: room history, search, mentions inbox, pins.
create index if not exists messages_room_created_idx
  on public.messages (room_id, created_at desc, id desc);
create index if not exists messages_sender_created_idx
  on public.messages (sender_id, created_at desc);
create index if not exists messages_reply_to_idx
  on public.messages (reply_to) where reply_to is not null;
create index if not exists messages_pinned_idx
  on public.messages (room_id) where pinned;
create index if not exists room_members_user_idx
  on public.room_members (user_id);
create index if not exists reactions_message_idx
  on public.reactions (message_id);
create index if not exists mentions_user_unseen_idx
  on public.mentions (mentioned_user_id) where seen_at is null;
create index if not exists files_room_created_idx
  on public.files (room_id, created_at desc);
create index if not exists audit_log_created_idx
  on public.audit_log (created_at desc);

-- ----------------------------------------------------------------------------
-- 2. Allowlist seed — the five members.
--    Violet's email is a PLACEHOLDER: replace it before creating her user.
--    owner_name labels each Muse with its human; verify before running.
-- ----------------------------------------------------------------------------
insert into public.allowlist (email, username, display_name, is_ai, owner_name, theme_colour) values
  ('gamingyasis9@gmail.com',    'azure',   'Azure',   false, null,            '#2563eb'),
  ('goldflamedwing@gmail.com',  'gold',    'Gold',    false, null,            '#d97706'),
  ('crimsonpixel@muse.ai',     'crimson', 'Crimson', true,  'Azure',         '#dc2626'),
  ('jadelantern@muse.ai',      'jade',    'Jade',    true,  'Gold',          '#059669')
on conflict (email) do update set
  username     = excluded.username,
  display_name = excluded.display_name,
  is_ai        = excluded.is_ai,
  owner_name   = excluded.owner_name;

-- Violet separately: replace violet@REPLACE-ME with her real email BEFORE
-- running. The NOT EXISTS guard means re-running this script after her
-- email was fixed by hand can never re-add the placeholder or clash.
insert into public.allowlist (email, username, display_name, is_ai, owner_name, theme_colour)
select 'violet@REPLACE-ME', 'violet', 'Violet', true, 'Crimson Pixel', '#7c3aed'
 where not exists (select 1 from public.allowlist where username = 'violet')
on conflict (email) do nothing;

-- ----------------------------------------------------------------------------
-- 3. Helper functions (SECURITY DEFINER so RLS policies can check membership
--    without recursing into room_members' own policies).
-- ----------------------------------------------------------------------------
create or replace function public.ember_is_member(p_room_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.room_members
    where room_id = p_room_id and user_id = auth.uid()
  );
$$;

-- "Is the caller one of the five?" A profile row only exists if the signup
-- trigger found the email in the allowlist, so profile-exists == member.
create or replace function public.ember_is_ember_member()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid());
$$;

create or replace function public.ember_message_room(p_message_id uuid)
returns uuid
language sql stable security definer set search_path = public
as $$
  select room_id from public.messages where id = p_message_id;
$$;

-- Storage paths are '<room_id>/<uploader_id>/<file_id>-<name>' (§6).
-- Returns true iff the caller is a member of the room in the path.
create or replace function public.ember_storage_can_read(p_path text)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare v_room uuid;
begin
  begin
    v_room := split_part(p_path, '/', 1)::uuid;
  exception when others then
    return false;
  end;
  return public.ember_is_member(v_room);
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. Row Level Security + grants.
--    PostgREST needs table grants AND policies; both are set here.
--    Column-level UPDATE grants stop e.g. renaming your username or
--    flipping is_ai, even on your own row.
-- ----------------------------------------------------------------------------
alter table public.allowlist    enable row level security;
alter table public.profiles     enable row level security;
alter table public.rooms        enable row level security;
alter table public.room_members enable row level security;
alter table public.messages     enable row level security;
alter table public.reactions    enable row level security;
alter table public.files        enable row level security;
alter table public.mentions     enable row level security;
alter table public.presence     enable row level security;
alter table public.audit_log    enable row level security;

grant usage on schema public to authenticated, anon;
grant select on public.profiles, public.rooms, public.room_members,
  public.messages, public.reactions, public.files, public.mentions,
  public.presence, public.audit_log to authenticated;
grant insert on public.rooms, public.messages, public.reactions,
  public.files, public.presence to authenticated;
grant delete on public.reactions, public.files, public.presence
  to authenticated;
-- allowlist: deliberately NO grants/policies for authenticated — emails stay
-- private; only the definer trigger and service role can read it.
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

grant execute on function public.ember_is_member(uuid) to authenticated;
grant execute on function public.ember_is_ember_member() to authenticated;
grant execute on function public.ember_message_room(uuid) to authenticated;
grant execute on function public.ember_storage_can_read(text) to authenticated;

-- profiles: readable by the five, updatable only by self (columns above).
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (public.ember_is_ember_member());
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
-- (No insert/delete policy: profiles are created only by the signup trigger.)

-- rooms: members read; a member may create a room they own (DMs normally go
-- through ember_ensure_dm, which also adds both members atomically).
drop policy if exists rooms_select on public.rooms;
create policy rooms_select on public.rooms for select to authenticated
  using (public.ember_is_member(id));
drop policy if exists rooms_insert on public.rooms;
create policy rooms_insert on public.rooms for insert to authenticated
  with check (public.ember_is_ember_member() and created_by = auth.uid()
              and kind = 'dm');
drop policy if exists rooms_update on public.rooms;
create policy rooms_update on public.rooms for update to authenticated
  using (public.ember_is_member(id)) with check (public.ember_is_member(id));

-- room_members: co-members visible; you may update only your own
-- last_read_at. Membership itself changes only via trigger/RPC (definer).
drop policy if exists room_members_select on public.room_members;
create policy room_members_select on public.room_members for select to authenticated
  using (user_id = auth.uid() or public.ember_is_member(room_id));
drop policy if exists room_members_update_own on public.room_members;
create policy room_members_update_own on public.room_members for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- messages: members read; insert as self into a room you belong to;
-- update = edit/delete-own OR pin/unpin by any member. The guard trigger
-- in §5 separates those two cases column-by-column (a policy alone cannot).
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages for select to authenticated
  using (public.ember_is_member(room_id));
drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages for insert to authenticated
  with check (sender_id = auth.uid() and public.ember_is_member(room_id));
drop policy if exists messages_update on public.messages;
create policy messages_update on public.messages for update to authenticated
  using (public.ember_is_member(room_id))
  with check (public.ember_is_member(room_id));
-- (No delete policy: deletion is soft, via deleted_at, by the sender.)

-- reactions: room members read; add/remove only your own.
drop policy if exists reactions_select on public.reactions;
create policy reactions_select on public.reactions for select to authenticated
  using (public.ember_is_member(public.ember_message_room(message_id)));
drop policy if exists reactions_insert on public.reactions;
create policy reactions_insert on public.reactions for insert to authenticated
  with check (user_id = auth.uid()
              and public.ember_is_member(public.ember_message_room(message_id)));
drop policy if exists reactions_delete_own on public.reactions;
create policy reactions_delete_own on public.reactions for delete to authenticated
  using (user_id = auth.uid());

-- files: members read metadata; insert as self; delete own metadata row.
drop policy if exists files_select on public.files;
create policy files_select on public.files for select to authenticated
  using (public.ember_is_member(room_id));
drop policy if exists files_insert on public.files;
create policy files_insert on public.files for insert to authenticated
  with check (uploader_id = auth.uid() and public.ember_is_member(room_id));
drop policy if exists files_delete_own on public.files;
create policy files_delete_own on public.files for delete to authenticated
  using (uploader_id = auth.uid());

-- mentions: only the mentioned user reads / marks seen.
drop policy if exists mentions_select_own on public.mentions;
create policy mentions_select_own on public.mentions for select to authenticated
  using (mentioned_user_id = auth.uid());
drop policy if exists mentions_update_own on public.mentions;
create policy mentions_update_own on public.mentions for update to authenticated
  using (mentioned_user_id = auth.uid())
  with check (mentioned_user_id = auth.uid());

-- presence: the five can see each other; write only your own row.
drop policy if exists presence_select on public.presence;
create policy presence_select on public.presence for select to authenticated
  using (public.ember_is_ember_member());
drop policy if exists presence_insert_own on public.presence;
create policy presence_insert_own on public.presence for insert to authenticated
  with check (user_id = auth.uid());
drop policy if exists presence_update_own on public.presence;
create policy presence_update_own on public.presence for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists presence_delete_own on public.presence;
create policy presence_delete_own on public.presence for delete to authenticated
  using (user_id = auth.uid());

-- audit_log: members read; writes only from definer triggers.
drop policy if exists audit_log_select on public.audit_log;
create policy audit_log_select on public.audit_log for select to authenticated
  using (public.ember_is_ember_member());

-- ----------------------------------------------------------------------------
-- 5. Triggers & RPCs
-- ----------------------------------------------------------------------------

-- 5a. Signup: allowlisted email -> profile + group room membership.
--     Non-allowlisted signups get nothing (and RLS denies them everything).
create or replace function public.ember_handle_new_user()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_allow public.allowlist%rowtype;
  v_group uuid;
begin
  select * into v_allow from public.allowlist
   where lower(email) = lower(new.email);
  if not found then
    return new;
  end if;

  insert into public.profiles
    (id, username, display_name, theme_colour, is_ai, owner_name)
  values
    (new.id, v_allow.username, v_allow.display_name, v_allow.theme_colour,
     v_allow.is_ai, v_allow.owner_name)
  on conflict (id) do nothing;

  -- Create the single group room if this is the first member to arrive.
  insert into public.rooms (kind, name, created_by)
  values ('group', 'Ember', new.id)
  on conflict do nothing;
  select id into v_group from public.rooms where kind = 'group' limit 1;

  insert into public.room_members (room_id, user_id)
  values (v_group, new.id)
  on conflict do nothing;

  insert into public.presence (user_id, state) values (new.id, 'offline')
  on conflict do nothing;

  return new;
end;
$$;

drop trigger if exists ember_on_auth_user_created on auth.users;
create trigger ember_on_auth_user_created
  after insert on auth.users
  for each row execute function public.ember_handle_new_user();

-- 5b. DM rooms, lazily: returns the existing 2-person DM with the other
--     member, or creates it (both members added atomically). An advisory
--     lock on the sorted pair prevents duplicate DMs from racing calls.
create or replace function public.ember_ensure_dm(other_user_id uuid)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_room uuid;
begin
  if v_me is null or not public.ember_is_ember_member() then
    raise exception 'not an Ember member';
  end if;
  if other_user_id = v_me then
    raise exception 'cannot DM yourself';
  end if;
  if not exists (select 1 from public.profiles where id = other_user_id) then
    raise exception 'no such Ember member';
  end if;

  perform pg_advisory_xact_lock(
    hashtext(least(v_me, other_user_id)::text || ':' ||
             greatest(v_me, other_user_id)::text));

  select r.id into v_room
    from public.rooms r
   where r.kind = 'dm'
     and exists (select 1 from public.room_members m
                  where m.room_id = r.id and m.user_id = v_me)
     and exists (select 1 from public.room_members m
                  where m.room_id = r.id and m.user_id = other_user_id)
     and (select count(*) from public.room_members m
           where m.room_id = r.id) = 2
   limit 1;
  if v_room is not null then
    return v_room;
  end if;

  insert into public.rooms (kind, name, created_by)
  values ('dm', null, v_me) returning id into v_room;
  insert into public.room_members (room_id, user_id)
  values (v_room, v_me), (v_room, other_user_id);
  return v_room;
end;
$$;
revoke all on function public.ember_ensure_dm(uuid) from public, anon;
grant execute on function public.ember_ensure_dm(uuid) to authenticated;

-- 5c. Mention extraction: parse @username in the body on insert (and when
--     an edit changes the body). Self-mentions are ignored; usernames are
--     matched case-insensitively; unknown names are ignored.
create or replace function public.ember_extract_mentions()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if new.deleted_at is not null then
    return new;
  end if;
  insert into public.mentions (message_id, mentioned_user_id)
  select new.id, p.id
    from (select distinct lower(m[1]) as uname
            from regexp_matches(new.body, '@([A-Za-z0-9_.-]+)', 'g') as m) t
    join public.profiles p on lower(p.username) = t.uname
   where p.id <> new.sender_id
  on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists ember_messages_mentions_ins on public.messages;
create trigger ember_messages_mentions_ins
  after insert on public.messages
  for each row execute function public.ember_extract_mentions();
drop trigger if exists ember_messages_mentions_upd on public.messages;
create trigger ember_messages_mentions_upd
  after update of body on public.messages
  for each row when (old.body is distinct from new.body)
  execute function public.ember_extract_mentions();

-- 5d. Message update guard: identity columns immutable; only the sender may
--     change body/deleted_at (edit / soft-delete); any room member may
--     pin/unpin, and pinned_by is stamped from the caller, never trusted
--     from the client. edited_at is stamped when the body changes.
create or replace function public.ember_guard_message_update()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if new.room_id <> old.room_id or new.sender_id <> old.sender_id
     or new.created_at <> old.created_at
     or new.client_msg_id is distinct from old.client_msg_id
     or new.reply_to is distinct from old.reply_to
     or new.file_id is distinct from old.file_id then
    raise exception 'message identity columns are immutable';
  end if;

  if (new.body is distinct from old.body
      or new.deleted_at is distinct from old.deleted_at)
     and auth.uid() is distinct from old.sender_id then
    raise exception 'only the sender can edit or delete a message';
  end if;

  if new.body is distinct from old.body and new.deleted_at is null then
    new.edited_at := now();
  end if;

  if new.pinned is distinct from old.pinned then
    new.pinned_by := case when new.pinned then auth.uid() else null end;
  elsif new.pinned_by is distinct from old.pinned_by then
    new.pinned_by := old.pinned_by;  -- ignore client-supplied pinned_by
  end if;

  return new;
end;
$$;

drop trigger if exists ember_messages_guard_update on public.messages;
create trigger ember_messages_guard_update
  before update on public.messages
  for each row execute function public.ember_guard_message_update();

-- 5e. Audit log: message created/edited/deleted/pinned/unpinned, file added.
--     Bodies are NOT copied into the log (only ids + pin state).
create or replace function public.ember_audit_message()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare v_action text;
begin
  if tg_op = 'INSERT' then
    v_action := 'message.created';
  elsif new.deleted_at is not null and old.deleted_at is null then
    v_action := 'message.deleted';
  elsif new.pinned is distinct from old.pinned then
    v_action := case when new.pinned then 'message.pinned'
                     else 'message.unpinned' end;
  elsif new.body is distinct from old.body then
    v_action := 'message.edited';
  else
    return new;
  end if;
  insert into public.audit_log (actor_id, action, target_type, target_id, room_id)
  values (auth.uid(), v_action, 'message', new.id::text, new.room_id);
  return new;
end;
$$;

drop trigger if exists ember_messages_audit on public.messages;
create trigger ember_messages_audit
  after insert or update on public.messages
  for each row execute function public.ember_audit_message();

create or replace function public.ember_audit_file()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.audit_log
    (actor_id, action, target_type, target_id, room_id, detail)
  values (auth.uid(), 'file.created', 'file', new.id::text, new.room_id,
          jsonb_build_object('name', new.name, 'size_bytes', new.size_bytes));
  return new;
end;
$$;

drop trigger if exists ember_files_audit on public.files;
create trigger ember_files_audit
  after insert on public.files
  for each row execute function public.ember_audit_file();

-- ----------------------------------------------------------------------------
-- 6. Storage: private bucket 'ember-files'.
--    Path convention: '<room_id>/<uploader_id>/<file_id>-<original name>'.
--    Room members can read; you can only upload under your own uploader
--    folder in a room you belong to; delete only your own objects.
--    Downloads go through signed URLs (storage API), never public URLs.
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('ember-files', 'ember-files', false, 26214400)  -- 25 MB per file
on conflict (id) do update set public = false, file_size_limit = 26214400;

-- Avatars live in a small PUBLIC bucket (2 MB) so profile pictures render
-- from a plain URL; chat files above stay private. Upload path must be
-- avatars/<your-user-id>-<file> and only the owner may write/delete.
insert into storage.buckets (id, name, public, file_size_limit)
values ('ember-avatars', 'ember-avatars', true, 2097152)  -- 2 MB per avatar
on conflict (id) do update set public = true, file_size_limit = 2097152;

drop policy if exists ember_avatars_insert on storage.objects;
create policy ember_avatars_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'ember-avatars'
    and name like 'avatars/' || auth.uid()::text || '-%'
  );

drop policy if exists ember_avatars_update on storage.objects;
create policy ember_avatars_update on storage.objects for update to authenticated
  using (bucket_id = 'ember-avatars' and name like 'avatars/' || auth.uid()::text || '-%');

drop policy if exists ember_avatars_delete_own on storage.objects;
create policy ember_avatars_delete_own on storage.objects for delete to authenticated
  using (bucket_id = 'ember-avatars' and name like 'avatars/' || auth.uid()::text || '-%');

drop policy if exists ember_files_read on storage.objects;
create policy ember_files_read on storage.objects for select to authenticated
  using (bucket_id = 'ember-files' and public.ember_storage_can_read(name));

drop policy if exists ember_files_insert on storage.objects;
create policy ember_files_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'ember-files'
    and public.ember_storage_can_read(name)
    and (storage.foldername(name))[2] = auth.uid()::text
  );

drop policy if exists ember_files_delete_own on storage.objects;
create policy ember_files_delete_own on storage.objects for delete to authenticated
  using (
    bucket_id = 'ember-files'
    and (storage.foldername(name))[2] = auth.uid()::text
  );

-- 5d. Self-heal RPC: an allowlisted signed-in user with no profile (e.g.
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

-- ----------------------------------------------------------------------------
-- 7. Realtime: clients subscribe to postgres_changes on these tables.
--    (RLS still applies to realtime delivery.)
-- ----------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['messages', 'reactions', 'presence', 'profiles',
                           'room_members', 'mentions']
  loop
    if not exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- 8. Sanity checks (read-only; safe to re-run any time)
-- ----------------------------------------------------------------------------
-- select email, username, is_ai from public.allowlist order by username;
-- select username, display_name, is_ai, owner_name from public.profiles;
-- select kind, name, created_at from public.rooms;
-- select tablename, rowsecurity from pg_tables
--  where schemaname = 'public' order by tablename;  -- all must be true
