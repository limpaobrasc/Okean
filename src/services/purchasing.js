'use strict';
/** Alertas de reposição, pedidos de compra e recebimento de mercadorias. */
const { ServiceError, round, nowIso, str, parseNumber, parseMoneyToCents, fmtQty, EPS, isValidIsoDate } = require('../util');
const { ALERT_STATUS, ALERT_OPEN, can } = require('../constants');

// Transições manuais permitidas. "recebido" é definido pelo recebimento do pedido de compra.
const ALERT_TRANSITIONS = {
  aberto: ['em_cotacao', 'encerrado'],
  em_cotacao: ['aberto', 'encerrado'],
  pedido_realizado: ['encerrado'],
  recebido: ['encerrado'],
  encerrado: [],
};

module.exports = function purchasing(db, core, stock) {
  const { tx } = stock;

  function getAlert(id) {
    const a = db.prepare(`SELECT a.*, p.sku, p.name AS product_name, p.quantity AS current_qty, p.supplier_id AS product_supplier_id,
                                 u.code AS unit_code, s.name AS supplier_name
                          FROM replenishment_alerts a JOIN products p ON p.id=a.product_id JOIN units u ON u.id=p.unit_id
                          LEFT JOIN suppliers s ON s.id=a.supplier_id WHERE a.id=?`).get(id);
    if (!a) throw new ServiceError('Alerta não encontrado.', 404);
    a.orders = db.prepare(`SELECT po.*, s.name AS supplier_name FROM purchase_orders po LEFT JOIN suppliers s ON s.id=po.supplier_id
                           WHERE po.alert_id=? ORDER BY po.created_at DESC`).all(id);
    return a;
  }

  function setAlertStatus(user, id, to, notes) {
    if (!ALERT_STATUS[to]) throw new ServiceError('Status inválido.');
    return tx(() => {
      const a = db.prepare('SELECT * FROM replenishment_alerts WHERE id=?').get(id);
      if (!a) throw new ServiceError('Alerta não encontrado.', 404);
      if (!ALERT_TRANSITIONS[a.status].includes(to))
        throw new ServiceError(`Não é possível mudar de "${ALERT_STATUS[a.status]}" para "${ALERT_STATUS[to]}".`
          + (to === 'pedido_realizado' ? ' Registre o pedido de compra para avançar.' : '')
          + (to === 'recebido' ? ' Registre o recebimento no pedido de compra.' : ''), 409);
      if (to === 'encerrado' && a.status === 'pedido_realizado') {
        const pending = db.prepare("SELECT COUNT(*) c FROM purchase_orders WHERE alert_id=? AND status IN ('aberto','parcial')").get(id).c;
        if (pending) throw new ServiceError('Há pedido de compra em aberto para este alerta. Receba ou cancele o pedido antes de encerrar.', 409);
      }
      const n = str(notes, 1000);
      db.prepare(`UPDATE replenishment_alerts SET status=?, notes=COALESCE(?, notes), updated_at=?, closed_at=? WHERE id=?`)
        .run(to, n || null, nowIso(), to === 'encerrado' ? nowIso() : null, id);
      // Ao encerrar manualmente, um novo alerta só surge na próxima saída/ajuste que mantenha o saldo no mínimo.
      core.audit(user.id, 'alerta.status', 'replenishment_alert', id, { de: a.status, para: to, obs: n || undefined });
    });
  }

  function parsePO(input, { partial = false } = {}) {
    const errors = {};
    const d = {
      reference: str(input.reference, 60),
      supplier_id: Number(input.supplier_id) || null,
      qty_ordered: parseNumber(input.qty_ordered),
      expected_date: str(input.expected_date, 10) || null,
      notes: str(input.notes, 1000) || null,
    };
    if (!d.reference) errors.reference = 'Informe o número/referência do pedido de compra.';
    if (!Number.isFinite(d.qty_ordered) || d.qty_ordered <= 0) errors.qty_ordered = 'Quantidade deve ser maior que zero.';
    if (d.expected_date && !isValidIsoDate(d.expected_date)) errors.expected_date = 'Data inválida.';
    if (d.supplier_id && !db.prepare('SELECT 1 FROM suppliers WHERE id=?').get(d.supplier_id)) errors.supplier_id = 'Fornecedor inválido.';
    try { d.unit_cost_cents = parseMoneyToCents(input.unit_cost); } catch { errors.unit_cost = 'Valor inválido.'; }
    if (Object.keys(errors).length && !partial) throw new ServiceError('Verifique os campos destacados.', 422, errors);
    return d;
  }

  function createPurchaseOrder(user, input) {
    return tx(() => {
      const d = parsePO(input);
      if (!can(user, 'stock.cost')) d.unit_cost_cents = null;
      let productId = Number(input.product_id);
      const alertId = Number(input.alert_id) || null;
      let alert = null;
      if (alertId) {
        alert = db.prepare('SELECT * FROM replenishment_alerts WHERE id=?').get(alertId);
        if (!alert) throw new ServiceError('Alerta não encontrado.', 404);
        if (!['aberto', 'em_cotacao', 'pedido_realizado'].includes(alert.status)) throw new ServiceError('Este alerta já foi concluído.', 409);
        productId = alert.product_id;
      }
      const p = stock.requireProduct(productId);
      if (p.archived) throw new ServiceError('Produto arquivado: reative-o antes de registrar pedido de compra.', 409);
      d.qty_ordered = stock.validateQty(p, d.qty_ordered);
      const ts = nowIso();
      const id = db.prepare(`INSERT INTO purchase_orders(reference, product_id, supplier_id, alert_id, qty_ordered, unit_cost_cents, expected_date, notes, created_by, created_at, updated_at)
                             VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(d.reference, productId, d.supplier_id || p.supplier_id, alertId, d.qty_ordered, d.unit_cost_cents, d.expected_date, d.notes, user.id, ts, ts).lastInsertRowid;
      if (alert && alert.status !== 'pedido_realizado') {
        db.prepare("UPDATE replenishment_alerts SET status='pedido_realizado', updated_at=? WHERE id=?").run(ts, alertId);
      }
      core.notifyRoles(['almoxarife'], {
        type: 'compra_registrada',
        title: `Pedido de compra ${d.reference} registrado`,
        body: `${fmtQty(d.qty_ordered)} ${p.unit_code} de ${p.name}${d.expected_date ? `, previsão ${d.expected_date.split('-').reverse().join('/')}` : ''}.`,
        link: `/compras/pedidos/${id}`,
      }, { exceptUserId: user.id });
      core.audit(user.id, 'compra.criada', 'purchase_order', id, { referencia: d.reference, alerta: alertId, qtd: d.qty_ordered });
      return id;
    });
  }

  function getPurchaseOrder(id) {
    const po = db.prepare(`SELECT po.*, p.sku, p.name AS product_name, u.code AS unit_code, u.allows_fraction, s.name AS supplier_name, cu.name AS created_by_name
                           FROM purchase_orders po JOIN products p ON p.id=po.product_id JOIN units u ON u.id=p.unit_id
                           LEFT JOIN suppliers s ON s.id=po.supplier_id LEFT JOIN users cu ON cu.id=po.created_by WHERE po.id=?`).get(id);
    if (!po) throw new ServiceError('Pedido de compra não encontrado.', 404);
    po.receipts = db.prepare(`SELECT m.*, u.name AS user_name, s.name AS supplier_name FROM stock_movements m LEFT JOIN users u ON u.id=m.user_id
                              LEFT JOIN suppliers s ON s.id=m.supplier_id WHERE m.purchase_order_id=? ORDER BY m.created_at`).all(id);
    return po;
  }

  function updatePurchaseOrder(user, id, input) {
    const d = parsePO(input);
    return tx(() => {
      const po = getPurchaseOrder(id);
      if (!can(user, 'stock.cost')) d.unit_cost_cents = po.unit_cost_cents;
      if (!['aberto', 'parcial'].includes(po.status)) throw new ServiceError('Pedido concluído ou cancelado não pode ser alterado.', 409);
      const p = stock.requireProduct(po.product_id);
      d.qty_ordered = stock.validateQty(p, d.qty_ordered);
      if (d.qty_ordered + EPS < po.qty_received) throw new ServiceError(`A quantidade pedida não pode ser menor que a já recebida (${fmtQty(po.qty_received)}).`, 422);
      const status = d.qty_ordered - po.qty_received <= EPS ? 'recebido' : po.status;
      db.prepare('UPDATE purchase_orders SET reference=?, supplier_id=?, qty_ordered=?, unit_cost_cents=?, expected_date=?, notes=?, status=?, updated_at=? WHERE id=?')
        .run(d.reference, d.supplier_id, d.qty_ordered, d.unit_cost_cents, d.expected_date, d.notes, status, nowIso(), id);
      if (status === 'recebido') finishAlert(po.alert_id);
      core.audit(user.id, 'compra.editada', 'purchase_order', id, d);
    });
  }

  function cancelPurchaseOrder(user, id, reason) {
    const why = str(reason, 500);
    if (why.length < 3) throw new ServiceError('Informe o motivo do cancelamento.', 422);
    return tx(() => {
      const po = getPurchaseOrder(id);
      if (!['aberto', 'parcial'].includes(po.status)) throw new ServiceError('Este pedido não pode ser cancelado.', 409);
      db.prepare("UPDATE purchase_orders SET status='cancelado', notes=TRIM(COALESCE(notes,'') || ' [Cancelado: ' || ? || ']'), updated_at=? WHERE id=?").run(why, nowIso(), id);
      if (po.alert_id) {
        const others = db.prepare("SELECT COUNT(*) c FROM purchase_orders WHERE alert_id=? AND status IN ('aberto','parcial','recebido') AND id<>?").get(po.alert_id, id).c;
        const a = db.prepare('SELECT status FROM replenishment_alerts WHERE id=?').get(po.alert_id);
        if (!others && a.status === 'pedido_realizado')
          db.prepare("UPDATE replenishment_alerts SET status='em_cotacao', updated_at=? WHERE id=?").run(nowIso(), po.alert_id);
      }
      core.audit(user.id, 'compra.cancelada', 'purchase_order', id, { motivo: why });
    });
  }

  function finishAlert(alertId) {
    if (!alertId) return;
    const pending = db.prepare("SELECT COUNT(*) c FROM purchase_orders WHERE alert_id=? AND status IN ('aberto','parcial')").get(alertId).c;
    if (pending) return;
    db.prepare("UPDATE replenishment_alerts SET status='recebido', updated_at=? WHERE id=? AND status IN ('aberto','em_cotacao','pedido_realizado')")
      .run(nowIso(), alertId);
  }

  /** Registra a chegada de mercadorias: entrada no estoque + vínculo ao pedido de compra. */
  function receivePurchaseOrder(user, id, input) {
    return tx(() => {
      const po = getPurchaseOrder(id);
      if (!['aberto', 'parcial'].includes(po.status)) throw new ServiceError('Este pedido não está aguardando entrega.', 409);
      const p = stock.requireProduct(po.product_id);
      const qty = stock.validateQty(p, parseNumber(input.quantity), 'Quantidade recebida');
      const remaining = round(po.qty_ordered - po.qty_received);
      if (qty > remaining + EPS && input.allow_excess !== '1')
        throw new ServiceError(`Quantidade maior que o saldo pendente do pedido (${fmtQty(remaining)} ${po.unit_code}). Marque "aceitar excedente" se for o caso.`, 422);
      const inputSupplierId = Number(input.supplier_id) || null;
      if (inputSupplierId && !db.prepare('SELECT 1 FROM suppliers WHERE id=?').get(inputSupplierId)) {
        throw new ServiceError('Fornecedor inválido.', 422, { supplier_id: 'Fornecedor inválido.' });
      }
      const supplierId = inputSupplierId || po.supplier_id;
      const doc = str(input.document_ref, 80) || null;
      const receivedDate = str(input.received_date, 10);
      if (receivedDate && !isValidIsoDate(receivedDate)) {
        throw new ServiceError('Data de recebimento inválida.', 422, { received_date: 'Data inválida.' });
      }
      const dateNote = receivedDate ? ` em ${receivedDate.split('-').reverse().join('/')}` : '';
      const movId = stock.applyMovement({
        productId: po.product_id, delta: qty, type: 'entrada', userId: user.id, purchaseOrderId: id, supplierId,
        documentRef: doc || po.reference,
        reason: `Recebimento do pedido de compra ${po.reference}${dateNote}${doc ? ` (NF ${doc})` : ''}`,
      });
      const newReceived = round(po.qty_received + qty);
      const status = newReceived + EPS >= po.qty_ordered ? 'recebido' : 'parcial';
      db.prepare('UPDATE purchase_orders SET qty_received=?, status=?, updated_at=? WHERE id=?').run(newReceived, status, nowIso(), id);
      if (status === 'recebido') finishAlert(po.alert_id);
      // Se, mesmo após a entrada, o saldo continuar no mínimo, um novo alerta pode ser aberto (o anterior foi concluído).
      stock.checkReplenishment(po.product_id);
      core.notifyRoles(['almoxarife', 'comprador'], {
        type: 'compra_recebida',
        title: `Mercadoria recebida: ${p.name}`,
        body: `${fmtQty(qty)} ${p.unit_code} lançados no estoque (pedido ${po.reference}).`,
        link: `/compras/pedidos/${id}`,
      }, { exceptUserId: user.id });
      core.audit(user.id, 'compra.recebimento', 'purchase_order', id, { qtd: qty, movimento: movId, nf: doc });
      return movId;
    });
  }

  return { getAlert, setAlertStatus, createPurchaseOrder, getPurchaseOrder, updatePurchaseOrder, cancelPurchaseOrder, receivePurchaseOrder, ALERT_TRANSITIONS, ALERT_OPEN };
};
