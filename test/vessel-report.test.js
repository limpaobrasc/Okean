'use strict';
/** Relatório mensal de materiais recebidos por embarcação. */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { clock } = require('../src/util');
const { setup, PASSWORD, tmpDataDir } = require('./helpers');

function withVessels(ctx) {
  const v1 = ctx.db.prepare("INSERT INTO vessels(code,name) VALUES ('C14','OKEAN 57 — Casco 14')").run().lastInsertRowid;
  const v2 = ctx.db.prepare("INSERT INTO vessels(code,name) VALUES ('C31','OKEAN 52 — Casco 31')").run().lastInsertRowid;
  const req = (vessel, items) => ctx.svc.requests.createRequest(ctx.U.solicitante,
    { cost_center_id: ctx.ids.cc, vessel_id: vessel, items: items.map(([product_id, qty]) => ({ product_id, qty })) }, { submit: true });
  return { v1, v2, req };
}

/** Executa fn com o relógio do sistema fixado na data dada. */
function at(iso, fn) {
  const orig = clock.now;
  clock.now = () => new Date(iso);
  try { return fn(); } finally { clock.now = orig; }
}

test('conta produtos e quantidades entregues por embarcação no mês', () => {
  const ctx = setup();
  const { v1, v2, req } = withVessels(ctx);
  const a = ctx.product('PARAF', 100);
  const b = ctx.product('CABO', 500, 0, ctx.ids.m);
  at('2026-11-10T15:00:00Z', () => {
    ctx.svc.requests.acceptRequest(ctx.U.almoxarife, req(v1, [[a, 10], [b, 25.5]]));
    ctx.svc.requests.acceptRequest(ctx.U.almoxarife, req(v1, [[a, 5]]));
    ctx.svc.requests.acceptRequest(ctx.U.almoxarife, req(v2, [[b, 40]]));
    req(v2, [[a, 99]]); // enviado e não aceito: não entra
  });
  const rep = ctx.svc.vesselReport.monthly('2026-11', { vesselId: v1 });
  const s1 = rep.summary.find((s) => s.vessel_id === v1);
  assert.equal(s1.products, 2);
  assert.equal(s1.requests, 2);
  assert.deepEqual(s1.units, [['M', 25.5], ['UN', 15]]);
  assert.equal(s1.value_cents, 1000 * 15 + 1000 * 25.5);
  const s2 = rep.summary.find((s) => s.vessel_id === v2);
  assert.equal(s2.products, 1);
  assert.deepEqual(s2.units, [['M', 40]]);
  assert.equal(rep.totals.vessels, 2);
  assert.equal(rep.totals.products, 2);
  assert.equal(rep.totals.requests, 3);
  const paraf = rep.detail.items.find((it) => it.product_id === a);
  assert.equal(paraf.qty, 15);
  assert.equal(paraf.requests, 2);
});

test('estornos descontam e o mês é respeitado (fuso de São Paulo)', () => {
  const ctx = setup();
  const { v1, req } = withVessels(ctx);
  const a = ctx.product('PARAF', 100);
  // 30/11 às 23h em São Paulo = 01/12 02h UTC: pertence a novembro
  const id1 = at('2026-12-01T02:00:00Z', () => { const id = req(v1, [[a, 8]]); ctx.svc.requests.acceptRequest(ctx.U.almoxarife, id); return id; });
  // aceito e cancelado no mesmo mês: líquido zero
  at('2026-11-15T12:00:00Z', () => {
    const id = req(v1, [[a, 6]]);
    ctx.svc.requests.acceptRequest(ctx.U.almoxarife, id);
    ctx.svc.requests.cancelRequest(ctx.U.almoxarife, id, 'Serviço adiado');
  });
  // alteração em dezembro de um pedido entregue em novembro: devolução líquida em dezembro
  at('2026-12-05T12:00:00Z', () => {
    const itemId = ctx.svc.requests.getRequest(ctx.U.almoxarife, id1).items[0].id;
    ctx.svc.requests.changeApproved(ctx.U.almoxarife, id1, { quantities: { [itemId]: 5 }, reason: 'Devolveu 3 unidades' });
  });
  const nov = ctx.svc.vesselReport.monthly('2026-11', { vesselId: v1 });
  assert.equal(nov.detail.items.length, 1);
  assert.equal(nov.detail.items[0].qty, 8);
  assert.equal(nov.summary[0].requests, 1, 'o pedido cancelado não conta');
  const dez = ctx.svc.vesselReport.monthly('2026-12', { vesselId: v1 });
  assert.equal(dez.detail.items[0].qty, -3, 'devolução aparece como negativa no mês em que ocorreu');
  assert.equal(dez.summary[0].requests, 0);
});

