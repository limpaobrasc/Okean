'use strict';
/**
 * Aplicativo Mobile/PWA do Solicitante (/app e /app/api/*).
 * Integrado à mesma sessão, regras transacionais de estoque, permissões e CSRF,
 * sem jamais expor dados de custo (cost_cents / valores financeiros).
 */
const path = require('path');
const express = require('express');
const { requirePerm } = require('../web/middleware');
const { can, ROLES, REQUEST_STATUS } = require('../constants');
const { ServiceError, parseId, parseNumber, str, round, EPS } = require('../util');

function publicAppRoutes(svc) {
  const r = express.Router();

  r.get('/manifest.webmanifest', (req, res) => {
    const appName = svc.core.getSetting('app_name') || 'OKEAN Suprimentos';
    const shortOrg = (svc.core.getSetting('org_name') || 'OKEAN').split(' ')[0].toUpperCase();
    res.set('Content-Type', 'application/manifest+json; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      id: '/app',
      name: `${appName} · Solicitante`,
      short_name: `${shortOrg} App`,
      description: 'Solicitação rápida de materiais, favoritos e acompanhamento de retirada no almoxarifado.',
      lang: 'pt-BR',
      dir: 'ltr',
      start_url: '/app',
      scope: '/app',
      display: 'standalone',
      orientation: 'portrait-primary',
      background_color: '#091b30',
      theme_color: '#091b30',
      icons: [
        { src: '/static/img/app-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/static/img/app-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/static/img/app-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/static/img/app-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: '/static/img/app-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      ],
      shortcuts: [
        { name: 'Catálogo de materiais', short_name: 'Catálogo', url: '/app?aba=catalogo' },
        { name: 'Minha sacola', short_name: 'Sacola', url: '/app?aba=sacola' },
        { name: 'Meus pedidos', short_name: 'Pedidos', url: '/app?aba=pedidos' },
      ],
    });
  });

  r.get('/app-sw.js', (req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Service-Worker-Allowed', '/app');
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, '..', '..', 'public', 'js', 'app-sw.js'));
  });

  r.get('/app/offline', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.render('app-offline', {
      appName: svc.core.getSetting('app_name') || 'OKEAN Suprimentos',
      orgName: svc.core.getSetting('org_name') || 'OKEAN Yachts',
    });
  });

  return r;
}

