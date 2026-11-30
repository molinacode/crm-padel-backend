const nodemailer = require('nodemailer');

function publicBase() {
  return (process.env.PUBLIC_URL || 'https://app.v3sports.es').replace(/\/$/, '');
}

function smtpListo() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const from = String(process.env.SMTP_FROM || user).trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const replyTo = String(process.env.SMTP_REPLY_TO || '').trim();
  if (!host || !user || !pass || !from || !Number.isFinite(port)) return null;
  return { host, user, pass, from, port, replyTo };
}

let transporte;

function transporteSmtp() {
  const cfg = smtpListo();
  if (!cfg) return null;
  if (!transporte) {
    transporte = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: false,
      requireTLS: true,
      auth: { user: cfg.user, pass: cfg.pass },
    });
  }
  return { transporte, cfg };
}

async function enviarTexto({ to, subject, text }) {
  const listo = transporteSmtp();
  if (!listo) {
    console.error('[correo] SMTP sin configurar');
    return { sent: false, reason: 'sin_smtp' };
  }
  const asunto = String(subject || 'V3 Sports')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
  await listo.transporte.sendMail({
    from: listo.cfg.from,
    to,
    replyTo: listo.cfg.replyTo || undefined,
    subject: asunto,
    text,
  });
  return { sent: true };
}

function textoEntrada({ nombre, evento, url, oferta }) {
  const hola = nombre ? `Hola ${nombre},\n\n` : '';
  if (oferta) {
    return (
      `${hola}Hay una plaza en ${evento}. Mientras no contestes, queda reservada a tu nombre.\n\n` +
      `Tu entrada:\n${url}\n\n` +
      `En ese enlace puedes aceptarla o rechazarla. Si la rechazas, la plaza pasa a la siguiente persona.\n`
    );
  }
  return (
    `${hola}Tu entrada para ${evento}:\n${url}\n\n` +
    `Enséñala el día del evento. Solo vale una vez.\n`
  );
}

module.exports = { publicBase, enviarTexto, textoEntrada };
