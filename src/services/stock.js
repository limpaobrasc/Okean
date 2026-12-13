'use strict';
/**
 * Produtos, movimentações de estoque e alertas de reposição.
 *
 * Toda alteração de saldo passa por applyMovement(), que:
 *  - roda dentro de uma transação (o chamador abre com tx());
 *  - recusa qualquer operação que deixaria o saldo negativo;
 *  - grava a movimentação com o saldo resultante;
 *  - verifica o estoque mínimo e cria alerta de reposição quando necessário.
 * O banco também tem CHECK (quantity >= 0) como última barreira.
 */
const { ServiceError, round, nowIso, str, parseNumber, parseMoneyToCents, fmtQty, EPS } = require('../util');
const { ALERT_OPEN, can } = require('../constants');

module.exports = function stock(db, core) {
  /** Executa fn numa transação com trava de escrita imediata (BEGIN IMMEDIATE). */
  function tx(fn) {
    if (db.inTransaction) return fn();
    return db.transaction(fn).immediate();
  }

  const getProduct = (id) => db.prepare(`
    SELECT p.*, c.name AS category_name, u.code AS unit_code, u.name AS unit_name, u.allows_fraction,
           s.name AS supplier_name
    FROM products p
    JOIN categories c ON c.id = p.category_id
    JOIN units u ON u.id = p.unit_id
    LEFT JOIN suppliers s ON s.id = p.supplier_id
    WHERE p.id = ?`).get(id);

  function requireProduct(id) {
    const p = getProduct(id);
    if (!p) throw new ServiceError('Produto não encontrado.', 404);
    return p;
  }

  function validateQty(p, qty, label = 'Quantidade') {
    if (!Number.isFinite(qty) || qty <= 0) throw new ServiceError(`${label} deve ser maior que zero.`);
    if (!p.allows_fraction && Math.abs(qty - Math.round(qty)) > EPS)
      throw new ServiceError(`${label} de "${p.name}" deve ser um número inteiro (unidade: ${p.unit_name}).`);
    return round(qty);
  }

  // ---------------------------------------------------------------- movimentos
  function applyMovement({ productId, delta, type, userId, reason = null, requestId = null,
    purchaseOrderId = null, supplierId = null, documentRef = null, fromLocation = null, toLocation = null }) {
    if (!db.inTransaction) throw new Error('applyMovement deve ser chamado dentro de uma transação');
    const p = requireProduct(productId);
    delta = round(delta);
    const newQty = round(p.quantity + delta);
    if (newQty < -EPS) {
      throw new ServiceError(
        `Saldo insuficiente de ${p.sku} — ${p.name}: disponível ${fmtQty(p.quantity)} ${p.unit_code}, necessário ${fmtQty(-delta)} ${p.unit_code}.`, 409);
    }
    const ts = nowIso();
    // Atualização condicional: só grava se o saldo lido ainda for o mesmo.
    const upd = db.prepare('UPDATE products SET quantity=?, updated_at=? WHERE id=? AND quantity=?')
      .run(Math.max(0, newQty), ts, productId, p.quantity);
    if (upd.changes !== 1) throw new ServiceError('O saldo foi alterado por outra operação. Tente novamente.', 409);
    const info = db.prepare(`INSERT INTO stock_movements
      (product_id, type, quantity, balance_after, reason, user_id, request_id, purchase_order_id, supplier_id,
       document_ref, from_location, to_location, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(productId, type, delta, Math.max(0, newQty), reason, userId || null, requestId, purchaseOrderId, supplierId,
        documentRef, fromLocation, toLocation, ts);
    if (delta < 0 || type === 'ajuste') checkReplenishment(productId);
    return info.lastInsertRowid;
  }

  // -------------------------------------------------------------- reposição
  function suggestedQty(p) {
    if (p.reorder_qty) return p.reorder_qty;
    const factor = parseNumber(core.getSetting('reorder_factor')) || 2;
    let q = round(p.min_stock * factor - p.quantity);
    if (q < p.min_stock) q = p.min_stock;
    if (!p.allows_fraction) q = Math.ceil(q);
    return Math.max(q, 1);
  }

  /**
   * Cria alerta se saldo <= mínimo e não houver alerta aberto para o produto.
   * Estoque mínimo 0 significa "sem controle de reposição".
   */
  function checkReplenishment(productId) {
    const p = getProduct(productId);
    if (!p || p.archived || p.min_stock <= 0) return null;
    if (p.quantity > p.min_stock + EPS) return null;
    const open = db.prepare(`SELECT id FROM replenishment_alerts WHERE product_id=? AND status IN (${ALERT_OPEN.map(() => '?').join(',')})`)
      .get(productId, ...ALERT_OPEN);
    if (open) return null;
    const qty = suggestedQty(p);
    let id;
    try {
      id = db.prepare(`INSERT INTO replenishment_alerts(product_id, status, balance_at_creation, min_stock, suggested_qty, supplier_id, created_at, updated_at)
                       VALUES (?, 'aberto', ?, ?, ?, ?, ?, ?)`)
        .run(productId, p.quantity, p.min_stock, qty, p.supplier_id, nowIso(), nowIso()).lastInsertRowid;
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) return null; // outro processo criou primeiro
      throw e;
    }
    core.notifyRoles(['almoxarife', 'comprador'], {
      type: 'reposicao',
      title: `Reposição necessária: ${p.name}`,
      body: `${p.sku} está com ${fmtQty(p.quantity)} ${p.unit_code} (mínimo ${fmtQty(p.min_stock)}). Sugestão de compra: ${fmtQty(qty)} ${p.unit_code}${p.supplier_name ? ` — fornecedor ${p.supplier_name}` : ''}.`,
      link: `/compras/alertas/${id}`,
    });
    core.audit(null, 'alerta.criado', 'replenishment_alert', id, { product_id: productId, saldo: p.quantity, minimo: p.min_stock });
    return id;
  }

  // ---------------------------------------------------------------- produtos
  function parseProductInput(input, { isNew }) {
    const errors = {};
    const data = {
      sku: str(input.sku, 40).toUpperCase(),
      name: str(input.name, 120),
      description: str(input.description, 2000) || null,
      category_id: Number(input.category_id) || null,
      unit_id: Number(input.unit_id) || null,
      location: str(input.location, 60) || null,
      supplier_id: Number(input.supplier_id) || null,
      min_stock: parseNumber(input.min_stock === '' || input.min_stock == null ? '0' : input.min_stock),
      reorder_qty: input.reorder_qty === '' || input.reorder_qty == null ? null : parseNumber(input.reorder_qty),
      lead_time_days: input.lead_time_days === '' || input.lead_time_days == null ? null : parseNumber(input.lead_time_days),
    };
    if (!data.sku) errors.sku = 'Informe o código/SKU.';
    else if (!/^[A-Z0-9._\-/]+$/.test(data.sku)) errors.sku = 'Use apenas letras, números e - _ . /';
    if (!data.name) errors.name = 'Informe o nome.';
    if (!data.category_id || !db.prepare('SELECT 1 FROM categories WHERE id=?').get(data.category_id)) errors.category_id = 'Selecione a categoria.';
    if (!data.unit_id || !db.prepare('SELECT 1 FROM units WHERE id=?').get(data.unit_id)) errors.unit_id = 'Selecione a unidade.';
    if (data.supplier_id && !db.prepare('SELECT 1 FROM suppliers WHERE id=?').get(data.supplier_id)) errors.supplier_id = 'Fornecedor inválido.';
    if (!Number.isFinite(data.min_stock) || data.min_stock < 0) errors.min_stock = 'Estoque mínimo deve ser zero ou maior.';
    if (data.reorder_qty !== null && (!Number.isFinite(data.reorder_qty) || data.reorder_qty <= 0)) errors.reorder_qty = 'Lote de compra deve ser maior que zero.';
    if (data.lead_time_days !== null && (!Number.isInteger(data.lead_time_days) || data.lead_time_days < 0)) errors.lead_time_days = 'Prazo deve ser um número inteiro de dias.';
    try { data.cost_cents = parseMoneyToCents(input.cost); } catch { errors.cost = 'Custo inválido.'; }
    if (isNew) {
      data.initial_qty = input.initial_qty === '' || input.initial_qty == null ? 0 : parseNumber(input.initial_qty);
      if (!Number.isFinite(data.initial_qty) || data.initial_qty < 0) errors.initial_qty = 'Saldo inicial deve ser zero ou maior.';
    }
    if (data.unit_id && !errors.unit_id) {
      const unit = db.prepare('SELECT * FROM units WHERE id=?').get(data.unit_id);
      const intOnly = (v) => v === null || v === undefined || !Number.isFinite(v) || Math.abs(v - Math.round(v)) < EPS;
      if (!unit.allows_fraction) {
        if (!intOnly(data.min_stock)) errors.min_stock = `A unidade "${unit.name}" não aceita frações.`;
        if (!intOnly(data.reorder_qty)) errors.reorder_qty = `A unidade "${unit.name}" não aceita frações.`;
        if (isNew && !intOnly(data.initial_qty)) errors.initial_qty = `A unidade "${unit.name}" não aceita frações.`;
      }
    }
    if (Object.keys(errors).length) throw new ServiceError('Verifique os campos destacados.', 422, errors);
    return data;
  }

  function createProduct(user, input) {
    return tx(() => {
      const d = parseProductInput(input, { isNew: true });
      if (!can(user, 'stock.cost')) d.cost_cents = null;
      if (db.prepare('SELECT 1 FROM products WHERE sku=?').get(d.sku))
        throw new ServiceError('Verifique os campos destacados.', 422, { sku: 'Já existe um produto com este código.' });
      const ts = nowIso();
      const id = db.prepare(`INSERT INTO products(sku,name,description,category_id,unit_id,location,supplier_id,cost_cents,quantity,min_stock,reorder_qty,lead_time_days,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?)`)
        .run(d.sku, d.name, d.description, d.category_id, d.unit_id, d.location, d.supplier_id, d.cost_cents,
          d.min_stock, d.reorder_qty, d.lead_time_days, ts, ts).lastInsertRowid;
      if (d.initial_qty > 0) {
        applyMovement({ productId: id, delta: d.initial_qty, type: 'entrada', userId: user.id, reason: 'Saldo inicial no cadastro', supplierId: d.supplier_id });
      }
      checkReplenishment(id);
      core.audit(user.id, 'produto.criado', 'product', id, { sku: d.sku, saldo_inicial: d.initial_qty });
      return id;
    });
  }

  function updateProduct(user, id, input) {
    return tx(() => {
      const d = parseProductInput(input, { isNew: false });
      const before = requireProduct(id);
      if (!can(user, 'stock.cost')) d.cost_cents = before.cost_cents;
      if (db.prepare('SELECT 1 FROM products WHERE sku=? AND id<>?').get(d.sku, id))
        throw new ServiceError('Verifique os campos destacados.', 422, { sku: 'Já existe um produto com este código.' });
      if (before.unit_id !== d.unit_id) {
        const unit = db.prepare('SELECT * FROM units WHERE id=?').get(d.unit_id);
        if (!unit.allows_fraction && Math.abs(before.quantity - Math.round(before.quantity)) > EPS)
          throw new ServiceError('Verifique os campos destacados.', 422, { unit_id: 'O saldo atual é fracionado; esta unidade não aceita frações.' });
      }
      db.prepare(`UPDATE products SET sku=?,name=?,description=?,category_id=?,unit_id=?,location=?,supplier_id=?,cost_cents=?,
                  min_stock=?,reorder_qty=?,lead_time_days=?,updated_at=? WHERE id=?`)
        .run(d.sku, d.name, d.description, d.category_id, d.unit_id, d.location, d.supplier_id, d.cost_cents,
          d.min_stock, d.reorder_qty, d.lead_time_days, nowIso(), id);
      const changed = {};
      for (const k of ['sku', 'name', 'category_id', 'unit_id', 'location', 'supplier_id', 'cost_cents', 'min_stock', 'reorder_qty', 'lead_time_days'])
        if (before[k] !== d[k]) changed[k] = { de: before[k], para: d[k] };
      if (before.location !== d.location) {
        applyMovement({ productId: id, delta: 0, type: 'transferencia', userId: user.id, reason: 'Alteração de localização no cadastro', fromLocation: before.location, toLocation: d.location });
      }
      checkReplenishment(id);
      core.audit(user.id, 'produto.editado', 'product', id, changed);
    });
  }

  function setArchived(user, id, archived) {
    return tx(() => {
      requireProduct(id);
      db.prepare('UPDATE products SET archived=?, updated_at=? WHERE id=?').run(archived ? 1 : 0, nowIso(), id);
      core.audit(user.id, archived ? 'produto.arquivado' : 'produto.reativado', 'product', id);
      if (!archived) checkReplenishment(id);
    });
  }

  // ---------------------------------------------------- movimentações manuais
  function manualMovement(user, productId, input) {
    const kind = str(input.kind, 20);
    const reason = str(input.reason, 500);
    const documentRef = str(input.document_ref, 80) || null;
    return tx(() => {
      const p = requireProduct(productId);
      if (p.archived) throw new ServiceError('Produto arquivado: reative-o antes de movimentar.');
      let id;
      if (kind === 'entrada') {
        const qty = validateQty(p, parseNumber(input.quantity));
        const supplierId = Number(input.supplier_id) || null;
        if (supplierId && !db.prepare('SELECT 1 FROM suppliers WHERE id=?').get(supplierId)) {
          throw new ServiceError('Fornecedor inválido.', 422, { supplier_id: 'Fornecedor inválido.' });
        }
        id = applyMovement({ productId, delta: qty, type: 'entrada', userId: user.id, reason: reason || 'Entrada manual', supplierId, documentRef });
      } else if (kind === 'saida') {
        const qty = validateQty(p, parseNumber(input.quantity));
        if (reason.length < 3) throw new ServiceError('Informe o motivo da saída.', 422, { reason: 'Obrigatório.' });
        id = applyMovement({ productId, delta: -qty, type: 'saida', userId: user.id, reason, documentRef });
      } else if (kind === 'ajuste') {
        const counted = parseNumber(input.new_quantity);
        if (!Number.isFinite(counted) || counted < 0) throw new ServiceError('Informe o saldo contado (zero ou maior).', 422, { new_quantity: 'Inválido.' });
        if (!p.allows_fraction && Math.abs(counted - Math.round(counted)) > EPS) throw new ServiceError('Esta unidade não aceita frações.', 422, { new_quantity: 'Use número inteiro.' });
        if (reason.length < 5) throw new ServiceError('Ajustes manuais exigem justificativa (mínimo 5 caracteres).', 422, { reason: 'Justificativa obrigatória.' });
        const delta = round(counted - p.quantity);
        if (Math.abs(delta) < EPS) throw new ServiceError('O saldo informado é igual ao atual; nenhum ajuste necessário.');
        id = applyMovement({ productId, delta, type: 'ajuste', userId: user.id, reason, documentRef });
      } else if (kind === 'transferencia') {
        const to = str(input.to_location, 60);
        if (!to) throw new ServiceError('Informe a nova localização.', 422, { to_location: 'Obrigatório.' });
        if (to === p.location) throw new ServiceError('A nova localização é igual à atual.', 422, { to_location: 'Informe um local diferente do atual.' });
        db.prepare('UPDATE products SET location=?, updated_at=? WHERE id=?').run(to, nowIso(), productId);
        id = applyMovement({ productId, delta: 0, type: 'transferencia', userId: user.id,
          reason: reason || `Transferência de ${fmtQty(p.quantity)} ${p.unit_code}`, fromLocation: p.location, toLocation: to, documentRef });
      } else {
        throw new ServiceError('Tipo de movimentação inválido.');
      }
      core.audit(user.id, `estoque.${kind}`, 'product', productId, { movimento: id });
      return id;
    });
  }

  return { tx, getProduct, requireProduct, validateQty, applyMovement, checkReplenishment, suggestedQty, createProduct, updateProduct, setArchived, manualMovement };
};
