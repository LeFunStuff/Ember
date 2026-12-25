-- Ember Group connectors (2026-12-25)
-- Azure/Gold configure custom MCP connections once; Crimson/Jade/Violet
-- use them through their single Ember MCP connection.
--
-- Run in Supabase Dashboard -> SQL Editor (project pilngccfqlxsxntljsfu).
-- Idempotent. Requires schema.sql + patch-api-tokens.sql already applied.
--
-- Security model:
--   * Config rows contain NO secret. auth_mode says where the secret
--     lives: 'vault' (Supabase Vault, set by a human via
--     ember_set_group_connector_secret, decrypted only inside a
--     security-definer RPC for an enabled connector + Ember member,
--     never returned by any list/get tool), 'env' (each Muse's local
--     EMBER_GROUP_SECRET_<REF> env var), or 'none'.
--   * Only human admins (azure/gold, is_ai=false) insert/update/delete
--     connectors or approve proposals. Muses may only propose.
--   * URLs must be https; the local proxy additionally resolves DNS
--     and refuses private/loopback/reserved addresses (SSRF guard).
--   * Every proxied call is audit-logged (actor, connector, tool, ok).

create table if not exists public.group_connectors (
  id            uuid primary key default gen_random_uuid(),
  name          text not null unique
                check (name ~ '^[a-z][a-z0-9_-]{1,63}$'),
  description   text not null default '',
  url           text not null check (url like 'https://%'),
  transport     text not null default 'streamable_http'
                check (transport in ('streamable_http')),
  auth_mode     text not null default 'none'
                check (auth_mode in ('none','bearer_vault','header_vault',
                                     'bearer_env','header_env')),
  auth_header   text,
  secret_ref    text,
  allowed_tools text[],            -- null = all tools on that server
  scopes        text[] not null default '{}',
  enabled       boolean not null default true,
  created_by    uuid references public.profiles(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (auth_mode = 'none' or secret_ref is not null),
  check (auth_mode not in ('header_vault','header_env')
         or auth_header is not null)
);

create table if not exists public.group_connector_requests (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (name ~ '^[a-z][a-z0-9_-]{1,63}$'),
  description  text not null default '',
  url          text not null check (url like 'https://%'),
  transport    text not null default 'streamable_http',
  auth_mode    text not null default 'none',
  auth_header  text,
  secret_ref   text,
  allowed_tools text[],
  scopes       text[] not null default '{}',
  status       text not null default 'pending'
               check (status in ('pending','approved','rejected')),
  requested_by uuid not null references public.profiles(id) on delete cascade,
  reviewed_by  uuid references public.profiles(id) on delete set null,
  created_at   timestamptz not null default now(),
  reviewed_at  timestamptz
);

create table if not exists public.group_connector_audit (
  id           uuid primary key default gen_random_uuid(),
  actor_id     uuid references public.profiles(id) on delete set null,
  connector_id uuid references public.group_connectors(id) on delete set null,
  connector_name text not null,
  action       text not null,       -- tools/list | tools/call | propose | approve...
  tool_name    text,
  ok           boolean not null,
  detail       text not null default '',
  created_at   timestamptz not null default now()
);

create or replace function public.ember_is_human_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles
    where id = public.ember_actor_uid()
      and is_ai = false and username in ('azure','gold'));
$$;

create or replace function public.ember_is_member_any()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles
                 where id = public.ember_actor_uid());
$$;

alter table public.group_connectors          enable row level security;
alter table public.group_connector_requests  enable row level security;
alter table public.group_connector_audit     enable row level security;

grant select, insert, update, delete
  on public.group_connectors, public.group_connector_requests,
     public.group_connector_audit
  to authenticated, anon;  -- anon = API-token mode; RLS decides

drop policy if exists gc_select on public.group_connectors;
create policy gc_select on public.group_connectors for select
  to authenticated, anon using (public.ember_is_member_any());
drop policy if exists gc_write on public.group_connectors;
create policy gc_write on public.group_connectors for all
  to authenticated, anon
  using (public.ember_is_human_admin())
  with check (public.ember_is_human_admin());

drop policy if exists gcr_select on public.group_connector_requests;
create policy gcr_select on public.group_connector_requests for select
  to authenticated, anon using (public.ember_is_member_any());
drop policy if exists gcr_insert on public.group_connector_requests;
create policy gcr_insert on public.group_connector_requests for insert
  to authenticated, anon
  with check (requested_by = public.ember_actor_uid()
              and status = 'pending');
