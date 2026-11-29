-- Numeric heat boundaries are private installation preferences in votes/hour.
-- NULL retains the current application defaults for pre-existing clients.
alter table public.push_subscriptions
  add column if not exists velocity_thresholds jsonb;

alter table public.push_subscriptions
  add constraint valid_velocity_thresholds check (
    velocity_thresholds is null or (
      case when jsonb_typeof(velocity_thresholds) = 'object' then
        velocity_thresholds ?& array['warming','hot','surging','blazing','on fire','inferno']
        and velocity_thresholds - array['warming','hot','surging','blazing','on fire','inferno'] = '{}'::jsonb
        and case when
          jsonb_typeof(velocity_thresholds -> 'warming') = 'number'
          and jsonb_typeof(velocity_thresholds -> 'hot') = 'number'
          and jsonb_typeof(velocity_thresholds -> 'surging') = 'number'
          and jsonb_typeof(velocity_thresholds -> 'blazing') = 'number'
          and jsonb_typeof(velocity_thresholds -> 'on fire') = 'number'
          and jsonb_typeof(velocity_thresholds -> 'inferno') = 'number'
        then
          (velocity_thresholds ->> 'warming')::numeric > 0
          and (velocity_thresholds ->> 'hot')::numeric > (velocity_thresholds ->> 'warming')::numeric
          and (velocity_thresholds ->> 'surging')::numeric > (velocity_thresholds ->> 'hot')::numeric
          and (velocity_thresholds ->> 'blazing')::numeric > (velocity_thresholds ->> 'surging')::numeric
          and (velocity_thresholds ->> 'on fire')::numeric > (velocity_thresholds ->> 'blazing')::numeric
          and (velocity_thresholds ->> 'inferno')::numeric > (velocity_thresholds ->> 'on fire')::numeric
          and (velocity_thresholds ->> 'inferno')::numeric <= 9007199254740991
        else false end
      else false end
    ) is true
  );

-- Retain the prior rate so both observations can be classified using the
-- installation's current preferences, without turning a settings edit into an alert.
-- The flag distinguishes migrated label-only history from a real unknown rate.
alter table public.deal_heat_state
  add column if not exists effective_velocity double precision,
  add column if not exists has_velocity_metrics boolean not null default false;

alter table public.deal_heat_state
  add constraint valid_effective_velocity check (
    (effective_velocity is null or (
      effective_velocity > '-Infinity'::double precision
      and effective_velocity < 'Infinity'::double precision
    ))
    and (has_velocity_metrics or effective_velocity is null)
  );

comment on column public.push_subscriptions.velocity_thresholds is
  'Private six-tier minimum velocities in votes/hour; NULL uses current defaults';
comment on column public.deal_heat_state.effective_velocity is
  'Previous recent velocity, falling back to lifetime only when recent is absent';
