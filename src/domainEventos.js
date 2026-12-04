const fs = require('fs');
const crypto = require('crypto');
const { query, withClient } = require('./db');
const { leerFirma, registrarActa } = require('./domainLegal');
const { requireAdmin, requireStaff } = require('./authz');
const { requireUser } = require('./session');
const { normalizarTelefonoE164 } = require('./telefono');
const { cartelPublicUrl, uploadCartel, resolveCartel } = require('./storage');
const { publicBase, enviarTexto, textoEntrada } = require('./mailer');

const ESTADOS_INSCRIPCION = new Set([
  'nuevo',
  'revisado',
  'confirmado',
  'pagado',
  'espera',
  'rechazado',
]);

function parseBool(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

function parsePrecioCentimos(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function leerTope(value, nombre) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    const err = new Error(`${nombre} tiene que ser un entero mayor que cero`);
    err.status = 400;
    throw err;
  }
  return n;
}

function normalizeLinea(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const concepto = String(raw.concepto || '').trim();
  if (!concepto) return null;
  const precio =
    parsePrecioCentimos(raw.precio_centimos) ??
    parsePrecioCentimos(
      raw.precio_euros != null ? Number(raw.precio_euros) * 100 : null
    ) ??
    0;
  const unidadesRaw = Number(raw.unidades);
  const unidades =
    Number.isFinite(unidadesRaw) && unidadesRaw >= 0 ? unidadesRaw : 1;
  return {
    concepto,
    precio_centimos: precio,
    unidades,
    variable: Boolean(raw.variable),
  };
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const escenariosIn =
    src.escenarios && typeof src.escenarios === 'object' ? src.escenarios : {};
  let aforoPct = Number(escenariosIn.aforo_pct);
  if (!Number.isFinite(aforoPct) || aforoPct < 0) aforoPct = 100;
  if (aforoPct > 100) aforoPct = 100;
  const ingresos = Array.isArray(src.ingresos)
    ? src.ingresos.map(normalizeLinea).filter(Boolean)
    : [];
  const gastos = Array.isArray(src.gastos)
    ? src.gastos.map(normalizeLinea).filter(Boolean)
    : [];
  return {
    escenarios: {
      aforo_pct: aforoPct,
      jugadores_previstos: numeroOpcional(escenariosIn.jugadores_previstos, 0, 1000),
    },
    ingresos,
    gastos,
    calculadora: normalizeCalculadora(src.calculadora),
  };
}

function numeroOpcional(raw, min, max) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return null;
  return Math.min(max, n);
}

/** Datos de la calculadora de rentabilidad, para volver a abrirla como se dejó. */
function normalizeCalculadora(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const entero = v => {
    const n = numeroOpcional(v, 0, 1000);
    return n == null ? null : Math.round(n);
  };
  return {
    franja: raw.franja === 'manana_finde' ? 'manana_finde' : 'tarde_finde',
    con_picoteo: Boolean(raw.con_picoteo),
    coste_picoteo_euros: numeroOpcional(raw.coste_picoteo_euros, 0, 10000),
    jugadores: entero(raw.jugadores),
    pistas_fijas: entero(raw.pistas_fijas),
    margen_pct: numeroOpcional(raw.margen_pct, 0, 100),
    precio_final_euros: numeroOpcional(raw.precio_final_euros, 0, 10000),
    alquiler_pista_euros: numeroOpcional(raw.alquiler_pista_euros, 0, 10000),
  };
}

/** Jugadores con los que se multiplican las líneas variables. */
function jugadoresBase(config, aforo) {
  if (config.escenarios.jugadores_previstos != null) {
    return Math.round(config.escenarios.jugadores_previstos);
  }
  const aforoBase =
    aforo != null && Number.isFinite(Number(aforo)) ? Number(aforo) : 0;
  return Math.round(aforoBase * ((config.escenarios.aforo_pct || 100) / 100));
}

function proyectarConfig(configRaw, aforo) {
  const config = normalizeConfig(configRaw);
  const aforoBase =
    aforo != null && Number.isFinite(Number(aforo)) ? Number(aforo) : 0;
  const base = jugadoresBase(config, aforo);
  const proyectarLineas = lineas =>
    lineas.map(l => {
      const unidadesEfectivas = l.variable
        ? Math.round(l.unidades * base)
        : l.unidades;
      const total_centimos = Math.round(l.precio_centimos * unidadesEfectivas);
      return { ...l, unidades_efectivas: unidadesEfectivas, total_centimos };
    });
  const ingresos = proyectarLineas(config.ingresos);
  const gastos = proyectarLineas(config.gastos);
  const totalIngresos = ingresos.reduce((s, l) => s + l.total_centimos, 0);
  const totalGastos = gastos.reduce((s, l) => s + l.total_centimos, 0);
  return {
    aforo_base: aforoBase,
    aforo_pct: config.escenarios.aforo_pct,
    jugadores_base: base,
    ingresos,
    gastos,
    total_ingresos_centimos: totalIngresos,
    total_gastos_centimos: totalGastos,
    resultado_centimos: totalIngresos - totalGastos,
  };
}

function publicEdicion(row) {
  const cartel_path = row.cartel_path || null;
  return {
    id: row.id,
    nombre: row.nombre,
    temporada: row.temporada,
    fecha_inicio: row.fecha_inicio,
    fecha_fin: row.fecha_fin,
    inscripcion_abierta: row.inscripcion_abierta,
    abre_at: row.abre_at,
    cierra_at: row.cierra_at,
    aforo: row.aforo,
    aforo_por_nivel: row.aforo_por_nivel ?? null,
    precio_centimos: row.precio_centimos,
    precio_alumno_centimos: row.precio_alumno_centimos,
    precio_externo_centimos: row.precio_externo_centimos,
    cartel_path,
    cartel_url: cartel_path ? cartelPublicUrl(cartel_path) : null,
    tipo: {
      id: row.tipo_id,
      slug: row.tipo_slug,
      nombre: row.tipo_nombre,
      subtitle: row.tipo_subtitle,
      theme: row.tipo_theme,
      color: row.tipo_color,
      accent: row.tipo_accent,
      form_schema: row.form_schema,
      marketing: row.marketing,
    },
  };
}

async function listTipos() {
  const { rows } = await query(
    `SELECT id, slug, nombre, subtitle, theme, color, accent, form_schema, marketing, orden, activo
     FROM evento_tipos
     WHERE activo = true
     ORDER BY orden, nombre`
  );
  return rows;
}

async function listEdicionesAdmin() {
  const { rows } = await query(
    `SELECT e.*,
            t.slug AS tipo_slug,
            t.nombre AS tipo_nombre,
            t.subtitle AS tipo_subtitle,
            t.theme AS tipo_theme,
            t.color AS tipo_color,
            t.accent AS tipo_accent,
            (SELECT count(*)::int FROM evento_inscripciones i
              WHERE i.edicion_id = e.id AND i.estado NOT IN ('rechazado','espera')) AS inscritos,
            (SELECT count(*)::int FROM evento_inscripciones i
              WHERE i.edicion_id = e.id AND i.estado = 'espera') AS en_espera,
            (SELECT count(*)::int FROM evento_inscripciones i
              WHERE i.edicion_id = e.id AND i.importe_pagado_centimos IS NOT NULL) AS pagados,
            (SELECT coalesce(sum(i.importe_pagado_centimos),0)::int FROM evento_inscripciones i
              WHERE i.edicion_id = e.id) AS cobrado_centimos,
            (SELECT count(*)::int FROM evento_inscripciones i
              WHERE i.edicion_id = e.id AND i.estado = 'nuevo') AS inscritos_nuevos,
            (SELECT coalesce(json_agg(json_build_object(
                      'nivel', s.nivel, 'plazas', s.plazas, 'espera', s.espera
                    ) ORDER BY s.nivel), '[]'::json)
               FROM (
                 SELECT i.nivel,
                        count(*) FILTER (
                          WHERE i.estado NOT IN ('rechazado','espera')
                        )::int AS plazas,
                        count(*) FILTER (WHERE i.estado = 'espera')::int AS espera
                 FROM evento_inscripciones i
                 WHERE i.edicion_id = e.id AND coalesce(i.nivel, '') <> ''
                 GROUP BY i.nivel
               ) s) AS por_nivel
     FROM evento_ediciones e
     JOIN evento_tipos t ON t.id = e.tipo_id
     ORDER BY e.fecha_inicio DESC NULLS LAST, e.created_at DESC`
  );
  return rows;
}

async function getEdicionJoin(edicionId) {
  const { rows } = await query(
    `SELECT e.*,
            t.id AS tipo_id,
            t.slug AS tipo_slug,
            t.nombre AS tipo_nombre,
            t.subtitle AS tipo_subtitle,
            t.theme AS tipo_theme,
            t.color AS tipo_color,
            t.accent AS tipo_accent,
            t.form_schema,
            t.marketing
     FROM evento_ediciones e
     JOIN evento_tipos t ON t.id = e.tipo_id
     WHERE e.id = $1`,
    [edicionId]
  );
  return rows[0] || null;
}

function parseHora(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim().slice(0, 8);
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00`;
}

function horaToMinutes(raw) {
  const parsed = parseHora(raw);
  if (!parsed) return null;
  const [h, m] = parsed.split(':').map(Number);
  return h * 60 + m;
}

function franjasSolapan(aInicio, aFin, bInicio, bFin) {
  const aHi = horaToMinutes(aInicio);
  const aHf = horaToMinutes(aFin);
  const bHi = horaToMinutes(bInicio);
  const bHf = horaToMinutes(bFin);
  if (aHi == null || aHf == null || bHi == null || bHf == null) return false;
  return aHi < bHf && bHi < aHf;
}

async function conflictosClaseEnFranja(fecha, horaInicio, horaFin, excludeReservaId) {
  const { rows } = await query(
    `SELECT ec.id, ec.fecha, ec.hora_inicio, ec.hora_fin, ec.estado,
            c.id AS clase_id, c.nombre AS clase_nombre, c.profesor, c.tipo_clase
     FROM eventos_clase ec
     LEFT JOIN clases c ON c.id = ec.clase_id
     WHERE ec.fecha = $1
       AND ec.hora_inicio IS NOT NULL
       AND ec.hora_fin IS NOT NULL
       AND lower(coalesce(ec.estado, '')) NOT IN
           ('cancelada','cancelado','eliminada','eliminado','anulada','anulado')`,
    [fecha]
  );
  return rows.filter(ev =>
    franjasSolapan(horaInicio, horaFin, ev.hora_inicio, ev.hora_fin)
  );
}

async function conflictosReservaEnFranja(
  fecha,
  horaInicio,
  horaFin,
  instalacionId,
  excludeReservaId
) {
  const params = [fecha];
  let sql = `
    SELECT r.id, r.fecha, r.hora_inicio, r.hora_fin, r.pista_nombre,
           r.instalacion_id, r.edicion_id, e.nombre AS edicion_nombre
    FROM evento_reservas r
    JOIN evento_ediciones e ON e.id = r.edicion_id
    WHERE r.fecha = $1
      AND r.estado = 'reservada'`;
  if (excludeReservaId) {
    params.push(excludeReservaId);
    sql += ` AND r.id <> $${params.length}`;
  }
  if (instalacionId != null) {
    params.push(instalacionId);
    sql += ` AND r.instalacion_id = $${params.length}`;
  }
  const { rows } = await query(sql, params);
  return rows.filter(r =>
    franjasSolapan(horaInicio, horaFin, r.hora_inicio, r.hora_fin)
  );
}

async function resolverPistaNombre(instalacionId, pistaNombre) {
  if (pistaNombre && String(pistaNombre).trim()) return String(pistaNombre).trim();
  if (instalacionId == null) return null;
  const { rows } = await query(
    `SELECT nombre FROM instalaciones WHERE id = $1`,
    [instalacionId]
  );
  return rows[0]?.nombre || null;
}

/** Registra un hecho del evento. Nunca rompe la operación principal. */
async function registrarBitacora(db, edicionId, tipo, descripcion, datos, req) {
  try {
    const run = db ? db.query.bind(db) : query;
    await run(
      `INSERT INTO evento_bitacora
         (edicion_id, tipo, descripcion, datos, actor_email, actor_rol)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        edicionId,
        tipo,
        descripcion,
        JSON.stringify(datos || {}),
        req?.user?.email || null,
        req?.user?.rol || (req ? 'publico' : null),
      ]
    );
  } catch (error) {
    console.error('[eventos] bitacora', error.message);
  }
}

async function alumnoIdPorTelefono(db, telefonoE164) {
  const lista = await alumnosPorTelefono(db, telefonoE164);
  return lista[0]?.id || null;
}

