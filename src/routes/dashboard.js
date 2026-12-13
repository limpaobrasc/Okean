'use strict';
const express = require('express');
const { can } = require('../constants');
const { wrap } = require('../web/middleware');

/** Semanas (segunda a domingo) das últimas N semanas, no fuso de São Paulo aproximado por UTC-3. */
function lastWeeks(n) {
  const out = [];
  const now = new Date(Date.now() - 3 * 3600e3);
  const day = (now.getUTCDay() + 6) % 7; // 0 = segunda
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day));
  for (let i = n - 1; i >= 0; i--) {
    const start = new Date(monday.getTime() - i * 7 * 86400e3);
    const end = new Date(start.getTime() + 7 * 86400e3);
    out.push({ start: new Date(start.getTime() + 3 * 3600e3).toISOString(), end: new Date(end.getTime() + 3 * 3600e3).toISOString(),
      label: `${String(start.getUTCDate()).padStart(2, '0')}/${String(start.getUTCMonth() + 1).padStart(2, '0')}` });
  }
  return out;
}

module.exports = function dashboardRoutes(svc) {
  const r = express.Router();
  const db = svc.db;

  r.get('/', wrap((req, res) => {
    const u = req.user;
    const canManageRequests = can(u, 'requests.manage');
    const canSeeCost = can(u, 'stock.cost');
    const mine = {
      open: db.prepare("SELECT COUNT(*) c FROM requests WHERE requester_id=? AND status IN ('enviado','em_analise')").get(u.id).c,
      ready: db.prepare("SELECT COUNT(*) c FROM requests WHERE requester_id=? AND status IN ('aceito','parcial')").get(u.id).c,
      clarify: db.prepare("SELECT COUNT(*) c FROM requests WHERE requester_id=? AND needs_clarification=1 AND status='em_analise'").get(u.id).c,
      drafts: db.prepare("SELECT COUNT(*) c FROM requests WHERE requester_id=? AND status='rascunho'").get(u.id).c,
      recent: db.prepare(`SELECT id, code, status, needs_clarification, updated_at, (SELECT COUNT(*) FROM request_items WHERE request_id=requests.id) n
                          FROM requests WHERE requester_id=? ORDER BY updated_at DESC LIMIT 6`).all(u.id),
    };
    if (!can(u, 'stock.view')) return res.render('dashboard', { title: 'Painel', mine, full: null });

    const full = {
      items: db.prepare('SELECT COUNT(*) c FROM products WHERE archived=0').get().c,
      value: canSeeCost
        ? db.prepare('SELECT SUM(quantity*cost_cents) v, SUM(CASE WHEN cost_cents IS NULL THEN 1 ELSE 0 END) missing FROM products WHERE archived=0').get()
        : { v: null, missing: 0 },
      low: db.prepare('SELECT COUNT(*) c FROM products WHERE archived=0 AND min_stock>0 AND quantity<=min_stock').get().c,
      out: db.prepare('SELECT COUNT(*) c FROM products WHERE archived=0 AND quantity<=0').get().c,
      pending: canManageRequests ? db.prepare("SELECT COUNT(*) c FROM requests WHERE status IN ('enviado','em_analise')").get().c : 0,
      notPicked: canManageRequests ? db.prepare("SELECT COUNT(*) c FROM requests WHERE status IN ('aceito','parcial')").get().c : 0,
      alertsOpen: db.prepare("SELECT COUNT(*) c FROM replenishment_alerts WHERE status IN ('aberto','em_cotacao','pedido_realizado')").get().c,
      poOpen: db.prepare("SELECT COUNT(*) c FROM purchase_orders WHERE status IN ('aberto','parcial')").get().c,
      lastMovements: db.prepare(`SELECT m.*, p.sku, p.name, u.code unit_code, us.name user_name, rq.code request_code FROM stock_movements m
                                 JOIN products p ON p.id=m.product_id JOIN units u ON u.id=p.unit_id LEFT JOIN users us ON us.id=m.user_id
                                 LEFT JOIN requests rq ON rq.id=m.request_id ORDER BY m.created_at DESC, m.id DESC LIMIT 8`).all(),
      queue: canManageRequests
        ? db.prepare(`SELECT r.id, r.code, r.status, r.needs_clarification, r.submitted_at, u.name requester, (SELECT COUNT(*) FROM request_items WHERE request_id=r.id) n
                      FROM requests r JOIN users u ON u.id=r.requester_id WHERE r.status IN ('enviado','em_analise') ORDER BY r.submitted_at LIMIT 6`).all()
        : [],
      openOrders: can(u, 'purchasing.view')
        ? db.prepare(`SELECT po.id, po.reference, po.status, po.qty_ordered, po.qty_received, po.expected_date, p.name product_name, un.code unit_code
                      FROM purchase_orders po JOIN products p ON p.id=po.product_id JOIN units un ON un.id=p.unit_id
                      WHERE po.status IN ('aberto','parcial') ORDER BY COALESCE(po.expected_date, '9999-12-31'), po.id DESC LIMIT 5`).all()
        : [],
      lowList: db.prepare(`SELECT p.id, p.sku, p.name, p.quantity, p.min_stock, u.code unit_code FROM products p JOIN units u ON u.id=p.unit_id
                           WHERE p.archived=0 AND p.min_stock>0 AND p.quantity<=p.min_stock ORDER BY (p.quantity/p.min_stock) LIMIT 6`).all(),
    };
    const weeks = lastWeeks(8);
    const wq = db.prepare(`SELECT
        SUM(CASE WHEN m.type IN ('entrada','estorno') OR (m.type='ajuste' AND m.quantity>0) THEN 1 ELSE 0 END) entradas,
        SUM(CASE WHEN m.type='saida' OR (m.type='ajuste' AND m.quantity<0) THEN 1 ELSE 0 END) saidas
      FROM stock_movements m WHERE m.created_at >= ? AND m.created_at < ?`);
    full.weekly = weeks.map((w) => ({ label: w.label, ...wq.get(w.start, w.end) }));
    const since = new Date(Date.now() - 30 * 86400e3).toISOString();
    full.byCategory = db.prepare(`SELECT c.name,
        SUM(CASE WHEN m.quantity<0 AND m.type IN ('saida','ajuste') THEN 1 ELSE 0 END) saidas,
        SUM(CASE WHEN m.quantity>0 AND m.type IN ('entrada','ajuste','estorno') THEN 1 ELSE 0 END) entradas,
        SUM(CASE WHEN m.type='saida' THEN -m.quantity * COALESCE(p.cost_cents,0) ELSE 0 END) valor_saida
      FROM stock_movements m JOIN products p ON p.id=m.product_id JOIN categories c ON c.id=p.category_id
      WHERE m.created_at >= ? AND m.type <> 'transferencia' GROUP BY c.name ORDER BY saidas DESC`).all(since);
    res.render('dashboard', { title: 'Painel', mine, full });
  }));

  return r;
};
