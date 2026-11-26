-- Plazo, precio de alumno y de fuera, y entrada de un uso.
-- Aplicar en crm_padel tras 022_legal_actas.sql.

alter table public.evento_ediciones
  add column if not exists abre_at timestamptz,
  add column if not exists cierra_at timestamptz,
  add column if not exists precio_alumno_centimos integer,
  add column if not exists precio_externo_centimos integer;

alter table public.evento_ediciones
  drop constraint if exists evento_ediciones_precio_alumno_chk;
alter table public.evento_ediciones
  add constraint evento_ediciones_precio_alumno_chk
  check (precio_alumno_centimos is null or precio_alumno_centimos >= 0);

alter table public.evento_ediciones
  drop constraint if exists evento_ediciones_precio_externo_chk;
alter table public.evento_ediciones
  add constraint evento_ediciones_precio_externo_chk
  check (precio_externo_centimos is null or precio_externo_centimos >= 0);

comment on column public.evento_ediciones.abre_at is
  'Apertura general. Un alumno puede inscribirse desde 24 h antes.';
comment on column public.evento_ediciones.cierra_at is
  'Cierre del plazo. Después no hay altas ni se sube a nadie de la espera.';

update public.evento_ediciones
   set precio_alumno_centimos = precio_centimos
 where precio_alumno_centimos is null and precio_centimos is not null;

update public.evento_ediciones
   set precio_externo_centimos = precio_centimos
 where precio_externo_centimos is null and precio_centimos is not null;

alter table public.evento_inscripciones
  add column if not exists importe_previsto_centimos integer,
  add column if not exists entrada_token text,
  add column if not exists entrada_usada_at timestamptz;

alter table public.evento_inscripciones
  drop constraint if exists evento_inscripciones_importe_previsto_chk;
alter table public.evento_inscripciones
  add constraint evento_inscripciones_importe_previsto_chk
  check (importe_previsto_centimos is null or importe_previsto_centimos >= 0);

create unique index if not exists evento_inscripciones_entrada_token_idx
  on public.evento_inscripciones (entrada_token)
  where entrada_token is not null;

-- La jornada de nivelación de noviembre ya tiene dos hermanas con el mismo teléfono.
-- El índice solo cubre altas desde el 15 de noviembre para no reescribir ese evento.
create unique index if not exists evento_inscripciones_tel_vivo_idx
  on public.evento_inscripciones (edicion_id, telefono_e164)
  where estado <> 'rechazado'
    and created_at >= timestamptz '2026-11-15 00:00:00+01';

comment on column public.evento_inscripciones.importe_previsto_centimos is
  'Precio aplicado al apuntarse. El pago usa este importe.';
comment on column public.evento_inscripciones.entrada_token is
  'Entrada de un uso. No se crea en lista de espera.';

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_padel') then
    alter table public.evento_ediciones owner to crm_padel;
    alter table public.evento_inscripciones owner to crm_padel;
  end if;
end
$$;
