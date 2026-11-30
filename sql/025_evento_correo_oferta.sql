-- Correo del inscrito y oferta de plaza desde la lista de espera.
-- Aplicar en crm_padel tras 024_campanas.sql.

alter table public.evento_inscripciones
  add column if not exists email text,
  add column if not exists oferta text,
  add column if not exists espera_desde timestamptz;

alter table public.evento_inscripciones
  drop constraint if exists evento_inscripciones_oferta_chk;
alter table public.evento_inscripciones
  add constraint evento_inscripciones_oferta_chk
  check (oferta is null or oferta in ('pendiente', 'aceptada', 'rechazada'));

update public.evento_inscripciones
  set espera_desde = created_at
  where estado = 'espera' and espera_desde is null;

comment on column public.evento_inscripciones.email is
  'Correo al que se envía la entrada. Null si el alta no lo trajo.';
comment on column public.evento_inscripciones.oferta is
  'Plaza ofrecida desde la lista de espera: pendiente (sin contestar), aceptada o rechazada. Null si entró con plaza directa.';
comment on column public.evento_inscripciones.espera_desde is
  'Momento en que pasó a la lista de espera. La oferta sale por este orden. Al mover a espera se actualiza y queda al final.';
