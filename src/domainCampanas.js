const fs = require('fs');
const { query } = require('./db');
const { requireAdmin } = require('./authz');
const { requireUser } = require('./session');
const { cartelPublicUrl, uploadCartel, resolveCartel } = require('./storage');
const { normalizeConfig } = require('./domainEventos');

function esUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || '')
  );
}

function texto(raw, max) {
  if (raw == null) return null;
  const s = String(raw).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!s) return null;
  return s.slice(0, max);
}

function idsEdicion(raw) {
  if (!Array.isArray(raw)) return [];
  const ids = [...new Set(raw.map(v => String(v || '')).filter(esUuid))];
  return ids.slice(0, 30);
}

async function edicionesValidas(ids) {
  if (!ids.length) return [];
  const { rows } = await query(
    `SELECT id FROM evento_ediciones WHERE id = ANY($1::uuid[])`,
    [ids]
  );
  return rows.map(r => r.id);
}

async function reemplazarEnlaces(campanaId, ids) {
  await query(`DELETE FROM campana_ediciones WHERE campana_id = $1`, [campanaId]);
  for (const edicionId of ids) {
    await query(
      `INSERT INTO campana_ediciones (campana_id, edicion_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [campanaId, edicionId]
    );
  }
}

const SELECT_LISTA = `
  SELECT c.id, c.nombre, c.notas, c.cartel_path, c.config_pyl, c.updated_at,
    coalesce((
      SELECT json_agg(json_build_object(
        'id', e.id,
        'nombre', e.nombre,
        'aforo', e.aforo
      ) ORDER BY e.nombre)
      FROM campana_ediciones ce
      JOIN evento_ediciones e ON e.id = ce.edicion_id
      WHERE ce.campana_id = c.id
    ), '[]'::json) AS ediciones
  FROM campanas c
`;

function publicar(row) {
  return {
    id: row.id,
    nombre: row.nombre,
    notas: row.notas,
    cartel_path: row.cartel_path,
    cartel_url: row.cartel_path ? cartelPublicUrl(row.cartel_path) : null,
    config_pyl: normalizeConfig(row.config_pyl),
    updated_at: row.updated_at,
    ediciones: Array.isArray(row.ediciones) ? row.ediciones : [],
  };
}

function mountDomainCampanas(app) {
  app.get('/api/campanas', requireUser, requireAdmin, async (_req, res) => {
    try {
      const { rows } = await query(`${SELECT_LISTA} ORDER BY c.updated_at DESC`);
      res.json({ data: rows.map(publicar) });
    } catch (error) {
      console.error('[campanas] list', error);
      res.status(500).json({ error: 'No se pudieron cargar las campañas' });
    }
  });

  app.post('/api/campanas', requireUser, requireAdmin, async (req, res) => {
    try {
      const nombre = texto(req.body?.nombre, 120);
      if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' });
      const notas = texto(req.body?.notas, 2000);
      const pedidas = idsEdicion(req.body?.edicion_ids);
      const validas = await edicionesValidas(pedidas);
      if (validas.length !== pedidas.length) {
        return res.status(400).json({ error: 'Hay un evento que no existe' });
      }
      const { rows } = await query(
        `INSERT INTO campanas (nombre, notas) VALUES ($1, $2) RETURNING id`,
        [nombre, notas]
      );
      await reemplazarEnlaces(rows[0].id, validas);
      const creada = await query(`${SELECT_LISTA} WHERE c.id = $1`, [rows[0].id]);
      res.status(201).json({ data: publicar(creada.rows[0]) });
    } catch (error) {
      console.error('[campanas] create', error);
      res.status(500).json({ error: 'No se pudo crear la campaña' });
    }
  });

  app.patch('/api/campanas/:id', requireUser, requireAdmin, async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!esUuid(id)) return res.status(404).json({ error: 'Campaña no encontrada' });
      const nombre = texto(req.body?.nombre, 120);
      if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' });
      const notas = texto(req.body?.notas, 2000);
      const pedidas = idsEdicion(req.body?.edicion_ids);
      const validas = await edicionesValidas(pedidas);
      if (validas.length !== pedidas.length) {
        return res.status(400).json({ error: 'Hay un evento que no existe' });
      }
      const { rowCount } = await query(
        `UPDATE campanas SET nombre = $2, notas = $3, updated_at = now() WHERE id = $1`,
        [id, nombre, notas]
      );
      if (!rowCount) return res.status(404).json({ error: 'Campaña no encontrada' });
      await reemplazarEnlaces(id, validas);
      const creada = await query(`${SELECT_LISTA} WHERE c.id = $1`, [id]);
      res.json({ data: publicar(creada.rows[0]) });
    } catch (error) {
      console.error('[campanas] patch', error);
      res.status(500).json({ error: 'No se pudo guardar la campaña' });
    }
  });

  app.put('/api/campanas/:id/config', requireUser, requireAdmin, async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!esUuid(id)) return res.status(404).json({ error: 'Campaña no encontrada' });
      const config = normalizeConfig(req.body?.config ?? req.body);
      const { rows } = await query(
        `UPDATE campanas SET config_pyl = $2::jsonb, updated_at = now()
         WHERE id = $1 RETURNING id, config_pyl`,
        [id, JSON.stringify(config)]
      );
      if (!rows[0]) return res.status(404).json({ error: 'Campaña no encontrada' });
      res.json({ data: { config: normalizeConfig(rows[0].config_pyl) } });
    } catch (error) {
      console.error('[campanas] config', error);
      res.status(500).json({ error: 'No se pudo guardar el estudio' });
    }
  });

  app.post(
    '/api/campanas/:id/cartel',
    requireUser,
    requireAdmin,
    (req, res, next) => {
      uploadCartel.single('file')(req, res, err => {
        if (err) return res.status(400).json({ error: err.message });
        next();
      });
    },
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        if (!esUuid(id)) return res.status(404).json({ error: 'Campaña no encontrada' });
        if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
        const { rows: prev } = await query(
          `SELECT cartel_path FROM campanas WHERE id = $1`,
          [id]
        );
        if (!prev[0]) {
          fs.unlinkSync(req.file.path);
          return res.status(404).json({ error: 'Campaña no encontrada' });
        }
        await query(
          `UPDATE campanas SET cartel_path = $2, updated_at = now() WHERE id = $1`,
          [id, req.file.filename]
        );
        await query(
          `UPDATE evento_ediciones e
             SET cartel_path = $2, updated_at = now()
            FROM campana_ediciones ce
           WHERE ce.campana_id = $1 AND ce.edicion_id = e.id`,
          [id, req.file.filename]
        );
        const old = prev[0].cartel_path;
        if (old && old !== req.file.filename) {
          const sigue = await query(
            `SELECT 1 FROM campanas WHERE cartel_path = $1
             UNION ALL
             SELECT 1 FROM evento_ediciones WHERE cartel_path = $1
             LIMIT 1`,
            [old]
          );
          if (!sigue.rows[0]) {
            const oldFile = resolveCartel(old);
            if (oldFile && fs.existsSync(oldFile)) {
              try {
                fs.unlinkSync(oldFile);
              } catch {
                /* ignore */
              }
            }
          }
        }
        const creada = await query(`${SELECT_LISTA} WHERE c.id = $1`, [id]);
        res.json({ data: publicar(creada.rows[0]) });
      } catch (error) {
        console.error('[campanas] cartel', error);
        if (req.file?.path && fs.existsSync(req.file.path)) {
          try {
            fs.unlinkSync(req.file.path);
          } catch {
            /* ignore */
          }
        }
        res.status(500).json({ error: 'No se pudo subir el cartel' });
      }
    }
  );
}

module.exports = { mountDomainCampanas };