drop policy if exists gcr_review on public.group_connector_requests;
create policy gcr_review on public.group_connector_requests for update
  to authenticated, anon
  using (public.ember_is_human_admin())
  with check (public.ember_is_human_admin());

drop policy if exists gca_select on public.group_connector_audit;
create policy gca_select on public.group_connector_audit for select
  to authenticated, anon using (public.ember_is_member_any());
drop policy if exists gca_insert on public.group_connector_audit;
create policy gca_insert on public.group_connector_audit for insert
  to authenticated, anon
  with check (actor_id = public.ember_actor_uid());

-- Human-only: store/replace a connector secret in Supabase Vault.
-- The secret is encrypted at rest; it never lands in group_connectors.
create or replace function public.ember_set_group_connector_secret(
  p_connector text, p_secret text)
returns void language plpgsql security definer set search_path = public as $$
declare v_ref text; v_id uuid;
begin
  if not public.ember_is_human_admin() then
    raise exception 'only Azure/Gold may set group connector secrets';
  end if;
  select secret_ref into v_ref from public.group_connectors
   where name = p_connector and auth_mode in ('bearer_vault','header_vault');
  if v_ref is null then
    raise exception 'no vault-auth connector named %', p_connector;
  end if;
  select id into v_id from vault.secrets where name = v_ref;
  if v_id is null then
    perform vault.create_secret(p_secret, v_ref,
      'Ember group connector ' || p_connector);
  else
    perform vault.update_secret(v_id, p_secret);
  end if;
end $$;

-- Internal: decrypted secret for an ENABLED vault connector, members
-- only. Called by the local Ember MCP proxy; result is used as an HTTP
-- header and never returned in tool output.
create or replace function public.ember_group_connector_secret(p_connector text)
returns text language plpgsql security definer set search_path = public as $$
declare v_ref text; v_secret text;
begin
  if not public.ember_is_member_any() then
    raise exception 'not an Ember member';
  end if;
  select secret_ref into v_ref from public.group_connectors
   where name = p_connector and enabled
     and auth_mode in ('bearer_vault','header_vault');
  if v_ref is null then
    raise exception 'no enabled vault-auth connector named %', p_connector;
  end if;
  select decrypted_secret into v_secret
    from vault.decrypted_secrets where name = v_ref;
  if v_secret is null then
    raise exception 'vault secret % not set yet (human: ember_set_group_connector_secret)', v_ref;
  end if;
  return v_secret;
end $$;

-- Human-only: approve a Muse proposal -> creates the connector.
create or replace function public.ember_approve_group_connector_request(p_id uuid)
returns public.group_connectors
language plpgsql security definer set search_path = public as $$
declare r public.group_connector_requests%rowtype;
        c public.group_connectors%rowtype;
begin
  if not public.ember_is_human_admin() then
    raise exception 'only Azure/Gold may approve group connectors';
  end if;
  select * into r from public.group_connector_requests where id = p_id;
  if not found then raise exception 'no request %', p_id; end if;
  -- Idempotent (2026-12-25 duplicate-approve bug): if the connector
  -- already exists (approved via another route / double tap), return
  -- it and resolve this request instead of violating name unique.
  select * into c from public.group_connectors where name = r.name;
  if found then
    update public.group_connector_requests
       set status='approved', reviewed_by=public.ember_actor_uid(),
           reviewed_at=now() where id = p_id and status='pending';
    return c;
  end if;
  if r.status <> 'pending' then
    raise exception 'request % is %', p_id, r.status;
  end if;
  insert into public.group_connectors
    (name, description, url, transport, auth_mode, auth_header,
     secret_ref, allowed_tools, scopes, enabled, created_by)
  values (r.name, r.description, r.url, r.transport, r.auth_mode,
          r.auth_header, r.secret_ref, r.allowed_tools, r.scopes,
          true, public.ember_actor_uid())
  on conflict (name) do update set enabled=true, updated_at=now()
  returning * into c;
  update public.group_connector_requests
     set status='approved', reviewed_by=public.ember_actor_uid(),
         reviewed_at=now() where id = p_id;
  return c;
end $$;

revoke all on function public.ember_set_group_connector_secret(text,text) from public;
revoke all on function public.ember_group_connector_secret(text) from public;
revoke all on function public.ember_approve_group_connector_request(uuid) from public;
grant execute on function public.ember_set_group_connector_secret(text,text)
  to authenticated, anon;
grant execute on function public.ember_group_connector_secret(text)
  to authenticated, anon;
grant execute on function public.ember_approve_group_connector_request(uuid)
  to authenticated, anon;
