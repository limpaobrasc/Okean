'use strict';
const express = require('express');
const { requirePerm, action, wrap } = require('../web/middleware');
const { paginate } = require('../web/list');
const { MOVEMENT_TYPES } = require('../constants');
const { ServiceError, parseId, str, dayStartIso } = require('../util');

/** Filtros de produtos compartilhados com os relatórios. */
function productFilters(q) {
  const where = [];
  const params = [];
  if (q.arquivados === '1') where.push('p.archived=1'); else where.push('p.archived=0');
  const term = str(q.q, 200);
  if (term) {
    const like = `%${term}%`;
    where.push('(p.name LIKE ? OR p.sku LIKE ? OR p.description LIKE ? OR p.location LIKE ?)');
    params.push(like, like, like, like);
  }
  if (parseId(q.categoria)) { where.push('p.category_id=?'); params.push(parseId(q.categoria)); }
  if (parseId(q.fornecedor)) { where.push('p.supplier_id=?'); params.push(parseId(q.fornecedor)); }
  if (q.situacao === 'baixo') where.push('p.min_stock>0 AND p.quantity<=p.min_stock AND p.quantity>0');
  if (q.situacao === 'zerado') where.push('p.quantity<=0');
  if (q.situacao === 'critico') where.push('(p.quantity<=0 OR (p.min_stock>0 AND p.quantity<=p.min_stock))');
  if (q.situacao === 'ok') where.push('p.quantity>0 AND (p.min_stock=0 OR p.quantity>p.min_stock)');
  return { where, params };
}

function movementFilters(q) {
  const where = [];
  const params = [];
  if (q.tipo && MOVEMENT_TYPES[q.tipo]) { where.push('m.type=?'); params.push(q.tipo); }
  if (parseId(q.produto)) { where.push('m.product_id=?'); params.push(parseId(q.produto)); }
  if (parseId(q.categoria)) { where.push('p.category_id=?'); params.push(parseId(q.categoria)); }
  const term = str(q.q, 200);
  if (term) {
    const like = `%${term}%`;
    where.push('(p.name LIKE ? OR p.sku LIKE ? OR m.reason LIKE ? OR m.document_ref LIKE ? OR rq.code LIKE ?)');
    params.push(like, like, like, like, like);
  }
  if (dayStartIso(q.de)) { where.push('m.created_at >= ?'); params.push(dayStartIso(q.de)); }
  if (dayStartIso(q.ate)) { where.push('m.created_at < ?'); params.push(dayStartIso(q.ate, 1)); }
  return { where, params };
}

const MOV_FROM = `stock_movements m JOIN products p ON p.id=m.product_id JOIN units un ON un.id=p.unit_id JOIN categories c ON c.id=p.category_id
  LEFT JOIN users u ON u.id=m.user_id LEFT JOIN requests rq ON rq.id=m.request_id
  LEFT JOIN purchase_orders po ON po.id=m.purchase_order_id LEFT JOIN suppliers s ON s.id=m.supplier_id`;
const MOV_SELECT = `m.*, p.sku, p.name, un.code unit_code, c.name category_name, u.name user_name, rq.code request_code, po.reference po_reference, s.name supplier_name`;

