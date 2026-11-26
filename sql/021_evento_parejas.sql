-- Partidos de pádel por parejas, varias rotaciones en la misma jornada.
-- Aplicar en crm_padel tras 020_pagos_operacion_duplicados.sql.

create table if not exists public.evento_parejas (
  id uuid primary key default gen_random_uuid(),
  edicion_id uuid not null references public.evento_ediciones (id) on delete cascade,
  jornada_id uuid references public.evento_jornadas (id) on delete cascade,
  inscripcion_a uuid not null references public.evento_inscripciones (id) on delete cascade,
  inscripcion_b uuid not null references public.evento_inscripciones (id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint evento_parejas_distintos_chk check (inscripcion_a <> inscripcion_b)
);

create unique index if not exists evento_parejas_unicas_idx
  on public.evento_parejas (
    edicion_id,
    coalesce(jornada_id, '00000000-0000-0000-0000-000000000000'::uuid),
    least(inscripcion_a, inscripcion_b),
    greatest(inscripcion_a, inscripcion_b)
  );

create index if not exists evento_parejas_edicion_idx
  on public.evento_parejas (edicion_id);

comment on table public.evento_parejas is
  'Pareja de dos inscritos. Puede ser de una jornada (se vuelven a sortear) o de toda la edición.';

alter table public.evento_resultados
  alter column inscripcion_a drop not null,
  alter column inscripcion_b drop not null;

alter table public.evento_resultados
  add column if not exists pareja_a uuid references public.evento_parejas (id) on delete restrict,
  add column if not exists pareja_b uuid references public.evento_parejas (id) on delete restrict,
  add column if not exists rotacion integer;

alter table public.evento_resultados
  drop constraint if exists evento_resultados_modo_chk;
alter table public.evento_resultados
  add constraint evento_resultados_modo_chk check (
    (
      inscripcion_a is not null
      and inscripcion_b is not null
      and pareja_a is null
      and pareja_b is null
    )
    or (
      pareja_a is not null
      and pareja_b is not null
      and pareja_a <> pareja_b
      and inscripcion_a is null
      and inscripcion_b is null
    )
  );

alter table public.evento_resultados
  drop constraint if exists evento_resultados_rotacion_chk;
alter table public.evento_resultados
  add constraint evento_resultados_rotacion_chk
  check (rotacion is null or rotacion >= 1);

comment on column public.evento_resultados.rotacion is
  'Turno dentro de la jornada. En la misma rotación hay varios partidos a la vez; la siguiente cambia los cruces.';

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_padel') then
    alter table public.evento_parejas owner to crm_padel;
  end if;
end
$$;
