-- Ember Group connector approval UI (2026-12-25)
-- Approval cards live in the Ember app: bottom nav -> 🔌 Connectors.
-- This patch makes proposals/decisions announce themselves in the Ember
-- group room no matter where they happen (MCP propose, app approve,
-- Dashboard), so Azure/Gold see the request in chat and tap through to
-- the card. Secrets are never in these messages.
--
-- Run in Supabase Dashboard -> SQL Editor (project pilngccfqlxsxntljsfu),
-- after patch-group-connectors.sql. Idempotent.

create or replace function public.ember_gc_announce(
  p_sender uuid, p_body text, p_dedupe text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_room uuid;
begin
  select id into v_room from public.rooms where kind = 'group' limit 1;
  if v_room is null or p_sender is null then return; end if;
  insert into public.messages (room_id, sender_id, body, client_msg_id)
  values (v_room, p_sender, p_body, p_dedupe)
  on conflict (sender_id, client_msg_id)
    where client_msg_id is not null do nothing;
end $$;

create or replace function public.ember_gc_request_announce()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.ember_gc_announce(new.requested_by,
      '🔌 Group connector **proposed**: `' || new.name || '` (' || new.url ||
      '). @azure @gold — approve or reject in Ember → 🔌 Connectors ' ||
      '(bottom nav), and paste its secret there if it needs one.',
      'gc-req-' || new.id::text);
  elsif tg_op = 'UPDATE' and old.status = 'pending'
        and new.status in ('approved', 'rejected') then
    perform public.ember_gc_announce(
      coalesce(new.reviewed_by, new.requested_by),
      '🔌 Group connector `' || new.name || '` **' || new.status || '**.',
      'gc-dec-' || new.id::text);
  end if;
  return new;
end $$;

drop trigger if exists gc_request_announce on public.group_connector_requests;
create trigger gc_request_announce
  after insert or update of status on public.group_connector_requests
  for each row execute function public.ember_gc_request_announce();

revoke all on function public.ember_gc_announce(uuid, text, text) from public;
-- No grants: only the trigger (security definer) calls it.
