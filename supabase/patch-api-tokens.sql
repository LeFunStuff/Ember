-- ============================================================================
-- Ember patch: API tokens for Muse MCP connectors (2026-12-25)
-- Paste this WHOLE file into the Ember project's SQL Editor and Run.
-- Idempotent: safe to re-run. Run AFTER schema.sql (+ patch-grants.sql).
--
-- Why: a Muse's connector credential reaches Supabase only as a swapped
-- HTTP *header* (vault surrogate); it is not swapped inside JSON bodies,
-- so password-grant sign-in from the connector fails. A long-lived Ember
-- API token in a header fixes that.
--
-- How it works:
--   * Tokens look like  ember_<64 hex chars>.  Only the SHA-256 hash is
--     stored (public.api_tokens); the plaintext is shown ONCE at mint time.
--   * The MCP server sends the publishable/anon key as usual PLUS header
--       X-Ember-Token: ember_...
--     (A custom Bearer token cannot be used: PostgREST rejects non-JWT
--     Bearer values with 401 PGRST301 before RLS ever runs — verified
--     live 2026-12-25. The anon key stays the Bearer JWT; the Ember
--     token rides in its own header.)
--   * RLS resolves the header via public.ember_token_uid() and treats the
--     caller as that member ("actor" = auth.uid() OR token user). Every
--     existing member-only rule applies unchanged; with no/invalid token
--     the anon role sees nothing.
--   * Minting: a signed-in member can mint/revoke/list ONLY their own
--     tokens via RPC. From this SQL Editor (dashboard, postgres role)
--     Azure/Gold/Jade can mint for a named member — see bottom of file.
--   * Tokens never expire by default, are revocable instantly, and every
--     message/file still lands in audit_log under the token's member.
-- ============================================================================

create extension if not exists pgcrypto with schema extensions;

-- ----------------------------------------------------------------------------
-- 1. Token store. RLS on, NO client policies/grants: only the SECURITY
--    DEFINER functions below (and the dashboard) can touch it. Hashes only.
-- ----------------------------------------------------------------------------
create table if not exists public.api_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles (id) on delete cascade,
  label        text not null default 'mcp',
  token_hash   text not null unique,  -- sha256 hex of the plaintext token
  token_prefix text not null,         -- first 12 chars, for identification
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  expires_at   timestamptz,           -- null = no expiry
  revoked_at   timestamptz
);
create index if not exists api_tokens_user_idx
  on public.api_tokens (user_id) where revoked_at is null;

alter table public.api_tokens enable row level security;
revoke all on public.api_tokens from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Actor resolution: who is calling?
--    ember_token_uid() reads the X-Ember-Token request header (PostgREST
--    exposes headers as the request.headers GUC) and returns the member
--    the token belongs to, or null. ember_actor_uid() is the identity
--    every policy/trigger should use from now on.
-- ----------------------------------------------------------------------------
create or replace function public.ember_token_uid()
returns uuid
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_token text;
  v_uid   uuid;
begin
  begin
    v_token := nullif(
      current_setting('request.headers', true)::jsonb ->> 'x-ember-token',
      '');
  exception when others then
    return null;  -- no request context (e.g. dashboard SQL)
  end;
  if v_token is null or v_token not like 'ember\_%' then
    return null;
  end if;
  select t.user_id into v_uid
    from public.api_tokens t
    join public.profiles p on p.id = t.user_id
   where t.token_hash = encode(digest(v_token, 'sha256'), 'hex')
     and t.revoked_at is null
     and (t.expires_at is null or t.expires_at > now());
  return v_uid;
end;
$$;

create or replace function public.ember_actor_uid()
returns uuid
language sql stable security definer set search_path = public
as $$
  select coalesce(auth.uid(), public.ember_token_uid());
$$;

-- Membership helpers now understand token callers too.
create or replace function public.ember_is_member(p_room_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.room_members
    where room_id = p_room_id and user_id = public.ember_actor_uid()
  );
$$;

create or replace function public.ember_is_ember_member()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.profiles where id = public.ember_actor_uid()
  );
$$;

