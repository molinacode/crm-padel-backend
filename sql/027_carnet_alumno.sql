-- Carnet de asistencia: token reutilizable en el alumno.
-- El QR se dibuja en el navegador. Esta columna solo guarda el secreto.

ALTER TABLE public.alumnos
  ADD COLUMN IF NOT EXISTS carnet_token text;

CREATE UNIQUE INDEX IF NOT EXISTS alumnos_carnet_token_idx
  ON public.alumnos (carnet_token)
  WHERE carnet_token IS NOT NULL;

COMMENT ON COLUMN public.alumnos.carnet_token IS
  'Token reutilizable del carnet de asistencia. 32 bytes en base64url. Regenerarlo invalida el QR anterior.';
