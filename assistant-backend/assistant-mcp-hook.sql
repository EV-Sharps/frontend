-- Review and run in a TEST Supabase project first. This file is not auto-applied.
-- If an access-token hook is already configured, merge this logic into that hook.
-- Leave dynamic registration off until this hook and the Railway checks are installed.
begin;

create schema if not exists evsharps_connector;
revoke all on schema evsharps_connector from public, anon, authenticated;
create table if not exists evsharps_connector.clients (
  client_id uuid primary key,
  resource_url text not null check (resource_url ~ '^https://[^/?#]+/mcp$')
);
revoke all on evsharps_connector.clients from public, anon, authenticated;
grant usage on schema evsharps_connector to supabase_auth_admin;
grant select on evsharps_connector.clients to supabase_auth_admin;

-- The hook runs as supabase_auth_admin, which does not bypass RLS. A table
-- SELECT grant alone cannot expose registered clients when RLS is enabled.
alter table evsharps_connector.clients enable row level security;
drop policy if exists evsharps_auth_read_clients on evsharps_connector.clients;
create policy evsharps_auth_read_clients
  on evsharps_connector.clients
  for select
  to supabase_auth_admin
  using (true);

-- Deliberately do NOT grant this role to authenticator, anon or authenticated.
-- A connector JWT cannot assume a database role through the Supabase Data API.
do $$ begin
  if not exists (select from pg_roles where rolname = 'evsharps_mcp') then
    create role evsharps_mcp nologin noinherit;
  end if;
  if pg_has_role('authenticator', 'evsharps_mcp', 'MEMBER') then
    raise exception 'evsharps_mcp must not be granted to authenticator';
  end if;
end $$;

-- Check the entire stored redirect list. Supabase stores multiple URLs comma-separated.
-- Only one exact ChatGPT callback is eligible. Client names and request parameters
-- are controlled by the registrant and are never proof of a trusted destination.
create or replace function public.evsharps_chatgpt_client(candidate uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from auth.oauth_clients c
    where c.id = candidate and c.deleted_at is null and c.registration_type = 'dynamic'
      and (c.redirect_uris = 'https://chatgpt.com/connector_platform_oauth_redirect'
        or c.redirect_uris ~ '^https://chatgpt[.]com/connector/oauth/[a-zA-Z0-9_-]+$')
  );
$$;
revoke all on function public.evsharps_chatgpt_client(uuid) from public, anon, authenticated;
grant execute on function public.evsharps_chatgpt_client(uuid) to supabase_auth_admin, service_role;

create or replace function public.evsharps_connector_access_token(event jsonb)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  claims jsonb := event->'claims';
  client text := coalesce(event->'claims'->>'client_id', event->>'client_id');
  resource text;
begin
  if client is null then
    if event->>'authentication_method' = 'oauth_provider/authorization_code' then
      raise exception 'OAuth client identity is missing';
    end if;
    return event; -- Ordinary website/social sign-in and refresh remain unchanged.
  end if;
  select resource_url into resource from evsharps_connector.clients where client_id::text = client;
  if resource is null and public.evsharps_chatgpt_client(client::uuid) then
    -- Bind new ChatGPT registrations to the same resource as the reviewed app.
    select resource_url into resource from evsharps_connector.clients
      where client_id = 'd90985a0-904d-4bbf-890d-590715ec23a1';
  end if;
  if resource is null then raise exception 'OAuth client is not registered for EV Sharps'; end if;
  claims := claims || jsonb_build_object('aud', resource, 'role', 'evsharps_mcp',
    'client_id', client, 'evsharps_mcp', true);
  -- Required identity fields remain present; third-party clients do not need profile details.
  claims := claims || jsonb_build_object('email', '', 'phone', '', 'user_metadata', '{}'::jsonb,
    'app_metadata', '{}'::jsonb);
  -- A revoked OAuth grant stops refresh; existing access tokens live at most five minutes.
  claims := jsonb_set(claims, '{exp}', to_jsonb(least((claims->>'exp')::bigint, (claims->>'iat')::bigint + 300)));
  return jsonb_set(event, '{claims}', claims);
end;
$$;
revoke all on function public.evsharps_connector_access_token(jsonb) from public, anon, authenticated;
grant execute on function public.evsharps_connector_access_token(jsonb) to supabase_auth_admin;

-- Reviewed EV Sharps ChatGPT registration. A client ID is public, not a secret.
-- Keep this resource identical to ASSISTANT_MCP_URL in the Railway API service.
insert into evsharps_connector.clients (client_id, resource_url) values
  ('d90985a0-904d-4bbf-890d-590715ec23a1', 'https://api-production-3a3b.up.railway.app/mcp')
on conflict (client_id) do update set resource_url = excluded.resource_url;
commit;

-- Then enable this function as the Custom Access Token Hook in Authentication > Hooks.
-- Register any future reviewed clients here and in ASSISTANT_MCP_CLIENT_IDS.
-- Never store OAuth client secrets in this file or in the static frontend.
