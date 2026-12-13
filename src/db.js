'use strict';
/**
 * Conexão e esquema do banco SQLite.
 * O arquivo do banco fica em ./data/okean.db (ou no caminho de DB_PATH).
 * Para testes, use DB_PATH=':memory:'.
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('solicitante','almoxarife','comprador','admin')),
  department TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS units (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  allows_fraction INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  contact TEXT,
  email TEXT,
  phone TEXT,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS cost_centers (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  description TEXT,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  unit_id INTEGER NOT NULL REFERENCES units(id),
  location TEXT,
  supplier_id INTEGER REFERENCES suppliers(id),
  cost_cents INTEGER CHECK (cost_cents IS NULL OR cost_cents >= 0),
  quantity REAL NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  min_stock REAL NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  reorder_qty REAL CHECK (reorder_qty IS NULL OR reorder_qty > 0),
  lead_time_days INTEGER CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE,
  requester_id INTEGER NOT NULL REFERENCES users(id),
  cost_center_id INTEGER REFERENCES cost_centers(id),
  project TEXT,
  justification TEXT,
  status TEXT NOT NULL DEFAULT 'rascunho' CHECK (status IN
    ('rascunho','enviado','em_analise','aceito','atendido','parcial','recusado','cancelado')),
  needs_clarification INTEGER NOT NULL DEFAULT 0,
  reviewer_id INTEGER REFERENCES users(id),
  reviewer_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS request_items (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty_requested REAL NOT NULL CHECK (qty_requested > 0),
  qty_approved REAL CHECK (qty_approved IS NULL OR qty_approved >= 0),
  UNIQUE (request_id, product_id)
);

CREATE TABLE IF NOT EXISTS request_status_history (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS request_messages (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'mensagem' CHECK (kind IN ('mensagem','esclarecimento','resposta')),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY,
  reference TEXT NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id),
  supplier_id INTEGER REFERENCES suppliers(id),
  alert_id INTEGER REFERENCES replenishment_alerts(id),
  qty_ordered REAL NOT NULL CHECK (qty_ordered > 0),
  qty_received REAL NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  unit_cost_cents INTEGER CHECK (unit_cost_cents IS NULL OR unit_cost_cents >= 0),
  expected_date TEXT,
  status TEXT NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','parcial','recebido','cancelado')),
  notes TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  type TEXT NOT NULL CHECK (type IN ('entrada','saida','ajuste','transferencia','estorno')),
  quantity REAL NOT NULL,              -- variação no saldo (positiva ou negativa)
  balance_after REAL NOT NULL,
  reason TEXT,
  user_id INTEGER REFERENCES users(id),
  request_id INTEGER REFERENCES requests(id),
  purchase_order_id INTEGER REFERENCES purchase_orders(id),
  supplier_id INTEGER REFERENCES suppliers(id),
  document_ref TEXT,
  from_location TEXT,
  to_location TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_mov_product ON stock_movements(product_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mov_request ON stock_movements(request_id);

CREATE TABLE IF NOT EXISTS replenishment_alerts (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  status TEXT NOT NULL DEFAULT 'aberto' CHECK (status IN
    ('aberto','em_cotacao','pedido_realizado','recebido','encerrado')),
  balance_at_creation REAL NOT NULL,
  min_stock REAL NOT NULL,
  suggested_qty REAL NOT NULL,
  supplier_id INTEGER REFERENCES suppliers(id),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at TEXT
);
-- Impede alertas duplicados: no máximo um alerta "aberto" por produto.
CREATE UNIQUE INDEX IF NOT EXISTS uq_alert_open ON replenishment_alerts(product_id)
  WHERE status IN ('aberto','em_cotacao','pedido_realizado');

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  email_status TEXT NOT NULL DEFAULT 'nao_configurado',
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  details TEXT,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);

CREATE TABLE IF NOT EXISTS user_favorites (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_user_favorites_user ON user_favorites(user_id, created_at DESC);

-- Embarcações (cascos) que recebem materiais; base do relatório mensal por embarcação.
CREATE TABLE IF NOT EXISTS vessels (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
`;

/** Migrações para bancos criados antes de uma mudança de esquema. */
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(requests)').all().map((c) => c.name);
  if (!cols.includes('vessel_id')) {
    db.exec('ALTER TABLE requests ADD COLUMN vessel_id INTEGER REFERENCES vessels(id)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_requests_vessel ON requests(vessel_id)');
}

const DEFAULT_SETTINGS = {
  org_name: 'OKEAN Yachts',
  app_name: 'OKEAN Suprimentos',
  reorder_factor: '2',          // quantidade sugerida = estoque mínimo × fator − saldo
  email_notifications: '0',     // só tem efeito se SMTP estiver configurado
};

function open(dbPath) {
  const file = dbPath || process.env.DB_PATH || path.join(__dirname, '..', 'data', 'okean.db');
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new Database(file);
  if (file !== ':memory:') {
    try { fs.chmodSync(file, 0o600); } catch { /* plataformas sem chmod POSIX */ }
  }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  migrate(db);
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  return db;
}

module.exports = { open };
