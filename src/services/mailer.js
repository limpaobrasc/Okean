'use strict';
/**
 * Estrutura para envio de e-mail.
 *
 * O envio só acontece quando há um servidor SMTP real configurado nas variáveis
 * de ambiente (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM) E a opção
 * "Notificações por e-mail" estiver ativada em Administração > Configurações.
 * Sem essa configuração, NADA é enviado nem simulado: a notificação fica apenas
 * na central do sistema, com status de e-mail "não configurado".
 */
let transporter = null;

function isConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.MAIL_FROM);
}

function getTransporter() {
  if (!isConfigured()) return null;
  if (!transporter) {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return transporter;
}

async function send({ to, subject, text }) {
  const t = getTransporter();
  if (!t) return { sent: false, reason: 'nao_configurado' };
  await t.sendMail({ from: process.env.MAIL_FROM, to, subject, text });
  return { sent: true };
}

module.exports = { isConfigured, send };
