'use strict';
/**
 * Relatório mensal de materiais recebidos por embarcação.
 *
 * Base: movimentações de estoque ligadas a solicitações (saídas pelo aceite e
 * estornos por cancelamento/alteração), lançadas dentro do mês (fuso de São Paulo).
 * Quantidade recebida = saídas − estornos do mês. Assim o relatório mostra o que
 * de fato saiu do almoxarifado para cada casco, e não o que foi apenas pedido.
 * Valores usam o custo unitário ATUAL do produto (estimativa).
 */
const { ServiceError, round, EPS } = require('../util');

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** "2026-12" -> { start, end, label } com limites em UTC equivalentes à meia-noite de São Paulo (UTC−3). */
function monthRange(mes) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(mes || ''));
  if (!m) throw new ServiceError('Mês inválido. Use o formato AAAA-MM.', 422);
  const y = Number(m[1]); const mo = Number(m[2]);
  if (mo < 1 || mo > 12 || y < 2000 || y > 2100) throw new ServiceError('Mês inválido.', 422);
  const start = new Date(Date.UTC(y, mo - 1, 1, 3)).toISOString();
  const end = new Date(Date.UTC(y, mo, 1, 3)).toISOString();
  const prev = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  return { mes: `${m[1]}-${m[2]}`, start, end, label: `${MONTHS[mo - 1]} de ${y}`, prev, next };
}

function currentMonth(now = new Date()) {
  const sp = new Date(now.getTime() - 3 * 3600e3);
  return `${sp.getUTCFullYear()}-${String(sp.getUTCMonth() + 1).padStart(2, '0')}`;
}

module.exports = function vesselReport(db) {
  /** Linhas por embarcação × produto no mês (vessel_id null = sem embarcação). */
  function itemRows(range, vesselId) {
    const params = [range.start, range.end];
    let vesselFilter = '';
    if (vesselId === 0) vesselFilter = 'AND r.vessel_id IS NULL';
    else if (vesselId) { vesselFilter = 'AND r.vessel_id = ?'; params.push(vesselId); }
    const rows = db.prepare(`
      WITH per_req AS (
        SELECT r.vessel_id, m.request_id, m.product_id, -SUM(m.quantity) AS qty
        FROM stock_movements m
        JOIN requests r ON r.id = m.request_id
        WHERE m.type IN ('saida','estorno') AND m.created_at >= ? AND m.created_at < ? ${vesselFilter}
        GROUP BY r.vessel_id, m.request_id, m.product_id
      )
      SELECT pr.vessel_id, v.code AS vessel_code, v.name AS vessel_name,
             p.id AS product_id, p.sku, p.name, c.name AS category_name, u.code AS unit_code, u.name AS unit_name,
             p.cost_cents,
             SUM(pr.qty) AS qty,
             COUNT(DISTINCT CASE WHEN pr.qty > 0 THEN pr.request_id END) AS requests
      FROM per_req pr
      JOIN products p ON p.id = pr.product_id
      JOIN categories c ON c.id = p.category_id
      JOIN units u ON u.id = p.unit_id
      LEFT JOIN vessels v ON v.id = pr.vessel_id
      GROUP BY pr.vessel_id, p.id
      HAVING ABS(SUM(pr.qty)) > 1e-9
      ORDER BY (pr.vessel_id IS NULL), v.code, p.name
    `).all(...params);
    return rows.map((r) => ({ ...r, qty: round(r.qty), value_cents: r.cost_cents == null ? null : Math.round(r.cost_cents * r.qty) }));
  }

  function summarize(rows) {
    const map = new Map();
    for (const r of rows) {
      const key = r.vessel_id == null ? 0 : r.vessel_id;
      if (!map.has(key)) {
        map.set(key, { vessel_id: r.vessel_id, vessel_code: r.vessel_code, vessel_name: r.vessel_name,
          products: 0, units: {}, value_cents: 0, missing_cost: 0 });
      }
      const s = map.get(key);
      if (r.qty > EPS) s.products += 1;
      s.units[r.unit_code] = round((s.units[r.unit_code] || 0) + r.qty);
      if (r.value_cents == null) s.missing_cost += 1; else s.value_cents += r.value_cents;
    }
    return map;
  }

  /** Relatório do mês: resumo por embarcação e, opcionalmente, os itens de uma delas. */
  function monthly(mes, { vesselId = null } = {}) {
    const range = monthRange(mes);
    const all = itemRows(range, null);
    const map = summarize(all);
    // solicitações distintas com recebimento líquido no mês, por embarcação
    const reqCounts = db.prepare(`
      SELECT COALESCE(r.vessel_id, 0) AS vid, COUNT(*) AS n FROM (
        SELECT m.request_id, SUM(m.quantity) AS net FROM stock_movements m
        WHERE m.type IN ('saida','estorno') AND m.created_at >= ? AND m.created_at < ? AND m.request_id IS NOT NULL
        GROUP BY m.request_id HAVING net < -1e-9
      ) x JOIN requests r ON r.id = x.request_id GROUP BY COALESCE(r.vessel_id, 0)
    `).all(range.start, range.end);
    const summary = [...map.entries()].map(([vid, s]) => ({
      ...s,
      requests: (reqCounts.find((c) => c.vid === vid) || {}).n || 0,
      units: Object.entries(s.units).filter(([, q]) => Math.abs(q) > EPS).sort((a, b) => a[0].localeCompare(b[0])),
    }));
    const totals = {
      vessels: summary.filter((s) => s.vessel_id != null).length,
      products: new Set(all.filter((r) => r.qty > EPS).map((r) => r.product_id)).size,
      requests: summary.reduce((a, s) => a + s.requests, 0),
      value_cents: summary.reduce((a, s) => a + s.value_cents, 0),
    };
    let detail = null;
    if (vesselId !== null) {
      const vessel = vesselId === 0 ? { id: 0, code: '—', name: 'Sem embarcação informada' }
        : db.prepare('SELECT id, code, name FROM vessels WHERE id=?').get(vesselId);
      if (!vessel) throw new ServiceError('Embarcação não encontrada.', 404);
      detail = { vessel, items: all.filter((r) => (r.vessel_id == null ? 0 : r.vessel_id) === vesselId) };
    }
    return { range, summary, totals, detail, items: all };
  }

  return { monthly, monthRange, currentMonth };
};
module.exports.monthRange = monthRange;
module.exports.currentMonth = currentMonth;
