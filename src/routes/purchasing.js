'use strict';
const express = require('express');
const { requirePerm, action, wrap } = require('../web/middleware');
const { paginate } = require('../web/list');
const { ALERT_STATUS, PO_STATUS } = require('../constants');
const { ServiceError, parseId, str } = require('../util');

module.exports = function purchasingRoutes(svc) {
  const r = express.Router();
  const db = svc.db;
  const P = svc.purchasing;
  r.use('/compras', requirePerm('purchasing.view'));
  const manage = requirePerm('purchasing.manage');
  const receive = requirePerm('purchasing.receive');
  const suppliers = () => db.prepare('SELECT id, name FROM suppliers WHERE active=1 ORDER BY name').all();

  const paramId = (req, notFoundMsg) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError(notFoundMsg, 404);
    return id;
  };

  r.get('/compras', (req, res) => res.redirect('/compras/alertas'));

  r.get('/compras/alertas', wrap((req, res) => {
    const q = req.query;
    const where = [];
    const params = [];
    const st = q.status || 'abertos';
    if (st === 'abertos') where.push("a.status IN ('aberto','em_cotacao','pedido_realizado')");
    else if (ALERT_STATUS[st]) { where.push('a.status=?'); params.push(st); }
    const term = str(q.q, 200);
    if (term) { const like = `%${term}%`; where.push('(p.name LIKE ? OR p.sku LIKE ?)'); params.push(like, like); }
    const list = paginate(db, {
      select: `a.*, p.sku, p.name product_name, p.quantity current_qty, un.code unit_code, s.name supplier_name,
               (SELECT reference FROM purchase_orders WHERE alert_id=a.id AND status<>'cancelado' ORDER BY id DESC LIMIT 1) po_ref`,
      from: 'replenishment_alerts a JOIN products p ON p.id=a.product_id JOIN units un ON un.id=p.unit_id LEFT JOIN suppliers s ON s.id=a.supplier_id',
      where, params, query: { ...q, status: st },
      sorts: { data: 'a.created_at', produto: 'p.name', status: 'a.status', saldo: 'p.quantity' }, defaultSort: 'data', defaultDir: 'desc',
    });
    res.render('purchasing/alerts', { title: 'Reposição', list, st });
  }));

  r.get('/compras/alertas/:id', action((req, res) => {
    const a = P.getAlert(paramId(req, 'Alerta não encontrado.'));
    res.render('purchasing/alert', { title: `Alerta #${a.id}`, a, suppliers: suppliers(), transitions: P.ALERT_TRANSITIONS[a.status] });
  }));
  r.post('/compras/alertas/:id/status', manage, action((req, res) => {
    const id = paramId(req, 'Alerta não encontrado.');
    P.setAlertStatus(req.user, id, req.body.status, req.body.notes);
    req.flash('success', `Alerta atualizado para "${ALERT_STATUS[req.body.status]}".`);
    res.redirect(`/compras/alertas/${id}`);
  }, { back: (req) => `/compras/alertas/${parseId(req.params.id) || ''}` }));

  r.get('/compras/pedidos', wrap((req, res) => {
    const q = req.query;
    const where = [];
    const params = [];
    const st = q.status || 'pendentes';
    if (st === 'pendentes') where.push("po.status IN ('aberto','parcial')");
    else if (PO_STATUS[st]) { where.push('po.status=?'); params.push(st); }
    const term = str(q.q, 200);
    if (term) { const like = `%${term}%`; where.push('(p.name LIKE ? OR p.sku LIKE ? OR po.reference LIKE ?)'); params.push(like, like, like); }
    const list = paginate(db, {
      select: 'po.*, p.sku, p.name product_name, un.code unit_code, s.name supplier_name',
      from: 'purchase_orders po JOIN products p ON p.id=po.product_id JOIN units un ON un.id=p.unit_id LEFT JOIN suppliers s ON s.id=po.supplier_id',
      where, params, query: { ...q, status: st },
      sorts: { data: 'po.created_at', previsao: 'po.expected_date', produto: 'p.name', referencia: 'po.reference' }, defaultSort: 'data', defaultDir: 'desc',
    });
    res.render('purchasing/orders', { title: 'Pedidos de compra', list, st });
  }));

  r.get('/compras/pedidos/novo', manage, wrap((req, res) => {
    const products = db.prepare('SELECT p.id, p.sku, p.name, p.supplier_id, un.code unit_code FROM products p JOIN units un ON un.id=p.unit_id WHERE p.archived=0 ORDER BY p.name').all();
    res.render('purchasing/order_form', { title: 'Novo pedido de compra', po: null, products, suppliers: suppliers(), productId: parseId(req.query.produto) });
  }));
  r.post('/compras/pedidos', manage, action((req, res) => {
    const id = P.createPurchaseOrder(req.user, req.body);
    req.flash('success', 'Pedido de compra registrado.');
    res.redirect(`/compras/pedidos/${id}`);
  }, { back: (req) => (parseId(req.body.alert_id) ? `/compras/alertas/${parseId(req.body.alert_id)}` : '/compras/pedidos/novo') }));

  r.get('/compras/pedidos/:id', action((req, res) => {
    const po = P.getPurchaseOrder(paramId(req, 'Pedido de compra não encontrado.'));
    res.render('purchasing/order', { title: `Pedido ${po.reference}`, po, suppliers: suppliers() });
  }));
  r.post('/compras/pedidos/:id/editar', manage, action((req, res) => {
    const id = paramId(req, 'Pedido de compra não encontrado.');
    P.updatePurchaseOrder(req.user, id, req.body);
    req.flash('success', 'Pedido de compra atualizado.');
    res.redirect(`/compras/pedidos/${id}`);
  }, { back: (req) => `/compras/pedidos/${parseId(req.params.id) || ''}` }));
  r.post('/compras/pedidos/:id/cancelar', manage, action((req, res) => {
    const id = paramId(req, 'Pedido de compra não encontrado.');
    P.cancelPurchaseOrder(req.user, id, req.body.reason);
    req.flash('success', 'Pedido de compra cancelado.');
    res.redirect(`/compras/pedidos/${id}`);
  }, { back: (req) => `/compras/pedidos/${parseId(req.params.id) || ''}` }));
  r.post('/compras/pedidos/:id/receber', receive, action((req, res) => {
    const id = paramId(req, 'Pedido de compra não encontrado.');
    P.receivePurchaseOrder(req.user, id, req.body);
    req.flash('success', 'Recebimento registrado e entrada lançada no estoque.');
    res.redirect(`/compras/pedidos/${id}`);
  }, { back: (req) => `/compras/pedidos/${parseId(req.params.id) || ''}` }));

  return r;
};
