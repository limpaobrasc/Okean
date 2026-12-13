'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const request = require('supertest');
const ExcelJS = require('exceljs');
const { setup, PASSWORD, tmpDataDir } = require('./helpers');
const { createApp } = require('../src/app');
const { PERMISSIONS } = require('../src/constants');
const { open } = require('../src/db');

const csrfOf = (html) => (html.match(/name="_csrf" value="([^"]+)"/) || [])[1];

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

async function loginAs(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const g = await agent.get('/entrar');
  const res = await agent.post('/entrar').type('form').send({ _csrf: csrfOf(g.text), email, password });
  assert.equal(res.status, 302, `login de ${email} falhou`);
  return agent;
}

test('rate limit de login: espaços no e-mail não burlam o bloqueio por conta', async () => {
  const { db } = setup();
  const { app, close } = makeApp(db);
  try {
    const agent = request.agent(app);
    for (let i = 0; i < 5; i++) {
      const g = await agent.get('/entrar');
      const paddedEmail = `${' '.repeat(i)}admin@teste.local${' '.repeat(i % 2)}`;
      const res = await agent.post('/entrar').type('form').send({
        _csrf: csrfOf(g.text), email: paddedEmail, password: 'senha-incorreta-tentativa',
      });
      assert.equal(res.status, 401);
    }
    const g6 = await agent.get('/entrar');
    const blocked = await agent.post('/entrar').type('form').send({
      _csrf: csrfOf(g6.text), email: 'admin@teste.local', password: PASSWORD,
    });
    assert.equal(blocked.status, 429);
    assert.match(blocked.text, /Muitas tentativas/);
  } finally {
    close();
  }
});

test('prevenção de open redirect em Referer, returnTo, back e links de notificação', async () => {
  const { db, U } = setup();
  const { app, close } = makeApp(db);
  try {
    const badNotifId = db.prepare(
      "INSERT INTO notifications(user_id,type,title,body,link) VALUES (?,'aviso','Aviso','Corpo','//evil.exemplo.com/phish')"
    ).run(U.solicitante.id).lastInsertRowid;
    const backslashNotifId = db.prepare(
      "INSERT INTO notifications(user_id,type,title,body,link) VALUES (?,'aviso','Aviso2','Corpo','/\\evil.exemplo.com')"
    ).run(U.solicitante.id).lastInsertRowid;

    const sol = await loginAs(app, 'solicitante@teste.local');
    const r1 = await sol.get(`/notificacoes/${badNotifId}/abrir`);
    assert.equal(r1.status, 302);
    assert.equal(r1.headers.location, '/notificacoes');

    const r2 = await sol.get(`/notificacoes/${backslashNotifId}/abrir`);
    assert.equal(r2.status, 302);
    assert.equal(r2.headers.location, '/notificacoes');

    // Referer malicioso //evil.exemplo.com em rota que usa safeBack
    const page = await sol.get('/notificacoes');
    const r3 = await sol.post('/notificacoes/marcar-todas')
      .set('Host', '127.0.0.1')
      .set('Referer', 'http://127.0.0.1//evil.exemplo.com/x')
      .type('form')
      .send({ _csrf: csrfOf(page.text) });
    assert.equal(r3.status, 302);
    assert.equal(r3.headers.location, '/notificacoes');

    // Parâmetro `back` na lojinha não aceita //externo
    const shop = await sol.get('/lojinha');
    const pId = db.prepare("INSERT INTO products(sku,name,category_id,unit_id,quantity) VALUES ('OR-1','Item OR',1,1,5)").run().lastInsertRowid;
    const r4 = await sol.post('/lojinha/carrinho/adicionar').type('form').send({
      _csrf: csrfOf(shop.text), product_id: pId, qty: '1', back: '//evil.exemplo.com',
    });
    assert.equal(r4.status, 302);
    assert.equal(r4.headers.location, '/lojinha');
  } finally {
    close();
  }
});

