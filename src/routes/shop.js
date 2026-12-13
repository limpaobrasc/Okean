'use strict';
/** Lojinha interna: catálogo + carrinho na sessão + envio da solicitação. */
const express = require('express');
const { requirePerm, action, wrap, keyed } = require('../web/middleware');
const { paginate } = require('../web/list');
const { parseNumber, ServiceError, round, EPS } = require('../util');

module.exports = function shopRoutes(svc) {
  const r = express.Router();
  const db = svc.db;
  r.use('/lojinha', requirePerm('shop.use'));

  r.get('/lojinha', wrap((req, res) => {
    const q = req.query;
    const where = ['p.archived=0'];
    const params = [];
    if (q.q) {
      where.push('(p.name LIKE ? OR p.sku LIKE ? OR p.description LIKE ? OR c.name LIKE ?)');
      const like = `%${String(q.q).trim()}%`;
      params.push(like, like, like, like);
    }
    if (q.categoria) { where.push('p.category_id=?'); params.push(Number(q.categoria)); }
    if (q.disponivel === '1') where.push('p.quantity > 0');
    const list = paginate(db, {
      select: `p.id, p.sku, p.name, p.description, p.quantity, p.min_stock, p.location, c.name category_name,
               u.code unit_code, u.name unit_name, u.allows_fraction`,
      from: 'products p JOIN categories c ON c.id=p.category_id JOIN units u ON u.id=p.unit_id',
      where, params, query: q, pageSize: 24,
      sorts: { nome: 'p.name', codigo: 'p.sku', saldo: 'p.quantity', categoria: 'c.name' },
      defaultSort: 'nome',
    });
    const categories = db.prepare('SELECT id, name FROM categories WHERE active=1 ORDER BY name').all();
    res.render('shop/index', { title: 'Lojinha', list, categories, cart: req.session.cart || {} });
  }));

  r.post('/lojinha/carrinho/adicionar', action((req, res) => {
    const pid = Number(req.body.product_id);
    const p = svc.stock.getProduct(pid);
    if (!p || p.archived) throw new ServiceError('Item indisponível no catálogo.');
    const qty = svc.stock.validateQty(p, parseNumber(req.body.qty));
    const cart = req.session.cart || {};
    cart[pid] = round((cart[pid] || 0) + qty);
    req.session.cart = cart;
    const warn = cart[pid] > p.quantity + EPS;
    req.flash(warn ? 'warning' : 'success', warn
      ? `${p.name} adicionado. Atenção: a quantidade no carrinho (${cart[pid]}) é maior que o saldo disponível (${p.quantity}); o almoxarifado poderá atender parcialmente.`
      : `${p.name} adicionado à solicitação.`);
    res.redirect(req.body.back && String(req.body.back).startsWith('/lojinha') ? req.body.back : '/lojinha');
  }));

  function cartItems(cart) {
    return Object.entries(cart || {}).map(([pid, qty]) => {
      const p = svc.stock.getProduct(Number(pid));
      return p ? { ...p, qty } : null;
    }).filter(Boolean);
  }

  r.get('/lojinha/carrinho', (req, res) => {
    const items = cartItems(req.session.cart);
    const costCenters = db.prepare('SELECT id, code, name FROM cost_centers WHERE active=1 ORDER BY code').all();
    const editing = req.session.editingDraft ? db.prepare('SELECT id, code, cost_center_id, project, justification FROM requests WHERE id=? AND requester_id=? AND status=\'rascunho\'').get(req.session.editingDraft, req.user.id) : null;
    if (!editing) delete req.session.editingDraft;
    res.render('shop/cart', { title: 'Minha solicitação', items, costCenters, editing });
  });

  r.post('/lojinha/carrinho/limpar', (req, res) => {
    delete req.session.cart;
    delete req.session.editingDraft;
    req.flash('success', 'Carrinho esvaziado.');
    res.redirect('/lojinha');
  });

  /** Aplica no carrinho as quantidades e remoções do formulário. */
  function applyCartForm(req) {
    const cart = req.session.cart || {};
    const typedQty = keyed(req.body.qty, 'p');
    const removed = keyed(req.body.remove, 'p');
    const next = {};
    for (const [pid, qty] of Object.entries(cart)) {
      if (removed[pid]) continue;
      const typed = typedQty[pid] !== undefined ? typedQty[pid] : qty;
      next[pid] = typed;
    }
    return next;
  }

  r.post('/lojinha/carrinho/enviar', action((req, res) => {
    const formCart = applyCartForm(req);
    if (req.body.intent === 'atualizar') {
      const cart = {};
      for (const [pid, v] of Object.entries(formCart)) {
        const n = parseNumber(v);
        if (Number.isFinite(n) && n > 0) cart[pid] = round(n);
      }
      req.session.cart = cart;
      req.session.oldInput = { cost_center_id: req.body.cost_center_id, project: req.body.project, justification: req.body.justification };
      req.flash('success', 'Quantidades atualizadas.');
      return res.redirect('/lojinha/carrinho');
    }
    const submit = req.body.intent === 'enviar';
    const items = Object.entries(formCart).map(([product_id, qty]) => ({ product_id, qty }));
    const input = { ...req.body, items };
    let id;
    if (req.session.editingDraft) {
      id = req.session.editingDraft;
      svc.requests.updateDraft(req.user, id, input);
      if (submit) svc.requests.submitRequest(req.user, id);
    } else {
      id = svc.requests.createRequest(req.user, input, { submit });
    }
    delete req.session.cart;
    delete req.session.editingDraft;
    const code = db.prepare('SELECT code FROM requests WHERE id=?').get(id).code;
    req.flash('success', submit ? `Solicitação ${code} enviada ao almoxarifado.` : `Rascunho ${code} salvo.`);
    res.redirect(`/solicitacoes/${id}`);
  }, { back: '/lojinha/carrinho' }));

  return r;
};
