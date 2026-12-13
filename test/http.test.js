'use strict';
/** Testes ponta a ponta pela interface HTTP: login, perfis, CSRF, lojinha → aceite → estoque. */
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/app');
const { setup, PASSWORD, tmpDataDir } = require('./helpers');

async function login(app, email) {
  const agent = request.agent(app);
  const page = await agent.get('/entrar');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/entrar').type('form').send({ _csrf: csrf, email, password: PASSWORD });
  assert.equal(res.status, 302, `login de ${email}`);
  const home = await agent.get('/');
  agent.csrf = home.text.match(/name="_csrf" value="([^"]+)"/)[1];
  return agent;
}

function build() {
  const ctx = setup();
  ctx.app = createApp(ctx.db, { dataDir: tmpDataDir() });
  return ctx;
}

test('páginas exigem login', async () => {
  const { app } = build();
  const r = await request(app).get('/estoque');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, '/entrar');
});

test('senha errada é recusada e senhas não ficam em texto puro', async () => {
  const { app, db } = build();
  const agent = request.agent(app);
  const page = await agent.get('/entrar');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await agent.post('/entrar').type('form').send({ _csrf: csrf, email: 'admin@teste.local', password: 'errada' });
  assert.equal(r.status, 401);
  const hashes = db.prepare('SELECT password_hash FROM users').all();
  assert.ok(hashes.every((h) => h.password_hash.startsWith('$2') && !h.password_hash.includes(PASSWORD)));
});

test('POST sem token CSRF é bloqueado', async () => {
  const { app, product } = build();
  const p = product('A', 5);
  const agent = await login(app, 'solicitante@teste.local');
  const r = await agent.post('/lojinha/carrinho/adicionar').type('form').send({ product_id: p, qty: 1 });
  assert.equal(r.status, 403);
});

test('cada perfil vê apenas as funções autorizadas', async () => {
  const { app } = build();
  const matrix = {
    'solicitante@teste.local': { '/': 200, '/lojinha': 200, '/solicitacoes': 200, '/estoque': 403, '/compras/alertas': 403, '/relatorios': 403, '/admin': 403, '/estoque/novo': 403 },
    'almoxarife@teste.local': { '/estoque': 200, '/estoque/novo': 200, '/compras/alertas': 200, '/compras/pedidos/novo': 403, '/relatorios': 200, '/admin': 403 },
    'comprador@teste.local': { '/estoque': 200, '/estoque/novo': 403, '/compras/alertas': 200, '/compras/pedidos/novo': 200, '/relatorios': 200, '/admin': 403 },
    'admin@teste.local': { '/estoque/novo': 200, '/compras/pedidos/novo': 200, '/admin': 200, '/admin/usuarios': 200, '/admin/auditoria': 200 },
  };
  for (const [email, pages] of Object.entries(matrix)) {
    const agent = await login(app, email);
    for (const [path, status] of Object.entries(pages)) {
      const r = await agent.get(path);
      assert.equal(r.status, status, `${email} ${path}`);
    }
  }
  // o menu do solicitante não mostra itens de gestão
  const sol = await login(app, 'solicitante@teste.local');
  const home = await sol.get('/');
  assert.ok(!home.text.includes('href="/estoque"'));
  assert.ok(!home.text.includes('href="/admin"'));
  // solicitante não vê custos na lojinha
  const shop = await sol.get('/lojinha');
  assert.ok(!/R\$/.test(shop.text));
});

test('fluxo completo pela interface: lojinha → envio → notificação → aceite → baixa', async () => {
  const { app, db, product, qty, U } = build();
  const p = product('PARAF-M6', 30, 5);
  const sol = await login(app, 'solicitante@teste.local');

  // 1. localizar o item
  const search = await sol.get('/lojinha?q=PARAF');
  assert.match(search.text, /Produto PARAF-M6/);
  // 2. adicionar e enviar
  await sol.post('/lojinha/carrinho/adicionar').type('form').send({ _csrf: sol.csrf, product_id: p, qty: '4' }).expect(302);
  const cart = await sol.get('/lojinha/carrinho');
  assert.match(cart.text, /Produto PARAF-M6/);
  const sent = await sol.post('/lojinha/carrinho/enviar').type('form')
    .send({ _csrf: sol.csrf, intent: 'enviar', cost_center_id: '1', project: 'Casco 14', [`qty[p${p}]`]: '4' });
  assert.equal(sent.status, 302);
  const reqId = Number(sent.headers.location.split('/').pop());
  assert.equal(db.prepare('SELECT status FROM requests WHERE id=?').get(reqId).status, 'enviado');

  // 3. almoxarife recebe a notificação
  const alm = await login(app, 'almoxarife@teste.local');
  const notifs = await alm.get('/notificacoes');
  assert.match(notifs.text, /Nova solicitação SOL-/);
  // outro solicitante não acessa o pedido
  const outro = await login(app, 'outro@teste.local');
  assert.equal((await outro.get(`/solicitacoes/${reqId}`)).status, 404);

  // 4. aceite com baixa automática
  const acc = await alm.post(`/solicitacoes/${reqId}/aceitar`).type('form').send({ _csrf: alm.csrf, mode: 'total', notes: 'Balcão 2' });
  assert.equal(acc.status, 302);
  assert.equal(qty(p), 26);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE request_id=? AND type='saida' AND user_id=?").get(reqId, U.almoxarife.id).c, 1);
  const view = await sol.get(`/solicitacoes/${reqId}`);
  assert.match(view.text, /Aceito para atendimento/);
  assert.match(view.text, /Balcão 2/);
});

