'use strict';
/** Testes de regra de negócio: solicitação, aceite, baixa, cancelamento, reposição e compras. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');

const notifCount = (db, userId, type) => db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND type=?').get(userId, type).c;
const movements = (db, requestId) => db.prepare('SELECT type, quantity FROM stock_movements WHERE request_id=? ORDER BY id').all(requestId);

test('solicitação enviada notifica o almoxarife; aceite baixa o estoque e registra a movimentação', () => {
  const { db, svc, U, product, qty, request } = setup();
  const p = product('PAR-1', 50, 5);
  const id = request(U.solicitante, [[p, 12]]);
  const r = svc.requests.getRequest(U.solicitante, id);
  assert.equal(r.status, 'enviado');
  assert.equal(notifCount(db, U.almoxarife.id, 'solicitacao_nova'), 1, 'almoxarife deve ser notificado');
  assert.equal(notifCount(db, U.comprador.id, 'solicitacao_nova'), 0, 'comprador não recebe aviso de pedido');

  svc.requests.acceptRequest(U.almoxarife, id, { notes: 'Separado' });
  assert.equal(qty(p), 38);
  const after = svc.requests.getRequest(U.almoxarife, id);
  assert.equal(after.status, 'aceito');
  assert.equal(after.items[0].qty_approved, 12);
  const mov = db.prepare('SELECT * FROM stock_movements WHERE request_id=?').all(id);
  assert.equal(mov.length, 1);
  assert.equal(mov[0].type, 'saida');
  assert.equal(mov[0].quantity, -12);
  assert.equal(mov[0].balance_after, 38);
  assert.equal(mov[0].user_id, U.almoxarife.id);
  assert.equal(notifCount(db, U.solicitante.id, 'solicitacao_aceita'), 1, 'solicitante deve ser notificado');
  assert.deepEqual(after.history.map((h) => h.to_status), ['rascunho', 'enviado', 'aceito']);
  assert.ok(after.history.every((h) => h.created_at), 'cada mudança de status tem data/hora');

  svc.requests.markDelivered(U.almoxarife, id, 'Retirado');
  assert.equal(svc.requests.getRequest(U.solicitante, id).status, 'atendido');
  assert.equal(qty(p), 38, 'retirada não baixa de novo');
});

test('impede saída maior que o saldo e não altera nada (atomicidade)', () => {
  const { db, svc, U, product, qty, request } = setup();
  const a = product('A', 10);
  const b = product('B', 3);
  const id = request(U.solicitante, [[a, 5], [b, 4]]);
  assert.throws(() => svc.requests.acceptRequest(U.almoxarife, id), (e) => e.status === 409 && /Saldo insuficiente/.test(e.message) && /B/.test(e.message));
  assert.equal(qty(a), 10, 'item com saldo não pode ser baixado se outro falhou');
  assert.equal(qty(b), 3);
  assert.equal(movements(db, id).length, 0);
  assert.equal(svc.requests.getRequest(U.almoxarife, id).status, 'enviado');
  // saída manual também é bloqueada
  assert.throws(() => svc.stock.manualMovement(U.almoxarife, b, { kind: 'saida', quantity: '4', reason: 'Teste' }), /Saldo insuficiente/);
  // e o banco recusa saldo negativo mesmo por SQL direto
  assert.throws(() => db.prepare('UPDATE products SET quantity=-1 WHERE id=?').run(b), /CHECK/);
});

test('aceite parcial baixa só o aprovado e marca como parcialmente atendido', () => {
  const { db, svc, U, product, qty, request } = setup();
  const a = product('A', 10);
  const b = product('B', 2);
  const id = request(U.solicitante, [[a, 4], [b, 5]]);
  const items = svc.requests.getRequest(U.almoxarife, id).items;
  const q = Object.fromEntries(items.map((it) => [it.id, it.product_id === b ? 2 : 4]));
  svc.requests.acceptRequest(U.almoxarife, id, { quantities: q, notes: 'Faltou B' });
  assert.equal(svc.requests.getRequest(U.solicitante, id).status, 'parcial');
  assert.equal(qty(a), 6);
  assert.equal(qty(b), 0);
  assert.equal(notifCount(db, U.solicitante.id, 'solicitacao_parcial'), 1);
  // não pode aprovar mais que o solicitado
  const id2 = request(U.solicitante, [[a, 1]]);
  const it2 = svc.requests.getRequest(U.almoxarife, id2).items[0];
  assert.throws(() => svc.requests.acceptRequest(U.almoxarife, id2, { quantities: { [it2.id]: 2 } }), /não pode exceder/);
});

test('cancelar pedido aceito estorna exatamente o baixado, sem duplicar', () => {
  const { db, svc, U, product, qty, request } = setup();
  const a = product('A', 20);
  const id = request(U.solicitante, [[a, 8]]);
  svc.requests.acceptRequest(U.almoxarife, id);
  assert.equal(qty(a), 12);
  // solicitante não pode cancelar depois do aceite
  assert.throws(() => svc.requests.cancelRequest(U.solicitante, id, 'Não preciso mais'), (e) => e.status === 403);
  assert.throws(() => svc.requests.cancelRequest(U.almoxarife, id, ''), /motivo/);
  svc.requests.cancelRequest(U.almoxarife, id, 'Serviço adiado');
  assert.equal(qty(a), 20);
  assert.deepEqual(movements(db, id), [{ type: 'saida', quantity: -8 }, { type: 'estorno', quantity: 8 }]);
  // segunda tentativa é recusada e não gera movimento
  assert.throws(() => svc.requests.cancelRequest(U.almoxarife, id, 'De novo'), /status/);
  assert.equal(movements(db, id).length, 2);
  assert.equal(qty(a), 20);
  assert.equal(notifCount(db, U.solicitante.id, 'solicitacao_cancelada'), 1);
});

test('alterar pedido aceito ajusta apenas a diferença', () => {
  const { db, svc, U, product, qty, request } = setup();
  const a = product('A', 20);
  const id = request(U.solicitante, [[a, 10]]);
  svc.requests.acceptRequest(U.almoxarife, id);
  const itemId = svc.requests.getRequest(U.almoxarife, id).items[0].id;
  svc.requests.changeApproved(U.almoxarife, id, { quantities: { [itemId]: 6 }, reason: 'Solicitante devolveu 4' });
  assert.equal(qty(a), 14);
  assert.equal(svc.requests.getRequest(U.almoxarife, id).status, 'parcial');
  svc.requests.changeApproved(U.almoxarife, id, { quantities: { [itemId]: 10 }, reason: 'Precisou de tudo' });
  assert.equal(qty(a), 10);
  // repetir a mesma alteração não gera movimento novo
  const before = movements(db, id).length;
  svc.requests.changeApproved(U.almoxarife, id, { quantities: { [itemId]: 10 }, reason: 'Sem mudança real' });
  assert.equal(movements(db, id).length, before);
  const net = movements(db, id).reduce((s, m) => s + m.quantity, 0);
  assert.equal(net, -10);
});

test('recusa e pedido de esclarecimento notificam o solicitante', () => {
  const { db, svc, U, product, request } = setup();
  const a = product('A', 5);
  const id = request(U.solicitante, [[a, 1]]);
  svc.requests.requestClarification(U.almoxarife, id, 'Para qual casco?');
  let r = svc.requests.getRequest(U.solicitante, id);
  assert.equal(r.status, 'em_analise');
  assert.equal(r.needs_clarification, 1);
  assert.equal(notifCount(db, U.solicitante.id, 'solicitacao_esclarecimento'), 1);
  svc.requests.replyClarification(U.solicitante, id, 'Casco 14');
  r = svc.requests.getRequest(U.solicitante, id);
  assert.equal(r.needs_clarification, 0);
  assert.equal(r.messages.length, 2);
  assert.throws(() => svc.requests.refuseRequest(U.almoxarife, id, ''), /motivo/);
  svc.requests.refuseRequest(U.almoxarife, id, 'Sem OS');
  assert.equal(svc.requests.getRequest(U.solicitante, id).status, 'recusado');
  assert.equal(notifCount(db, U.solicitante.id, 'solicitacao_recusada'), 1);
});

test('solicitante só vê os próprios pedidos; comprador não aceita pedidos', () => {
  const { svc, U, product, request } = setup();
  const a = product('A', 5);
  const id = request(U.solicitante, [[a, 1]]);
  assert.throws(() => svc.requests.getRequest(U.outro, id), (e) => e.status === 404);
  assert.throws(() => svc.requests.getRequest(U.comprador, id), (e) => e.status === 404);
  assert.throws(() => svc.requests.acceptRequest(U.comprador, id), (e) => e.status === 403);
  assert.throws(() => svc.requests.acceptRequest(U.solicitante, id), (e) => e.status === 403);
});

test('alerta de reposição: criado ao atingir o mínimo, sem duplicar enquanto aberto', () => {
  const { db, svc, U, product, request } = setup();
  const a = product('A', 12, 5);
  const alerts = () => db.prepare('SELECT * FROM replenishment_alerts WHERE product_id=?').all(a);
  const accept = (n) => svc.requests.acceptRequest(U.almoxarife, request(U.solicitante, [[a, n]]));
  accept(6); // 6 > 5
  assert.equal(alerts().length, 0);
  accept(1); // 5 == mínimo
  assert.equal(alerts().length, 1);
  const al = alerts()[0];
  assert.equal(al.status, 'aberto');
  assert.equal(al.balance_at_creation, 5);
  assert.equal(al.min_stock, 5);
  assert.equal(al.suggested_qty, 5); // 5×2−5 = 5
  assert.ok(al.supplier_id);
  assert.equal(notifCount(db, U.comprador.id, 'reposicao'), 1);
  assert.equal(notifCount(db, U.almoxarife.id, 'reposicao'), 1);
  assert.equal(notifCount(db, U.solicitante.id, 'reposicao'), 0);
  accept(2);
  svc.stock.manualMovement(U.almoxarife, a, { kind: 'ajuste', new_quantity: '1', reason: 'Contagem de inventário' });
  assert.equal(alerts().length, 1, 'não duplica enquanto o alerta está aberto');
  assert.equal(notifCount(db, U.comprador.id, 'reposicao'), 1);
  // o índice único também impede duplicidade no banco
  assert.throws(() => db.prepare("INSERT INTO replenishment_alerts(product_id,status,balance_at_creation,min_stock,suggested_qty) VALUES (?, 'em_cotacao', 1, 5, 5)").run(a), /UNIQUE/);
});

test('comprador acompanha o alerta, registra compra e o recebimento lança a entrada', () => {
  const { db, svc, U, product, qty, request } = setup();
  const a = product('A', 6, 5);
  svc.requests.acceptRequest(U.almoxarife, request(U.solicitante, [[a, 2]]));
  const al = db.prepare('SELECT * FROM replenishment_alerts WHERE product_id=?').get(a);
  const P = svc.purchasing;
  P.setAlertStatus(U.comprador, al.id, 'em_cotacao', 'Cotando');
  assert.throws(() => P.setAlertStatus(U.comprador, al.id, 'recebido'), /Registre o recebimento/);
  const po = P.createPurchaseOrder(U.comprador, { alert_id: al.id, reference: 'PC-001', qty_ordered: '10', expected_date: '2026-12-20' });
  assert.equal(P.getAlert(al.id).status, 'pedido_realizado');
  // recebimento parcial
  P.receivePurchaseOrder(U.almoxarife, po, { quantity: '4', document_ref: 'NF 123' });
  assert.equal(qty(a), 8);
  assert.equal(P.getPurchaseOrder(po).status, 'parcial');
  assert.equal(P.getAlert(al.id).status, 'pedido_realizado');
  assert.throws(() => P.receivePurchaseOrder(U.comprador, po, { quantity: '7' }), /maior que o saldo pendente/);
  P.receivePurchaseOrder(U.comprador, po, { quantity: '6' });
  assert.equal(qty(a), 14);
  assert.equal(P.getPurchaseOrder(po).status, 'recebido');
  assert.equal(P.getAlert(al.id).status, 'recebido');
  const entries = db.prepare("SELECT * FROM stock_movements WHERE purchase_order_id=? AND type='entrada'").all(po);
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.supplier_id && e.created_at && e.document_ref));
  assert.equal(entries[0].document_ref, 'NF 123');
  P.setAlertStatus(U.comprador, al.id, 'encerrado');
  assert.equal(P.getAlert(al.id).status, 'encerrado');
  // com o alerta encerrado, um novo pode ser aberto se o saldo voltar ao mínimo
  svc.requests.acceptRequest(U.almoxarife, request(U.solicitante, [[a, 9]]));
  assert.equal(db.prepare("SELECT COUNT(*) c FROM replenishment_alerts WHERE product_id=? AND status='aberto'").get(a).c, 1);
});

test('concorrência: duas solicitações disputando o mesmo saldo — só uma é atendida', () => {
  const { svc, U, product, qty, request } = setup();
  const a = product('A', 10);
  const r1 = request(U.solicitante, [[a, 7]]);
  const r2 = request(U.outro, [[a, 7]]);
  const results = [r1, r2].map((id) => { try { svc.requests.acceptRequest(U.almoxarife, id); return 'ok'; } catch (e) { return e.status; } });
  assert.deepEqual(results, ['ok', 409]);
  assert.equal(qty(a), 3);
});

test('concorrência entre processos: duas conexões ao mesmo arquivo não deixam saldo negativo', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { open } = require('../src/db');
  const { createServices } = require('../src/services');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'okean-')), 'c.db');
  const db1 = open(file);
  const db2 = open(file);
  const s1 = createServices(db1);
  const s2 = createServices(db2);
  db1.prepare("INSERT INTO categories(name) VALUES ('X')").run();
  db1.prepare("INSERT INTO units(code,name) VALUES ('UN','Unidade')").run();
  const uid = db1.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('A','a@x','x','almoxarife')").run().lastInsertRowid;
  const u = s1.users.getUser(uid);
  const pid = s1.stock.createProduct(u, { sku: 'C1', name: 'C1', category_id: 1, unit_id: 1, initial_qty: '5' });
  // conexão 1 lê o saldo; conexão 2 baixa no meio; a gravação condicional da conexão 1 detecta a mudança
  db1.prepare('BEGIN').run();
  const seen = db1.prepare('SELECT quantity FROM products WHERE id=?').get(pid).quantity;
  db1.prepare('COMMIT').run();
  s2.stock.manualMovement(u, pid, { kind: 'saida', quantity: '4', reason: 'Outra conexão' });
  const upd = db1.prepare('UPDATE products SET quantity=? WHERE id=? AND quantity=?').run(seen - 4, pid, seen);
  assert.equal(upd.changes, 0, 'atualização baseada em saldo antigo é rejeitada');
  assert.throws(() => s1.stock.manualMovement(u, pid, { kind: 'saida', quantity: '4', reason: 'Conexão 1' }), /Saldo insuficiente/);
  assert.equal(db1.prepare('SELECT quantity FROM products WHERE id=?').get(pid).quantity, 1);
  db1.close(); db2.close();
});

test('ajuste manual exige justificativa; unidades inteiras recusam frações; metro aceita', () => {
  const { svc, U, product, qty, ids } = setup();
  const a = product('A', 10);
  assert.throws(() => svc.stock.manualMovement(U.almoxarife, a, { kind: 'ajuste', new_quantity: '8', reason: '' }), /justificativa/);
  svc.stock.manualMovement(U.almoxarife, a, { kind: 'ajuste', new_quantity: '8', reason: 'Inventário mensal' });
  assert.equal(qty(a), 8);
  assert.throws(() => svc.stock.manualMovement(U.almoxarife, a, { kind: 'entrada', quantity: '1,5' }), /inteiro/);
  const cabo = product('CABO', 0, 0, ids.m);
  svc.stock.manualMovement(U.almoxarife, cabo, { kind: 'entrada', quantity: '12,5' });
  assert.equal(qty(cabo), 12.5);
});

test('trilha de auditoria registra ações importantes', () => {
  const { db, svc, U, product, request } = setup();
  const a = product('A', 10);
  const id = request(U.solicitante, [[a, 1]]);
  svc.requests.acceptRequest(U.almoxarife, id);
  const actions = db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((x) => x.action);
  for (const a2 of ['produto.criado', 'solicitacao.criada', 'solicitacao.enviada', 'solicitacao.aceita']) assert.ok(actions.includes(a2), a2);
});
