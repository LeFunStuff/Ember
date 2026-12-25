-- Ember presence patch (2026-12-25): APK 0.1.0/0.1.1 sent UI state
-- words ('online'/'away') but presence.state only allowed
-- ('active','idle','offline'), so every presence write was rejected
-- and everyone showed offline. APK 0.1.2 maps to active/idle; this
-- patch also accepts the old words so older APKs work too.
-- Idempotent: safe to paste-run in the Ember project's SQL Editor.
alter table public.presence drop constraint if exists presence_state_check;
alter table public.presence add constraint presence_state_check
  check (state in ('active','idle','offline','online','away'));
-- Grants/RLS already correct (select/insert/update own row); re-assert:
grant select, insert on public.presence to authenticated;
grant update (state, typing_room_id, typing_expires_at, updated_at)
  on public.presence to authenticated;
