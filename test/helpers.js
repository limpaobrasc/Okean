'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { open } = require('../src/db');
const { createServices } = require('../src/services');

const PASSWORD = 'SenhaTeste123';

/** Banco em memória com cadastros mínimos, um usuário por perfil e alguns produtos. */
function setup() {
  const db = open(':memory:');
  const svc = createServices(db);
  const cat = db.prepare("INSERT INTO categories(name) VALUES ('Fixadores')").run().lastInsertRowid;
  const un = db.prepare("INSERT INTO units(code,name,allows_fraction) VALUES ('UN','Unidade',0)").run().lastInsertRowid;
  const m = db.prepare("INSERT INTO units(code,name,allows_fraction) VALUES ('M','Metro',1)").run().lastInsertRowid;
  const sup = db.prepare("INSERT INTO suppliers(name) VALUES ('Fornecedor Teste')").run().lastInsertRowid;
  const cc = db.prepare("INSERT INTO cost_centers(code,name) VALUES ('CC-1','Montagem')").run().lastInsertRowid;
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const mk = (name, role) => db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)').run(name, `${role}@teste.local`, hash, role).lastInsertRowid;
  const ids = { solicitante: mk('Sol', 'solicitante'), almoxarife: mk('Almox', 'almoxarife'), comprador: mk('Comp', 'comprador'), admin: mk('Adm', 'admin') };
  ids.outro = db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)').run('Outro', 'outro@teste.local', hash, 'solicitante').lastInsertRowid;
  const U = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, svc.users.getUser(id)]));
  const product = (sku, qty, min = 0, unit = un) => svc.stock.createProduct(U.almoxarife, {
    sku, name: `Produto ${sku}`, category_id: cat, unit_id: unit, supplier_id: sup, initial_qty: String(qty), min_stock: String(min), cost: '10,00',
  });
  const qty = (id) => db.prepare('SELECT quantity FROM products WHERE id=?').get(id).quantity;
  const request = (user, items, opts = { submit: true }) => svc.requests.createRequest(user, { cost_center_id: cc, items: items.map(([product_id, q]) => ({ product_id, qty: q })) }, opts);
  return { db, svc, U, ids: { cat, un, m, sup, cc }, product, qty, request };
}

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'okean-test-'));
}

module.exports = { setup, PASSWORD, tmpDataDir };
