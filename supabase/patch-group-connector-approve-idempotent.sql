-- Ember fix 2026-12-25: duplicate approve (group_connectors_name_key)
-- Run in Supabase SQL Editor. Idempotent approve: existing connector
-- returns as-is, stale pending request resolves to approved.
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

revoke all on function public.ember_approve_group_connector_request(uuid) from public;
grant execute on function public.ember_approve_group_connector_request(uuid)
  to authenticated, anon;
update public.group_connector_requests r
   set status='approved', reviewed_at=now()
 where r.status='pending'
   and exists (select 1 from public.group_connectors c where c.name=r.name);
