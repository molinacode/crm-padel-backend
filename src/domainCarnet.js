const crypto = require('crypto');
const { query } = require('./db');
const { requireAdmin, requireStaff } = require('./authz');

function publicBaseUrl() {
  return (process.env.PUBLIC_URL || 'http://localhost:5175').replace(/\/$/, '');
}

function carnetUrl(token) {
  return `${publicBaseUrl()}/c/${token}`;
}

function nuevoToken() {
  return crypto.randomBytes(32).toString('base64url');
}

async function asegurarCarnet(alumnoId) {
  const actual = await query(
    `SELECT id, carnet_token FROM public.alumnos WHERE id = $1 LIMIT 1`,
    [alumnoId]
  );
  const alumno = actual.rows[0];
  if (!alumno) return null;
  if (alumno.carnet_token) return alumno.carnet_token;

  const token = nuevoToken();
  const creado = await query(
    `UPDATE public.alumnos
     SET carnet_token = $2
     WHERE id = $1 AND carnet_token IS NULL
     RETURNING carnet_token`,
    [alumnoId, token]
  );
  if (creado.rows[0]) return creado.rows[0].carnet_token;

  const otra = await query(
    `SELECT carnet_token FROM public.alumnos WHERE id = $1 LIMIT 1`,
    [alumnoId]
  );
  return otra.rows[0]?.carnet_token || null;
}

async function clasesDelAlumno(alumnoId) {
  const { rows } = await query(
    `SELECT c.nombre, c.dia_semana, c.hora_inicio, c.hora_fin
     FROM public.alumnos_clases ac
     JOIN public.clases c ON c.id = ac.clase_id
     WHERE ac.alumno_id = $1
     ORDER BY c.dia_semana NULLS LAST, c.hora_inicio NULLS LAST, c.nombre`,
    [alumnoId]
  );
  return rows.map(row => ({
    nombre: row.nombre || 'Clase',
    dia: row.dia_semana || null,
    hora: [row.hora_inicio, row.hora_fin].filter(Boolean).join('–') || null,
  }));
}

function mountDomainCarnet(app) {
  app.get('/api/alumnos/:id/carnet', requireStaff, async (req, res) => {
    try {
      const token = await asegurarCarnet(req.params.id);
      if (!token) return res.status(404).json({ error: 'Alumno no encontrado' });
      return res.json({ url: carnetUrl(token) });
    } catch (error) {
      console.error('[carnet] asegurar', error);
      return res.status(500).json({ error: 'No se pudo preparar el carnet' });
    }
  });

  app.post('/api/alumnos/:id/carnet/regenerar', requireAdmin, async (req, res) => {
    try {
      const token = nuevoToken();
      const { rows } = await query(
        `UPDATE public.alumnos
         SET carnet_token = $2, updated_at = now()
         WHERE id = $1
         RETURNING carnet_token`,
        [req.params.id, token]
      );
      if (!rows[0]) return res.status(404).json({ error: 'Alumno no encontrado' });
      return res.json({ url: carnetUrl(rows[0].carnet_token) });
    } catch (error) {
      console.error('[carnet] regenerar', error);
      return res.status(500).json({ error: 'No se pudo regenerar el carnet' });
    }
  });

  app.get('/api/public/carnets/:token', async (req, res) => {
    try {
      const token = String(req.params.token || '');
      if (token.length < 20) {
        return res.status(404).json({ error: 'Este carnet no es válido' });
      }
      const { rows } = await query(
        `SELECT id, nombre, activo
         FROM public.alumnos
         WHERE carnet_token = $1
         LIMIT 1`,
        [token]
      );
      const alumno = rows[0];
      if (!alumno) return res.status(404).json({ error: 'Este carnet no es válido' });
      const clases = await clasesDelAlumno(alumno.id);
      return res.json({
        data: {
          nombre: alumno.nombre,
          activo: alumno.activo !== false,
          clases,
        },
      });
    } catch (error) {
      console.error('[carnet] publico', error);
      return res.status(500).json({ error: 'No se pudo leer el carnet' });
    }
  });
}

module.exports = { mountDomainCarnet };
