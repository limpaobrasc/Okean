'use strict';
/**
 * Backup online seguro do banco SQLite (compatível com modo WAL).
 * Uso:
 *   npm run backup
 *   BACKUP_PATH=/caminho/backup.db npm run backup
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

(async () => {
  const src = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'okean.db');
  if (!fs.existsSync(src)) {
    console.error(`Banco de origem não encontrado em: ${src}`);
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const cliDest = process.argv.slice(2).find((a) => !a.startsWith('--'));
  const backupDir = process.env.BACKUP_DIR || path.join(path.dirname(src), 'backups');
  const dest = cliDest || process.env.BACKUP_PATH || path.join(backupDir, `okean-backup-${stamp}.db`);
  if (path.resolve(dest) === path.resolve(src)) {
    console.error('Recusado: o destino do backup não pode ser o próprio arquivo de banco em uso.');
    process.exit(1);
  }
  if (fs.existsSync(dest) && !process.argv.includes('--force')) {
    console.error(`Recusado: o arquivo de destino já existe (${dest}). Use --force ou informe outro BACKUP_PATH.`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });

  const db = new Database(src, { readonly: true, fileMustExist: true });
  try {
    await db.backup(dest);
  } finally {
    db.close();
  }
  try { fs.chmodSync(dest, 0o600); } catch { /* plataformas sem chmod POSIX */ }

  const checkDb = new Database(dest, { readonly: true, fileMustExist: true });
  try {
    const res = checkDb.pragma('integrity_check', { simple: true });
    if (res !== 'ok') {
      console.error(`Falha na verificação de integridade do backup: ${res}`);
      process.exit(1);
    }
  } finally {
    checkDb.close();
  }

  const sizeKb = (fs.statSync(dest).size / 1024).toFixed(1);
  console.log(`Backup íntegro concluído em: ${dest} (${sizeKb} KB)`);
})().catch((err) => {
  console.error('Erro ao realizar backup:', err.message);
  process.exit(1);
});