async function alumnosPorTelefono(db, telefonoE164) {
  if (!telefonoE164) return [];
  const run = db ? db.query.bind(db) : query;
  const { rows } = await run(
    `SELECT id, nombre
     FROM alumnos
     WHERE telefono_e164 = $1 AND COALESCE(activo, true) = true
     ORDER BY nombre`,
    [telefonoE164]
  );
  return rows.map(row => {
    const partes = String(row.nombre || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (partes.length < 2) {
      return { id: row.id, nombre: partes[0] || '', apellidos: '' };
    }
    return {
      id: row.id,
      nombre: partes[0],
      apellidos: partes.slice(1).join(' '),
    };
  });
}

function precioPara(ed, esAlumno) {
  if (esAlumno && ed.precio_alumno_centimos != null) return ed.precio_alumno_centimos;
  if (!esAlumno && ed.precio_externo_centimos != null) return ed.precio_externo_centimos;
  return ed.precio_centimos ?? 0;
}

function evaluarPlazo(ed, esAlumno, now = new Date()) {
  if (!ed.inscripcion_abierta) return { ok: false, motivo: 'Inscripción cerrada' };
  if (ed.cierra_at && now.getTime() > new Date(ed.cierra_at).getTime()) {
    return { ok: false, motivo: 'El plazo de inscripción ha cerrado' };
  }
  if (ed.abre_at) {
    const abre = new Date(ed.abre_at).getTime();
    const desde = esAlumno ? abre - 24 * 60 * 60 * 1000 : abre;
    if (now.getTime() < desde) {
      const dia = new Intl.DateTimeFormat('es-ES', {
        timeZone: 'Europe/Madrid',
        day: 'numeric',
        month: 'long',
      }).format(new Date(ed.abre_at));
      return {
        ok: false,
        motivo: esAlumno
          ? 'La inscripción aún no ha abierto'
          : `La inscripción abre el ${dia}`,
      };
    }
  }
  return { ok: true, motivo: null };
}

function camposVisibles(schema, esAlumno) {
  const list = Array.isArray(schema) ? schema : [];
  return list.filter(field => !(esAlumno && field && field.solo_externo));
}

function nuevoTokenEntrada() {
  return crypto.randomBytes(32).toString('base64url');
}

function esUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || '')
  );
}

function esTokenEntrada(value) {
  return /^[A-Za-z0-9_-]{43,64}$/.test(String(value || ''));
}

function schemaNivel(schema) {
  const list = Array.isArray(schema) ? schema : [];
  return list.find(field => field && field.key === 'nivel') || null;
}

function textoCorto(value, max, etiqueta) {
  if (typeof value === 'object' && value !== null) {
    const err = new Error(`${etiqueta} no es válido`);
    err.status = 400;
    throw err;
  }
  const limpio = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (limpio.length > max) {
    const err = new Error(`${etiqueta} es demasiado largo`);
    err.status = 400;
    throw err;
  }
  return limpio;
}

const consultasTelefono = new Map();

function permitirConsultaTelefono(req, res) {
  const ahora = Date.now();
  const ip = req.ip || 'desconocida';
  const ventana = 10 * 60 * 1000;
  let cupo = consultasTelefono.get(ip);
  if (!cupo || ahora > cupo.hasta) {
    cupo = { n: 0, hasta: ahora + ventana };
    consultasTelefono.set(ip, cupo);
  }
  cupo.n += 1;
  if (consultasTelefono.size > 5000) {
    for (const [clave, valor] of consultasTelefono) {
      if (ahora > valor.hasta) consultasTelefono.delete(clave);
    }
  }
  if (cupo.n > 12) {
    res.status(429).json({ error: 'Demasiadas consultas. Espera unos minutos.' });
    return false;
  }
  return true;
}

function correoInscripcion(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (s.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
    const err = new Error('El correo no es válido');
    err.status = 400;
    throw err;
  }
  return s;
}

function ocupaPlaza(estado) {
  return estado !== 'espera' && estado !== 'rechazado';
}

function elegirAlumno(lista, nombre, apellidos) {
  if (!lista.length) return null;
  const n = String(nombre || '').trim().toLowerCase();
  const a = String(apellidos || '').trim().toLowerCase();
  const exacto = lista.find(
    row =>
      String(row.nombre || '').trim().toLowerCase() === n &&
      String(row.apellidos || '').trim().toLowerCase() === a
  );
  return exacto || (lista.length === 1 ? lista[0] : null);
}

/**
 * Inserta una inscripción dentro de una TX abierta. Si el aforo está completo,
 * entra en lista de espera (salvo forzar). El precio queda fijado en la fila.
 * La entrada solo nace si hay plaza.
 */