test('segregação de custos (stock.cost): lojinha oculta custos e a permissão stock.cost controla UI, rotas e exportações', async () => {
  const { db, product } = setup();
  const pId = product('CUSTO-01', 10, 2); // criado com R$ 10,00
  const { app, close } = makeApp(db);
  const savedRoles = [...PERMISSIONS['stock.cost']];
  try {
    // Solicitante nunca vê custos na lojinha nem acessa estoque/relatórios
    const sol = await loginAs(app, 'solicitante@teste.local');
    const shop = await sol.get('/lojinha');
    assert.equal(shop.status, 200);
    assert.ok(!/R\$/.test(shop.text));

    // Simula revogação da permissão stock.cost do perfil almoxarife na matriz
    PERMISSIONS['stock.cost'] = ['comprador', 'admin'];
    const almox = await loginAs(app, 'almoxarife@teste.local');
    const dash = await almox.get('/');
    assert.equal(dash.status, 200);
    assert.ok(!/Valor estimado/.test(dash.text), 'perfil sem stock.cost não deve ver KPI de valor estimado');
    assert.ok(!/R\$/.test(dash.text), 'painel não deve exibir valores em R$ sem stock.cost');

    const ficha = await almox.get(`/estoque/${pId}`);
    assert.equal(ficha.status, 200);
    assert.ok(!/R\$/.test(ficha.text), 'ficha de estoque sem stock.cost não deve exibir R$');

    // Tentativa de forjar campo `cost` em POST de edição sem stock.cost preserva o custo original
    const editPage = await almox.get(`/estoque/${pId}/editar`);
    const editRes = await almox.post(`/estoque/${pId}/editar`).type('form').send({
      _csrf: csrfOf(editPage.text),
      sku: 'CUSTO-01', name: 'Produto CUSTO-01', category_id: 1, unit_id: 1,
      min_stock: '2', cost: '999,99',
    });
    assert.equal(editRes.status, 302);
    assert.equal(db.prepare('SELECT cost_cents FROM products WHERE id=?').get(pId).cost_cents, 1000);

    const csvSemCusto = await almox.get('/relatorios/exportar?tipo=estoque&formato=csv');
    assert.equal(csvSemCusto.status, 200);
    assert.ok(!/Custo|Valor/.test(csvSemCusto.text));

    // Perfil com stock.cost (comprador) vê colunas financeiras na exportação
    const comp = await loginAs(app, 'comprador@teste.local');
    const csvComp = await comp.get('/relatorios/exportar?tipo=estoque&formato=csv');
    assert.equal(csvComp.status, 200);
    assert.match(csvComp.text, /Custo unit/);
  } finally {
    PERMISSIONS['stock.cost'] = savedRoles;
    close();
  }
});

