-- Run in the SQL Editor for project nkdhryqpiulrepmphwmt as postgres.
-- The client row and SELECT grant already exist. Allow only Supabase Auth to
-- read registered clients through RLS; keep the existing hook and registrations.
begin;
alter table evsharps_connector.clients enable row level security;
drop policy if exists evsharps_auth_read_clients on evsharps_connector.clients;
create policy evsharps_auth_read_clients
  on evsharps_connector.clients
  for select
  to supabase_auth_admin
  using (true);
commit;
