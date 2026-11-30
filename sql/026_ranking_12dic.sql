-- Jornada del 12 de diciembre: dos niveles, 12 plazas cada uno, abre el 1 de diciembre.
-- Aplicar en crm_padel tras 025_evento_correo_oferta.sql.

alter table public.evento_ediciones
  add column if not exists aforo_por_nivel integer;

alter table public.evento_ediciones
  drop constraint if exists evento_ediciones_aforo_por_nivel_chk;
alter table public.evento_ediciones
  add constraint evento_ediciones_aforo_por_nivel_chk
  check (aforo_por_nivel is null or aforo_por_nivel > 0);

comment on column public.evento_ediciones.aforo_por_nivel is
  'Tope de plazas con sitio por cada valor de nivel. Null = no se parte el aforo.';

update public.evento_tipos
set subtitle = 'Iniciación y nivel medio · Mixto · Pozo',
    form_schema = '[
      {"key":"nombre","label":"Nombre","type":"text","required":true},
      {"key":"apellidos","label":"Apellidos","type":"text","required":true},
      {"key":"telefono","label":"Teléfono","type":"tel","required":true},
      {"key":"nivel","label":"Nivel","type":"select","required":true,
       "options":["Iniciación","Medio"]}
    ]'::jsonb,
    updated_at = now()
where slug = 'ranking-mixto';

update public.evento_ediciones e
set nombre = 'Ranking Mixto · 12 de diciembre',
    fecha_inicio = date '2026-12-12',
    publicado = true,
    inscripcion_abierta = true,
    abre_at = timestamptz '2026-12-01 00:00:00+01',
    aforo = 24,
    aforo_por_nivel = 12,
    precio_centimos = 1000,
    precio_alumno_centimos = 1000,
    precio_externo_centimos = 1000,
    cartel_path = 'cartel-ranking-mixto-12-dic.png',
    updated_at = now()
from public.evento_tipos t
where e.tipo_id = t.id
  and t.slug = 'ranking-mixto';