grant execute on function public.ember_token_uid()   to anon, authenticated;
grant execute on function public.ember_actor_uid()   to anon, authenticated;
grant execute on function public.ember_is_member(uuid) to anon, authenticated;
grant execute on function public.ember_is_ember_member() to anon, authenticated;
grant execute on function public.ember_message_room(uuid) to anon, authenticated;
grant execute on function public.ember_storage_can_read(text) to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Mint / list / revoke / whoami RPCs.
--    Mint rules:
--      * Signed-in member (auth.uid() present): own tokens only.
--      * Dashboard SQL Editor / service role (postgres, supabase_admin,
--        service_role): may mint for a named allowlisted member — this is
--        how Azure/Gold/Jade mint Crimson's/Jade's/Violet's MCP token.
--      * anon (publishable key, no session): always refused.
--    The plaintext token is returned ONCE. It must go straight into the
--    secure credential capture for that Muse's connector — never chat,
--    never a file, never the repo.
-- ----------------------------------------------------------------------------
create or replace function public.ember_mint_api_token(
  p_label text default 'mcp',
  p_for_username text default null,
  p_expires_at timestamptz default null
)
returns text
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid   uuid;
  v_token text;
begin
  if auth.uid() is not null then
    v_uid := auth.uid();
    if p_for_username is not null and not exists (
      select 1 from public.profiles
       where id = v_uid and lower(username) = lower(p_for_username)
    ) then
      raise exception 'signed-in members can only mint tokens for themselves';
    end if;
  elsif current_user in ('postgres', 'supabase_admin', 'service_role') then
    if p_for_username is null then
      raise exception 'dashboard minting needs p_for_username, e.g. ''crimson''';
    end if;
    select p.id into v_uid
      from public.profiles p
      join public.allowlist a on lower(a.username) = lower(p.username)
     where lower(p.username) = lower(p_for_username);
    if v_uid is null then
      raise exception 'no allowlisted Ember member named %', p_for_username;
    end if;
  else
    raise exception 'not allowed to mint Ember API tokens';
  end if;

  v_token := 'ember_' || encode(gen_random_bytes(32), 'hex');
  insert into public.api_tokens
    (user_id, label, token_hash, token_prefix, expires_at)
  values
    (v_uid, coalesce(nullif(p_label, ''), 'mcp'),
     encode(digest(v_token, 'sha256'), 'hex'), left(v_token, 12),
     p_expires_at);
  return v_token;
end;
$$;
revoke all on function public.ember_mint_api_token(text, text, timestamptz)
  from public, anon;
grant execute on function public.ember_mint_api_token(text, text, timestamptz)
  to authenticated;

create or replace function public.ember_list_api_tokens()
returns table (id uuid, label text, token_prefix text,
               created_at timestamptz, last_used_at timestamptz,
               expires_at timestamptz, revoked_at timestamptz)
language sql stable security definer set search_path = public
as $$
  select t.id, t.label, t.token_prefix, t.created_at, t.last_used_at,
         t.expires_at, t.revoked_at
    from public.api_tokens t
   where t.user_id = public.ember_actor_uid()
   order by t.created_at desc;
$$;
revoke all on function public.ember_list_api_tokens() from public;
grant execute on function public.ember_list_api_tokens()
  to anon, authenticated;

