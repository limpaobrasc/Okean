'use strict';
/**
 * Solicitações de materiais e fluxo de atendimento.
 *
 * Regra central de estoque — syncRequestStock():
 *   para cada item, compara a quantidade aprovada (alvo) com o total já baixado
 *   para este pedido (soma das movimentações com request_id) e lança SÓ a diferença:
 *   saída se faltar baixar, estorno se baixou a mais. Assim aceite, alteração e
 *   cancelamento são idempotentes e nunca duplicam movimentações.
 */
const { ServiceError, round, nowIso, clock, str, parseNumber, fmtQty, EPS } = require('../util');
const { REQUEST_STATUS } = require('../constants');

const OPEN_FOR_REVIEW = ['enviado', 'em_analise'];
const ACCEPTED = ['aceito', 'parcial'];

module.exports = function requests(db, core, stock) {
  const { tx } = stock;

  function getRequestRow(id) {
    return db.prepare(`SELECT r.*, u.name AS requester_name, u.email AS requester_email, u.department AS requester_department,
                              cc.code AS cost_center_code, cc.name AS cost_center_name, rv.name AS reviewer_name,
                              ve.code AS vessel_code, ve.name AS vessel_name
                       FROM requests r JOIN users u ON u.id=r.requester_id
                       LEFT JOIN cost_centers cc ON cc.id=r.cost_center_id
                       LEFT JOIN vessels ve ON ve.id=r.vessel_id
                       LEFT JOIN users rv ON rv.id=r.reviewer_id
                       WHERE r.id=?`).get(id);
  }

  function canSee(user, r) {
    return r.requester_id === user.id || ['almoxarife', 'admin'].includes(user.role);
  }

  /** Retorna o pedido completo se o usuário puder vê-lo; caso contrário 404 (não revela existência). */
  function getRequest(user, id) {
    const r = getRequestRow(id);
    if (!r || !canSee(user, r)) throw new ServiceError('Solicitação não encontrada.', 404);
    r.items = db.prepare(`SELECT ri.*, p.sku, p.name, p.quantity AS stock_qty, p.location, p.archived, u.code AS unit_code, u.allows_fraction,
                                 COALESCE((SELECT -SUM(m.quantity) FROM stock_movements m WHERE m.request_id=ri.request_id AND m.product_id=ri.product_id),0) AS qty_debited
                          FROM request_items ri JOIN products p ON p.id=ri.product_id JOIN units u ON u.id=p.unit_id
                          WHERE ri.request_id=? ORDER BY p.name`).all(id);
    r.history = db.prepare(`SELECT h.*, u.name AS user_name FROM request_status_history h LEFT JOIN users u ON u.id=h.user_id
                            WHERE h.request_id=? ORDER BY h.created_at, h.id`).all(id);
    r.messages = db.prepare(`SELECT m.*, u.name AS user_name, u.role AS user_role FROM request_messages m JOIN users u ON u.id=m.user_id
                             WHERE m.request_id=? ORDER BY m.created_at, m.id`).all(id);
    r.movements = db.prepare(`SELECT m.*, p.sku, p.name, u.name AS user_name FROM stock_movements m JOIN products p ON p.id=m.product_id
                              LEFT JOIN users u ON u.id=m.user_id WHERE m.request_id=? ORDER BY m.created_at, m.id`).all(id);
    return r;
  }

  function setStatus(r, to, user, note = null, extra = {}) {
    const ts = nowIso();
    const sets = ['status=?', 'updated_at=?'];
    const vals = [to, ts];
    for (const [k, v] of Object.entries(extra)) { sets.push(`${k}=?`); vals.push(v); }
    db.prepare(`UPDATE requests SET ${sets.join(',')} WHERE id=?`).run(...vals, r.id);
    db.prepare('INSERT INTO request_status_history(request_id, from_status, to_status, user_id, note, created_at) VALUES (?,?,?,?,?,?)')
      .run(r.id, r.status, to, user.id, note, ts);
    r.status = to;
  }

  // -------------------------------------------------------------- criação
  function parseItems(items) {
    const list = [];
    const seen = new Set();
    for (const it of items || []) {
      const productId = Number(it.product_id ?? it.productId);
      const qty = parseNumber(it.qty ?? it.quantity);
      if (!productId) continue;
      if (seen.has(productId)) throw new ServiceError('O mesmo item foi incluído mais de uma vez.');
      seen.add(productId);
      const p = stock.getProduct(productId);
      if (!p || p.archived) throw new ServiceError('Um dos itens não está mais disponível no catálogo.');
      list.push({ productId, qty: stock.validateQty(p, qty, `Quantidade de "${p.name}"`) });
    }
    if (!list.length) throw new ServiceError('Inclua pelo menos um item na solicitação.');
    if (list.length > 100) throw new ServiceError('Máximo de 100 itens por solicitação.');
    return list;
  }

  function parseHeader(input) {
    const costCenterId = Number(input.cost_center_id) || null;
    const project = str(input.project, 120) || null;
    const justification = str(input.justification, 1000) || null;
    const vesselId = Number(input.vessel_id) || null;
    if (vesselId && !db.prepare('SELECT 1 FROM vessels WHERE id=? AND active=1').get(vesselId))
      throw new ServiceError('Embarcação inválida ou desativada.', 422, { vessel_id: 'Inválida.' });
    if (!costCenterId && !project && !vesselId) throw new ServiceError('Informe a embarcação, o centro de custo ou o projeto.', 422, { cost_center_id: 'Obrigatório (ou embarcação/projeto).' });
    if (costCenterId && !db.prepare('SELECT 1 FROM cost_centers WHERE id=? AND active=1').get(costCenterId))
      throw new ServiceError('Centro de custo inválido.', 422, { cost_center_id: 'Inválido.' });
    return { costCenterId, project, justification, vesselId };
  }

  function createRequest(user, input, { submit = false } = {}) {
    return tx(() => {
      const header = parseHeader(input);
      const items = parseItems(input.items);
      const ts = nowIso();
      const id = db.prepare(`INSERT INTO requests(requester_id, cost_center_id, vessel_id, project, justification, status, created_at, updated_at)
                             VALUES (?,?,?,?,?, 'rascunho', ?, ?)`).run(user.id, header.costCenterId, header.vesselId, header.project, header.justification, ts, ts).lastInsertRowid;
      const year = clock.now().getFullYear();
      db.prepare('UPDATE requests SET code=? WHERE id=?').run(`SOL-${year}-${String(id).padStart(5, '0')}`, id);
      const ins = db.prepare('INSERT INTO request_items(request_id, product_id, qty_requested) VALUES (?,?,?)');
      for (const it of items) ins.run(id, it.productId, it.qty);
      db.prepare('INSERT INTO request_status_history(request_id, from_status, to_status, user_id, note, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, null, 'rascunho', user.id, 'Solicitação criada', ts);
      core.audit(user.id, 'solicitacao.criada', 'request', id, { itens: items.length });
      if (submit) submitRequest(user, id);
      return id;
    });
  }

  function updateDraft(user, id, input) {
    return tx(() => {
      const header = parseHeader(input);
      const items = parseItems(input.items);
      const r = getRequestRow(id);
      if (!r || r.requester_id !== user.id) throw new ServiceError('Solicitação não encontrada.', 404);
      if (r.status !== 'rascunho') throw new ServiceError('Só é possível editar solicitações em rascunho.', 409);
      db.prepare('UPDATE requests SET cost_center_id=?, vessel_id=?, project=?, justification=?, updated_at=? WHERE id=?')
        .run(header.costCenterId, header.vesselId, header.project, header.justification, nowIso(), id);
      db.prepare('DELETE FROM request_items WHERE request_id=?').run(id);
      const ins = db.prepare('INSERT INTO request_items(request_id, product_id, qty_requested) VALUES (?,?,?)');
      for (const it of items) ins.run(id, it.productId, it.qty);
      core.audit(user.id, 'solicitacao.rascunho_editado', 'request', id);
    });
  }

  function submitRequest(user, id) {
    return tx(() => {
      const r = getRequestRow(id);
      if (!r || r.requester_id !== user.id) throw new ServiceError('Solicitação não encontrada.', 404);
      if (r.status !== 'rascunho') throw new ServiceError('Esta solicitação já foi enviada.', 409);
      if (r.cost_center_id && !db.prepare('SELECT 1 FROM cost_centers WHERE id=? AND active=1').get(r.cost_center_id)) {
        throw new ServiceError('O centro de custo selecionado foi desativado. Edite o rascunho antes de enviar.', 422);
      }
      const rows = db.prepare('SELECT product_id, qty_requested FROM request_items WHERE request_id=?').all(id);
      if (!rows.length) throw new ServiceError('Inclua pelo menos um item antes de enviar.');
      for (const row of rows) {
        const p = stock.getProduct(row.product_id);
        if (!p || p.archived) {
          throw new ServiceError(`O item "${p ? p.name : row.product_id}" foi arquivado. Edite o rascunho e remova-o antes de enviar.`, 409);
        }
        stock.validateQty(p, row.qty_requested, `Quantidade de "${p.name}"`);
      }
      const n = rows.length;
      setStatus(r, 'enviado', user, 'Enviada para o almoxarifado', { submitted_at: nowIso() });
      core.notifyRoles(['almoxarife'], {
        type: 'solicitacao_nova',
        title: `Nova solicitação ${r.code}`,
        body: `${r.requester_name} enviou uma solicitação com ${n} ${n === 1 ? 'item' : 'itens'}${r.project ? ` (projeto ${r.project})` : ''}.`,
        link: `/solicitacoes/${id}`,
      });
      core.audit(user.id, 'solicitacao.enviada', 'request', id);
    });
  }

  // --------------------------------------------------------- almoxarifado
  function requireManager(user) {
    if (!['almoxarife', 'admin'].includes(user.role)) throw new ServiceError('Acesso negado.', 403);
  }

  function startReview(user, id) {
    requireManager(user);
    return tx(() => {
      const r = getRequestRow(id);
      if (!r) throw new ServiceError('Solicitação não encontrada.', 404);
      if (r.status !== 'enviado') throw new ServiceError('A análise só pode ser iniciada em solicitações enviadas.', 409);
      setStatus(r, 'em_analise', user, 'Análise iniciada', { reviewer_id: user.id });
      core.audit(user.id, 'solicitacao.em_analise', 'request', id);
    });
  }

  function requestClarification(user, id, message) {
    requireManager(user);
    const body = str(message, 1000);
    if (body.length < 3) throw new ServiceError('Escreva a dúvida para o solicitante.', 422, { message: 'Obrigatório.' });
    return tx(() => {
      const r = getRequestRow(id);
      if (!r) throw new ServiceError('Solicitação não encontrada.', 404);
      if (!OPEN_FOR_REVIEW.includes(r.status)) throw new ServiceError('Só é possível pedir esclarecimentos antes do aceite.', 409);
      db.prepare('INSERT INTO request_messages(request_id, user_id, kind, body, created_at) VALUES (?,?,?,?,?)').run(id, user.id, 'esclarecimento', body, nowIso());
      setStatus(r, 'em_analise', user, 'Esclarecimento solicitado', { needs_clarification: 1, reviewer_id: user.id });
      core.notify(r.requester_id, {
        type: 'solicitacao_esclarecimento',
        title: `Esclarecimento necessário em ${r.code}`,
        body: body,
        link: `/solicitacoes/${id}`,
      });
      core.audit(user.id, 'solicitacao.esclarecimento', 'request', id);
    });
  }

  function replyClarification(user, id, message) {
    const body = str(message, 1000);
    if (body.length < 2) throw new ServiceError('Escreva sua resposta.', 422, { message: 'Obrigatório.' });
    return tx(() => {
      const r = getRequestRow(id);
      if (!r || r.requester_id !== user.id) throw new ServiceError('Solicitação não encontrada.', 404);
      if (!OPEN_FOR_REVIEW.includes(r.status)) throw new ServiceError('Esta solicitação não aceita mais mensagens.', 409);
      db.prepare('INSERT INTO request_messages(request_id, user_id, kind, body, created_at) VALUES (?,?,?,?,?)').run(id, user.id, 'resposta', body, nowIso());
      db.prepare('UPDATE requests SET needs_clarification=0, updated_at=? WHERE id=?').run(nowIso(), id);
      const payload = { type: 'solicitacao_resposta', title: `Resposta do solicitante em ${r.code}`, body, link: `/solicitacoes/${id}` };
      if (r.reviewer_id) core.notify(r.reviewer_id, payload); else core.notifyRoles(['almoxarife'], payload);
      core.audit(user.id, 'solicitacao.resposta', 'request', id);
    });
  }

  /** Ajusta o estoque para que o total baixado de cada item seja igual ao alvo. */
  function syncRequestStock(r, user, targets, reasonLabel) {
    const items = db.prepare(`SELECT ri.*, COALESCE((SELECT -SUM(m.quantity) FROM stock_movements m WHERE m.request_id=ri.request_id AND m.product_id=ri.product_id),0) AS debited
                              FROM request_items ri WHERE ri.request_id=?`).all(r.id);
    // 1) valida tudo antes de mexer em qualquer saldo, para dar uma mensagem completa
    const shortages = [];
    for (const it of items) {
      const target = round(targets.get(it.id) ?? 0);
      const diff = round(target - it.debited);
      if (diff > EPS) {
        const p = stock.getProduct(it.product_id);
        if (p.quantity + EPS < diff) shortages.push(`${p.sku} — ${p.name}: disponível ${fmtQty(p.quantity)} ${p.unit_code}, necessário ${fmtQty(diff)} ${p.unit_code}`);
      }
    }
    if (shortages.length) throw new ServiceError('Saldo insuficiente para atender:\n• ' + shortages.join('\n• '), 409, { shortages });
    // 2) estornos primeiro, depois saídas
    const ordered = items.map((it) => ({ it, diff: round((targets.get(it.id) ?? 0) - it.debited) })).sort((a, b) => a.diff - b.diff);
    for (const { it, diff } of ordered) {
      if (Math.abs(diff) < EPS) continue;
      stock.applyMovement({
        productId: it.product_id,
        delta: -diff,
        type: diff > 0 ? 'saida' : 'estorno',
        userId: user.id,
        requestId: r.id,
        reason: `${reasonLabel} — ${r.code}`,
      });
    }
  }

  function parseApproved(r, items, quantities) {
    const targets = new Map();
    for (const it of items) {
      if (quantities && quantities[it.id] === undefined) throw new ServiceError(`Informe a quantidade aprovada de ${it.name}.`, 422);
      const q = quantities ? parseNumber(quantities[it.id]) : it.qty_requested;
      if (!Number.isFinite(q) || q < 0) throw new ServiceError(`Quantidade aprovada inválida para ${it.name}.`, 422);
      if (q > it.qty_requested + EPS) throw new ServiceError(`A quantidade aprovada de ${it.name} não pode exceder a solicitada (${fmtQty(it.qty_requested)}).`, 422);
      if (!it.allows_fraction && Math.abs(q - Math.round(q)) > EPS) throw new ServiceError(`${it.name} aceita apenas quantidades inteiras.`, 422);
      targets.set(it.id, round(q));
    }
    const total = [...targets.values()].reduce((a, b) => a + b, 0);
    if (total <= EPS) throw new ServiceError('Aprove ao menos um item, ou use "Recusar".', 422);
    const full = items.every((it) => Math.abs(targets.get(it.id) - it.qty_requested) < EPS);
    return { targets, full };
  }

  function itemsWithInfo(id) {
    return db.prepare(`SELECT ri.*, p.name, p.sku, u.allows_fraction FROM request_items ri JOIN products p ON p.id=ri.product_id
                       JOIN units u ON u.id=p.unit_id WHERE ri.request_id=?`).all(id);
  }

  /** Aceita integral (quantities omitido) ou parcialmente; baixa o estoque na mesma transação. */
  function acceptRequest(user, id, { quantities = null, notes = '' } = {}) {
    requireManager(user);
    return tx(() => {
      const r = getRequestRow(id);
      if (!r) throw new ServiceError('Solicitação não encontrada.', 404);
      if (!OPEN_FOR_REVIEW.includes(r.status)) throw new ServiceError(`Não é possível aceitar uma solicitação com status "${REQUEST_STATUS[r.status]}".`, 409);
      const items = itemsWithInfo(id);
      const { targets, full } = parseApproved(r, items, quantities);
      syncRequestStock(r, user, targets, 'Baixa por aceite da solicitação');
      const upd = db.prepare('UPDATE request_items SET qty_approved=? WHERE id=?');
      for (const it of items) upd.run(targets.get(it.id), it.id);
      const note = str(notes, 1000) || null;
      const to = full ? 'aceito' : 'parcial';
      setStatus(r, to, user, note || (full ? 'Aceito integralmente' : 'Aceito parcialmente'),
        { reviewer_id: user.id, reviewer_notes: note, needs_clarification: 0 });
      core.notify(r.requester_id, {
        type: full ? 'solicitacao_aceita' : 'solicitacao_parcial',
        title: full ? `Solicitação ${r.code} aceita` : `Solicitação ${r.code} aceita parcialmente`,
        body: (full ? 'Seu pedido foi aceito e está separado para retirada.' : 'Parte dos itens foi aprovada. Veja as quantidades liberadas.') + (note ? ` Observação: ${note}` : ''),
        link: `/solicitacoes/${id}`,
      });
      core.audit(user.id, full ? 'solicitacao.aceita' : 'solicitacao.aceita_parcial', 'request', id,
        { aprovado: Object.fromEntries(targets) });
    });
  }

  /** Altera as quantidades de um pedido já aceito, ajustando o estoque pela diferença. */
  function changeApproved(user, id, { quantities, reason }) {
    requireManager(user);
    const why = str(reason, 500);
    if (why.length < 5) throw new ServiceError('Informe o motivo da alteração (mínimo 5 caracteres).', 422, { reason: 'Obrigatório.' });
    return tx(() => {
      const r = getRequestRow(id);
      if (!r) throw new ServiceError('Solicitação não encontrada.', 404);
      if (!ACCEPTED.includes(r.status)) throw new ServiceError('Só é possível alterar pedidos aceitos e ainda não retirados.', 409);
      const items = itemsWithInfo(id);
      const { targets, full } = parseApproved(r, items, quantities);
      syncRequestStock(r, user, targets, 'Alteração de pedido aceito');
      const upd = db.prepare('UPDATE request_items SET qty_approved=? WHERE id=?');
      for (const it of items) upd.run(targets.get(it.id), it.id);
      setStatus(r, full ? 'aceito' : 'parcial', user, `Quantidades alteradas: ${why}`);
      core.notify(r.requester_id, { type: 'solicitacao_alterada', title: `Solicitação ${r.code} alterada`, body: why, link: `/solicitacoes/${id}` });
      core.audit(user.id, 'solicitacao.alterada', 'request', id, { motivo: why, aprovado: Object.fromEntries(targets) });
    });
  }

  function refuseRequest(user, id, reason) {
    requireManager(user);
    const why = str(reason, 1000);
    if (why.length < 3) throw new ServiceError('Informe o motivo da recusa.', 422, { reason: 'Obrigatório.' });
    return tx(() => {
      const r = getRequestRow(id);
      if (!r) throw new ServiceError('Solicitação não encontrada.', 404);
      if (!OPEN_FOR_REVIEW.includes(r.status)) throw new ServiceError(`Não é possível recusar uma solicitação com status "${REQUEST_STATUS[r.status]}".`, 409);
      setStatus(r, 'recusado', user, why, { reviewer_id: user.id, reviewer_notes: why, needs_clarification: 0 });
      core.notify(r.requester_id, { type: 'solicitacao_recusada', title: `Solicitação ${r.code} recusada`, body: `Motivo: ${why}`, link: `/solicitacoes/${id}` });
      core.audit(user.id, 'solicitacao.recusada', 'request', id, { motivo: why });
    });
  }

  function markDelivered(user, id, note) {
    requireManager(user);
    return tx(() => {
      const r = getRequestRow(id);
      if (!r) throw new ServiceError('Solicitação não encontrada.', 404);
      if (!ACCEPTED.includes(r.status)) throw new ServiceError('Só pedidos aceitos podem ser marcados como retirados.', 409);
      const n = str(note, 500) || 'Material retirado';
      setStatus(r, 'atendido', user, n);
      core.notify(r.requester_id, { type: 'solicitacao_atendida', title: `Solicitação ${r.code} atendida`, body: n, link: `/solicitacoes/${id}` });
      core.audit(user.id, 'solicitacao.retirada', 'request', id);
    });
  }

  /**
   * Cancelamento:
   *  - solicitante: os próprios pedidos em rascunho, enviados ou em análise;
   *  - almoxarife/admin: também pedidos aceitos não retirados — o estoque baixado é estornado.
   */
  function cancelRequest(user, id, reason) {
    const why = str(reason, 500);
    return tx(() => {
      const r = getRequestRow(id);
      if (!r || !canSee(user, r)) throw new ServiceError('Solicitação não encontrada.', 404);
      const isOwner = r.requester_id === user.id;
      const isManager = ['almoxarife', 'admin'].includes(user.role);
      if (['rascunho', 'enviado', 'em_analise'].includes(r.status)) {
        if (!isOwner && !isManager) throw new ServiceError('Acesso negado.', 403);
      } else if (ACCEPTED.includes(r.status)) {
        if (!isManager) throw new ServiceError('Este pedido já foi aceito. Peça ao almoxarifado para cancelá-lo.', 403);
        if (why.length < 5) throw new ServiceError('Informe o motivo do cancelamento (mínimo 5 caracteres).', 422, { reason: 'Obrigatório.' });
        const zero = new Map(db.prepare('SELECT id FROM request_items WHERE request_id=?').all(id).map((x) => [x.id, 0]));
        syncRequestStock(r, user, zero, 'Estorno por cancelamento');
      } else {
        throw new ServiceError(`Não é possível cancelar uma solicitação com status "${REQUEST_STATUS[r.status]}".`, 409);
      }
      const prevStatus = r.status;
      const wasAccepted = ACCEPTED.includes(prevStatus);
      setStatus(r, 'cancelado', user, why || 'Cancelada', { needs_clarification: 0 });
      if (!isOwner) core.notify(r.requester_id, { type: 'solicitacao_cancelada', title: `Solicitação ${r.code} cancelada`, body: why || null, link: `/solicitacoes/${id}` });
      else if (prevStatus !== 'rascunho') {
        core.notifyRoles(['almoxarife'], { type: 'solicitacao_cancelada', title: `Solicitação ${r.code} cancelada pelo solicitante`, body: why || null, link: `/solicitacoes/${id}` });
      }
      core.audit(user.id, 'solicitacao.cancelada', 'request', id, { motivo: why, estornada: wasAccepted });
    });
  }

  function deleteDraft(user, id) {
    return tx(() => {
      const r = getRequestRow(id);
      if (!r || r.requester_id !== user.id) throw new ServiceError('Solicitação não encontrada.', 404);
      if (r.status !== 'rascunho') throw new ServiceError('Só rascunhos podem ser excluídos.', 409);
      db.prepare('DELETE FROM requests WHERE id=?').run(id);
      core.audit(user.id, 'solicitacao.rascunho_excluido', 'request', id);
    });
  }

  return {
    getRequest, getRequestRow, createRequest, updateDraft, submitRequest, startReview, requestClarification, replyClarification,
    acceptRequest, changeApproved, refuseRequest, markDelivered, cancelRequest, deleteDraft,
  };
};
