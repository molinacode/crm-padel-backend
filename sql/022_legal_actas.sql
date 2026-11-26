-- Actas de las cláusulas legales. La ficha se puede borrar; el acta no.
-- Aplicar en crm_padel tras 021_evento_parejas.sql.

create table if not exists public.legal_documentos (
  id uuid primary key default gen_random_uuid(),
  clave text not null check (clave in ('clientes', 'potenciales', 'baja')),
  version integer not null check (version >= 1),
  titulo text not null,
  cuerpo text not null,
  vigente boolean not null default true,
  created_at timestamptz not null default now(),
  constraint legal_documentos_clave_version_key unique (clave, version)
);

create unique index if not exists legal_documentos_vigente_idx
  on public.legal_documentos (clave)
  where vigente;

create table if not exists public.legal_actas (
  id uuid primary key default gen_random_uuid(),
  documento_id uuid not null references public.legal_documentos (id),
  clave text not null,
  version integer not null,
  motivo text not null check (motivo in ('alta', 'baja')),
  firmante text not null,
  publicidad text check (publicidad in ('si', 'no')),
  telefono_e164 text,
  alumno_id uuid references public.alumnos (id) on delete set null,
  inscripcion_id uuid references public.evento_inscripciones (id) on delete set null,
  aceptada_at timestamptz not null default now(),
  ip text,
  user_agent text
);

create index if not exists legal_actas_telefono_idx
  on public.legal_actas (telefono_e164, clave);
create index if not exists legal_actas_alumno_idx
  on public.legal_actas (alumno_id);

comment on table public.legal_actas is
  'Prueba de qué texto se firmó y cuándo. Se conserva aunque se borre la ficha.';

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_padel') then
    alter table public.legal_documentos owner to crm_padel;
    alter table public.legal_actas owner to crm_padel;
  end if;
end
$$;