function stockRoutes(svc) {
  const r = express.Router();
  const db = svc.db;
  r.use('/estoque', requirePerm('stock.view'));
  const manage = requirePerm('stock.manage');

  const lookups = () => ({
    categories: db.prepare('SELECT id, name, active FROM categories ORDER BY name').all(),
    units: db.prepare('SELECT id, code, name FROM units ORDER BY name').all(),
    suppliers: db.prepare('SELECT id, name, active FROM suppliers ORDER BY name').all(),
  });

  const prodId = (req) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Produto não encontrado.', 404);
    return id;
  };

  r.get('/estoque', wrap((req, res) => {
    const { where, params } = productFilters(req.query);
    const list = paginate(db, {
      select: `p.*, c.name category_name, un.code unit_code, s.name supplier_name,
               (SELECT status FROM replenishment_alerts a WHERE a.product_id=p.id AND a.status IN ('aberto','em_cotacao','pedido_realizado')) alert_status`,
      from: 'products p JOIN categories c ON c.id=p.category_id JOIN units un ON un.id=p.unit_id LEFT JOIN suppliers s ON s.id=p.supplier_id',
      where, params, query: req.query,
      sorts: { nome: 'p.name', codigo: 'p.sku', categoria: 'c.name', saldo: 'p.quantity', minimo: 'p.min_stock', local: 'p.location', atualizado: 'p.updated_at', cobertura: 'CASE WHEN p.min_stock>0 THEN p.quantity/p.min_stock ELSE 1e9 END' },
      defaultSort: 'nome',
    });
    const summary = db.prepare(`
      SELECT
        SUM(CASE WHEN archived=0 THEN 1 ELSE 0 END) ativos,
        SUM(CASE WHEN archived=0 AND (quantity<=0 OR (min_stock>0 AND quantity<=min_stock)) THEN 1 ELSE 0 END) criticos,
        SUM(CASE WHEN archived=0 AND quantity<=0 THEN 1 ELSE 0 END) zerados,
        SUM(CASE WHEN archived=1 THEN 1 ELSE 0 END) arquivados
      FROM products
    `).get();
    res.render('stock/index', { title: 'Estoque', list, summary, ...lookups() });
  }));

  r.get('/estoque/movimentacoes', wrap((req, res) => {
    const { where, params } = movementFilters(req.query);
    const list = paginate(db, {
      select: MOV_SELECT, from: MOV_FROM, where, params, query: req.query, pageSize: 30,
      sorts: { data: 'm.created_at', produto: 'p.name', tipo: 'm.type', quantidade: 'm.quantity' },
      defaultSort: 'data', defaultDir: 'desc',
    });
    res.render('stock/movements', { title: 'Movimentações', list, categories: lookups().categories });
  }));

  r.get('/estoque/novo', manage, (req, res) => res.render('stock/form', { title: 'Novo produto', product: null, ...lookups() }));
  r.post('/estoque/novo', manage, action((req, res) => {
    const id = svc.stock.createProduct(req.user, req.body);
    req.flash('success', 'Produto cadastrado.');
    res.redirect(`/estoque/${id}`);
  }, { back: '/estoque/novo' }));

  r.get('/estoque/:id', action((req, res) => {
    const p = svc.stock.getProduct(prodId(req));
    if (!p) throw new ServiceError('Produto não encontrado.', 404);
    const list = paginate(db, {
      select: MOV_SELECT, from: MOV_FROM, where: ['m.product_id=?'], params: [p.id], query: req.query, pageSize: 15,
      sorts: { data: 'm.created_at' }, defaultSort: 'data', defaultDir: 'desc',
    });
    const alerts = db.prepare('SELECT * FROM replenishment_alerts WHERE product_id=? ORDER BY created_at DESC LIMIT 5').all(p.id);
    const reserved = db.prepare(`SELECT r.id, r.code, r.status, ri.qty_requested FROM request_items ri JOIN requests r ON r.id=ri.request_id
                                 WHERE ri.product_id=? AND r.status IN ('enviado','em_analise') ORDER BY r.submitted_at`).all(p.id);
    res.render('stock/show', { title: p.name, p, list, alerts, reserved, suppliers: lookups().suppliers });
  }));

  r.get('/estoque/:id/editar', manage, action((req, res) => {
    const p = svc.stock.getProduct(prodId(req));
    if (!p) throw new ServiceError('Produto não encontrado.', 404);
    res.render('stock/form', { title: `Editar ${p.sku}`, product: p, ...lookups() });
  }));
  r.post('/estoque/:id/editar', manage, action((req, res) => {
    const id = prodId(req);
    svc.stock.updateProduct(req.user, id, req.body);
    req.flash('success', 'Produto atualizado.');
    res.redirect(`/estoque/${id}`);
  }, { back: (req) => `/estoque/${parseId(req.params.id) || ''}/editar` }));
  r.post('/estoque/:id/arquivar', manage, action((req, res) => {
    const id = prodId(req);
    const archive = req.body.archive === '1';
    svc.stock.setArchived(req.user, id, archive);
    req.flash('success', archive ? 'Produto arquivado. Ele não aparece mais na lojinha.' : 'Produto reativado.');
    res.redirect(`/estoque/${id}`);
  }, { back: (req) => `/estoque/${parseId(req.params.id) || ''}` }));
  r.post('/estoque/:id/movimentar', manage, action((req, res) => {
    const id = prodId(req);
    svc.stock.manualMovement(req.user, id, req.body);
    req.flash('success', 'Movimentação registrada.');
    res.redirect(`/estoque/${id}`);
  }, { back: (req) => `/estoque/${parseId(req.params.id) || ''}#movimentar` }));

  return r;
}

module.exports = stockRoutes;
module.exports.productFilters = productFilters;
module.exports.movementFilters = movementFilters;
module.exports.MOV_FROM = MOV_FROM;
module.exports.MOV_SELECT = MOV_SELECT;