test('aceite sem saldo mostra mensagem clara e não altera o estoque', async () => {
  const { app, product, qty, request, U } = build();
  const p = product('ESCASSO', 2);
  const id = request(U.solicitante, [[p, 5]]);
  const alm = await login(app, 'almoxarife@teste.local');
  const r = await alm.post(`/solicitacoes/${id}/aceitar`).set('Referer', `http://x/solicitacoes/${id}`).type('form').send({ _csrf: alm.csrf, mode: 'total' });
  assert.equal(r.status, 302);
  const page = await alm.get(`/solicitacoes/${id}`);
  assert.match(page.text, /Saldo insuficiente/);
  assert.match(page.text, /disponível 2/);
  assert.equal(qty(p), 2);
});

test('comprador registra pedido de compra e recebimento pela interface', async () => {
  const { app, db, product, qty, request, svc, U } = build();
  const p = product('REP', 6, 5);
  svc.requests.acceptRequest(U.almoxarife, request(U.solicitante, [[p, 1]]));
  const alert = db.prepare('SELECT id FROM replenishment_alerts WHERE product_id=?').get(p);
  const comp = await login(app, 'comprador@teste.local');
  assert.match((await comp.get('/compras/alertas')).text, /Produto REP/);
  const po = await comp.post('/compras/pedidos').type('form').send({ _csrf: comp.csrf, alert_id: alert.id, reference: 'PC-77', qty_ordered: '10' });
  assert.equal(po.status, 302);
  const poId = Number(po.headers.location.split('/').pop());
  const rec = await comp.post(`/compras/pedidos/${poId}/receber`).type('form').send({ _csrf: comp.csrf, quantity: '10', document_ref: 'NF 9' });
  assert.equal(rec.status, 302);
  assert.equal(qty(p), 15);
  assert.equal(db.prepare('SELECT status FROM replenishment_alerts WHERE id=?').get(alert.id).status, 'recebido');
});

test('exportação de relatórios em CSV e Excel', async () => {
  const { app, product } = build();
  product('EXP-1', 3);
  const adm = await login(app, 'admin@teste.local');
  const csv = await adm.get('/relatorios/exportar?tipo=estoque&formato=csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.text, /SKU;Produto;Categoria/);
  assert.match(csv.text, /EXP-1/);
  const xlsx = await adm.get('/relatorios/exportar?tipo=movimentacoes&formato=xlsx').buffer(true).parse((res, cb) => {
    const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.body.slice(0, 2).toString(), 'PK', 'arquivo .xlsx (zip) válido');
});

test('carrinho e aceite parcial pela interface preservam o item certo de cada quantidade', async () => {
  const { app, db, product, qty } = build();
  const a = product('ITEM-A', 10);
  const b = product('ITEM-B', 3);
  const sol = await login(app, 'solicitante@teste.local');
  for (const p of [a, b]) await sol.post('/lojinha/carrinho/adicionar').type('form').send({ _csrf: sol.csrf, product_id: p, qty: '1' });
  // altera quantidades no carrinho (B=6, acima do saldo) e envia
  const sent = await sol.post('/lojinha/carrinho/enviar').type('form')
    .send({ _csrf: sol.csrf, intent: 'enviar', cost_center_id: '1', [`qty[p${a}]`]: '2', [`qty[p${b}]`]: '6' });
  const reqId = Number(sent.headers.location.split('/').pop());
  const items = db.prepare('SELECT id, product_id, qty_requested FROM request_items WHERE request_id=?').all(reqId);
  assert.equal(items.find((i) => i.product_id === a).qty_requested, 2);
  assert.equal(items.find((i) => i.product_id === b).qty_requested, 6);
  const alm = await login(app, 'almoxarife@teste.local');
  const itB = items.find((i) => i.product_id === b).id;
  const itA = items.find((i) => i.product_id === a).id;
  const r = await alm.post(`/solicitacoes/${reqId}/aceitar`).type('form')
    .send({ _csrf: alm.csrf, mode: 'parcial', [`approved[i${itA}]`]: '2', [`approved[i${itB}]`]: '3' });
  assert.equal(r.status, 302);
  assert.equal(db.prepare('SELECT status FROM requests WHERE id=?').get(reqId).status, 'parcial');
  assert.equal(qty(a), 8);
  assert.equal(qty(b), 0);
});