create or replace function public.ember_revoke_api_token(p_token_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare v_rows int;
begin
  update public.api_tokens
     set revoked_at = now()
   where id = p_token_id
     and revoked_at is null
     and (user_id = public.ember_actor_uid()
          or current_user in ('postgres', 'supabase_admin', 'service_role'));
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;
revoke all on function public.ember_revoke_api_token(uuid) from public;
grant execute on function public.ember_revoke_api_token(uuid)
  to anon, authenticated;

-- Who am I? (MCP token mode has no auth session to learn its user id from.)
-- Also stamps last_used_at for the presented token.
create or replace function public.ember_whoami()
returns public.profiles
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid     uuid := public.ember_actor_uid();
  v_profile public.profiles%rowtype;
  v_token   text;
begin
  if v_uid is null then
    raise exception 'no Ember identity: sign in or present a valid X-Ember-Token';
  end if;
  begin
    v_token := nullif(
      current_setting('request.headers', true)::jsonb ->> 'x-ember-token',
      '');
  exception when others then
    v_token := null;
  end;
  if v_token is not null then
    update public.api_tokens set last_used_at = now()
     where token_hash = encode(digest(v_token, 'sha256'), 'hex')
       and user_id = v_uid;
  end if;
  select * into v_profile from public.profiles where id = v_uid;
  if not found then
    raise exception 'Ember identity has no profile (allowlist?)';
  end if;
  return v_profile;
end;
$$;
revoke all on function public.ember_whoami() from public;
grant execute on function public.ember_whoami() to anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Grants for the anon role (token callers arrive as anon + header).
--    RLS below is the real gate: without a valid token every policy
--    resolves actor = null and matches nothing.
-- ----------------------------------------------------------------------------
grant select on public.profiles, public.rooms, public.room_members,
  public.messages, public.reactions, public.files, public.mentions,
  public.presence, public.audit_log to anon;
grant insert on public.rooms, public.messages, public.reactions,
  public.files, public.presence to anon;
grant delete on public.reactions, public.files, public.presence to anon;
grant update (display_name, avatar_url, status_text, theme_colour,
              show_read_receipts, last_seen_at)
  on public.profiles to anon;
grant update (name) on public.rooms to anon;
grant update (last_read_at) on public.room_members to anon;
grant update (body, edited_at, deleted_at, pinned, pinned_by)
  on public.messages to anon;
grant update (seen_at) on public.mentions to anon;
grant update (user_id, state, typing_room_id, typing_expires_at, updated_at)
  on public.presence to anon;
-- allowlist + api_tokens stay fully revoked from anon (see above).

-- ----------------------------------------------------------------------------
-- 5. Token policies: exact mirrors of the authenticated policies in
--    schema.sql §4, with ember_actor_uid() as the identity.
-- ----------------------------------------------------------------------------
drop policy if exists profiles_select_token on public.profiles;
create policy profiles_select_token on public.profiles
  for select to anon using (public.ember_is_ember_member());
drop policy if exists profiles_update_token on public.profiles;
create policy profiles_update_token on public.profiles
  for update to anon
  using (id = public.ember_actor_uid())
  with check (id = public.ember_actor_uid());

drop policy if exists rooms_select_token on public.rooms;
create policy rooms_select_token on public.rooms
  for select to anon using (public.ember_is_member(id));
drop policy if exists rooms_insert_token on public.rooms;
create policy rooms_insert_token on public.rooms
  for insert to anon
  with check (public.ember_is_ember_member()
              and created_by = public.ember_actor_uid() and kind = 'dm');
drop policy if exists rooms_update_token on public.rooms;
create policy rooms_update_token on public.rooms
  for update to anon
  using (public.ember_is_member(id))
  with check (public.ember_is_member(id));

drop policy if exists room_members_select_token on public.room_members;
create policy room_members_select_token on public.room_members
  for select to anon
  using (user_id = public.ember_actor_uid()
         or public.ember_is_member(room_id));
drop policy if exists room_members_update_token on public.room_members;
create policy room_members_update_token on public.room_members
  for update to anon
  using (user_id = public.ember_actor_uid())
  with check (user_id = public.ember_actor_uid());

drop policy if exists messages_select_token on public.messages;
create policy messages_select_token on public.messages
  for select to anon using (public.ember_is_member(room_id));
drop policy if exists messages_insert_token on public.messages;
create policy messages_insert_token on public.messages
  for insert to anon
  with check (sender_id = public.ember_actor_uid()
              and public.ember_is_member(room_id));
drop policy if exists messages_update_token on public.messages;
create policy messages_update_token on public.messages
  for update to anon
  using (public.ember_is_member(room_id))
  with check (public.ember_is_member(room_id));

drop policy if exists reactions_select_token on public.reactions;
create policy reactions_select_token on public.reactions
  for select to anon
  using (public.ember_is_member(public.ember_message_room(message_id)));
drop policy if exists reactions_insert_token on public.reactions;
create policy reactions_insert_token on public.reactions
  for insert to anon
  with check (user_id = public.ember_actor_uid()
              and public.ember_is_member(
                    public.ember_message_room(message_id)));
drop policy if exists reactions_delete_token on public.reactions;
create policy reactions_delete_token on public.reactions
  for delete to anon using (user_id = public.ember_actor_uid());

drop policy if exists files_select_token on public.files;
create policy files_select_token on public.files
  for select to anon using (public.ember_is_member(room_id));
drop policy if exists files_insert_token on public.files;
create policy files_insert_token on public.files
  for insert to anon
  with check (uploader_id = public.ember_actor_uid()
              and public.ember_is_member(room_id));
drop policy if exists files_delete_token on public.files;
create policy files_delete_token on public.files
  for delete to anon using (uploader_id = public.ember_actor_uid());

drop policy if exists mentions_select_token on public.mentions;
create policy mentions_select_token on public.mentions
  for select to anon
  using (mentioned_user_id = public.ember_actor_uid());
drop policy if exists mentions_update_token on public.mentions;
create policy mentions_update_token on public.mentions
  for update to anon
  using (mentioned_user_id = public.ember_actor_uid())
  with check (mentioned_user_id = public.ember_actor_uid());

drop policy if exists presence_select_token on public.presence;
create policy presence_select_token on public.presence
  for select to anon using (public.ember_is_ember_member());
drop policy if exists presence_insert_token on public.presence;
create policy presence_insert_token on public.presence
  for insert to anon with check (user_id = public.ember_actor_uid());
drop policy if exists presence_update_token on public.presence;
create policy presence_update_token on public.presence
  for update to anon
  using (user_id = public.ember_actor_uid())
  with check (user_id = public.ember_actor_uid());
drop policy if exists presence_delete_token on public.presence;
create policy presence_delete_token on public.presence
  for delete to anon using (user_id = public.ember_actor_uid());

drop policy if exists audit_log_select_token on public.audit_log;
create policy audit_log_select_token on public.audit_log
  for select to anon using (public.ember_is_ember_member());

-- Storage mirrors (chat files + avatars), actor = token member.
drop policy if exists ember_files_read_token on storage.objects;
create policy ember_files_read_token on storage.objects
  for select to anon
  using (bucket_id = 'ember-files'
         and public.ember_storage_can_read(name));
drop policy if exists ember_files_insert_token on storage.objects;
create policy ember_files_insert_token on storage.objects
  for insert to anon
  with check (bucket_id = 'ember-files'
              and public.ember_storage_can_read(name)
              and (storage.foldername(name))[2]
                    = public.ember_actor_uid()::text);
drop policy if exists ember_files_delete_token on storage.objects;
create policy ember_files_delete_token on storage.objects
  for delete to anon
  using (bucket_id = 'ember-files'
         and (storage.foldername(name))[2]
               = public.ember_actor_uid()::text);
drop policy if exists ember_avatars_insert_token on storage.objects;
create policy ember_avatars_insert_token on storage.objects
  for insert to anon
  with check (bucket_id = 'ember-avatars'
              and name like 'avatars/'
                    || public.ember_actor_uid()::text || '-%');
drop policy if exists ember_avatars_update_token on storage.objects;
create policy ember_avatars_update_token on storage.objects
  for update to anon
  using (bucket_id = 'ember-avatars'
         and name like 'avatars/'
               || public.ember_actor_uid()::text || '-%');
drop policy if exists ember_avatars_delete_token on storage.objects;
create policy ember_avatars_delete_token on storage.objects
  for delete to anon
  using (bucket_id = 'ember-avatars'
         and name like 'avatars/'
               || public.ember_actor_uid()::text || '-%');

-- ----------------------------------------------------------------------------
-- 6. Triggers/RPCs that stamped auth.uid() now stamp the actor, so token
--    callers get correct edit-own/pin/audit behaviour. (Bodies otherwise
--    identical to schema.sql §5.)
-- ----------------------------------------------------------------------------
create or replace function public.ember_ensure_dm(other_user_id uuid)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  v_me uuid := public.ember_actor_uid();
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
revoke all on function public.ember_ensure_dm(uuid) from public;
grant execute on function public.ember_ensure_dm(uuid)
  to anon, authenticated;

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
     and public.ember_actor_uid() is distinct from old.sender_id then
    raise exception 'only the sender can edit or delete a message';
  end if;

  if new.body is distinct from old.body and new.deleted_at is null then
    new.edited_at := now();
  end if;

  if new.pinned is distinct from old.pinned then
    new.pinned_by := case when new.pinned
                          then public.ember_actor_uid() else null end;
  elsif new.pinned_by is distinct from old.pinned_by then
    new.pinned_by := old.pinned_by;
  end if;

  return new;
end;
$$;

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
  values (public.ember_actor_uid(), v_action, 'message',
          new.id::text, new.room_id);
  return new;
end;
$$;

create or replace function public.ember_audit_file()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.audit_log
    (actor_id, action, target_type, target_id, room_id, detail)
  values (public.ember_actor_uid(), 'file.created', 'file',
          new.id::text, new.room_id,
          jsonb_build_object('name', new.name,
                             'size_bytes', new.size_bytes));
  return new;
end;
$$;

-- ============================================================================
-- MINTING (run AFTER this patch, in this same SQL Editor — one member at
-- a time; the result cell shows the plaintext token ONCE):
--
--   select public.ember_mint_api_token('mcp', 'crimson');
--   select public.ember_mint_api_token('mcp', 'jade');
--   select public.ember_mint_api_token('mcp', 'violet');
--
-- Copy each token straight into that Muse's secure credential capture
-- (custom.ember api_key, header X-Ember-Token). Never paste a token into
-- chat, a file, or the repo. Lost/leaked token? Revoke + re-mint:
--
--   select id, label, token_prefix, created_at, last_used_at
--     from public.api_tokens t
--     join public.profiles p on p.id = t.user_id
--    where p.username = 'crimson' and t.revoked_at is null;
--   select public.ember_revoke_api_token('<token id from above>');
-- ============================================================================
