'use strict';
/**
 * Cria um usuário administrador real (para produção).
 * Uso interativo:   npm run create-admin
 * Não interativo:   ADMIN_NAME="..." ADMIN_EMAIL="..." ADMIN_PASSWORD="..." npm run create-admin
 */
const readline = require('readline');
const { open } = require('../src/db');
const { createServices } = require('../src/services');

function ask(rl, q, { silent = false } = {}) {
  return new Promise((resolve) => {
    if (!silent) return rl.question(q, (a) => resolve(a.trim()));
    const out = rl.output;
    out.write(q);
    rl._writeToOutput = () => {};
    rl.question('', (a) => { rl._writeToOutput = (s) => out.write(s); out.write('\n'); resolve(a); });
  });
}

(async () => {
  const db = open();
  const svc = createServices(db);
  let { ADMIN_NAME: name, ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
  if (!name || !email || !password) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    name = name || await ask(rl, 'Nome completo: ');
    email = email || await ask(rl, 'E-mail: ');
    password = password || await ask(rl, 'Senha (mín. 10 caracteres, letras e números): ', { silent: true });
    rl.close();
  }
  try {
    const id = svc.users.createUser(null, { name, email, password, role: 'admin', department: 'Administração' });
    console.log(`Administrador criado (id ${id}). Acesse /entrar com ${email}.`);
  } catch (e) {
    console.error('Não foi possível criar:', e.message, e.details ? JSON.stringify(e.details) : '');
    process.exitCode = 1;
  }
  db.close();
})();