test('exportação CSV e XLSX neutraliza formula injection (=, +, -, @, | e espaços iniciais) e aceita query duplicada', async () => {
  const { db, svc, U, ids } = setup();
  const pId = svc.stock.createProduct(U.admin, {
    sku: 'INJ-01', name: '=CMD|\' /C calc\'!A0', category_id: ids.cat, unit_id: ids.un,
    location: '@SUM(1+1)', initial_qty: '5', min_stock: '1', description: '+HYPERLINK("http://evil")',
  });
  // Também testa valor já gravado no banco com espaços antes do '='
  db.prepare('UPDATE products SET location=? WHERE id=?').run('  =1+1', pId);

  const { app, close } = makeApp(db);
  try {
    const adm = await loginAs(app, 'admin@teste.local');
    const csv = await adm.get('/relatorios/exportar?tipo=estoque&tipo=estoque&formato=csv');
    assert.equal(csv.status, 200);
    assert.match(csv.text, /'=CMD/);
    assert.match(csv.text, /'  =1\+1/);

    const xlsxRes = await adm.get('/relatorios/exportar?tipo=estoque&formato=xlsx')
      .buffer(true).parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    assert.equal(xlsxRes.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body);
    const ws = wb.worksheets[0];
    const values = [];
    ws.eachRow((row) => row.eachCell((cell) => values.push(String(cell.value ?? ''))));
    assert.ok(values.some((v) => v.startsWith("'=CMD")), 'XLSX deve prefixar =CMD com apóstrofo');
    assert.ok(values.some((v) => v === "'  =1+1"), 'XLSX deve prefixar fórmula precedida de espaço com apóstrofo');
  } finally {
    close();
  }
});

test('parâmetros de query em array (HTTP Parameter Pollution) não derrubam listagens com erro 500', async () => {
  const { db } = setup();
  const { app, close } = makeApp(db);
  try {
    const adm = await loginAs(app, 'admin@teste.local');
    for (const url of [
      '/lojinha?q=parafuso&q=resina&categoria=1&categoria=2',
      '/estoque?q=a&q=b&situacao=critico&situacao=ok',
      '/compras/alertas?q=x&q=y&status=abertos&status=todos',
      '/compras/pedidos?q=x&q=y',
      '/relatorios?tipo=movimentacoes&tipo=estoque&q=a&q=b&de=2026-02-31',
      '/admin/usuarios?q=adm&q=sol',
      '/admin/auditoria?q=login&q=estoque',
    ]) {
      const r = await adm.get(url);
      assert.equal(r.status, 200, `falhou em ${url} com status ${r.status}`);
    }
  } finally {
    close();
  }
});

test('higienização de sessão: senhas submetidas em formulários com erro nunca são gravadas em sessions.sess', async () => {
  const { db } = setup();
  const { app, close } = makeApp(db);
  try {
    const sol = await loginAs(app, 'solicitante@teste.local');
    const conta = await sol.get('/conta');
    const segredoDigitado = 'MinhaSenhaSuperSecreta999';
    const res = await sol.post('/conta/senha').type('form').send({
      _csrf: csrfOf(conta.text),
      current: 'SenhaAtualErrada123',
      password: segredoDigitado,
      password_confirm: 'OutraConfirmacao999',
    });
    assert.equal(res.status, 302);
    const dump = JSON.stringify(db.prepare('SELECT sess FROM sessions').all());
    assert.ok(!dump.includes(segredoDigitado), 'nova senha não pode constar em sessions');
    assert.ok(!dump.includes('SenhaAtualErrada123'), 'senha atual não pode constar em sessions');
  } finally {
    close();
  }
});

test('troca da própria senha revoga outras sessões ativas do mesmo usuário e preserva a atual', async () => {
  const { db } = setup();
  const { app, close } = makeApp(db);
  try {
    const sessaoA = await loginAs(app, 'solicitante@teste.local');
    const sessaoB = await loginAs(app, 'solicitante@teste.local');

    const conta = await sessaoA.get('/conta');
    const novaSenha = 'NovaSenhaForte2026';
    const change = await sessaoA.post('/conta/senha').type('form').send({
      _csrf: csrfOf(conta.text),
      current: PASSWORD,
      password: novaSenha,
      password_confirm: novaSenha,
    });
    assert.equal(change.status, 302);

    const checkA = await sessaoA.get('/lojinha');
    assert.equal(checkA.status, 200);

    const checkB = await sessaoB.get('/lojinha');
    assert.equal(checkB.status, 302);
    assert.equal(checkB.headers.location, '/entrar');
  } finally {
    close();
  }
});

test('regras de integridade: bloqueia produto arquivado, centro de custo inativo, fornecedor inexistente e data impossível', () => {
  const { db, svc, U, ids, product } = setup();
  const pId = product('ARQ-01', 10, 0);
  svc.stock.setArchived(U.almoxarife, pId, true);

  assert.throws(
    () => svc.requests.createRequest(U.solicitante, { cost_center_id: ids.cc, items: [{ product_id: pId, qty: 1 }] }, { submit: true }),
    /não está mais disponível/i
  );

  const pAtivo = product('ATV-01', 10, 0);
  db.prepare('UPDATE cost_centers SET active=0 WHERE id=?').run(ids.cc);
  assert.throws(
    () => svc.requests.createRequest(U.solicitante, { cost_center_id: ids.cc, items: [{ product_id: pAtivo, qty: 1 }] }, { submit: true }),
    /Centro de custo inválido/i
  );

  assert.throws(
    () => svc.purchasing.createPurchaseOrder(U.comprador, {
      product_id: pAtivo, supplier_id: 999999, reference: 'PC-FK', qty_ordered: '5',
    }),
    (err) => err.status === 422 && Boolean(err.details && err.details.supplier_id)
  );

  assert.throws(
    () => svc.purchasing.createPurchaseOrder(U.comprador, {
      product_id: pAtivo, supplier_id: ids.sup, reference: 'PC-DATA', qty_ordered: '5', expected_date: '2026-02-31',
    }),
    (err) => err.status === 422 && Boolean(err.details && err.details.expected_date)
  );
  db.close();
});

test('produção exige SESSION_SECRET forte (>= 32 caracteres), cabeçalhos de segurança e healthcheck /saude', async () => {
  const { db } = setup();
  const prevEnv = process.env.NODE_ENV;
  const prevSecret = process.env.SESSION_SECRET;
  const dataDir = tmpDataDir();
  try {
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'curto-demais';
    assert.throws(() => createApp(db, { dataDir }), /SESSION_SECRET/);

    process.env.SESSION_SECRET = 'segredo-producao-com-mais-de-trinta-e-dois-caracteres-987654';
    const app = createApp(db, { dataDir });
    try {
      const health = await request(app).get('/saude');
      assert.equal(health.status, 200);
      assert.deepEqual(health.body, { ok: true });
      assert.match(health.headers['content-security-policy'] || '', /script-src 'self'/);
      assert.match(health.headers['content-security-policy'] || '', /object-src 'none'/);
      assert.equal(health.headers['x-frame-options'], 'DENY');
      assert.equal(health.headers['x-content-type-options'], 'nosniff');
      assert.ok(health.headers['permissions-policy']);

      // Requisição anônima não grava sessão vazia no banco (proteção contra session flood)
      const before = db.prepare('SELECT COUNT(*) c FROM sessions').get().c;
      await request(app).get('/saude');
      await request(app).get('/nao-existe');
      const after = db.prepare('SELECT COUNT(*) c FROM sessions').get().c;
      assert.equal(after, before);
    } finally {
      app.locals.sessionStore.close();
    }
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSecret;
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('backup online (scripts/backup.js) gera cópia íntegra em modo WAL com permissão restrita', () => {
  const dir = tmpDataDir();
  const dbPath = path.join(dir, 'prod.db');
  const backupOut = path.join(dir, 'backups', 'snapshot.db');
  const db = open(dbPath);
  db.prepare("INSERT INTO categories(name) VALUES ('Elétrica Naval')").run();

  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'backup.js'), backupOut], {
      env: { ...process.env, DB_PATH: dbPath },
      encoding: 'utf8',
    });
    assert.match(out, /Backup íntegro concluído/);
    assert.ok(fs.existsSync(backupOut));
    if (process.platform !== 'win32') {
      const mode = fs.statSync(backupOut).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    const checkDb = open(backupOut);
    const row = checkDb.prepare("SELECT name FROM categories WHERE name='Elétrica Naval'").get();
    assert.equal(row.name, 'Elétrica Naval');
    checkDb.close();
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acesso rápido de demonstração e fallback sem cookies em iframe (DEV_IFRAME_PREVIEW=1) são bloqueados fora do modo dev', async () => {
  const db = open(':memory:');
  const dataDir = tmpDataDir();
  const prevNodeEnv = process.env.NODE_ENV;
  const prevIframe = process.env.DEV_IFRAME_PREVIEW;
  const prevSecret = process.env.SESSION_SECRET;
  try {
    // 1. Em desenvolvimento com DEV_IFRAME_PREVIEW=1, funciona mesmo sem enviar nenhum Cookie (ex.: iframe bloqueando cookies de 3os)
    process.env.NODE_ENV = 'development';
    process.env.DEV_IFRAME_PREVIEW = '1';
    const appIframe = createApp(db, { dataDir });
    try {
      const g1 = await request(appIframe).get('/entrar');
      assert.equal(g1.status, 200);
      assert.match(g1.text, /Banco ainda sem usuários cadastrados/);
      const csrf1 = csrfOf(g1.text);
      const psid1 = (g1.text.match(/name="_psid" value="([^"]+)"/) || [])[1];
      assert.ok(psid1, 'deve emitir _psid assinado no modo DEV_IFRAME_PREVIEW');

      // Popula dados fictícios sem enviar cabeçalho Cookie
      const pop = await request(appIframe).post('/entrar/popular-demo').type('form').send({ _csrf: csrf1, _psid: psid1 });
      assert.equal(pop.status, 302);
      assert.match(pop.headers.location, /^\/entrar\?_psid=/);

      // Entra com 1 clique no perfil admin de demonstração sem enviar Cookie
      const g2 = await request(appIframe).get(pop.headers.location);
      assert.equal(g2.status, 200);
      assert.match(g2.text, /admin@demo\.okean\.local/);
      const csrf2 = csrfOf(g2.text);
      const psid2 = (g2.text.match(/name="_psid" value="([^"]+)"/) || [])[1];

      const loginRes = await request(appIframe).post('/entrar/demo').type('form').send({
        _csrf: csrf2, _psid: psid2, email: 'admin@demo.okean.local',
      });
      assert.equal(loginRes.status, 302);
      assert.match(loginRes.headers.location, /^\/\?_psid=/);

      // Acessa painel autenticado apenas via _psid assinado (sem Cookie)
      const dash = await request(appIframe).get(loginRes.headers.location);
      assert.equal(dash.status, 200);
      assert.match(dash.text, /Helena Martins/);
      const authPsid = new URL(loginRes.headers.location, 'http://x').searchParams.get('_psid');

      // 2. Fora do modo DEV_IFRAME_PREVIEW, o parâmetro _psid é completamente ignorado
      delete process.env.DEV_IFRAME_PREVIEW;
      const appNormal = createApp(db, { dataDir });
      try {
        const denied = await request(appNormal).get(`/?_psid=${encodeURIComponent(authPsid)}`);
        assert.equal(denied.status, 302);
        assert.equal(denied.headers.location, '/entrar');
      } finally {
        appNormal.locals.sessionStore.close();
      }

      // 3. Em produção, rotas /entrar/demo e /entrar/popular-demo respondem 404
      process.env.NODE_ENV = 'production';
      process.env.SESSION_SECRET = 'segredo-producao-com-mais-de-trinta-e-dois-caracteres-123456';
      const appProd = createApp(db, { dataDir });
      try {
        const agent = request.agent(appProd);
        const gp = await agent.get('/entrar');
        assert.ok(!gp.text.includes('/entrar/demo'));
        const rDemo = await agent.post('/entrar/demo').type('form').send({ _csrf: csrfOf(gp.text), email: 'admin@demo.okean.local' });
        assert.equal(rDemo.status, 404);
        const rPop = await agent.post('/entrar/popular-demo').type('form').send({ _csrf: csrfOf(gp.text) });
        assert.equal(rPop.status, 404);
      } finally {
        appProd.locals.sessionStore.close();
      }
    } finally {
      appIframe.locals.sessionStore.close();
    }
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
    if (prevIframe === undefined) delete process.env.DEV_IFRAME_PREVIEW; else process.env.DEV_IFRAME_PREVIEW = prevIframe;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSecret;
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
