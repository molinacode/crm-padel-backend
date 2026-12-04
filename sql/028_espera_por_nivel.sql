-- Tope de la lista de espera de cada nivel. Vacío = sin tope.

ALTER TABLE public.evento_ediciones
  ADD COLUMN IF NOT EXISTS espera_por_nivel integer;

ALTER TABLE public.evento_ediciones
  DROP CONSTRAINT IF EXISTS evento_ediciones_espera_por_nivel_chk;

ALTER TABLE public.evento_ediciones
  ADD CONSTRAINT evento_ediciones_espera_por_nivel_chk
  CHECK (espera_por_nivel IS NULL OR espera_por_nivel > 0);

COMMENT ON COLUMN public.evento_ediciones.espera_por_nivel IS
  'Máximo de personas en lista de espera por nivel. Vacío = sin tope. Al llenarse las plazas del nivel, la siguiente entra aquí.';
