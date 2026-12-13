'use strict';
const { open } = require('./src/db');
const { createApp } = require('./src/app');

if (process.argv.includes('--demo')) process.env.DEMO_MODE = '1';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const db = open();
if (process.env.NODE_ENV === 'production') {
  const demo = db.prepare('SELECT COUNT(*) c FROM users WHERE is_demo=1 AND active=1').get().c;
  if (demo) {
    console.error('Recusado: existem usuários de demonstração ativos e NODE_ENV=production. Desative-os em Administração > Usuários ou use um banco novo.');
    process.exit(1);
  }
  if (process.env.DEMO_MODE === '1') {
    console.error('Recusado: DEMO_MODE=1 não pode ser usado com NODE_ENV=production.');
    process.exit(1);
  }
}
if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) {
  console.warn('Nenhum usuário cadastrado. Crie o primeiro administrador com:  npm run create-admin');
}

const app = createApp(db);
app.listen(PORT, HOST, () => {
  console.log(`OKEAN Suprimentos rodando em http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (process.env.DEMO_MODE === '1') console.log('Modo demonstração ativo: dados fictícios.');
});

const shutdown = () => { db.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
