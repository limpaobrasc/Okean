'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const request = require('supertest');
const { setup, PASSWORD, tmpDataDir } = require('./helpers');
const { createApp } = require('../src/app');

function makeApp(db) {
  const dataDir = tmpDataDir();
  const app = createApp(db, { dataDir });
  const close = () => {
    app.locals.sessionStore.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { app, close };
}

async function loginToApp(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const loginPage = await agent.get('/entrar?destino=app');
  const csrf = loginPage.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/entrar').type('form').send({
    _csrf: csrf, email, password, destino: 'app',
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/app');
  const shell = await agent.get('/app');
  assert.equal(shell.status, 200);
  agent.csrf = shell.text.match(/data-csrf="([^"]+)"/)[1];
  return agent;
}

test('PWA público (/manifest.webmanifest, /app-sw.js, /app/offline) responde sem criar sessões anônimas', async () => {
  const { db } = setup();
  const { app, close } = makeApp(db);
  try {
    const before = db.prepare('SELECT COUNT(*) c FROM sessions').get().c;

    const mf = await request(app).get('/manifest.webmanifest');
    assert.equal(mf.status, 200);
    assert.match(mf.headers['content-type'], /manifest\+json/);
    assert.equal(mf.body.start_url, '/app');
    assert.ok(Array.isArray(mf.body.icons) && mf.body.icons.length >= 2);

    const sw = await request(app).get('/app-sw.js');
    assert.equal(sw.status, 200);
    assert.equal(sw.headers['service-worker-allowed'], '/app');

    const off = await request(app).get('/app/offline');
    assert.equal(off.status, 200);
    assert.match(off.text, /Sem conexão/);

    const after = db.prepare('SELECT COUNT(*) c FROM sessions').get().c;
    assert.equal(after, before);
  } finally {
    close();
  }
});

test('App do Solicitante exige autenticação, valida CSRF em JSON e nunca expõe custos (cost_cents / R$)', async () => {
  const { db, product } = setup();
  product('INOX-A4', 25, 5); // criado com custo R$ 10,00
  const { app, close } = makeApp(db);
  try {
    const unauthHtml = await request(app).get('/app');
    assert.equal(unauthHtml.status, 302);
    assert.equal(unauthHtml.headers.location, '/entrar');

    const unauthApi = await request(app).get('/app/api/estado');
    assert.equal(unauthApi.status, 401);
    assert.equal(unauthApi.body.ok, false);

    const sol = await loginToApp(app, 'solicitante@teste.local');

    // POST sem cabeçalho x-csrf-token é bloqueado com 403 JSON
    const noCsrf = await sol.post('/app/api/sacola/limpar').send({});
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.body.ok, false);

    // Nem estado nem catálogo vazam cost_cents ou valores monetários
    const st = await sol.get('/app/api/estado');
    assert.equal(st.status, 200);
    const stRaw = JSON.stringify(st.body);
    assert.ok(!stRaw.includes('cost_cents') && !stRaw.includes('R$'));

    const cat = await sol.get('/app/api/catalogo?q=INOX');
    assert.equal(cat.status, 200);
    assert.equal(cat.body.items.length, 1);
    const catRaw = JSON.stringify(cat.body);
    assert.ok(!catRaw.includes('cost_cents') && !catRaw.includes('R$'));
  } finally {
    close();
  }
});