test('pedidos sem embarcação aparecem separados; embarcação inativa é recusada', () => {
  const ctx = setup();
  const { v1 } = withVessels(ctx);
  const a = ctx.product('PARAF', 50);
  at('2026-11-10T15:00:00Z', () => {
    ctx.svc.requests.acceptRequest(ctx.U.almoxarife, ctx.request(ctx.U.solicitante, [[a, 4]]));
  });
  const rep = ctx.svc.vesselReport.monthly('2026-11', { vesselId: 0 });
  assert.equal(rep.summary.length, 1);
  assert.equal(rep.summary[0].vessel_id, null);
  assert.equal(rep.detail.items[0].qty, 4);
  ctx.db.prepare('UPDATE vessels SET active=0 WHERE id=?').run(v1);
  assert.throws(() => ctx.svc.requests.createRequest(ctx.U.solicitante, { vessel_id: v1, items: [{ product_id: a, qty: 1 }] }), /Embarcação inválida/);
  assert.throws(() => ctx.svc.vesselReport.monthly('2026-13'), /Mês inválido/);
});

async function login(app, email) {
  const agent = request.agent(app);
  const page = await agent.get('/entrar');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/entrar').type('form').send({ _csrf: csrf, email, password: PASSWORD });
  assert.equal(res.status, 302);
  const home = await agent.get('/');
  agent.csrf = home.text.match(/name="_csrf" value="([^"]+)"/)[1];
  return agent;
}

test('tela, permissões, exportação e pedido pela lojinha com embarcação', async () => {
  const ctx = setup();
  const { v1 } = withVessels(ctx);
  const app = createApp(ctx.db, { dataDir: tmpDataDir() });
  const a = ctx.product('PARAF-M6', 30);
  const mes = ctx.svc.vesselReport.currentMonth();

  // solicitante escolhe a embarcação no carrinho
  const sol = await login(app, 'solicitante@teste.local');
  const cart = await sol.post('/lojinha/carrinho/adicionar').type('form').send({ _csrf: sol.csrf, product_id: a, qty: '3' });
  assert.equal(cart.status, 302);
  assert.match((await sol.get('/lojinha/carrinho')).text, /OKEAN 57 — Casco 14/);
  const sent = await sol.post('/lojinha/carrinho/enviar').type('form').send({ _csrf: sol.csrf, intent: 'enviar', vessel_id: String(v1) });
  assert.equal(sent.status, 302);
  const reqId = Number(sent.headers.location.split('/').pop());
  assert.equal(ctx.db.prepare('SELECT vessel_id FROM requests WHERE id=?').get(reqId).vessel_id, v1);
  assert.equal((await sol.get('/relatorios/embarcacoes')).status, 403, 'solicitante não vê relatórios');

  const alm = await login(app, 'almoxarife@teste.local');
  await alm.post(`/solicitacoes/${reqId}/aceitar`).type('form').send({ _csrf: alm.csrf, mode: 'total' });
  const page = await alm.get(`/relatorios/embarcacoes?mes=${mes}&embarcacao=${v1}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /C14 — OKEAN 57 — Casco 14/);
  assert.match(page.text, /Produto PARAF-M6/);
  assert.match(page.text, /3 UN/);

  const csv = await alm.get(`/relatorios/embarcacoes/exportar?mes=${mes}&formato=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Embarcação;SKU;Produto/);
  assert.match(csv.text, /C14 — OKEAN 57 — Casco 14;PARAF-M6/);
  const xlsx = await alm.get(`/relatorios/embarcacoes/exportar?mes=${mes}&formato=xlsx`).buffer(true).parse((res, cb) => {
    const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.body.slice(0, 2).toString(), 'PK');

  // administrador cadastra nova embarcação
  const adm = await login(app, 'admin@teste.local');
  const created = await adm.post('/admin/cadastros/embarcacoes').type('form').send({ _csrf: adm.csrf, code: 'C40', name: 'OKEAN 80 — Casco 40' });
  assert.equal(created.status, 302);
  assert.ok(ctx.db.prepare("SELECT 1 FROM vessels WHERE code='C40'").get());
  assert.match((await adm.get('/admin/cadastros/embarcacoes')).text, /OKEAN 80 — Casco 40/);
});
