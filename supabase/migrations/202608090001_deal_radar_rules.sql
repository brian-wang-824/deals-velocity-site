-- Store only the bounded push-enabled projection for an anonymous installation.
-- Rule display names remain browser-local and delivery rows retain only generic
-- source/count metadata.
-- Browser and Edge validators include jsonb's separator whitespace in their
-- byte calculation so every accepted projection fits this canonical text gate.
alter table public.push_subscriptions
  add column if not exists radar_rules jsonb not null
    default '{"version":1,"rules":[]}'::jsonb;

alter table public.push_subscriptions
  drop constraint if exists valid_radar_rules;

alter table public.push_subscriptions
  add constraint valid_radar_rules check (
    (
      jsonb_typeof(radar_rules) = 'object'
      and radar_rules ? 'version'
      and radar_rules -> 'version' = '1'::jsonb
      and radar_rules ? 'rules'
      and jsonb_typeof(radar_rules -> 'rules') = 'array'
      and case
        when jsonb_typeof(radar_rules -> 'rules') = 'array'
          then jsonb_array_length(radar_rules -> 'rules') <= 5
        else false
      end
      and octet_length(convert_to(radar_rules::text, 'UTF8')) <= 8192
    ) is true
  );

comment on column public.push_subscriptions.radar_rules is
  'Private bounded Deal Radar push criteria; display names are never stored remotely';
