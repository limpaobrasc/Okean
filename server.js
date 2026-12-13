'use strict';
const { open } = require('./src/db');
const { createApp } = require('./src/app');

if (process.argv.includes('--demo')) process.env.DEMO_MODE = '1';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || (process.env.CODESPACES === 'true' ? '0.0.0.0' : '127.0.0.1');

const db = open();
if (process.env.NODE_ENV === 'production') {
  const demo = db.prepare('SELECT COUNT(*) c FROM users WHERE is_demo=1 AND active=1').get().c;
  if (demo) {
    console.error('Recusado: existem usuários de demonstração ativos e NODE_ENV=production. Desative-os em Administração > Usuários ou use um banco novo.');
    db.close();
    process.exit(1);
  }
  if (process.env.DEMO_MODE === '1') {
    console.error('Recusado: DEMO_MODE=1 não pode ser usado com NODE_ENV=production.');
    db.close();
    process.exit(1);
  }
  if (!process.env.SESSION_SECRET) {
    console.warn('Aviso de produção: SESSION_SECRET não definido no ambiente; usando segredo local em data/.session-secret.');
  }
  if (process.env.COOKIE_SECURE !== '1') {
    console.warn('Aviso de produção: COOKIE_SECURE não está ativo. Defina COOKIE_SECURE=1 atrás de HTTPS.');
  }
}
if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) {
  console.warn('Nenhum usuário cadastrado. Crie o primeiro administrador com:  npm run create-admin');
}

const app = createApp(db);
const server = app.listen(PORT, HOST, () => {
  console.log(`OKEAN Suprimentos rodando em http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (process.env.DEMO_MODE === '1') console.log('Modo demonstração ativo: dados fictícios.');
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (app.locals.sessionStore) app.locals.sessionStore.close();
  const forceTimer = setTimeout(() => {
    try { if (db.open) db.close(); } catch { /* ignora */ }
    process.exit(0);
  }, 5000);
  forceTimer.unref();
  server.close(() => {
    try { if (db.open) db.close(); } catch { /* ignora */ }
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
