const { query } = require('./db');
const { requireStaff } = require('./authz');
const { requireUser } = require('./session');
const { CLAUSULAS } = require('./clausulasLegales');

let sembrado = false;

async function asegurarDocumentos() {
  if (sembrado) return;
  for (const c of CLAUSULAS) {
    await query(
      `INSERT INTO public.legal_documentos (clave, version, titulo, cuerpo, vigente)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (clave, version) DO UPDATE
         SET titulo = excluded.titulo,
             cuerpo = excluded.cuerpo,
             vigente = true`,
      [c.clave, c.version, c.titulo, c.cuerpo]
    );
    await query(
      `UPDATE public.legal_documentos
         SET vigente = false
       WHERE clave = $1 AND version <> $2 AND vigente`,
      [c.clave, c.version]
    );
  }
  sembrado = true;
}

async function documentoVigente(clave) {
  await asegurarDocumentos();
  const { rows } = await query(
    `SELECT id, clave, version, titulo, cuerpo
     FROM public.legal_documentos
     WHERE clave = $1 AND vigente
     ORDER BY version DESC
     LIMIT 1`,
    [clave]
  );
  return rows[0] || null;
}

function leerFirma(body) {
  const firmante = String(body?.firmante || '').trim();
  const publicidad = body?.publicidad == null ? null : String(body.publicidad);
  if (firmante.length < 3) {
    const err = new Error('Escribe tu nombre para firmar');
    err.status = 400;
    throw err;
  }
  if (publicidad != null && publicidad !== 'si' && publicidad !== 'no') {
    const err = new Error('Indica si aceptas la publicidad');
    err.status = 400;
    throw err;
  }
  if (body?.aceptada !== true) {
    const err = new Error('Hay que aceptar la cláusula');
    err.status = 400;
    throw err;
  }
  return { firmante: firmante.slice(0, 200), publicidad };
}

async function registrarActa(req, {
  clave,
  motivo,
  firmante,
  publicidad,
  telefono,
  alumnoId,
  inscripcionId,
}, db = null) {
  const doc = await documentoVigente(clave);
  if (!doc) {
    const err = new Error('No hay cláusula vigente');
    err.status = 500;
    throw err;
  }
  if ((clave === 'clientes' || clave === 'potenciales') && publicidad !== 'si' && publicidad !== 'no') {
    const err = new Error('Indica si aceptas la publicidad');
    err.status = 400;
    throw err;
  }
  const run = db ? (text, params) => db.query(text, params) : query;
  const { rows } = await run(
    `INSERT INTO public.legal_actas
       (documento_id, clave, version, motivo, firmante, publicidad,
        telefono_e164, alumno_id, inscripcion_id, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING id, clave, version, motivo, firmante, publicidad, aceptada_at`,
    [
      doc.id,
      doc.clave,
      doc.version,
      motivo,
      firmante,
      publicidad,
      telefono || null,
      alumnoId || null,
      inscripcionId || null,
      req.ip ? String(req.ip).slice(0, 80) : null,
      req.get ? String(req.get('user-agent') || '').slice(0, 300) : null,
    ]
  );
  return rows[0];
}

async function exigirActaClientes(telefono) {
  const doc = await documentoVigente('clientes');
  const acta = await actaClientesPorTelefono(telefono);
  if (!doc || !acta || acta.version !== doc.version) {
    const err = new Error('Hay que aceptar y firmar la cláusula antes de continuar');
    err.status = 403;
    throw err;
  }
}

async function actaClientesPorTelefono(telefono) {
  if (!telefono) return null;
  const { rows } = await query(
    `SELECT id, version, firmante, publicidad, aceptada_at
     FROM public.legal_actas
     WHERE clave = 'clientes' AND motivo = 'alta' AND telefono_e164 = $1
     ORDER BY aceptada_at DESC
     LIMIT 1`,
    [telefono]
  );
  return rows[0] || null;
}

function mountDomainLegal(app) {
  app.get('/api/legal/clausulas/:clave', async (req, res) => {
    try {
      const clave = String(req.params.clave || '');
      if (!['clientes', 'potenciales', 'baja'].includes(clave)) {
        return res.status(404).json({ error: 'Cláusula no encontrada' });
      }
      const doc = await documentoVigente(clave);
      if (!doc) return res.status(404).json({ error: 'Cláusula no encontrada' });
      res.json({
        data: {
          clave: doc.clave,
          version: doc.version,
          titulo: doc.titulo,
          cuerpo: doc.cuerpo,
          publicidad: clave !== 'baja',
        },
      });
    } catch (error) {
      console.error('[legal] clausula', error);
      res.status(500).json({ error: 'No se pudo cargar la cláusula' });
    }
  });

  app.get('/api/legal/alumnos/:id/actas', requireUser, requireStaff, async (req, res) => {
    try {
      const id = String(req.params.id || '');
      const alumno = await query(
        `SELECT id, telefono_e164 FROM public.alumnos WHERE id = $1`,
        [id]
      );
      if (!alumno.rows[0]) return res.status(404).json({ error: 'Alumno no encontrado' });
      const { rows } = await query(
        `SELECT a.id, a.clave, a.version, a.motivo, a.firmante, a.publicidad, a.aceptada_at,
                d.titulo
         FROM public.legal_actas a
         JOIN public.legal_documentos d ON d.id = a.documento_id
         WHERE a.alumno_id = $1
            OR ($2::text IS NOT NULL AND a.telefono_e164 = $2)
         ORDER BY a.aceptada_at DESC`,
        [id, alumno.rows[0].telefono_e164]
      );
      res.json({ data: rows });
    } catch (error) {
      console.error('[legal] actas alumno', error);
      res.status(500).json({ error: 'No se pudieron cargar las firmas' });
    }
  });
}

module.exports = {
  mountDomainLegal,
  documentoVigente,
  leerFirma,
  registrarActa,
  actaClientesPorTelefono,
  exigirActaClientes,
};