function requesterAppRoutes(svc) {
  const r = express.Router();
  const db = svc.db;

  r.use('/app', requirePerm('shop.use'), requirePerm('requests.own'));

  const apiWrap = (fn) => (req, res, next) => Promise.resolve()
    .then(() => fn(req, res, next))
    .catch((e) => {
      if (e instanceof ServiceError) {
        return res.status(e.status || 400).json({ ok: false, error: e.message, details: e.details || null });
      }
      next(e);
    });

  const SAFE_PRODUCT_SQL = `
    SELECT p.id, p.sku, p.name, p.description, p.quantity, p.min_stock, p.location,
           p.category_id, p.archived, c.name AS category_name,
           u.code AS unit_code, u.name AS unit_name, u.allows_fraction
    FROM products p
    JOIN categories c ON c.id = p.category_id
    JOIN units u ON u.id = p.unit_id
  `;

  function getSafeProduct(id) {
    return db.prepare(`${SAFE_PRODUCT_SQL} WHERE p.id = ?`).get(id) || null;
  }

  function getFavoriteIds(userId) {
    return db.prepare(`
      SELECT uf.product_id
      FROM user_favorites uf
      JOIN products p ON p.id = uf.product_id
      WHERE uf.user_id = ? AND p.archived = 0
      ORDER BY uf.created_at DESC
    `).all(userId).map((x) => x.product_id);
  }

  function buildCartState(session) {
    const raw = (session && session.cart) || {};
    const items = [];
    const cleaned = {};
    for (const [pidStr, qtyVal] of Object.entries(raw)) {
      const pid = parseId(pidStr);
      const qty = Number(qtyVal);
      if (!pid || !Number.isFinite(qty) || qty <= 0) continue;
      const p = getSafeProduct(pid);
      if (!p || p.archived) continue;
      const rQty = round(qty);
      cleaned[pid] = rQty;
      items.push({
        product_id: p.id,
        sku: p.sku,
        name: p.name,
        category_name: p.category_name,
        location: p.location,
        stock_qty: p.quantity,
        unit_code: p.unit_code,
        allows_fraction: Boolean(p.allows_fraction),
        qty: rQty,
        over_stock: rQty > p.quantity + EPS,
      });
    }
    if (session && Object.keys(raw).length !== Object.keys(cleaned).length) {
      session.cart = cleaned;
    }
    return { items, count: items.length, map: cleaned };
  }

  function getEditingDraft(req) {
    if (!req.session || !req.session.editingDraft) return null;
    const row = db.prepare(`
      SELECT id, code, cost_center_id, vessel_id, project, justification
      FROM requests
      WHERE id = ? AND requester_id = ? AND status = 'rascunho'
    `).get(req.session.editingDraft, req.user.id);
    if (!row) {
      delete req.session.editingDraft;
      return null;
    }
    return row;
  }

  function getSummaryCounts(userId) {
    const row = db.prepare(`
      SELECT
        SUM(CASE WHEN status IN ('enviado','em_analise','aceito','parcial') THEN 1 ELSE 0 END) AS active_count,
        SUM(CASE WHEN status IN ('aceito','parcial') THEN 1 ELSE 0 END) AS pickup_count,
        SUM(CASE WHEN needs_clarification = 1 AND status IN ('enviado','em_analise') THEN 1 ELSE 0 END) AS clarify_count,
        SUM(CASE WHEN status = 'rascunho' THEN 1 ELSE 0 END) AS draft_count
      FROM requests
      WHERE requester_id = ?
    `).get(userId);
    return {
      activeCount: row.active_count || 0,
      pickupCount: row.pickup_count || 0,
      clarifyCount: row.clarify_count || 0,
      draftCount: row.draft_count || 0,
      unreadCount: svc.core.unreadCount(userId),
    };
  }

  function serializeRequestCard(row) {
    return {
      id: row.id,
      code: row.code,
      status: row.status,
      status_label: REQUEST_STATUS[row.status] || row.status,
      needs_clarification: Boolean(row.needs_clarification),
      project: row.project || '',
      cost_center_id: row.cost_center_id || null,
      cost_center_code: row.cc_code || '',
      cost_center_name: row.cc_name || '',
      item_count: row.item_count || 0,
      items_preview: row.items_preview || '',
      reviewer_notes: row.reviewer_notes || '',
      created_at: row.created_at,
      submitted_at: row.submitted_at,
      updated_at: row.updated_at,
    };
  }

  const REQUEST_CARD_SELECT = `
    SELECT r.id, r.code, r.status, r.needs_clarification, r.project, r.cost_center_id,
           r.reviewer_notes, r.created_at, r.submitted_at, r.updated_at,
           cc.code AS cc_code, cc.name AS cc_name,
           (SELECT COUNT(*) FROM request_items ri WHERE ri.request_id = r.id) AS item_count,
           (SELECT GROUP_CONCAT(sub.label, ' · ')
              FROM (SELECT p.name AS label
                      FROM request_items ri
                      JOIN products p ON p.id = ri.product_id
                     WHERE ri.request_id = r.id
                     ORDER BY ri.id
                     LIMIT 3) sub) AS items_preview
    FROM requests r
    LEFT JOIN cost_centers cc ON cc.id = r.cost_center_id
  `;

  function getOwnRequestDetail(user, id) {
    const rq = svc.requests.getRequest(user, id);
    if (rq.requester_id !== user.id) throw new ServiceError('Solicitação não encontrada.', 404);
    const openReview = ['enviado', 'em_analise'].includes(rq.status);
    return {
      id: rq.id,
      code: rq.code,
      status: rq.status,
      status_label: REQUEST_STATUS[rq.status] || rq.status,
      needs_clarification: Boolean(rq.needs_clarification),
      cost_center_id: rq.cost_center_id || null,
      cost_center_code: rq.cost_center_code || '',
      cost_center_name: rq.cost_center_name || '',
      vessel_id: rq.vessel_id || null,
      vessel_code: rq.vessel_code || '',
      vessel_name: rq.vessel_name || '',
      project: rq.project || '',
      justification: rq.justification || '',
      reviewer_name: rq.reviewer_name || '',
      reviewer_notes: rq.reviewer_notes || '',
      created_at: rq.created_at,
      submitted_at: rq.submitted_at,
      updated_at: rq.updated_at,
      items: rq.items.map((it) => ({
        id: it.id,
        product_id: it.product_id,
        sku: it.sku,
        name: it.name,
        location: it.location || '',
        unit_code: it.unit_code,
        allows_fraction: Boolean(it.allows_fraction),
        archived: Boolean(it.archived),
        qty_requested: it.qty_requested,
        qty_approved: it.qty_approved,
      })),
      messages: rq.messages.map((m) => ({
        id: m.id,
        kind: m.kind,
        body: m.body,
        user_name: m.user_name,
        user_role: ROLES[m.user_role] || m.user_role,
        is_mine: m.user_id === user.id,
        created_at: m.created_at,
      })),
      history: rq.history.map((h) => ({
        id: h.id,
        from_status: h.from_status,
        to_status: h.to_status,
        to_label: REQUEST_STATUS[h.to_status] || h.to_status,
        user_name: h.user_name || 'Sistema',
        note: h.note || '',
        created_at: h.created_at,
      })),
      actions: {
        canSubmitDraft: rq.status === 'rascunho',
        canEditDraft: rq.status === 'rascunho',
        canDeleteDraft: rq.status === 'rascunho',
        canReply: openReview,
        canCancel: ['rascunho', 'enviado', 'em_analise'].includes(rq.status),
        canRepeat: rq.items.some((it) => !it.archived),
      },
    };
  }

  // Shell principal do aplicativo
  r.get('/app', (req, res) => {
    const summary = getSummaryCounts(req.user.id);
    const cart = buildCartState(req.session);
    const allowedTabs = ['inicio', 'catalogo', 'sacola', 'pedidos', 'avisos'];
    const initialTab = allowedTabs.includes(req.query.aba) ? req.query.aba : 'inicio';
    const initialOrderId = parseId(req.query.pedido) || '';
    res.render('requester-app', {
      title: 'App do Solicitante',
      summary,
      cartCount: cart.count,
      initialTab,
      initialOrderId,
      canSwitchWeb: true,
    });
  });

  // Estado inicial/atualizado do aplicativo
  r.get('/app/api/estado', apiWrap((req, res) => {
    const uid = req.user.id;
    const cart = buildCartState(req.session);
    const editingDraft = getEditingDraft(req);
    const lastReq = db.prepare(`
      SELECT r.cost_center_id, r.project, CASE WHEN ve.active = 1 THEN r.vessel_id END AS vessel_id
      FROM requests r
      LEFT JOIN cost_centers cc ON cc.id = r.cost_center_id
      LEFT JOIN vessels ve ON ve.id = r.vessel_id
      WHERE r.requester_id = ? AND (r.cost_center_id IS NULL OR cc.active = 1)
      ORDER BY r.id DESC
      LIMIT 1
    `).get(uid);

    const favoriteIds = getFavoriteIds(uid);
    const favorites = db.prepare(`
      ${SAFE_PRODUCT_SQL}
      JOIN user_favorites uf ON uf.product_id = p.id AND uf.user_id = ?
      WHERE p.archived = 0
      ORDER BY uf.created_at DESC
      LIMIT 20
    `).all(uid).map((p) => ({ ...p, allows_fraction: Boolean(p.allows_fraction) }));

    const categories = db.prepare(`
      SELECT c.id, c.name, COUNT(p.id) AS product_count
      FROM categories c
      LEFT JOIN products p ON p.category_id = c.id AND p.archived = 0
      WHERE c.active = 1
      GROUP BY c.id
      HAVING COUNT(p.id) > 0
      ORDER BY c.name
    `).all();

    const costCenters = db.prepare('SELECT id, code, name FROM cost_centers WHERE active = 1 ORDER BY code').all();
    const vessels = db.prepare('SELECT id, code, name FROM vessels WHERE active = 1 ORDER BY code').all();

    const clarifyRequests = db.prepare(`
      ${REQUEST_CARD_SELECT}
      WHERE r.requester_id = ? AND r.needs_clarification = 1 AND r.status IN ('enviado','em_analise')
      ORDER BY r.updated_at DESC
    `).all(uid).map(serializeRequestCard);

    const pickupRequests = db.prepare(`
      ${REQUEST_CARD_SELECT}
      WHERE r.requester_id = ? AND r.status IN ('aceito','parcial')
      ORDER BY r.updated_at DESC
    `).all(uid).map(serializeRequestCard);

    const recentRequests = db.prepare(`
      ${REQUEST_CARD_SELECT}
      WHERE r.requester_id = ?
      ORDER BY r.updated_at DESC, r.id DESC
      LIMIT 6
    `).all(uid).map(serializeRequestCard);

    res.json({
      ok: true,
      user: {
        id: req.user.id,
        name: req.user.name,
        firstName: req.user.name.split(' ')[0],
        email: req.user.email,
        role: req.user.role,
        roleLabel: ROLES[req.user.role] || req.user.role,
        department: req.user.department || '',
        isManager: can(req.user, 'requests.manage') || can(req.user, 'stock.view') || can(req.user, 'admin.manage'),
      },
      summary: getSummaryCounts(uid),
      categories,
      costCenters,
      vessels,
      defaults: {
        cost_center_id: editingDraft ? (editingDraft.cost_center_id || '') : (lastReq?.cost_center_id || ''),
        vessel_id: editingDraft ? (editingDraft.vessel_id || '') : (lastReq?.vessel_id || ''),
        project: editingDraft ? (editingDraft.project || '') : (lastReq?.project || ''),
        justification: editingDraft ? (editingDraft.justification || '') : '',
      },
      editingDraft,
      favoriteIds,
      favorites,
      cart: cart.items,
      cartCount: cart.count,
      highlights: {
        clarifyRequests,
        pickupRequests,
        recentRequests,
      },
    });
  }));

  // Catálogo ágil paginado + busca por código/SKU + filtro de favoritos
  r.get('/app/api/catalogo', apiWrap((req, res) => {
    const q = req.query;
    const where = ['p.archived = 0'];
    const params = [];

    const exactSku = str(q.sku, 80);
    if (exactSku) {
      where.push('lower(p.sku) = lower(?)');
      params.push(exactSku);
    } else {
      const term = str(q.q, 200);
      if (term) {
        where.push('(p.name LIKE ? OR p.sku LIKE ? OR p.description LIKE ? OR p.location LIKE ? OR c.name LIKE ?)');
        const like = `%${term}%`;
        params.push(like, like, like, like, like);
      }
    }

    const catId = parseId(q.categoria);
    if (catId) {
      where.push('p.category_id = ?');
      params.push(catId);
    }
    if (q.disponivel === '1') {
      where.push('p.quantity > 0');
    }
    if (q.favoritos === '1') {
      where.push('EXISTS (SELECT 1 FROM user_favorites uf WHERE uf.user_id = ? AND uf.product_id = p.id)');
      params.push(req.user.id);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = db.prepare(`SELECT COUNT(*) AS c FROM products p JOIN categories c ON c.id = p.category_id ${whereSql}`).get(...params).c;
    const pageSize = 30;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, parseInt(q.page, 10) || 1), pages);
    const sorts = {
      nome: 'p.name COLLATE NOCASE ASC',
      codigo: 'p.sku COLLATE NOCASE ASC',
      saldo: 'p.quantity DESC, p.name COLLATE NOCASE ASC',
    };
    const orderBy = sorts[q.ordem] || sorts.nome;

    const rows = db.prepare(`
      ${SAFE_PRODUCT_SQL}
      ${whereSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize);

    const favSet = new Set(getFavoriteIds(req.user.id));
    const items = rows.map((p) => ({
      id: p.id,
      sku: p.sku,
      name: p.name,
      description: p.description || '',
      quantity: p.quantity,
      min_stock: p.min_stock,
      location: p.location || '',
      category_id: p.category_id,
      category_name: p.category_name,
      unit_code: p.unit_code,
      unit_name: p.unit_name,
      allows_fraction: Boolean(p.allows_fraction),
      favored: favSet.has(p.id),
    }));

    res.json({ ok: true, items, page, pages, total });
  }));

  // Alternar favorito
  r.post('/app/api/favoritos/:productId', apiWrap((req, res) => {
    const pid = parseId(req.params.productId);
    if (!pid) throw new ServiceError('Produto inválido.', 400);
    const exists = db.prepare('SELECT 1 FROM user_favorites WHERE user_id = ? AND product_id = ?').get(req.user.id, pid);
    let favored = false;
    if (exists) {
      db.prepare('DELETE FROM user_favorites WHERE user_id = ? AND product_id = ?').run(req.user.id, pid);
      favored = false;
    } else {
      const p = getSafeProduct(pid);
      if (!p || p.archived) throw new ServiceError('Este material não está disponível no catálogo.', 404);
      db.prepare('INSERT OR IGNORE INTO user_favorites(user_id, product_id) VALUES (?, ?)').run(req.user.id, pid);
      favored = true;
    }
    const favoriteIds = getFavoriteIds(req.user.id);
    const favorites = db.prepare(`
      ${SAFE_PRODUCT_SQL}
      JOIN user_favorites uf ON uf.product_id = p.id AND uf.user_id = ?
      WHERE p.archived = 0
      ORDER BY uf.created_at DESC
      LIMIT 20
    `).all(req.user.id).map((p) => ({ ...p, allows_fraction: Boolean(p.allows_fraction) }));

    res.json({ ok: true, favored, favoriteIds, favorites });
  }));

  // Adicionar, ajustar ou remover item da sacola
  r.post('/app/api/sacola/item', apiWrap((req, res) => {
    const pid = parseId(req.body.product_id);
    if (!pid) throw new ServiceError('Selecione um material válido.', 400);
    const mode = req.body.mode === 'add' ? 'add' : 'set';
    const rawQty = parseNumber(req.body.qty);
    const cartMap = { ...(req.session.cart || {}) };

    if (mode === 'set' && (req.body.qty === 0 || req.body.qty === '0' || rawQty === 0)) {
      delete cartMap[pid];
      req.session.cart = cartMap;
      const cart = buildCartState(req.session);
      return res.json({ ok: true, cart: cart.items, cartCount: cart.count, message: 'Item removido da sacola.' });
    }

    const p = svc.stock.getProduct(pid);
    if (!p || p.archived) throw new ServiceError('Este material não está disponível no catálogo.', 404);

    const base = mode === 'add' ? Number(cartMap[pid] || 0) : 0;
    const target = round(base + rawQty);
    if (!Number.isFinite(rawQty) || target <= 0) {
      delete cartMap[pid];
      req.session.cart = cartMap;
      const cart = buildCartState(req.session);
      return res.json({ ok: true, cart: cart.items, cartCount: cart.count, message: 'Item removido da sacola.' });
    }

    const validQty = svc.stock.validateQty(p, target, `Quantidade de "${p.name}"`);
    cartMap[pid] = validQty;
    req.session.cart = cartMap;
    const cart = buildCartState(req.session);
    const warning = validQty > p.quantity + EPS
      ? `Quantidade (${validQty} ${p.unit_code}) acima do saldo atual (${p.quantity} ${p.unit_code}); sujeita a atendimento parcial.`
      : null;

    res.json({
      ok: true,
      cart: cart.items,
      cartCount: cart.count,
      warning,
      message: `${p.name} atualizado na sacola.`,
    });
  }));

  r.post('/app/api/sacola/limpar', apiWrap((req, res) => {
    delete req.session.cart;
    delete req.session.editingDraft;
    res.json({ ok: true, cart: [], cartCount: 0, editingDraft: null, message: 'Sacola esvaziada.' });
  }));

  r.post('/app/api/sacola/enviar', apiWrap((req, res) => {
    const cart = buildCartState(req.session);
    if (!cart.items.length) throw new ServiceError('Adicione pelo menos um material à sacola antes de continuar.');
    const submit = req.body.intent !== 'rascunho';
    const input = {
      cost_center_id: req.body.cost_center_id,
      vessel_id: req.body.vessel_id,
      project: req.body.project,
      justification: req.body.justification,
      items: cart.items.map((it) => ({ product_id: it.product_id, qty: it.qty })),
    };

    let id;
    const draft = getEditingDraft(req);
    if (draft) {
      id = draft.id;
      svc.stock.tx(() => {
        svc.requests.updateDraft(req.user, id, input);
        if (submit) svc.requests.submitRequest(req.user, id);
      });
    } else {
      id = svc.requests.createRequest(req.user, input, { submit });
    }

    delete req.session.cart;
    delete req.session.editingDraft;
    const detail = getOwnRequestDetail(req.user, id);
    res.json({
      ok: true,
      request: detail,
      summary: getSummaryCounts(req.user.id),
      message: submit
        ? `Solicitação ${detail.code} enviada ao almoxarifado!`
        : `Rascunho ${detail.code} salvo com sucesso.`,
    });
  }));

  // Listagem de pedidos próprios do solicitante
  r.get('/app/api/pedidos', apiWrap((req, res) => {
    const filtro = str(req.query.filtro, 30) || 'ativos';
    const term = str(req.query.q, 200);
    const where = ['r.requester_id = ?'];
    const params = [req.user.id];

    if (filtro === 'ativos') where.push("r.status IN ('enviado','em_analise','aceito','parcial')");
    else if (filtro === 'retirada') where.push("r.status IN ('aceito','parcial')");
    else if (filtro === 'esclarecer') where.push("r.needs_clarification = 1 AND r.status IN ('enviado','em_analise')");
    else if (filtro === 'rascunhos') where.push("r.status = 'rascunho'");

    if (term) {
      where.push(`(r.code LIKE ? OR r.project LIKE ? OR EXISTS (
        SELECT 1 FROM request_items ri JOIN products p ON p.id = ri.product_id
        WHERE ri.request_id = r.id AND (p.name LIKE ? OR p.sku LIKE ?)
      ))`);
      const like = `%${term}%`;
      params.push(like, like, like, like);
    }

    const rows = db.prepare(`
      ${REQUEST_CARD_SELECT}
      WHERE ${where.join(' AND ')}
      ORDER BY r.needs_clarification DESC, r.updated_at DESC, r.id DESC
      LIMIT 60
    `).all(...params).map(serializeRequestCard);

    res.json({ ok: true, items: rows, summary: getSummaryCounts(req.user.id) });
  }));

  r.get('/app/api/pedidos/:id', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    res.json({ ok: true, request: getOwnRequestDetail(req.user, id) });
  }));

  r.post('/app/api/pedidos/:id/responder', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    svc.requests.replyClarification(req.user, id, req.body.message);
    res.json({
      ok: true,
      request: getOwnRequestDetail(req.user, id),
      summary: getSummaryCounts(req.user.id),
      message: 'Resposta enviada ao almoxarifado.',
    });
  }));

  r.post('/app/api/pedidos/:id/cancelar', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    const rq = svc.requests.getRequest(req.user, id);
    if (rq.requester_id !== req.user.id) throw new ServiceError('Solicitação não encontrada.', 404);
    svc.requests.cancelRequest(req.user, id, req.body.reason);
    res.json({
      ok: true,
      request: getOwnRequestDetail(req.user, id),
      summary: getSummaryCounts(req.user.id),
      message: `Solicitação ${rq.code} cancelada.`,
    });
  }));

  r.post('/app/api/pedidos/:id/enviar-rascunho', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    svc.requests.submitRequest(req.user, id);
    if (req.session.editingDraft === id) {
      delete req.session.editingDraft;
      delete req.session.cart;
    }
    const detail = getOwnRequestDetail(req.user, id);
    res.json({
      ok: true,
      request: detail,
      summary: getSummaryCounts(req.user.id),
      message: `Solicitação ${detail.code} enviada ao almoxarifado!`,
    });
  }));

  r.post('/app/api/pedidos/:id/editar-rascunho', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    const rq = svc.requests.getRequest(req.user, id);
    if (rq.requester_id !== req.user.id || rq.status !== 'rascunho') {
      throw new ServiceError('Apenas rascunhos próprios podem ser editados.', 409);
    }
    const nextCart = {};
    for (const it of rq.items) {
      if (!it.archived) nextCart[it.product_id] = it.qty_requested;
    }
    req.session.cart = nextCart;
    req.session.editingDraft = rq.id;
    const cart = buildCartState(req.session);
    res.json({
      ok: true,
      cart: cart.items,
      cartCount: cart.count,
      editingDraft: getEditingDraft(req),
      defaults: {
        cost_center_id: rq.cost_center_id || '',
        vessel_id: rq.vessel_id || '',
        project: rq.project || '',
        justification: rq.justification || '',
      },
      message: `Rascunho ${rq.code} carregado na sacola para edição.`,
    });
  }));

  r.post('/app/api/pedidos/:id/excluir-rascunho', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    svc.requests.deleteDraft(req.user, id);
    if (req.session.editingDraft === id) {
      delete req.session.editingDraft;
      delete req.session.cart;
    }
    res.json({
      ok: true,
      summary: getSummaryCounts(req.user.id),
      message: 'Rascunho excluído.',
    });
  }));

  // Repetir pedido anterior: carrega itens válidos + centro de custo/casco na sacola
  r.post('/app/api/pedidos/:id/repetir', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    const rq = svc.requests.getRequest(req.user, id);
    if (rq.requester_id !== req.user.id) throw new ServiceError('Solicitação não encontrada.', 404);

    const nextCart = {};
    const skipped = [];
    for (const it of rq.items) {
      const p = svc.stock.getProduct(it.product_id);
      if (!p || p.archived) {
        skipped.push(it.name);
        continue;
      }
      nextCart[it.product_id] = svc.stock.validateQty(p, it.qty_requested);
    }
    if (!Object.keys(nextCart).length) {
      throw new ServiceError('Os itens deste pedido foram arquivados e não estão mais disponíveis no catálogo.', 409);
    }

    delete req.session.editingDraft;
    req.session.cart = nextCart;
    const cart = buildCartState(req.session);
    const ccActive = rq.cost_center_id
      && db.prepare('SELECT 1 FROM cost_centers WHERE id = ? AND active = 1').get(rq.cost_center_id);

    svc.core.audit(req.user.id, 'solicitacao.repetida_sacola', 'request', id, { itens: cart.count });
    res.json({
      ok: true,
      cart: cart.items,
      cartCount: cart.count,
      editingDraft: null,
      preset: {
        cost_center_id: ccActive ? rq.cost_center_id : '',
        vessel_id: rq.vessel_id && db.prepare('SELECT 1 FROM vessels WHERE id = ? AND active = 1').get(rq.vessel_id) ? rq.vessel_id : '',
        project: rq.project || '',
        justification: '',
      },
      skipped,
      message: skipped.length
        ? `Itens de ${rq.code} carregados na sacola (${skipped.length} item arquivado foi ignorado).`
        : `Itens de ${rq.code} carregados na sacola! Revise e envie.`,
    });
  }));

  // Central de avisos no aplicativo
  r.get('/app/api/avisos', apiWrap((req, res) => {
    const unreadOnly = req.query.nao_lidas === '1';
    const rows = svc.core.listNotifications(req.user.id, { unreadOnly, limit: 40, offset: 0 });
    const items = rows.map((n) => {
      const m = /^\/solicitacoes\/(\d+)/.exec(n.link || '');
      return {
        id: n.id,
        type: n.type,
        title: n.title,
        body: n.body || '',
        request_id: m ? Number(m[1]) : null,
        read: Boolean(n.read_at),
        created_at: n.created_at,
      };
    });
    res.json({ ok: true, items, unreadCount: svc.core.unreadCount(req.user.id) });
  }));

  r.post('/app/api/avisos/:id/lida', apiWrap((req, res) => {
    const id = parseId(req.params.id);
    if (id) svc.core.markRead(req.user.id, id);
    res.json({ ok: true, unreadCount: svc.core.unreadCount(req.user.id) });
  }));

  r.post('/app/api/avisos/marcar-todas', apiWrap((req, res) => {
    const marked = svc.core.markAllRead(req.user.id);
    res.json({
      ok: true,
      marked,
      unreadCount: 0,
      message: marked ? `${marked} aviso(s) marcado(s) como lido(s).` : 'Todos os avisos já estavam lidos.',
    });
  }));

  return r;
}

module.exports = { publicAppRoutes, requesterAppRoutes };
