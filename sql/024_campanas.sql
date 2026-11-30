-- Campañas: el anuncio (cartel y estudio). El evento se queda el torneo.
-- Aplicar en crm_padel tras 023_evento_plazo_entrada.sql.

create table if not exists public.campanas (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  notas text,
  cartel_path text,
  config_pyl jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.campana_ediciones (
  campana_id uuid not null references public.campanas (id) on delete cascade,
  edicion_id uuid not null references public.evento_ediciones (id) on delete cascade,
  primary key (campana_id, edicion_id)
);

create index if not exists campana_ediciones_edicion_idx
  on public.campana_ediciones (edicion_id);

comment on table public.campanas is
  'Anuncio: puede apuntar a un evento, a varios o a ninguno. Cartel y estudio de rentabilidad viven aquí.';

do $$
declare
  r record;
  cid uuid;
begin
  for r in
    select e.id, e.nombre, e.cartel_path, e.config_pyl
    from public.evento_ediciones e
    where not exists (
      select 1 from public.campana_ediciones ce where ce.edicion_id = e.id
    )
  loop
    insert into public.campanas (nombre, cartel_path, config_pyl)
    values (r.nombre, r.cartel_path, coalesce(r.config_pyl, '{}'::jsonb))
    returning id into cid;
    insert into public.campana_ediciones (campana_id, edicion_id)
    values (cid, r.id);
  end loop;
end
$$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_padel') then
    alter table public.campanas owner to crm_padel;
    alter table public.campana_ediciones owner to crm_padel;
  end if;
end
$$;
