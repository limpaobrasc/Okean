'use strict';
const express = require('express');
const { requirePerm, action, wrap, keyed } = require('../web/middleware');
const { paginate } = require('../web/list');
const { can, REQUEST_STATUS } = require('../constants');
const { ServiceError, parseId, str, dayStartIso } = require('../util');

module.exports = function requestRoutes(svc) {
  const r = express.Router();
  const db = svc.db;
  const R = svc.requests;
  r.use('/solicitacoes', requirePerm('requests.own'));

  r.get('/solicitacoes', wrap((req, res) => {
    const manager = can(req.user, 'requests.manage');
    const q = req.query;
    const allowedViews = ['fila', 'retirada', 'todas', 'minhas'];
    const view = manager ? (allowedViews.includes(q.visao) ? q.visao : 'fila') : 'minhas';
    const where = [];
    const params = [];
    if (!manager || view === 'minhas') { where.push('r.requester_id=?'); params.push(req.user.id); }
    if (manager && view === 'fila') where.push("r.status IN ('enviado','em_analise')");
    if (manager && view === 'retirada') where.push("r.status IN ('aceito','parcial')");
    if (manager && view === 'todas') where.push("r.status <> 'rascunho'");
    if (q.status && REQUEST_STATUS[q.status]) { where.push('r.status=?'); params.push(q.status); }
    const term = str(q.q, 200);
    if (term) {
      where.push('(r.code LIKE ? OR r.project LIKE ? OR u.name LIKE ? OR EXISTS (SELECT 1 FROM request_items ri JOIN products p ON p.id=ri.product_id WHERE ri.request_id=r.id AND (p.name LIKE ? OR p.sku LIKE ?)))');
      const like = `%${term}%`;
      params.push(like, like, like, like, like);
    }
    if (dayStartIso(q.de)) { where.push('r.created_at >= ?'); params.push(dayStartIso(q.de)); }
    if (dayStartIso(q.ate)) { where.push('r.created_at < ?'); params.push(dayStartIso(q.ate, 1)); }
    const list = paginate(db, {
      select: `r.id, r.code, r.status, r.needs_clarification, r.project, r.created_at, r.submitted_at, r.updated_at, u.name requester,
               cc.code cc_code, (SELECT COUNT(*) FROM request_items WHERE request_id=r.id) n`,
      from: 'requests r JOIN users u ON u.id=r.requester_id LEFT JOIN cost_centers cc ON cc.id=r.cost_center_id',
      where, params, query: q,
      sorts: { codigo: 'r.id', status: 'r.status', solicitante: 'u.name', atualizado: 'r.updated_at', enviado: 'r.submitted_at' },
      defaultSort: view === 'fila' ? 'enviado' : 'atualizado', defaultDir: view === 'fila' ? 'asc' : 'desc',
    });
    const counts = manager ? {
      fila: db.prepare("SELECT COUNT(*) c FROM requests WHERE status IN ('enviado','em_analise')").get().c,
      retirada: db.prepare("SELECT COUNT(*) c FROM requests WHERE status IN ('aceito','parcial')").get().c,
    } : null;
    res.render('requests/index', { title: 'Solicitações', list, view, manager, counts });
  }));

  const reqId = (req) => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError('Solicitação não encontrada.', 404);
    return id;
  };
  const back = (req) => {
    const id = parseId(req.params.id);
    return id ? `/solicitacoes/${id}` : '/solicitacoes';
  };
  const done = (req, res, msg) => { req.flash('success', msg); res.redirect(back(req)); };

  r.get('/solicitacoes/:id', action((req, res) => {
    const rq = R.getRequest(req.user, reqId(req));
    res.render('requests/show', { title: rq.code, rq, isOwner: rq.requester_id === req.user.id, manager: can(req.user, 'requests.manage') });
  }));

  r.post('/solicitacoes/:id/enviar', action((req, res) => { R.submitRequest(req.user, reqId(req)); done(req, res, 'Solicitação enviada ao almoxarifado.'); }, { back }));
  r.post('/solicitacoes/:id/editar', action((req, res) => {
    const rq = R.getRequest(req.user, reqId(req));
    if (rq.requester_id !== req.user.id || rq.status !== 'rascunho') { req.flash('error', 'Só rascunhos próprios podem ser editados.'); return res.redirect(back(req)); }
    req.session.cart = Object.fromEntries(rq.items.map((it) => [it.product_id, it.qty_requested]));
    req.session.editingDraft = rq.id;
    req.session.oldInput = { cost_center_id: rq.cost_center_id, vessel_id: rq.vessel_id, project: rq.project, justification: rq.justification };
    res.redirect('/lojinha/carrinho');
  }, { back }));
  r.post('/solicitacoes/:id/excluir', action((req, res) => { R.deleteDraft(req.user, reqId(req)); req.flash('success', 'Rascunho excluído.'); res.redirect('/solicitacoes'); }, { back }));
  r.post('/solicitacoes/:id/cancelar', action((req, res) => { R.cancelRequest(req.user, reqId(req), req.body.reason); done(req, res, 'Solicitação cancelada.'); }, { back }));
  r.post('/solicitacoes/:id/responder', action((req, res) => { R.replyClarification(req.user, reqId(req), req.body.message); done(req, res, 'Resposta enviada ao almoxarifado.'); }, { back }));

  // ações do almoxarifado
  const mgr = requirePerm('requests.manage');
  r.post('/solicitacoes/:id/analisar', mgr, action((req, res) => { R.startReview(req.user, reqId(req)); done(req, res, 'Análise iniciada.'); }, { back }));
  r.post('/solicitacoes/:id/esclarecer', mgr, action((req, res) => { R.requestClarification(req.user, reqId(req), req.body.message); done(req, res, 'Pedido de esclarecimento enviado ao solicitante.'); }, { back }));
  r.post('/solicitacoes/:id/aceitar', mgr, action((req, res) => {
    const partial = req.body.mode === 'parcial';
    if (partial && !req.body.approved) { req.flash('error', 'Informe as quantidades aprovadas para o aceite parcial.'); return res.redirect(back(req)); }
    R.acceptRequest(req.user, reqId(req), { quantities: partial ? keyed(req.body.approved, 'i') : null, notes: req.body.notes });
    done(req, res, 'Solicitação aceita. Estoque baixado e movimentações registradas.');
  }, { back }));
  r.post('/solicitacoes/:id/alterar', mgr, action((req, res) => {
    R.changeApproved(req.user, reqId(req), { quantities: keyed(req.body.approved, 'i'), reason: req.body.reason });
    done(req, res, 'Quantidades alteradas. O estoque foi ajustado pela diferença.');
  }, { back }));
  r.post('/solicitacoes/:id/recusar', mgr, action((req, res) => { R.refuseRequest(req.user, reqId(req), req.body.reason); done(req, res, 'Solicitação recusada.'); }, { back }));
  r.post('/solicitacoes/:id/retirado', mgr, action((req, res) => { R.markDelivered(req.user, reqId(req), req.body.note); done(req, res, 'Retirada registrada.'); }, { back }));

  return r;
};