async function insertarInscripcion(
  client,
  edicionId,
  { nombre, apellidos, telefono, nivel, payload, estado, email },
  { forzar = false, requireAbierta = false } = {}
) {
  const lock = await client.query(
    `SELECT id, aforo, aforo_por_nivel, espera_por_nivel, inscripcion_abierta, abre_at, cierra_at,
            precio_centimos, precio_alumno_centimos, precio_externo_centimos
     FROM evento_ediciones WHERE id = $1 FOR UPDATE`,
    [edicionId]
  );
  const ed = lock.rows[0];
  if (!ed) {
    const err = new Error('Evento no encontrado');
    err.status = 404;
    throw err;
  }
  const alumnos = await alumnosPorTelefono(client, telefono);
  const esAlumno = alumnos.length > 0;
  if (requireAbierta) {
    const plazo = evaluarPlazo(ed, esAlumno);
    if (!plazo.ok) {
      const err = new Error(plazo.motivo);
      err.status = 403;
      throw err;
    }
  }
  const dup = await client.query(
    `SELECT id FROM evento_inscripciones
     WHERE edicion_id = $1 AND telefono_e164 = $2 AND estado <> 'rechazado'
     LIMIT 1`,
    [edicionId, telefono]
  );
  if (dup.rows[0]) {
    const err = new Error('Este teléfono ya está inscrito en este evento');
    err.status = 409;
    throw err;
  }
  let estadoFinal = estado || 'nuevo';
  if (!forzar && estadoFinal !== 'rechazado' && estadoFinal !== 'espera') {
    let aEspera = false;
    if (ed.aforo != null) {
      const count = await client.query(
        `SELECT count(*)::int AS n FROM evento_inscripciones
         WHERE edicion_id = $1 AND estado NOT IN ('rechazado','espera')`,
        [edicionId]
      );
      if (count.rows[0].n >= ed.aforo) aEspera = true;
    }
    if (ed.aforo_por_nivel != null && nivel) {
      const porNivel = await client.query(
        `SELECT count(*)::int AS n FROM evento_inscripciones
         WHERE edicion_id = $1 AND estado NOT IN ('rechazado','espera')
           AND lower(nivel) = lower($2)`,
        [edicionId, nivel]
      );
      if (porNivel.rows[0].n >= ed.aforo_por_nivel) aEspera = true;
    }
    if (aEspera) {
      if (ed.espera_por_nivel != null && nivel) {
        const esperaN = await client.query(
          `SELECT count(*)::int AS n FROM evento_inscripciones
           WHERE edicion_id = $1 AND estado = 'espera'
             AND lower(nivel) = lower($2)`,
          [edicionId, nivel]
        );
        if (esperaN.rows[0].n >= ed.espera_por_nivel) {
          const err = new Error(
            `La lista de espera de ${nivel} ya tiene las ${ed.espera_por_nivel} plazas`
          );
          err.status = 409;
          throw err;
        }
      }
      estadoFinal = 'espera';
    }
  }
  const alumno = elegirAlumno(alumnos, nombre, apellidos);
  const importe = precioPara(ed, esAlumno);
  const correo = correoInscripcion(email);
  const enEspera = estadoFinal === 'espera';
  const entrada = enEspera || estadoFinal === 'rechazado' ? null : nuevoTokenEntrada();
  const inserted = await client.query(
    `INSERT INTO evento_inscripciones
       (edicion_id, nombre, apellidos, telefono_e164, nivel, payload, estado,
        alumno_id, importe_previsto_centimos, entrada_token, email, espera_desde)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [
      edicionId,
      nombre,
      apellidos,
      telefono,
      nivel || null,
      JSON.stringify(payload || {}),
      estadoFinal,
      alumno?.id || null,
      importe,
      entrada,
      correo,
      enEspera ? new Date().toISOString() : null,
    ]
  );
  return { row: inserted.rows[0], listaEspera: enEspera };
}

async function avisarEntradas(edicionId, filas) {
  const lista = (filas || []).filter(fila => fila && fila.entrada_token);
  if (!lista.length || !edicionId) return;
  let evento = 'V3 Sports';
  try {
    const { rows } = await query(
      `SELECT nombre FROM evento_ediciones WHERE id = $1`,
      [edicionId]
    );
    if (rows[0]?.nombre) {
      evento = String(rows[0].nombre).replace(/[\r\n]+/g, ' ').slice(0, 120);
    }
  } catch (error) {
    console.error('[correo] evento', error.message);
  }
  for (const fila of lista) {
    const quien = `${fila.nombre || ''} ${fila.apellidos || ''}`.trim();
    if (!fila.email) {
      await registrarBitacora(
        null,
        edicionId,
        'inscripcion',
        `${quien} tiene plaza y no hay correo: hay que pasar el enlace a mano`,
        { inscripcion_id: fila.id },
        {}
      );
      continue;
    }
    const url = `${publicBase()}/e/${fila.entrada_token}`;
    try {
      const enviado = await enviarTexto({
        to: fila.email,
        subject: evento,
        text: textoEntrada({
          nombre: fila.nombre,
          evento,
          url,
          oferta: fila.oferta === 'pendiente',
        }),
      });
      await registrarBitacora(
        null,
        edicionId,
        'inscripcion',
        enviado.sent
          ? `Correo de la entrada enviado a ${quien}`
          : `No se pudo enviar el correo de la entrada a ${quien}`,
        { inscripcion_id: fila.id, oferta: fila.oferta || null },
        {}
      );
    } catch (error) {
      console.error('[correo] envio', error && error.code ? error.code : 'error');
      await registrarBitacora(
        null,
        edicionId,
        'inscripcion',
        `No se pudo enviar el correo de la entrada a ${quien}`,
        { inscripcion_id: fila.id },
        {}
      );
    }
  }
}

async function ofrecerPlazas(client, edicionId) {
  const ofrecidas = [];
  for (;;) {
    const una = await ofrecerUnaPlaza(client, edicionId);
    if (!una) break;
    ofrecidas.push(una);
    if (ofrecidas.length >= 200) break;
  }
  return ofrecidas;
}

async function ofrecerUnaPlaza(client, edicionId) {
  const ed = await client.query(
    `SELECT id, aforo, aforo_por_nivel, cierra_at
     FROM evento_ediciones WHERE id = $1 FOR UPDATE`,
    [edicionId]
  );
  const row = ed.rows[0];
  if (!row) return null;
  if (row.cierra_at && Date.now() > new Date(row.cierra_at).getTime()) return null;
  if (row.aforo != null) {
    const count = await client.query(
      `SELECT count(*)::int AS n FROM evento_inscripciones
       WHERE edicion_id = $1 AND estado NOT IN ('rechazado','espera')`,
      [edicionId]
    );
    if (count.rows[0].n >= row.aforo) return null;
  }
  const espera = await client.query(
    `SELECT id, nivel FROM evento_inscripciones
     WHERE edicion_id = $1 AND estado = 'espera'
     ORDER BY espera_desde ASC NULLS LAST, created_at ASC
     FOR UPDATE`,
    [edicionId]
  );
  let elegido = null;
  for (const candidato of espera.rows) {
    if (row.aforo_por_nivel != null && candidato.nivel) {
      const porNivel = await client.query(
        `SELECT count(*)::int AS n FROM evento_inscripciones
         WHERE edicion_id = $1 AND estado NOT IN ('rechazado','espera')
           AND lower(nivel) = lower($2)`,
        [edicionId, candidato.nivel]
      );
      if (porNivel.rows[0].n >= row.aforo_por_nivel) continue;
    }
    elegido = candidato;
    break;
  }
  if (!elegido) return null;
  const token = nuevoTokenEntrada();
  const updated = await client.query(
    `UPDATE evento_inscripciones
     SET estado = 'nuevo', oferta = 'pendiente', entrada_token = $2,
         espera_desde = NULL, updated_at = now()
     WHERE id = $1 AND estado = 'espera'
     RETURNING *`,
    [elegido.id, token]
  );
  return updated.rows[0] || null;
}

async function resolverOferta(client, { id, token, decision }) {
  const prev = await client.query(
    `SELECT * FROM evento_inscripciones
     WHERE ${id ? 'id = $1' : 'entrada_token = $1'}
     FOR UPDATE`,
    [id || token]
  );
  const antes = prev.rows[0];
  if (!antes || antes.estado === 'rechazado' || antes.estado === 'espera') {
    const err = new Error('Esta entrada no es válida');
    err.status = 404;
    throw err;
  }
  if (antes.oferta !== 'pendiente') {
    const err = new Error('Esta plaza ya está contestada');
    err.status = 409;
    throw err;
  }
  if (decision === 'acepta') {
    const updated = await client.query(
      `UPDATE evento_inscripciones
       SET oferta = 'aceptada', updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [antes.id]
    );
    return { row: updated.rows[0], ofrecidas: [] };
  }
  const updated = await client.query(
    `UPDATE evento_inscripciones
     SET estado = 'rechazado', oferta = 'rechazada', entrada_token = NULL, updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [antes.id]
  );
  const ofrecidas = await ofrecerPlazas(client, antes.edicion_id);
  return { row: updated.rows[0], ofrecidas };
}

async function anotarRespuesta(resultado, req) {
  const row = resultado.row;
  const acepta = row.oferta === 'aceptada';
  await registrarBitacora(
    null,
    row.edicion_id,
    'estado',
    `${row.nombre} ${row.apellidos} ${acepta ? 'acepta la plaza' : 'rechaza la plaza'}`,
    { inscripcion_id: row.id, oferta: row.oferta },
    req
  );
  for (const persona of resultado.ofrecidas) {
    await registrarBitacora(
      null,
      persona.edicion_id,
      'inscripcion',
      `${persona.nombre} ${persona.apellidos} pasa de la lista de espera: plaza reservada, sin contestar`,
      { inscripcion_id: persona.id },
      req
    );
  }
  await avisarEntradas(row.edicion_id, resultado.ofrecidas);
  return row;
}

async function asegurarEntrada(client, ins) {
  if (!ins || ins.entrada_token) return ins;
  if (ins.estado === 'espera' || ins.estado === 'rechazado') return ins;
  const token = nuevoTokenEntrada();
  const updated = await client.query(
    `UPDATE evento_inscripciones
     SET entrada_token = $2, updated_at = now()
     WHERE id = $1 AND entrada_token IS NULL
     RETURNING *`,
    [ins.id, token]
  );
  return updated.rows[0] || ins;
}

function formatEuros(centimos) {
  if (centimos == null) return '—';
  return `${(centimos / 100).toFixed(2).replace('.', ',')} €`;
}

function nuevoToken() {
  return crypto.randomBytes(8).toString('hex');
}

function ganadorDeResultado(m) {
  if (m.ganador) return m.ganador;
  if (m.sets_a > m.sets_b) return 'a';
  if (m.sets_b > m.sets_a) return 'b';
  return 'empate';
}

function filaClasificacion(extra) {
  return {
    pj: 0,
    pg: 0,
    pe: 0,
    pp: 0,
    sf: 0,
    sc: 0,
    jf: 0,
    jc: 0,
    puntos: 0,
    ...extra,
  };
}

function sumarPartido(a, b, m) {
  const g = ganadorDeResultado(m);
  if (a) {
    a.pj++;
    a.sf += m.sets_a;
    a.sc += m.sets_b;
    a.jf += m.juegos_a;
    a.jc += m.juegos_b;
  }
  if (b) {
    b.pj++;
    b.sf += m.sets_b;
    b.sc += m.sets_a;
    b.jf += m.juegos_b;
    b.jc += m.juegos_a;
  }
  if (g === 'a') {
    if (a) {
      a.pg++;
      a.puntos += 3;
    }
    if (b) b.pp++;
  } else if (g === 'b') {
    if (b) {
      b.pg++;
      b.puntos += 3;
    }
    if (a) a.pp++;
  } else {
    if (a) {
      a.pe++;
      a.puntos += 1;
    }
    if (b) {
      b.pe++;
      b.puntos += 1;
    }
  }
}

function cerrarClasificacion(filas) {
  filas.sort(
    (x, y) =>
      y.puntos - x.puntos ||
      y.sf - y.sc - (x.sf - x.sc) ||
      y.jf - y.jc - (x.jf - x.jc) ||
      String(x.apellidos || x.nombre).localeCompare(
        String(y.apellidos || y.nombre),
        'es'
      )
  );
  return filas.map((r, i) => ({
    ...r,
    pos: i + 1,
    dif_sets: r.sf - r.sc,
    dif_juegos: r.jf - r.jc,
  }));
}

function clavePareja(a, b) {
  return [a, b].sort().join(':');
}

function nombresPareja(p) {
  const n1 = `${p.a_nombre} ${p.a_apellidos}`.trim();
  const n2 = `${p.b_nombre} ${p.b_apellidos}`.trim();
  return [n1, n2].sort((x, y) => x.localeCompare(y, 'es'));
}

function etiquetaPareja(p) {
  return nombresPareja(p).join(' / ');
}

function etiquetaParejaPublica(p) {
  const corto = (nombre, apellidos) => {
    const ini = apellidos ? `${String(apellidos).charAt(0)}.` : '';
    return `${nombre} ${ini}`.trim();
  };
  return [corto(p.a_nombre, p.a_apellidos), corto(p.b_nombre, p.b_apellidos)]
    .sort((x, y) => x.localeCompare(y, 'es'))
    .join(' / ');
}

async function computarClasificacionParejas(edicionId, partidos) {
  const { rows: parejas } = await query(
    `SELECT p.id, p.inscripcion_a, p.inscripcion_b,
            a.nombre AS a_nombre, a.apellidos AS a_apellidos,
            b.nombre AS b_nombre, b.apellidos AS b_apellidos
     FROM evento_parejas p
     JOIN evento_inscripciones a ON a.id = p.inscripcion_a
     JOIN evento_inscripciones b ON b.id = p.inscripcion_b
     WHERE p.edicion_id = $1`,
    [edicionId]
  );
  const porId = new Map(parejas.map(p => [p.id, p]));
  const tabla = new Map();
  const asegurar = p => {
    const k = clavePareja(p.inscripcion_a, p.inscripcion_b);
    if (!tabla.has(k)) {
      tabla.set(
        k,
        filaClasificacion({
          inscripcion_id: p.id,
          pareja_id: p.id,
          nombre: etiquetaPareja(p),
          apellidos: '',
          nombre_publico: etiquetaParejaPublica(p),
          nivel: null,
          es_pareja: true,
        })
      );
    }
    return tabla.get(k);
  };
  for (const p of parejas) asegurar(p);
  for (const m of partidos) {
    const pa = porId.get(m.pareja_a);
    const pb = porId.get(m.pareja_b);
    if (!pa || !pb) continue;
    sumarPartido(asegurar(pa), asegurar(pb), m);
  }
  return cerrarClasificacion([...tabla.values()]);
}

async function computarClasificacion(edicionId) {
  const res = await query(`SELECT * FROM evento_resultados WHERE edicion_id = $1`, [
    edicionId,
  ]);
  const dePareja = res.rows.filter(m => m.pareja_a && m.pareja_b);
  if (dePareja.length > 0) return computarClasificacionParejas(edicionId, dePareja);

  const insc = await query(
    `SELECT id, nombre, apellidos, nivel
     FROM evento_inscripciones
     WHERE edicion_id = $1 AND estado <> 'rechazado'`,
    [edicionId]
  );
  const tabla = new Map();
  for (const i of insc.rows) {
    tabla.set(
      i.id,
      filaClasificacion({
        inscripcion_id: i.id,
        nombre: i.nombre,
        apellidos: i.apellidos,
        nivel: i.nivel,
        es_pareja: false,
      })
    );
  }
  for (const m of res.rows) {
    sumarPartido(tabla.get(m.inscripcion_a), tabla.get(m.inscripcion_b), m);
  }
  return cerrarClasificacion([...tabla.values()]);
}

// Rate limit en memoria muy simple para el voto público (anti-abuso básico).
const votoRateMap = new Map();
function votoRateLimited(ip, max = 30, windowMs = 60_000) {
  const now = Date.now();
  const entry = votoRateMap.get(ip);
  if (!entry || now - entry.start > windowMs) {
    votoRateMap.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count++;
  return entry.count > max;
}

function mountDomainEventos(app) {
  // ——— Staff ———
  app.get('/api/eventos/tipos', requireUser, requireStaff, async (_req, res) => {
    try {
      res.json({ data: await listTipos() });
    } catch (error) {
      console.error('[eventos] tipos', error);
      res.status(500).json({ error: error.message || 'Error' });
    }
  });

  app.get('/api/eventos/ediciones', requireUser, requireStaff, async (_req, res) => {
    try {
      res.json({ data: await listEdicionesAdmin() });
    } catch (error) {
      console.error('[eventos] ediciones', error);
      res.status(500).json({ error: error.message || 'Error' });
    }
  });

  app.post('/api/eventos/ediciones', requireUser, requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const tipoId = String(body.tipo_id || '');
      const nombre = String(body.nombre || '').trim();
      if (!tipoId || !nombre) {
        return res.status(400).json({ error: 'tipo_id y nombre son obligatorios' });
      }
      const { rows } = await query(
        `INSERT INTO evento_ediciones (
           tipo_id, nombre, temporada, fecha_inicio, fecha_fin,
           publicado, inscripcion_abierta, aforo, aforo_por_nivel, espera_por_nivel,
           precio_centimos, notas,
           precio_alumno_centimos, precio_externo_centimos, abre_at, cierra_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING *`,
        [
          tipoId,
          nombre,
          body.temporada || null,
          body.fecha_inicio || null,
          body.fecha_fin || null,
          parseBool(body.publicado, false),
          parseBool(body.inscripcion_abierta, false),
          body.aforo != null && body.aforo !== '' ? Number(body.aforo) : null,
          leerTope(body.aforo_por_nivel, 'Las plazas por nivel'),
          leerTope(body.espera_por_nivel, 'La espera por nivel'),
          parsePrecioCentimos(
            body.precio_centimos ??
              (body.precio_euros != null ? Number(body.precio_euros) * 100 : null)
          ),
          body.notas || null,
          parsePrecioCentimos(
            body.precio_alumno_centimos ??
              (body.precio_alumno_euros != null ? Number(body.precio_alumno_euros) * 100 : null)
          ),
          parsePrecioCentimos(
            body.precio_externo_centimos ??
              (body.precio_externo_euros != null
                ? Number(body.precio_externo_euros) * 100
                : body.precio_euros != null
                  ? Number(body.precio_euros) * 100
                  : null)
          ),
          body.abre_at ? new Date(body.abre_at).toISOString() : null,
          body.cierra_at ? new Date(body.cierra_at).toISOString() : null,
        ]
      );
      res.status(201).json({ data: rows[0] });
    } catch (error) {
      console.error('[eventos] crear edicion', error);
      res.status(error.status || (error.code === '23503' ? 400 : 500)).json({
        error: error.message || 'Error',
      });
    }
  });

  app.patch('/api/eventos/ediciones/:id', requireUser, requireAdmin, async (req, res) => {
    try {
      const id = String(req.params.id || '');
      const body = req.body || {};
      if (!id) return res.status(400).json({ error: 'id obligatorio' });

      const fields = [];
      const params = [];
      const set = (col, value) => {
        params.push(value);
        fields.push(`${col} = $${params.length}`);
      };

      if (body.nombre !== undefined) set('nombre', String(body.nombre).trim());
      if (body.temporada !== undefined) set('temporada', body.temporada || null);
      if (body.fecha_inicio !== undefined) set('fecha_inicio', body.fecha_inicio || null);
      if (body.fecha_fin !== undefined) set('fecha_fin', body.fecha_fin || null);
      if (body.publicado !== undefined) set('publicado', parseBool(body.publicado));
      if (body.inscripcion_abierta !== undefined) {
        set('inscripcion_abierta', parseBool(body.inscripcion_abierta));
      }
      if (body.aforo !== undefined) {
        set('aforo', body.aforo === '' || body.aforo == null ? null : Number(body.aforo));
      }
      if (body.aforo_por_nivel !== undefined) {
        set('aforo_por_nivel', leerTope(body.aforo_por_nivel, 'Las plazas por nivel'));
      }
      if (body.espera_por_nivel !== undefined) {
        set('espera_por_nivel', leerTope(body.espera_por_nivel, 'La espera por nivel'));
      }
      if (body.precio_centimos !== undefined || body.precio_euros !== undefined) {
        set(
          'precio_centimos',
          parsePrecioCentimos(
            body.precio_centimos !== undefined
              ? body.precio_centimos
              : Number(body.precio_euros) * 100
          )
        );
      }
      if (body.precio_alumno_centimos !== undefined || body.precio_alumno_euros !== undefined) {
        set(
          'precio_alumno_centimos',
          parsePrecioCentimos(
            body.precio_alumno_centimos !== undefined
              ? body.precio_alumno_centimos
              : Number(body.precio_alumno_euros) * 100
          )
        );
      }
      if (body.precio_externo_centimos !== undefined || body.precio_externo_euros !== undefined) {
        const externo = parsePrecioCentimos(
          body.precio_externo_centimos !== undefined
            ? body.precio_externo_centimos
            : Number(body.precio_externo_euros) * 100
        );
        set('precio_externo_centimos', externo);
        set('precio_centimos', externo);
      }
      if (body.abre_at !== undefined) {
        set('abre_at', body.abre_at ? new Date(body.abre_at).toISOString() : null);
      }
      if (body.cierra_at !== undefined) {
        set('cierra_at', body.cierra_at ? new Date(body.cierra_at).toISOString() : null);
      }
      if (body.cartel_path !== undefined) set('cartel_path', body.cartel_path || null);
      if (body.notas !== undefined) set('notas', body.notas || null);

      if (!fields.length) {
        return res.status(400).json({ error: 'Nada que actualizar' });
      }
      fields.push('updated_at = now()');
      params.push(id);
      const { rows } = await query(
        `UPDATE evento_ediciones SET ${fields.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params
      );
      if (!rows[0]) return res.status(404).json({ error: 'Edición no encontrada' });
      if (body.aforo !== undefined || body.aforo_por_nivel !== undefined) {
        try {
          const ofrecidas = await withClient(async client => {
            await client.query('BEGIN');
            try {
              const list = await ofrecerPlazas(client, id);
              await client.query('COMMIT');
              return list;
            } catch (error) {
              await client.query('ROLLBACK');
              throw error;
            }
          });
          for (const persona of ofrecidas) {
            await registrarBitacora(
              null,
              id,
              'inscripcion',
              `${persona.nombre} ${persona.apellidos} pasa de la lista de espera: plaza reservada, sin contestar`,
              { inscripcion_id: persona.id },
              req
            );
          }
          await avisarEntradas(id, ofrecidas);
        } catch (error) {
          console.error('[eventos] ofrecer tras aforo', error.message);
        }
      }
      res.json({ data: rows[0] });
    } catch (error) {
      console.error('[eventos] patch edicion', error);
      res.status(error.status || 500).json({ error: error.message || 'Error' });
    }
  });

  app.get(
    '/api/eventos/ediciones/:id/inscripciones',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT * FROM evento_inscripciones
           WHERE edicion_id = $1
           ORDER BY created_at DESC`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] inscripciones', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/inscripciones',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};

        const edicion = await getEdicionJoin(edicionId);
        if (!edicion) {
          return res.status(404).json({ error: 'Evento no encontrado' });
        }

        const nombre = String(body.nombre || '').trim();
        const apellidos = String(body.apellidos || '').trim();
        const telefono = normalizarTelefonoE164(
          body.telefono || body.telefono_e164
        );
        const nivel = body.nivel != null ? String(body.nivel).trim() : null;

        if (!nombre || !apellidos || !telefono) {
          return res.status(400).json({
            error: 'nombre, apellidos y teléfono válido son obligatorios',
          });
        }

        const estado = ESTADOS_INSCRIPCION.has(String(body.estado || ''))
          ? String(body.estado)
          : 'confirmado';

        const schema = Array.isArray(edicion.form_schema)
          ? edicion.form_schema
          : [];
        const payload = {};
        for (const field of schema) {
          const key = field?.key;
          if (
            !key ||
            key === 'nombre' ||
            key === 'apellidos' ||
            key === 'telefono' ||
            key === 'nivel'
          ) {
            continue;
          }
          if (body[key] !== undefined && body[key] !== null && body[key] !== '') {
            payload[key] = body[key];
          }
        }

        const forzar = parseBool(body.forzar, false);

        const { row, listaEspera } = await withClient(async client => {
          await client.query('BEGIN');
          try {
            const result = await insertarInscripcion(
              client,
              edicionId,
              { nombre, apellidos, telefono, nivel, payload, estado, email: body.email },
              { forzar }
            );
            await client.query('COMMIT');
            return result;
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });

        await registrarBitacora(
          null,
          edicionId,
          'inscripcion',
          `Alta manual: ${nombre} ${apellidos}${listaEspera ? ' (lista de espera)' : ''}`,
          { inscripcion_id: row.id, estado: row.estado },
          req
        );
        if (row.entrada_token) await avisarEntradas(edicionId, [row]);

        res.status(201).json({ data: row, lista_espera: listaEspera });
      } catch (error) {
        console.error('[eventos] admin inscribir', error);
        res
          .status(error.status || 500)
          .json({ error: error.message || 'No se pudo crear la inscripción' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/inscripciones/import',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const filas = Array.isArray(req.body?.filas) ? req.body.filas : [];
        if (!filas.length) return res.status(400).json({ error: 'No hay filas' });
        if (filas.length > 500) {
          return res.status(400).json({ error: 'Máximo 500 filas por importación' });
        }
        const existentes = await query(
          `SELECT lower(nombre) AS n, lower(apellidos) AS a, telefono_e164 AS t
           FROM evento_inscripciones WHERE edicion_id = $1`,
          [edicionId]
        );
        const claves = new Set(
          existentes.rows.map(r => `${r.n}|${r.a}|${r.t}`)
        );
        const resumen = { creados: 0, espera: 0, duplicados: 0, errores: [] };
        const conEntrada = [];

        for (let i = 0; i < filas.length; i++) {
          const f = filas[i] || {};
          const nombre = String(f.nombre || '').trim();
          const apellidos = String(f.apellidos || '').trim();
          const telefono = normalizarTelefonoE164(f.telefono);
          if (!nombre || !apellidos || !telefono) {
            resumen.errores.push({ fila: i + 1, error: 'Faltan nombre, apellidos o teléfono válido' });
            continue;
          }
          const clave = `${nombre.toLowerCase()}|${apellidos.toLowerCase()}|${telefono}`;
          if (claves.has(clave)) {
            resumen.duplicados++;
            continue;
          }
          try {
            const { listaEspera, row } = await withClient(async client => {
              await client.query('BEGIN');
              try {
                const r = await insertarInscripcion(client, edicionId, {
                  nombre,
                  apellidos,
                  telefono,
                  nivel: f.nivel ? String(f.nivel).trim() : null,
                  email: f.email,
                  payload: {},
                  estado: 'confirmado',
                });
                await client.query('COMMIT');
                return r;
              } catch (error) {
                await client.query('ROLLBACK');
                throw error;
              }
            });
            claves.add(clave);
            if (listaEspera) resumen.espera++;
            else {
              resumen.creados++;
              if (row?.entrada_token) conEntrada.push(row);
            }
          } catch (error) {
            resumen.errores.push({ fila: i + 1, error: error.message });
          }
        }

        await registrarBitacora(
          null,
          edicionId,
          'inscripcion',
          `Importación CSV: ${resumen.creados} altas, ${resumen.espera} en espera, ${resumen.duplicados} duplicados, ${resumen.errores.length} errores`,
          resumen,
          req
        );
        await avisarEntradas(edicionId, conEntrada);
        res.json({ data: resumen });
      } catch (error) {
        console.error('[eventos] import inscripciones', error);
        res.status(error.status || 500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.patch(
    '/api/eventos/inscripciones/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const estado = String(req.body?.estado || '');
        if (!ESTADOS_INSCRIPCION.has(estado)) {
          return res.status(400).json({ error: 'estado inválido' });
        }
        const resultado = await withClient(async client => {
          await client.query('BEGIN');
          try {
            const prev = await client.query(
              `SELECT * FROM evento_inscripciones WHERE id = $1 FOR UPDATE`,
              [id]
            );
            const antes = prev.rows[0];
            if (!antes) {
              const err = new Error('Inscripción no encontrada');
              err.status = 404;
              throw err;
            }
            const salia = ocupaPlaza(antes.estado);
            const entra = ocupaPlaza(estado);
            let ins;
            if (!entra) {
              const oferta =
                estado === 'rechazado' && antes.oferta === 'pendiente' ? 'rechazada' : null;
              const updated = await client.query(
                `UPDATE evento_inscripciones
                 SET estado = $2,
                     entrada_token = NULL,
                     oferta = $3,
                     espera_desde = CASE WHEN $2 = 'espera' THEN now() ELSE espera_desde END,
                     updated_at = now()
                 WHERE id = $1
                 RETURNING *`,
                [id, estado, oferta]
              );
              ins = updated.rows[0];
            } else {
              const updated = await client.query(
                `UPDATE evento_inscripciones
                 SET estado = $2,
                     oferta = CASE WHEN oferta = 'pendiente' THEN 'aceptada' ELSE oferta END,
                     updated_at = now()
                 WHERE id = $1
                 RETURNING *`,
                [id, estado]
              );
              ins = await asegurarEntrada(client, updated.rows[0]);
            }
            const ofrecidas = salia && !entra ? await ofrecerPlazas(client, ins.edicion_id) : [];
            const ganoEntrada =
              !antes.entrada_token && ins.entrada_token && ins.oferta !== 'pendiente';
            if (estado === 'pagado') {
              const exists = await client.query(
                `SELECT id FROM evento_movimientos
                 WHERE inscripcion_id = $1 AND origen = 'inscripcion' LIMIT 1`,
                [id]
              );
              if (!exists.rows[0]) {
                const ed = await client.query(
                  `SELECT precio_centimos FROM evento_ediciones WHERE id = $1`,
                  [ins.edicion_id]
                );
                const precio = ins.importe_previsto_centimos ?? ed.rows[0]?.precio_centimos;
                if (precio != null && precio > 0) {
                  await client.query(
                    `INSERT INTO evento_movimientos
                       (edicion_id, tipo, concepto, cantidad_centimos, fecha, origen, inscripcion_id, impacto_instalaciones)
                     VALUES ($1,'ingreso',$2,$3,current_date,'inscripcion',$4,true)`,
                    [
                      ins.edicion_id,
                      `Inscripción ${ins.nombre} ${ins.apellidos}`.trim(),
                      precio,
                      ins.id,
                    ]
                  );
                }
              }
              const conImporte = await client.query(
                `UPDATE evento_inscripciones
                 SET importe_pagado_centimos = coalesce(
                       importe_pagado_centimos,
                       importe_previsto_centimos,
                       (SELECT precio_centimos FROM evento_ediciones WHERE id = $2)),
                     pagado_at = coalesce(pagado_at, now())
                 WHERE id = $1
                 RETURNING *`,
                [id, ins.edicion_id]
              );
              await client.query('COMMIT');
              return {
                row: conImporte.rows[0],
                ofrecidas,
                avisar: ganoEntrada ? [conImporte.rows[0]] : [],
              };
            }
            await client.query('COMMIT');
            return { row: ins, ofrecidas, avisar: ganoEntrada ? [ins] : [] };
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });
        const row = resultado.row;
        await registrarBitacora(
          null,
          row.edicion_id,
          'estado',
          `${row.nombre} ${row.apellidos} → ${estado}`,
          { inscripcion_id: row.id, estado },
          req
        );
        for (const persona of resultado.ofrecidas) {
          await registrarBitacora(
            null,
            persona.edicion_id,
            'inscripcion',
            `${persona.nombre} ${persona.apellidos} pasa de la lista de espera: plaza reservada, sin contestar`,
            { inscripcion_id: persona.id },
            req
          );
        }
        await avisarEntradas(row.edicion_id, [
          ...resultado.avisar,
          ...resultado.ofrecidas,
        ]);
        res.json({ data: row });
      } catch (error) {
        console.error('[eventos] patch inscripcion', error);
        res.status(error.status || 500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get(
    '/api/eventos/ediciones/:id/config',
    requireUser,
    requireAdmin,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT id, config_pyl, aforo, precio_centimos FROM evento_ediciones WHERE id = $1`,
          [id]
        );
        if (!rows[0]) return res.status(404).json({ error: 'Edición no encontrada' });
        res.json({
          data: {
            edicion_id: rows[0].id,
            aforo: rows[0].aforo,
            precio_centimos: rows[0].precio_centimos,
            config: normalizeConfig(rows[0].config_pyl),
            proyeccion: proyectarConfig(rows[0].config_pyl, rows[0].aforo),
          },
        });
      } catch (error) {
        console.error('[eventos] get config', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.put(
    '/api/eventos/ediciones/:id/config',
    requireUser,
    requireAdmin,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const config = normalizeConfig(req.body?.config ?? req.body);
        const { rows } = await query(
          `UPDATE evento_ediciones
           SET config_pyl = $2::jsonb, updated_at = now()
           WHERE id = $1
           RETURNING id, config_pyl, aforo, precio_centimos`,
          [id, JSON.stringify(config)]
        );
        if (!rows[0]) return res.status(404).json({ error: 'Edición no encontrada' });
        res.json({
          data: {
            edicion_id: rows[0].id,
            aforo: rows[0].aforo,
            precio_centimos: rows[0].precio_centimos,
            config: normalizeConfig(rows[0].config_pyl),
            proyeccion: proyectarConfig(rows[0].config_pyl, rows[0].aforo),
          },
        });
      } catch (error) {
        console.error('[eventos] put config', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get(
    '/api/eventos/ediciones/:id/movimientos',
    requireUser,
    requireAdmin,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT * FROM evento_movimientos
           WHERE edicion_id = $1
           ORDER BY fecha DESC, created_at DESC`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] movimientos', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/movimientos',
    requireUser,
    requireAdmin,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};
        const tipo = String(body.tipo || '');
        const concepto = String(body.concepto || '').trim();
        const cantidad = parsePrecioCentimos(
          body.cantidad_centimos ??
            (body.cantidad_euros != null ? Number(body.cantidad_euros) * 100 : null)
        );
        const fecha = body.fecha || new Date().toISOString().slice(0, 10);
        if (tipo !== 'ingreso' && tipo !== 'gasto') {
          return res.status(400).json({ error: 'tipo debe ser ingreso o gasto' });
        }
        if (!concepto || cantidad == null) {
          return res.status(400).json({ error: 'concepto y cantidad son obligatorios' });
        }
        const { rows } = await query(
          `INSERT INTO evento_movimientos
             (edicion_id, tipo, concepto, cantidad_centimos, fecha, origen, impacto_instalaciones)
           VALUES ($1,$2,$3,$4,$5,'manual',$6)
           RETURNING *`,
          [
            edicionId,
            tipo,
            concepto,
            cantidad,
            fecha,
            body.impacto_instalaciones === false ? false : true,
          ]
        );
        res.status(201).json({ data: rows[0] });
      } catch (error) {
        console.error('[eventos] crear movimiento', error);
        res.status(error.code === '23503' ? 400 : 500).json({
          error: error.message || 'Error',
        });
      }
    }
  );

  app.delete(
    '/api/eventos/movimientos/:id',
    requireUser,
    requireAdmin,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rowCount } = await query(`DELETE FROM evento_movimientos WHERE id = $1`, [
          id,
        ]);
        if (!rowCount) return res.status(404).json({ error: 'Movimiento no encontrado' });
        res.json({ ok: true });
      } catch (error) {
        console.error('[eventos] delete movimiento', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get('/api/eventos/movimientos-instalaciones', requireUser, async (req, res) => {
    try {
      const desde = req.query?.desde ? String(req.query.desde).slice(0, 10) : null;
      const hasta = req.query?.hasta ? String(req.query.hasta).slice(0, 10) : null;
      const params = [];
      let where = 'WHERE m.impacto_instalaciones = true';
      if (desde) {
        params.push(desde);
        where += ` AND m.fecha >= $${params.length}`;
      }
      if (hasta) {
        params.push(hasta);
        where += ` AND m.fecha <= $${params.length}`;
      }
      const { rows } = await query(
        `SELECT m.id, m.tipo, m.concepto, m.cantidad_centimos, m.fecha, m.edicion_id,
                e.nombre AS edicion_nombre, t.nombre AS tipo_nombre
         FROM evento_movimientos m
         JOIN evento_ediciones e ON e.id = m.edicion_id
         JOIN evento_tipos t ON t.id = e.tipo_id
         ${where}
         ORDER BY m.fecha ASC`,
        params
      );
      res.json({ data: rows });
    } catch (error) {
      console.error('[eventos] movimientos instalaciones', error);
      res.status(500).json({ error: error.message || 'Error' });
    }
  });

  // ——— Jornadas + reservas pista ———
  app.get('/api/eventos/pistas', requireUser, requireStaff, async (_req, res) => {
    try {
      const { rows } = await query(
        `SELECT id, nombre, tipo, capacidad, precio_hora
         FROM instalaciones
         ORDER BY nombre`
      );
      res.json({ data: rows });
    } catch (error) {
      console.error('[eventos] pistas', error);
      res.status(500).json({ error: error.message || 'Error' });
    }
  });

  app.get(
    '/api/eventos/ediciones/:id/jornadas',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT j.*,
                  (SELECT count(*)::int FROM evento_reservas r
                    WHERE r.jornada_id = j.id AND r.estado = 'reservada') AS reservas_count
           FROM evento_jornadas j
           WHERE j.edicion_id = $1
           ORDER BY j.fecha ASC, j.hora_inicio ASC NULLS LAST`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] jornadas', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/jornadas',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};
        const fecha = body.fecha ? String(body.fecha).slice(0, 10) : null;
        if (!fecha) return res.status(400).json({ error: 'fecha obligatoria' });
        const horaInicio = parseHora(body.hora_inicio);
        const horaFin = parseHora(body.hora_fin);
        if (
          (horaInicio && !horaFin) ||
          (!horaInicio && horaFin) ||
          (horaInicio && horaFin && horaToMinutes(horaInicio) >= horaToMinutes(horaFin))
        ) {
          return res.status(400).json({ error: 'hora_inicio/hora_fin inválidas' });
        }
        const { rows } = await query(
          `INSERT INTO evento_jornadas
             (edicion_id, nombre, fecha, hora_inicio, hora_fin, notas)
           VALUES ($1,$2,$3,$4,$5,$6)
           RETURNING *`,
          [
            edicionId,
            body.nombre ? String(body.nombre).trim() : null,
            fecha,
            horaInicio,
            horaFin,
            body.notas || null,
          ]
        );
        res.status(201).json({ data: rows[0] });
      } catch (error) {
        console.error('[eventos] crear jornada', error);
        res.status(error.code === '23503' ? 400 : 500).json({
          error: error.message || 'Error',
        });
      }
    }
  );

  app.delete(
    '/api/eventos/jornadas/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rowCount } = await query(`DELETE FROM evento_jornadas WHERE id = $1`, [
          id,
        ]);
        if (!rowCount) return res.status(404).json({ error: 'Jornada no encontrada' });
        res.json({ ok: true });
      } catch (error) {
        console.error('[eventos] delete jornada', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get(
    '/api/eventos/ediciones/:id/reservas',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT r.*, i.nombre AS instalacion_nombre
           FROM evento_reservas r
           LEFT JOIN instalaciones i ON i.id = r.instalacion_id
           WHERE r.edicion_id = $1
           ORDER BY r.fecha ASC, r.hora_inicio ASC`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] reservas', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/reservas',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};
        const fecha = body.fecha ? String(body.fecha).slice(0, 10) : null;
        const horaInicio = parseHora(body.hora_inicio);
        const horaFin = parseHora(body.hora_fin);
        const instalacionId =
          body.instalacion_id != null && body.instalacion_id !== ''
            ? Number(body.instalacion_id)
            : null;
        const force = parseBool(body.force, false);
        if (!fecha || !horaInicio || !horaFin) {
          return res.status(400).json({
            error: 'fecha, hora_inicio y hora_fin son obligatorios',
          });
        }
        if (horaToMinutes(horaInicio) >= horaToMinutes(horaFin)) {
          return res.status(400).json({ error: 'hora_fin debe ser posterior a hora_inicio' });
        }

        const pistaNombre = await resolverPistaNombre(instalacionId, body.pista_nombre);
        const [clases, otras] = await Promise.all([
          conflictosClaseEnFranja(fecha, horaInicio, horaFin),
          conflictosReservaEnFranja(fecha, horaInicio, horaFin, instalacionId, null),
        ]);
        if ((clases.length || otras.length) && !force) {
          return res.status(409).json({
            error: 'Conflicto de franja',
            conflictos: {
              clases: clases.map(c => ({
                id: c.id,
                clase: c.clase_nombre,
                profesor: c.profesor,
                hora_inicio: c.hora_inicio,
                hora_fin: c.hora_fin,
              })),
              reservas: otras.map(r => ({
                id: r.id,
                edicion: r.edicion_nombre,
                pista: r.pista_nombre,
                hora_inicio: r.hora_inicio,
                hora_fin: r.hora_fin,
              })),
            },
          });
        }

        const { rows } = await query(
          `INSERT INTO evento_reservas
             (edicion_id, jornada_id, instalacion_id, pista_nombre,
              fecha, hora_inicio, hora_fin, notas)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING *`,
          [
            edicionId,
            body.jornada_id || null,
            instalacionId,
            pistaNombre,
            fecha,
            horaInicio,
            horaFin,
            body.notas || null,
          ]
        );
        res.status(201).json({
          data: rows[0],
          advertencias: force
            ? { clases: clases.length, reservas: otras.length }
            : undefined,
        });
      } catch (error) {
        console.error('[eventos] crear reserva', error);
        res.status(error.code === '23503' ? 400 : 500).json({
          error: error.message || 'Error',
        });
      }
    }
  );

  app.post(
    '/api/eventos/reservas/check',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const body = req.body || {};
        const fecha = body.fecha ? String(body.fecha).slice(0, 10) : null;
        const horaInicio = parseHora(body.hora_inicio);
        const horaFin = parseHora(body.hora_fin);
        const instalacionId =
          body.instalacion_id != null && body.instalacion_id !== ''
            ? Number(body.instalacion_id)
            : null;
        if (!fecha || !horaInicio || !horaFin) {
          return res.status(400).json({ error: 'fecha y horas obligatorias' });
        }
        const [clases, reservas] = await Promise.all([
          conflictosClaseEnFranja(fecha, horaInicio, horaFin),
          conflictosReservaEnFranja(
            fecha,
            horaInicio,
            horaFin,
            instalacionId,
            body.exclude_id || null
          ),
        ]);
        res.json({
          data: {
            ok: clases.length === 0 && reservas.length === 0,
            clases,
            reservas,
          },
        });
      } catch (error) {
        console.error('[eventos] check reserva', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.patch(
    '/api/eventos/reservas/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const body = req.body || {};
        if (body.estado !== undefined) {
          const estado = String(body.estado);
          if (estado !== 'reservada' && estado !== 'cancelada') {
            return res.status(400).json({ error: 'estado inválido' });
          }
          const { rows } = await query(
            `UPDATE evento_reservas
             SET estado = $2, updated_at = now()
             WHERE id = $1
             RETURNING *`,
            [id, estado]
          );
          if (!rows[0]) return res.status(404).json({ error: 'Reserva no encontrada' });
          return res.json({ data: rows[0] });
        }
        return res.status(400).json({ error: 'Nada que actualizar' });
      } catch (error) {
        console.error('[eventos] patch reserva', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.delete(
    '/api/eventos/reservas/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rowCount } = await query(`DELETE FROM evento_reservas WHERE id = $1`, [
          id,
        ]);
        if (!rowCount) return res.status(404).json({ error: 'Reserva no encontrada' });
        res.json({ ok: true });
      } catch (error) {
        console.error('[eventos] delete reserva', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/cartel',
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
        if (!req.file) return res.status(400).json({ error: 'Sin archivo' });
        const { rows: prev } = await query(
          `SELECT cartel_path FROM evento_ediciones WHERE id = $1`,
          [id]
        );
        if (!prev[0]) {
          fs.unlinkSync(req.file.path);
          return res.status(404).json({ error: 'Edición no encontrada' });
        }
        const { rows } = await query(
          `UPDATE evento_ediciones
           SET cartel_path = $2, updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [id, req.file.filename]
        );
        const old = prev[0].cartel_path;
        if (old && old !== req.file.filename) {
          const oldFile = resolveCartel(old);
          if (oldFile && fs.existsSync(oldFile)) {
            try {
              fs.unlinkSync(oldFile);
            } catch {
              /* ignore */
            }
          }
        }
        res.json({
          data: {
            ...rows[0],
            cartel_url: cartelPublicUrl(rows[0].cartel_path),
          },
        });
      } catch (error) {
        console.error('[eventos] upload cartel', error);
        if (req.file?.path && fs.existsSync(req.file.path)) {
          try {
            fs.unlinkSync(req.file.path);
          } catch {
            /* ignore */
          }
        }
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  /** C2: marcar pagado + movimiento instalaciones en una TX (idempotente). */
  app.post(
    '/api/eventos/inscripciones/:id/pago',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const body = req.body || {};
        const row = await withClient(async client => {
          await client.query('BEGIN');
          try {
            const cur = await client.query(
              `SELECT * FROM evento_inscripciones WHERE id = $1 FOR UPDATE`,
              [id]
            );
            const ins = cur.rows[0];
            if (!ins) {
              const err = new Error('Inscripción no encontrada');
              err.status = 404;
              throw err;
            }
            const ed = await client.query(
              `SELECT precio_centimos FROM evento_ediciones WHERE id = $1`,
              [ins.edicion_id]
            );
            const importe =
              parsePrecioCentimos(
                body.cantidad_centimos ??
                  (body.cantidad_euros != null && body.cantidad_euros !== ''
                    ? Math.round(Number(body.cantidad_euros) * 100)
                    : null)
              ) ??
              ins.importe_previsto_centimos ??
              ins.importe_pagado_centimos ??
              ed.rows[0]?.precio_centimos ??
              0;
            const metodo = body.metodo
              ? String(body.metodo).trim().slice(0, 40)
              : ins.metodo_pago || null;
            await client.query(
              `UPDATE evento_inscripciones
               SET estado = 'pagado',
                   importe_pagado_centimos = $2,
                   metodo_pago = $3,
                   pagado_at = coalesce(pagado_at, now()),
                   oferta = CASE WHEN oferta = 'pendiente' THEN 'aceptada' ELSE oferta END,
                   updated_at = now()
               WHERE id = $1`,
              [id, importe, metodo]
            );
            const exists = await client.query(
              `SELECT id FROM evento_movimientos
               WHERE inscripcion_id = $1 AND origen = 'inscripcion' LIMIT 1`,
              [id]
            );
            let movimiento = exists.rows[0] || null;
            if (movimiento) {
              const upd = await client.query(
                `UPDATE evento_movimientos SET cantidad_centimos = $2
                 WHERE id = $1 RETURNING *`,
                [movimiento.id, importe]
              );
              movimiento = upd.rows[0];
            } else if (importe > 0) {
              const inserted = await client.query(
                `INSERT INTO evento_movimientos
                   (edicion_id, tipo, concepto, cantidad_centimos, fecha,
                    origen, inscripcion_id, impacto_instalaciones)
                 VALUES ($1,'ingreso',$2,$3,current_date,'inscripcion',$4,true)
                 RETURNING *`,
                [
                  ins.edicion_id,
                  body.concepto ||
                    `Inscripción ${ins.nombre} ${ins.apellidos}`.trim(),
                  importe,
                  ins.id,
                ]
              );
              movimiento = inserted.rows[0];
            }
            const updated = await client.query(
              `SELECT * FROM evento_inscripciones WHERE id = $1`,
              [id]
            );
            await client.query('COMMIT');
            return { inscripcion: updated.rows[0], movimiento };
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });
        const ins = row.inscripcion;
        await registrarBitacora(
          null,
          ins.edicion_id,
          'pago',
          `Pago de ${ins.nombre} ${ins.apellidos}: ${formatEuros(ins.importe_pagado_centimos)}${ins.metodo_pago ? ` (${ins.metodo_pago})` : ''}`,
          {
            inscripcion_id: ins.id,
            importe_centimos: ins.importe_pagado_centimos,
            metodo: ins.metodo_pago,
          },
          req
        );
        res.json({ data: row });
      } catch (error) {
        console.error('[eventos] pago inscripcion', error);
        res.status(error.status || 500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.delete(
    '/api/eventos/inscripciones/:id/pago',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const row = await withClient(async client => {
          await client.query('BEGIN');
          try {
            const updated = await client.query(
              `UPDATE evento_inscripciones
               SET estado = CASE WHEN estado = 'pagado' THEN 'confirmado' ELSE estado END,
                   importe_pagado_centimos = NULL,
                   metodo_pago = NULL,
                   pagado_at = NULL,
                   updated_at = now()
               WHERE id = $1
               RETURNING *`,
              [id]
            );
            if (!updated.rows[0]) {
              const err = new Error('Inscripción no encontrada');
              err.status = 404;
              throw err;
            }
            await client.query(
              `DELETE FROM evento_movimientos
               WHERE inscripcion_id = $1 AND origen = 'inscripcion'`,
              [id]
            );
            await client.query('COMMIT');
            return updated.rows[0];
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });
        await registrarBitacora(
          null,
          row.edicion_id,
          'pago',
          `Pago anulado de ${row.nombre} ${row.apellidos}`,
          { inscripcion_id: row.id },
          req
        );
        res.json({ data: row });
      } catch (error) {
        console.error('[eventos] anular pago', error);
        res.status(error.status || 500).json({ error: error.message || 'Error' });
      }
    }
  );

  // ——— Bitácora del evento ———
  app.get(
    '/api/eventos/ediciones/:id/bitacora',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const { rows } = await query(
          `SELECT * FROM evento_bitacora
           WHERE edicion_id = $1
           ORDER BY created_at DESC
           LIMIT 500`,
          [String(req.params.id || '')]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] bitacora get', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/bitacora',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const descripcion = String(req.body?.descripcion || '').trim();
        if (!descripcion) return res.status(400).json({ error: 'Escribe la nota' });
        const tipo = req.body?.tipo === 'incidencia' ? 'incidencia' : 'nota';
        const { rows } = await query(
          `INSERT INTO evento_bitacora
             (edicion_id, tipo, descripcion, actor_email, actor_rol)
           VALUES ($1,$2,$3,$4,$5)
           RETURNING *`,
          [edicionId, tipo, descripcion.slice(0, 2000), req.user?.email || null, req.user?.rol || null]
        );
        res.status(201).json({ data: rows[0] });
      } catch (error) {
        console.error('[eventos] bitacora post', error);
        res.status(error.code === '23503' ? 400 : 500).json({
          error: error.message || 'Error',
        });
      }
    }
  );

  // ——— Parejas ———
  app.get(
    '/api/eventos/ediciones/:id/parejas',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT p.*,
                  a.nombre AS a_nombre, a.apellidos AS a_apellidos,
                  b.nombre AS b_nombre, b.apellidos AS b_apellidos
           FROM evento_parejas p
           JOIN evento_inscripciones a ON a.id = p.inscripcion_a
           JOIN evento_inscripciones b ON b.id = p.inscripcion_b
           WHERE p.edicion_id = $1
           ORDER BY p.created_at ASC`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] parejas', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/parejas',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};
        const a = String(body.inscripcion_a || '');
        const b = String(body.inscripcion_b || '');
        const jornadaId = body.jornada_id ? String(body.jornada_id) : null;
        if (!a || !b || a === b) {
          return res.status(400).json({ error: 'Elige dos jugadores distintos' });
        }
        const inscritas = await query(
          `SELECT id FROM evento_inscripciones
           WHERE edicion_id = $1 AND id = ANY($2::uuid[]) AND estado <> 'rechazado'`,
          [edicionId, [a, b]]
        );
        if (inscritas.rows.length !== 2) {
          return res.status(400).json({ error: 'Elige dos inscritos de esta edición' });
        }
        if (jornadaId) {
          const jor = await query(
            `SELECT id FROM evento_jornadas WHERE id = $1 AND edicion_id = $2`,
            [jornadaId, edicionId]
          );
          if (!jor.rows[0]) {
            return res.status(400).json({ error: 'La jornada no es de esta edición' });
          }
        }
        const inserted = await query(
          `INSERT INTO evento_parejas (edicion_id, jornada_id, inscripcion_a, inscripcion_b)
           VALUES ($1,$2,$3,$4)
           RETURNING id`,
          [edicionId, jornadaId, a, b]
        );
        const { rows } = await query(
          `SELECT p.*,
                  a.nombre AS a_nombre, a.apellidos AS a_apellidos,
                  b.nombre AS b_nombre, b.apellidos AS b_apellidos
           FROM evento_parejas p
           JOIN evento_inscripciones a ON a.id = p.inscripcion_a
           JOIN evento_inscripciones b ON b.id = p.inscripcion_b
           WHERE p.id = $1`,
          [inserted.rows[0].id]
        );
        res.status(201).json({ data: rows[0] });
      } catch (error) {
        console.error('[eventos] crear pareja', error);
        if (error.code === '23505') {
          return res.status(400).json({
            error: 'Esa pareja ya está creada en esta jornada',
          });
        }
        res.status(error.code === '23503' ? 400 : 500).json({
          error: error.message || 'Error',
        });
      }
    }
  );

  app.delete(
    '/api/eventos/parejas/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const { rowCount } = await query(`DELETE FROM evento_parejas WHERE id = $1`, [
          String(req.params.id || ''),
        ]);
        if (!rowCount) return res.status(404).json({ error: 'No encontrada' });
        res.json({ ok: true });
      } catch (error) {
        console.error('[eventos] borrar pareja', error);
        if (error.code === '23503') {
          return res.status(400).json({
            error: 'Esa pareja ya tiene partidos. Borra antes esos resultados.',
          });
        }
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  // ——— Resultados + clasificación ———
  app.get(
    '/api/eventos/ediciones/:id/resultados',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT r.*,
                  ia.nombre AS a_nombre, ia.apellidos AS a_apellidos,
                  ib.nombre AS b_nombre, ib.apellidos AS b_apellidos,
                  pa1.nombre AS pa1_nombre, pa1.apellidos AS pa1_apellidos,
                  pa2.nombre AS pa2_nombre, pa2.apellidos AS pa2_apellidos,
                  pb1.nombre AS pb1_nombre, pb1.apellidos AS pb1_apellidos,
                  pb2.nombre AS pb2_nombre, pb2.apellidos AS pb2_apellidos
           FROM evento_resultados r
           LEFT JOIN evento_inscripciones ia ON ia.id = r.inscripcion_a
           LEFT JOIN evento_inscripciones ib ON ib.id = r.inscripcion_b
           LEFT JOIN evento_parejas pa ON pa.id = r.pareja_a
           LEFT JOIN evento_inscripciones pa1 ON pa1.id = pa.inscripcion_a
           LEFT JOIN evento_inscripciones pa2 ON pa2.id = pa.inscripcion_b
           LEFT JOIN evento_parejas pb ON pb.id = r.pareja_b
           LEFT JOIN evento_inscripciones pb1 ON pb1.id = pb.inscripcion_a
           LEFT JOIN evento_inscripciones pb2 ON pb2.id = pb.inscripcion_b
           WHERE r.edicion_id = $1
           ORDER BY r.rotacion NULLS LAST, r.created_at ASC`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] resultados', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/resultados',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};
        const toInt = v => {
          const n = Math.trunc(Number(v));
          return Number.isFinite(n) && n >= 0 ? n : 0;
        };
        const setsA = toInt(body.sets_a);
        const setsB = toInt(body.sets_b);
        const walkover = parseBool(body.walkover, false);
        let ganador = ['a', 'b', 'empate'].includes(body.ganador)
          ? body.ganador
          : null;
        if (!ganador) {
          ganador = setsA > setsB ? 'a' : setsB > setsA ? 'b' : 'empate';
        }
        const notas = body.notas ? String(body.notas).trim() : null;
        const jornadaId = body.jornada_id ? String(body.jornada_id) : null;
        const parejaA = body.pareja_a ? String(body.pareja_a) : '';
        const parejaB = body.pareja_b ? String(body.pareja_b) : '';

        if (parejaA || parejaB) {
          if (!parejaA || !parejaB || parejaA === parejaB) {
            return res.status(400).json({ error: 'Elige dos parejas distintas' });
          }
          if (!jornadaId) {
            return res.status(400).json({ error: 'Elige la jornada del partido' });
          }
          let rotacion = Math.trunc(Number(body.rotacion));
          if (!Number.isFinite(rotacion) || rotacion < 1) rotacion = 1;
          const jor = await query(
            `SELECT id FROM evento_jornadas WHERE id = $1 AND edicion_id = $2`,
            [jornadaId, edicionId]
          );
          if (!jor.rows[0]) {
            return res.status(400).json({ error: 'La jornada no es de esta edición' });
          }
          const parejas = await query(
            `SELECT id, edicion_id, jornada_id, inscripcion_a, inscripcion_b
             FROM evento_parejas WHERE id = ANY($1::uuid[])`,
            [[parejaA, parejaB]]
          );
          if (parejas.rows.length !== 2) {
            return res.status(400).json({ error: 'Pareja no encontrada' });
          }
          const pa = parejas.rows.find(p => p.id === parejaA);
          const pb = parejas.rows.find(p => p.id === parejaB);
          if (pa.edicion_id !== edicionId || pb.edicion_id !== edicionId) {
            return res.status(400).json({ error: 'La pareja no es de esta edición' });
          }
          for (const p of [pa, pb]) {
            if (p.jornada_id && p.jornada_id !== jornadaId) {
              return res.status(400).json({ error: 'La pareja es de otra jornada' });
            }
          }
          const jugadores = [
            pa.inscripcion_a,
            pa.inscripcion_b,
            pb.inscripcion_a,
            pb.inscripcion_b,
          ];
          if (new Set(jugadores).size !== 4) {
            return res
              .status(400)
              .json({ error: 'Las dos parejas comparten un jugador' });
          }
          const ocupado = await query(
            `SELECT 1
             FROM evento_resultados r
             JOIN evento_parejas xa ON xa.id = r.pareja_a
             JOIN evento_parejas xb ON xb.id = r.pareja_b
             WHERE r.jornada_id = $1
               AND r.rotacion = $2
               AND (
                 xa.inscripcion_a = ANY($3::uuid[])
                 OR xa.inscripcion_b = ANY($3::uuid[])
                 OR xb.inscripcion_a = ANY($3::uuid[])
                 OR xb.inscripcion_b = ANY($3::uuid[])
               )
             LIMIT 1`,
            [jornadaId, rotacion, jugadores]
          );
          if (ocupado.rows.length) {
            return res.status(400).json({
              error: 'Un jugador de estas parejas ya tiene partido en esta rotación',
            });
          }
          const { rows } = await query(
            `INSERT INTO evento_resultados
               (edicion_id, jornada_id, pareja_a, pareja_b, rotacion,
                sets_a, sets_b, juegos_a, juegos_b, walkover, ganador, notas)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             RETURNING *`,
            [
              edicionId,
              jornadaId,
              parejaA,
              parejaB,
              rotacion,
              setsA,
              setsB,
              toInt(body.juegos_a),
              toInt(body.juegos_b),
              walkover,
              ganador,
              notas,
            ]
          );
          const etiqueta = async idPareja => {
            const p = parejas.rows.find(x => x.id === idPareja);
            const nom = await query(
              `SELECT nombre, apellidos FROM evento_inscripciones WHERE id = ANY($1::uuid[])`,
              [[p.inscripcion_a, p.inscripcion_b]]
            );
            return nom.rows.map(r => `${r.nombre} ${r.apellidos}`).join(' + ');
          };
          await registrarBitacora(
            null,
            edicionId,
            'resultado',
            `Rotación ${rotacion}: ${await etiqueta(parejaA)} ${setsA}–${setsB} ${await etiqueta(parejaB)}${walkover ? ' (W.O.)' : ''}`,
            { resultado_id: rows[0].id },
            req
          );
          return res.status(201).json({ data: rows[0] });
        }

        const a = String(body.inscripcion_a || '');
        const b = String(body.inscripcion_b || '');
        if (!a || !b || a === b) {
          return res.status(400).json({ error: 'Elige dos inscritos distintos' });
        }
        const { rows } = await query(
          `INSERT INTO evento_resultados
             (edicion_id, jornada_id, inscripcion_a, inscripcion_b,
              sets_a, sets_b, juegos_a, juegos_b, walkover, ganador, notas)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           RETURNING *`,
          [
            edicionId,
            jornadaId,
            a,
            b,
            setsA,
            setsB,
            toInt(body.juegos_a),
            toInt(body.juegos_b),
            walkover,
            ganador,
            notas,
          ]
        );
        const nombres = await query(
          `SELECT id, nombre, apellidos FROM evento_inscripciones WHERE id = ANY($1::uuid[])`,
          [[a, b]]
        );
        const nom = idIns => {
          const r = nombres.rows.find(x => x.id === idIns);
          return r ? `${r.nombre} ${r.apellidos}` : '?';
        };
        await registrarBitacora(
          null,
          edicionId,
          'resultado',
          `Resultado: ${nom(a)} ${setsA}–${setsB} ${nom(b)}${walkover ? ' (W.O.)' : ''}`,
          { resultado_id: rows[0].id },
          req
        );
        res.status(201).json({ data: rows[0] });
      } catch (error) {
        console.error('[eventos] crear resultado', error);
        res.status(error.code === '23503' ? 400 : 500).json({
          error: error.message || 'Error',
        });
      }
    }
  );

  app.delete(
    '/api/eventos/resultados/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const { rows } = await query(
          `DELETE FROM evento_resultados WHERE id = $1 RETURNING edicion_id, sets_a, sets_b`,
          [String(req.params.id || '')]
        );
        if (!rows[0]) return res.status(404).json({ error: 'No encontrado' });
        await registrarBitacora(
          null,
          rows[0].edicion_id,
          'resultado',
          `Resultado borrado (${rows[0].sets_a}–${rows[0].sets_b})`,
          {},
          req
        );
        res.json({ ok: true });
      } catch (error) {
        console.error('[eventos] borrar resultado', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get(
    '/api/eventos/ediciones/:id/clasificacion',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const tabla = await computarClasificacion(String(req.params.id || ''));
        res.json({ data: tabla });
      } catch (error) {
        console.error('[eventos] clasificacion', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  // ——— Votaciones (QR premios) ———
  app.get(
    '/api/eventos/ediciones/:id/votaciones',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT v.*,
                  (SELECT count(*)::int FROM evento_votacion_opciones o
                    WHERE o.votacion_id = v.id) AS opciones_count,
                  (SELECT count(*)::int FROM evento_votos t
                    WHERE t.votacion_id = v.id) AS votos_count
           FROM evento_votaciones v
           WHERE v.edicion_id = $1
           ORDER BY v.created_at DESC`,
          [id]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] votaciones', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/votaciones',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const body = req.body || {};
        const titulo = String(body.titulo || '').trim();
        if (!titulo) return res.status(400).json({ error: 'Título obligatorio' });
        const opciones = Array.isArray(body.opciones)
          ? body.opciones
              .map(o => ({
                etiqueta: String(o?.etiqueta || '').trim(),
                inscripcion_id: o?.inscripcion_id
                  ? String(o.inscripcion_id)
                  : null,
              }))
              .filter(o => o.etiqueta)
          : [];
        if (opciones.length < 2) {
          return res.status(400).json({ error: 'Añade al menos 2 opciones' });
        }
        const row = await withClient(async client => {
          await client.query('BEGIN');
          try {
            const v = await client.query(
              `INSERT INTO evento_votaciones (edicion_id, titulo, descripcion, token)
               VALUES ($1,$2,$3,$4) RETURNING *`,
              [
                edicionId,
                titulo,
                body.descripcion ? String(body.descripcion).trim() : null,
                nuevoToken(),
              ]
            );
            const votacion = v.rows[0];
            for (let i = 0; i < opciones.length; i++) {
              await client.query(
                `INSERT INTO evento_votacion_opciones
                   (votacion_id, etiqueta, inscripcion_id, orden)
                 VALUES ($1,$2,$3,$4)`,
                [votacion.id, opciones[i].etiqueta, opciones[i].inscripcion_id, i]
              );
            }
            await client.query('COMMIT');
            return votacion;
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });
        await registrarBitacora(
          null,
          edicionId,
          'votacion',
          `Votación creada: ${titulo} (${opciones.length} opciones)`,
          { votacion_id: row.id },
          req
        );
        res.status(201).json({ data: row });
      } catch (error) {
        console.error('[eventos] crear votacion', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.patch(
    '/api/eventos/votaciones/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const body = req.body || {};
        const fields = [];
        const params = [];
        if (body.abierta !== undefined) {
          params.push(parseBool(body.abierta, true));
          fields.push(`abierta = $${params.length}`);
        }
        if (body.titulo !== undefined) {
          params.push(String(body.titulo).trim());
          fields.push(`titulo = $${params.length}`);
        }
        if (body.descripcion !== undefined) {
          params.push(body.descripcion ? String(body.descripcion).trim() : null);
          fields.push(`descripcion = $${params.length}`);
        }
        if (!fields.length) return res.status(400).json({ error: 'Nada que actualizar' });
        params.push(id);
        const { rows } = await query(
          `UPDATE evento_votaciones SET ${fields.join(', ')}, updated_at = now()
           WHERE id = $${params.length} RETURNING *`,
          params
        );
        if (!rows[0]) return res.status(404).json({ error: 'No encontrada' });
        if (body.abierta !== undefined) {
          await registrarBitacora(
            null,
            rows[0].edicion_id,
            'votacion',
            `Votación ${rows[0].abierta ? 'abierta' : 'cerrada'}: ${rows[0].titulo}`,
            { votacion_id: rows[0].id },
            req
          );
        }
        res.json({ data: rows[0] });
      } catch (error) {
        console.error('[eventos] patch votacion', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.delete(
    '/api/eventos/votaciones/:id',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const { rows } = await query(
          `DELETE FROM evento_votaciones WHERE id = $1 RETURNING edicion_id, titulo`,
          [String(req.params.id || '')]
        );
        if (!rows[0]) return res.status(404).json({ error: 'No encontrada' });
        await registrarBitacora(
          null,
          rows[0].edicion_id,
          'votacion',
          `Votación eliminada: ${rows[0].titulo}`,
          {},
          req
        );
        res.json({ ok: true });
      } catch (error) {
        console.error('[eventos] borrar votacion', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get(
    '/api/eventos/votaciones/:id/resultados',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const { rows } = await query(
          `SELECT o.id, o.etiqueta, o.orden,
                  (SELECT count(*)::int FROM evento_votos t WHERE t.opcion_id = o.id) AS votos
           FROM evento_votacion_opciones o
           WHERE o.votacion_id = $1
           ORDER BY votos DESC, o.orden ASC`,
          [id]
        );
        const total = rows.reduce((s, r) => s + r.votos, 0);
        res.json({ data: { opciones: rows, total } });
      } catch (error) {
        console.error('[eventos] resultados votacion', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.post(
    '/api/eventos/ediciones/:id/votacion-qr',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const edicionId = String(req.params.id || '');
        const regenerar = parseBool(req.body?.regenerar, false);
        const cur = await query(
          `SELECT votacion_token FROM evento_ediciones WHERE id = $1`,
          [edicionId]
        );
        if (!cur.rows[0]) return res.status(404).json({ error: 'Evento no encontrado' });
        let token = cur.rows[0].votacion_token;
        if (!token || regenerar) {
          token = nuevoToken();
          await query(
            `UPDATE evento_ediciones SET votacion_token = $2, updated_at = now() WHERE id = $1`,
            [edicionId, token]
          );
          await registrarBitacora(
            null,
            edicionId,
            'votacion',
            regenerar
              ? 'QR de votación regenerado (el anterior deja de funcionar)'
              : 'QR de votación generado',
            {},
            req
          );
        }
        res.json({ data: { token } });
      } catch (error) {
        console.error('[eventos] votacion qr', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  app.get(
    '/api/eventos/votaciones/:id/votos',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const { rows } = await query(
          `SELECT t.id, t.votante_nombre, t.votante_telefono, t.created_at,
                  o.etiqueta AS opcion
           FROM evento_votos t
           JOIN evento_votacion_opciones o ON o.id = t.opcion_id
           WHERE t.votacion_id = $1
           ORDER BY t.created_at DESC`,
          [String(req.params.id || '')]
        );
        res.json({ data: rows });
      } catch (error) {
        console.error('[eventos] votos', error);
        res.status(500).json({ error: error.message || 'Error' });
      }
    }
  );

  // ——— Público (landing) ———
  app.get('/api/public/eventos', async (_req, res) => {
    try {
      const { rows } = await query(
        `SELECT e.id, e.nombre, e.temporada, e.fecha_inicio, e.fecha_fin,
                e.inscripcion_abierta, e.abre_at, e.cierra_at, e.aforo, e.aforo_por_nivel,
                e.precio_centimos, e.precio_alumno_centimos, e.precio_externo_centimos,
                e.cartel_path,
                t.id AS tipo_id, t.slug AS tipo_slug, t.nombre AS tipo_nombre,
                t.subtitle AS tipo_subtitle, t.theme AS tipo_theme,
                t.color AS tipo_color, t.accent AS tipo_accent,
                t.form_schema, t.marketing
         FROM evento_ediciones e
         JOIN evento_tipos t ON t.id = e.tipo_id
         WHERE e.publicado = true AND t.activo = true
         ORDER BY e.fecha_inicio NULLS LAST, t.orden`
      );
      res.json({ data: rows.map(publicEdicion) });
    } catch (error) {
      console.error('[eventos] public list', error);
      res.status(500).json({ error: 'Error' });
    }
  });

  /** Edición publicada vigente para un tipo (slug landing). Prioriza inscripción abierta. */
  app.get('/api/public/eventos/tipo/:slug', async (req, res) => {
    try {
      const slug = String(req.params.slug || '').trim();
      if (!slug) return res.status(400).json({ error: 'slug obligatorio' });
      const { rows } = await query(
        `SELECT e.id, e.nombre, e.temporada, e.fecha_inicio, e.fecha_fin,
                e.inscripcion_abierta, e.abre_at, e.cierra_at, e.aforo, e.aforo_por_nivel,
                e.precio_centimos, e.precio_alumno_centimos, e.precio_externo_centimos,
                e.cartel_path,
                t.id AS tipo_id, t.slug AS tipo_slug, t.nombre AS tipo_nombre,
                t.subtitle AS tipo_subtitle, t.theme AS tipo_theme,
                t.color AS tipo_color, t.accent AS tipo_accent,
                t.form_schema, t.marketing
         FROM evento_ediciones e
         JOIN evento_tipos t ON t.id = e.tipo_id
         WHERE e.publicado = true AND t.activo = true AND t.slug = $1
         ORDER BY e.inscripcion_abierta DESC, e.fecha_inicio DESC NULLS LAST, e.created_at DESC
         LIMIT 1`,
        [slug]
      );
      if (!rows[0]) {
        return res.status(404).json({ error: 'No hay edición publicada' });
      }
      res.json({ data: publicEdicion(rows[0]) });
    } catch (error) {
      console.error('[eventos] public por tipo', error);
      res.status(500).json({ error: 'Error' });
    }
  });

  app.get('/api/public/eventos/:id/consulta', async (req, res) => {
    try {
      if (!permitirConsultaTelefono(req, res)) return;
      const edicionId = String(req.params.id || '');
      if (!esUuid(edicionId)) return res.status(404).json({ error: 'Evento no encontrado' });
      const edicion = await getEdicionJoin(edicionId);
      if (!edicion || !edicion.publicado) {
        return res.status(404).json({ error: 'Evento no encontrado' });
      }
      const telefono = normalizarTelefonoE164(req.query.telefono || '');
      if (!telefono) return res.status(400).json({ error: 'Teléfono no válido' });
      const alumnos = await alumnosPorTelefono(null, telefono);
      const esAlumno = alumnos.length > 0;
      const plazo = evaluarPlazo(edicion, esAlumno);
      res.json({
        data: {
          es_alumno: esAlumno,
          alumnos: alumnos.map(a => ({ nombre: a.nombre, apellidos: a.apellidos })),
          precio_centimos: precioPara(edicion, esAlumno),
          puede: plazo.ok,
          motivo: plazo.motivo,
          campos: camposVisibles(edicion.form_schema, esAlumno),
        },
      });
    } catch (error) {
      console.error('[eventos] consulta telefono', error);
      res.status(500).json({ error: 'No se pudo consultar el teléfono' });
    }
  });

  app.get('/api/public/eventos/:id', async (req, res) => {
    try {
      const edicionId = String(req.params.id || '');
      if (!esUuid(edicionId)) return res.status(404).json({ error: 'Evento no encontrado' });
      const row = await getEdicionJoin(edicionId);
      if (!row || !row.publicado) {
        return res.status(404).json({ error: 'Evento no encontrado' });
      }
      res.json({ data: publicEdicion(row) });
    } catch (error) {
      console.error('[eventos] public get', error);
      res.status(500).json({ error: 'Error' });
    }
  });

  app.post('/api/public/eventos/:id/inscripciones', async (req, res) => {
    try {
      const edicionId = String(req.params.id || '');
      if (!esUuid(edicionId)) return res.status(404).json({ error: 'Evento no encontrado' });
      const body = req.body || {};
      // Honeypot anti-bots
      if (body.website || body.company) {
        return res.status(201).json({ data: { ok: true } });
      }

      const edicion = await getEdicionJoin(edicionId);
      if (!edicion || !edicion.publicado) {
        return res.status(404).json({ error: 'Evento no encontrado' });
      }
      if (!edicion.inscripcion_abierta) {
        return res.status(403).json({ error: 'Inscripción cerrada' });
      }

      const nombre = textoCorto(body.nombre, 80, 'El nombre');
      const apellidos = textoCorto(body.apellidos, 120, 'Los apellidos');
      const telefono = normalizarTelefonoE164(body.telefono || body.telefono_e164);
      let email = null;
      try {
        email = correoInscripcion(body.email);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      const nivelCampo = schemaNivel(edicion.form_schema);
      const nivel = body.nivel == null || body.nivel === ''
        ? ''
        : textoCorto(body.nivel, 40, 'El nivel');

      if (!nombre || !apellidos || !telefono) {
        return res.status(400).json({
          error: 'nombre, apellidos y teléfono válido son obligatorios',
        });
      }
      if (nivel && nivelCampo?.options && !nivelCampo.options.includes(nivel)) {
        return res.status(400).json({ error: 'Elige un nivel de la lista' });
      }

      const schemaBase = Array.isArray(edicion.form_schema) ? edicion.form_schema : [];
      const alumnosPrevios = await alumnosPorTelefono(null, telefono);
      const schema = camposVisibles(schemaBase, alumnosPrevios.length > 0);
      const payload = {};
      for (const field of schema) {
        const key = field?.key;
        if (!key || !/^[a-z0-9_]{1,40}$/i.test(key)) continue;
        if (key === 'nombre' || key === 'apellidos' || key === 'telefono' || key === 'nivel') {
          continue;
        }
        const raw = body[key];
        if (raw === undefined || raw === null || raw === '') {
          if (field.required) {
            return res.status(400).json({ error: `Falta el campo ${field.label || key}` });
          }
          continue;
        }
        const valor = textoCorto(raw, 300, field.label || key);
        if (
          field.type === 'select' &&
          Array.isArray(field.options) &&
          !field.options.map(opcion => String(opcion)).includes(valor)
        ) {
          return res.status(400).json({ error: `Elige una opción válida en ${field.label || key}` });
        }
        if (field.type === 'number' && !/^\d{1,4}$/.test(valor)) {
          return res.status(400).json({ error: `${field.label || key} no es válido` });
        }
        payload[key] = valor;
      }
      if (schema.some(f => f.key === 'nivel' && f.required) && !nivel) {
        return res.status(400).json({ error: 'nivel es obligatorio' });
      }

      let firma;
      try {
        firma = leerFirma(body.legal || {});
      } catch (error) {
        return res.status(error.status || 400).json({ error: error.message });
      }

      const { row, listaEspera } = await withClient(async client => {
        await client.query('BEGIN');
        try {
          const result = await insertarInscripcion(
            client,
            edicionId,
            { nombre, apellidos, telefono, nivel, payload, estado: 'nuevo', email },
            { requireAbierta: true }
          );
          await registrarActa(req, {
            clave: 'potenciales',
            motivo: 'alta',
            firmante: firma.firmante,
            publicidad: firma.publicidad,
            telefono,
            inscripcionId: result.row.id,
          }, client);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      });

      await registrarBitacora(
        null,
        edicionId,
        'inscripcion',
        `Inscripción web: ${nombre} ${apellidos}${listaEspera ? ' (lista de espera)' : ''}`,
        { inscripcion_id: row.id },
        {}
      );
      if (row.entrada_token) await avisarEntradas(edicionId, [row]);

      res.status(201).json({
        data: {
          id: row.id,
          created_at: row.created_at,
          estado: row.estado,
          importe_previsto_centimos: row.importe_previsto_centimos,
          entrada_path: row.entrada_token ? `/e/${row.entrada_token}` : null,
        },
        lista_espera: listaEspera,
      });
    } catch (error) {
      console.error('[eventos] public inscribir', error);
      if (error.code === '23505') {
        return res.status(409).json({ error: 'Este teléfono ya está inscrito en este evento' });
      }
      res.status(error.status || 500).json({
        error: error.status ? error.message : 'No se pudo registrar la inscripción',
      });
    }
  });

  app.get('/api/public/entradas/:token', async (req, res) => {
    try {
      const token = String(req.params.token || '');
      if (!esTokenEntrada(token)) {
        return res.status(404).json({ error: 'Esta entrada no es válida' });
      }
      const { rows } = await query(
        `SELECT i.nombre, i.apellidos, i.estado, i.entrada_usada_at, i.alumno_id, i.oferta,
                e.nombre AS evento, e.fecha_inicio
         FROM evento_inscripciones i
         JOIN evento_ediciones e ON e.id = i.edicion_id
         WHERE i.entrada_token = $1`,
        [token]
      );
      const row = rows[0];
      if (!row || row.estado === 'rechazado' || row.estado === 'espera') {
        return res.status(404).json({ error: 'Esta entrada no es válida' });
      }
      res.json({
        data: {
          nombre: row.nombre,
          apellidos: row.apellidos,
          evento: row.evento,
          fecha_inicio: row.fecha_inicio,
          alumno: Boolean(row.alumno_id),
          usada: Boolean(row.entrada_usada_at),
          usada_at: row.entrada_usada_at,
          oferta: row.oferta || null,
        },
      });
    } catch (error) {
      console.error('[eventos] entrada publica', error);
      res.status(500).json({ error: 'No se pudo cargar la entrada' });
    }
  });

  app.post('/api/public/entradas/:token/respuesta', async (req, res) => {
    try {
      const token = String(req.params.token || '');
      const decision = String(req.body?.decision || '');
      if (!esTokenEntrada(token)) {
        return res.status(404).json({ error: 'Esta entrada no es válida' });
      }
      if (decision !== 'acepta' && decision !== 'rechaza') {
        return res.status(400).json({ error: 'La respuesta tiene que ser acepta o rechaza' });
      }
      const resultado = await withClient(async client => {
        await client.query('BEGIN');
        try {
          const r = await resolverOferta(client, { token, decision });
          await client.query('COMMIT');
          return r;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      });
      const row = await anotarRespuesta(resultado, {});
      const ed = await query(
        `SELECT nombre FROM evento_ediciones WHERE id = $1`,
        [row.edicion_id]
      );
      res.json({
        data: {
          decision,
          nombre: row.nombre,
          apellidos: row.apellidos,
          evento: ed.rows[0]?.nombre || '',
        },
      });
    } catch (error) {
      console.error('[eventos] respuesta publica', error);
      res.status(error.status || 500).json({
        error: error.status ? error.message : 'No se pudo registrar la respuesta',
      });
    }
  });

  app.post(
    '/api/eventos/inscripciones/:id/respuesta',
    requireUser,
    requireStaff,
    async (req, res) => {
      try {
        const id = String(req.params.id || '');
        const decision = String(req.body?.decision || '');
        if (!esUuid(id)) return res.status(404).json({ error: 'Inscripción no encontrada' });
        if (decision !== 'acepta' && decision !== 'rechaza') {
          return res.status(400).json({ error: 'La respuesta tiene que ser acepta o rechaza' });
        }
        const resultado = await withClient(async client => {
          await client.query('BEGIN');
          try {
            const r = await resolverOferta(client, { id, decision });
            await client.query('COMMIT');
            return r;
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });
        const row = await anotarRespuesta(resultado, req);
        res.json({ data: row });
      } catch (error) {
        console.error('[eventos] respuesta staff', error);
        res.status(error.status || 500).json({
          error: error.status ? error.message : 'No se pudo registrar la respuesta',
        });
      }
    }
  );

  app.post('/api/eventos/entradas/canjear', requireUser, requireStaff, async (req, res) => {
    try {
      const token = String(req.body?.token || '').trim();
      if (!esTokenEntrada(token)) return res.status(400).json({ error: 'El código no es válido' });
      const cur = await query(
        `SELECT i.*, e.nombre AS evento
         FROM evento_inscripciones i
         JOIN evento_ediciones e ON e.id = i.edicion_id
         WHERE i.entrada_token = $1`,
        [token]
      );
      const ins = cur.rows[0];
      if (!ins || ins.estado === 'rechazado' || ins.estado === 'espera') {
        return res.status(404).json({ error: 'Esta entrada no es válida' });
      }
      if (ins.entrada_usada_at) {
        return res.status(409).json({
          error: 'Esta entrada ya se usó',
          usada_at: ins.entrada_usada_at,
          nombre: ins.nombre,
          apellidos: ins.apellidos,
        });
      }
      const upd = await query(
        `UPDATE evento_inscripciones
         SET entrada_usada_at = now(),
             oferta = CASE WHEN oferta = 'pendiente' THEN 'aceptada' ELSE oferta END
         WHERE id = $1 AND entrada_usada_at IS NULL
         RETURNING entrada_usada_at`,
        [ins.id]
      );
      if (!upd.rows[0]) {
        return res.status(409).json({ error: 'Esta entrada ya se usó' });
      }
      await registrarBitacora(
        null,
        ins.edicion_id,
        'entrada',
        `Entrada usada: ${ins.nombre} ${ins.apellidos}`,
        { inscripcion_id: ins.id },
        req
      );
      res.json({
        data: {
          nombre: ins.nombre,
          apellidos: ins.apellidos,
          evento: ins.evento,
          alumno: Boolean(ins.alumno_id),
          usada_at: upd.rows[0].entrada_usada_at,
        },
      });
    } catch (error) {
      console.error('[eventos] canjear entrada', error);
      res.status(500).json({ error: 'No se pudo canjear la entrada' });
    }
  });

  // Ranking público de una edición publicada.
  app.get('/api/public/eventos/:id/clasificacion', async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!esUuid(id)) return res.status(404).json({ error: 'No disponible' });
      const ed = await query(
        `SELECT id, nombre, publicado FROM evento_ediciones WHERE id = $1`,
        [id]
      );
      if (!ed.rows[0] || !ed.rows[0].publicado) {
        return res.status(404).json({ error: 'No disponible' });
      }
      const tabla = await computarClasificacion(id);
      // En público solo exponemos nombre + inicial del apellido.
      const data = tabla.map(r => ({
        pos: r.pos,
        nombre: r.es_pareja ? r.nombre_publico : r.nombre,
        apellido_inicial: r.es_pareja
          ? ''
          : r.apellidos
            ? `${String(r.apellidos).charAt(0)}.`
            : '',
        pj: r.pj,
        pg: r.pg,
        pe: r.pe,
        pp: r.pp,
        dif_sets: r.dif_sets,
        dif_juegos: r.dif_juegos,
        puntos: r.puntos,
      }));
      res.json({ data: { edicion: ed.rows[0].nombre, tabla: data } });
    } catch (error) {
      console.error('[eventos] public clasificacion', error);
      res.status(500).json({ error: 'Error' });
    }
  });

  // Votación pública del evento (token del QR de la edición).
  app.get('/api/public/votaciones/:token', async (req, res) => {
    try {
      const token = String(req.params.token || '');
      const ed = await query(
        `SELECT id, nombre FROM evento_ediciones WHERE votacion_token = $1`,
        [token]
      );
      const edicion = ed.rows[0];
      if (!edicion) {
        return res.status(404).json({ error: 'Este QR no es válido o ha sido regenerado' });
      }
      const vs = await query(
        `SELECT id, titulo, descripcion FROM evento_votaciones
         WHERE edicion_id = $1 AND abierta = true
         ORDER BY created_at ASC`,
        [edicion.id]
      );
      const ids = vs.rows.map(v => v.id);
      const ops = ids.length
        ? await query(
            `SELECT id, votacion_id, etiqueta, orden FROM evento_votacion_opciones
             WHERE votacion_id = ANY($1::uuid[]) ORDER BY orden ASC`,
            [ids]
          )
        : { rows: [] };
      res.json({
        data: {
          edicion: edicion.nombre,
          votaciones: vs.rows.map(v => ({
            ...v,
            opciones: ops.rows
              .filter(o => o.votacion_id === v.id)
              .map(o => ({ id: o.id, etiqueta: o.etiqueta })),
          })),
        },
      });
    } catch (error) {
      console.error('[eventos] public votacion get', error);
      res.status(500).json({ error: 'Error' });
    }
  });

  app.post('/api/public/votaciones/:token/voto', async (req, res) => {
    try {
      const ip =
        (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
        req.ip ||
        'anon';
      if (votoRateLimited(ip)) {
        return res.status(429).json({ error: 'Demasiados votos, inténtalo luego' });
      }
      const token = String(req.params.token || '');
      const body = req.body || {};
      const nombre = String(body.nombre || '').trim().slice(0, 120);
      const telefono = normalizarTelefonoE164(body.telefono);
      if (!nombre || !telefono) {
        return res.status(400).json({ error: 'Pon tu nombre y un teléfono válido' });
      }
      const votos = Array.isArray(body.votos) ? body.votos : [];
      if (!votos.length) return res.status(400).json({ error: 'Elige al menos una opción' });

      const ed = await query(
        `SELECT id FROM evento_ediciones WHERE votacion_token = $1`,
        [token]
      );
      const edicion = ed.rows[0];
      if (!edicion) {
        return res.status(404).json({ error: 'Este QR no es válido o ha sido regenerado' });
      }

      const registrados = [];
      const yaVotados = [];
      for (const v of votos.slice(0, 50)) {
        const votacionId = String(v?.votacion_id || '');
        const opcionId = String(v?.opcion_id || '');
        const ok = await query(
          `SELECT o.id FROM evento_votacion_opciones o
           JOIN evento_votaciones vt ON vt.id = o.votacion_id
           WHERE o.id = $1 AND vt.id = $2 AND vt.edicion_id = $3 AND vt.abierta = true`,
          [opcionId, votacionId, edicion.id]
        );
        if (!ok.rows[0]) continue;
        const ins = await query(
          `INSERT INTO evento_votos
             (votacion_id, opcion_id, huella, votante_nombre, votante_telefono)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (votacion_id, huella) DO NOTHING
           RETURNING id`,
          [votacionId, opcionId, telefono, nombre, telefono]
        );
        if (ins.rows[0]) registrados.push(votacionId);
        else yaVotados.push(votacionId);
      }
      if (!registrados.length && !yaVotados.length) {
        return res.status(400).json({ error: 'Las votaciones elegidas ya no están abiertas' });
      }
      res.status(201).json({
        data: { registrados: registrados.length, ya_votados: yaVotados },
      });
    } catch (error) {
      console.error('[eventos] public voto', error);
      res.status(500).json({ error: 'No se pudo registrar el voto' });
    }
  });
}

module.exports = { mountDomainEventos, normalizeConfig };