test('fluxo completo no App do Solicitante: favoritos, SKU, rascunho, envio, esclarecimento, retirada, repetir pedido e isolamento', async () => {
  const { db, svc, U, ids, product } = setup();
  const pFix = product('FIX-M8', 20, 4);
  const pCabo = product('CABO-6MM', 50, 10, ids.m); // permite fração (metro)
  const pArq = product('ITEM-LEGADO', 10, 0);
  const { app, close } = makeApp(db);

  try {
    const sol = await loginToApp(app, 'solicitante@teste.local');

    // 1. Favoritar item e filtrar catálogo por favoritos e SKU exato
    const fav1 = await sol.post(`/app/api/favoritos/${pFix}`).set('x-csrf-token', sol.csrf).send({});
    assert.equal(fav1.status, 200);
    assert.equal(fav1.body.favored, true);

    const catFav = await sol.get('/app/api/catalogo?favoritos=1');
    assert.equal(catFav.body.items.length, 1);
    assert.equal(catFav.body.items[0].sku, 'FIX-M8');

    const skuRes = await sol.get('/app/api/catalogo?sku=cabo-6mm');
    assert.equal(skuRes.body.items.length, 1);
    assert.equal(skuRes.body.items[0].id, pCabo);

    // 2. Montar sacola (incluindo quantidade fracionada em metros e item que será arquivado depois)
    await sol.post('/app/api/sacola/item').set('x-csrf-token', sol.csrf).send({ product_id: pFix, qty: 3, mode: 'add' }).expect(200);
    await sol.post('/app/api/sacola/item').set('x-csrf-token', sol.csrf).send({ product_id: pCabo, qty: '4,5', mode: 'set' }).expect(200);
    const bagAdd = await sol.post('/app/api/sacola/item').set('x-csrf-token', sol.csrf).send({ product_id: pArq, qty: 2, mode: 'set' });
    assert.equal(bagAdd.body.cartCount, 3);

    // 3. Salvar como rascunho, recarregar na sacola e enviar ao almoxarifado
    const draftRes = await sol.post('/app/api/sacola/enviar').set('x-csrf-token', sol.csrf).send({
      intent: 'rascunho', cost_center_id: ids.cc, project: 'OKEAN 57 — Casco 19', justification: 'Elétrica de popa',
    });
    assert.equal(draftRes.status, 200);
    const reqId = draftRes.body.request.id;
    assert.equal(draftRes.body.request.status, 'rascunho');

    const editDraft = await sol.post(`/app/api/pedidos/${reqId}/editar-rascunho`).set('x-csrf-token', sol.csrf).send({});
    assert.equal(editDraft.status, 200);
    assert.equal(editDraft.body.editingDraft.id, reqId);

    const sentRes = await sol.post('/app/api/sacola/enviar').set('x-csrf-token', sol.csrf).send({
      intent: 'enviar', cost_center_id: ids.cc, project: 'OKEAN 57 — Casco 19', justification: 'Elétrica de popa',
    });
    assert.equal(sentRes.status, 200);
    assert.equal(sentRes.body.request.status, 'enviado');

    // 4. Almoxarifado pede esclarecimento -> Solicitante responde pelo app
    svc.requests.requestClarification(U.almoxarife, reqId, 'Confirma aplicação no quadro DC principal?');
    const stClarify = await sol.get('/app/api/estado');
    assert.equal(stClarify.body.summary.clarifyCount, 1);

    const replyRes = await sol.post(`/app/api/pedidos/${reqId}/responder`).set('x-csrf-token', sol.csrf).send({
      message: 'Confirmado, quadro DC 24V de popa.',
    });
    assert.equal(replyRes.status, 200);
    assert.equal(replyRes.body.request.needs_clarification, false);

    // 5. Almoxarifado aceita o pedido -> aparece como pronto para retirada no app
    svc.requests.acceptRequest(U.almoxarife, reqId, { notes: 'Separado na bancada B2' });
    const stPickup = await sol.get('/app/api/estado');
    assert.equal(stPickup.body.summary.pickupCount, 1);

    // 6. Arquiva um dos produtos e usa "Repetir pedido": copia apenas os ativos
    svc.stock.setArchived(U.almoxarife, pArq, true);
    const repRes = await sol.post(`/app/api/pedidos/${reqId}/repetir`).set('x-csrf-token', sol.csrf).send({});
    assert.equal(repRes.status, 200);
    assert.equal(repRes.body.cartCount, 2);
    assert.equal(repRes.body.skipped.length, 1);
    assert.equal(repRes.body.preset.project, 'OKEAN 57 — Casco 19');

    // 7. Isolamento: outro solicitante recebe 404 ao tentar ler ou repetir este pedido
    const outro = await loginToApp(app, 'outro@teste.local');
    const spyGet = await outro.get(`/app/api/pedidos/${reqId}`);
    assert.equal(spyGet.status, 404);
    const spyRep = await outro.post(`/app/api/pedidos/${reqId}/repetir`).set('x-csrf-token', outro.csrf).send({});
    assert.equal(spyRep.status, 404);
  } finally {
    close();
  }
});
