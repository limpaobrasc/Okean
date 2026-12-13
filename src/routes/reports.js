'use strict';
/** Relatórios com filtros e exportação CSV (separador ;, compatível com Excel BR) e XLSX. */
const express = require('express');
const ExcelJS = require('exceljs');
const { requirePerm, wrap } = require('../web/middleware');
const { paginate } = require('../web/list');
const { productFilters, movementFilters, MOV_FROM, MOV_SELECT } = require('./stock');
const { can, REQUEST_STATUS, ALERT_STATUS, MOVEMENT_TYPES } = require('../constants');
const { fmtDateTime, fmtQty, parseId, str, dayStartIso, sanitizeSpreadsheetText } = require('../util');

const money = (c) => (c === null || c === undefined ? null : Math.round(c) / 100);

function buildReport(db, tipo, q, { showCost = true } = {}) {
  if (tipo === 'movimentacoes') {
    // "tipo" na URL é o tipo de relatório; o tipo de movimentação chega como "mtipo".
    const { where, params } = movementFilters({ ...q, tipo: q.mtipo });
    return {
      title: 'Movimentações de estoque',
      select: MOV_SELECT, from: MOV_FROM, where, params, sorts: { data: 'm.created_at' }, defaultSort: 'data', defaultDir: 'desc',
      columns: [
        ['Data/hora', (r) => fmtDateTime(r.created_at)], ['Tipo', (r) => MOVEMENT_TYPES[r.type]], ['SKU', 'sku'], ['Produto', 'name'],
        ['Categoria', 'category_name'], ['Quantidade', (r) => r.quantity, 'num'], ['Unidade', 'unit_code'], ['Saldo após', (r) => r.balance_after, 'num'],
        ['Motivo', 'reason'], ['Usuário', 'user_name'], ['Solicitação', 'request_code'], ['Pedido de compra', 'po_reference'],
        ['Fornecedor', 'supplier_name'], ['Documento', 'document_ref'], ['De', 'from_location'], ['Para', 'to_location'],
      ],
    };
  }
  if (tipo === 'solicitacoes') {
    const where = ["r.status <> 'rascunho'"];
    const params = [];
    if (q.status && REQUEST_STATUS[q.status]) { where.push('r.status=?'); params.push(q.status); }
    const term = str(q.q, 200);
    if (term) { const like = `%${term}%`; where.push('(r.code LIKE ? OR u.name LIKE ? OR r.project LIKE ? OR p.name LIKE ? OR p.sku LIKE ?)'); params.push(like, like, like, like, like); }
    if (parseId(q.centro)) { where.push('r.cost_center_id=?'); params.push(parseId(q.centro)); }
    if (dayStartIso(q.de)) { where.push('r.submitted_at >= ?'); params.push(dayStartIso(q.de)); }
    if (dayStartIso(q.ate)) { where.push('r.submitted_at < ?'); params.push(dayStartIso(q.ate, 1)); }
    return {
      title: 'Solicitações (um item por linha)',
      select: `r.code, r.status, r.project, r.submitted_at, r.updated_at, u.name requester, u.department, cc.code cc_code, cc.name cc_name,
               p.sku, p.name, un.code unit_code, ri.qty_requested, ri.qty_approved, rv.name reviewer`,
      from: `request_items ri JOIN requests r ON r.id=ri.request_id JOIN users u ON u.id=r.requester_id JOIN products p ON p.id=ri.product_id
             JOIN units un ON un.id=p.unit_id LEFT JOIN cost_centers cc ON cc.id=r.cost_center_id LEFT JOIN users rv ON rv.id=r.reviewer_id`,
      where, params, sorts: { data: 'r.submitted_at' }, defaultSort: 'data', defaultDir: 'desc',
      columns: [
        ['Solicitação', 'code'], ['Status', (r) => REQUEST_STATUS[r.status]], ['Enviada em', (r) => fmtDateTime(r.submitted_at)],
        ['Última atualização', (r) => fmtDateTime(r.updated_at)], ['Solicitante', 'requester'], ['Setor', 'department'],
        ['Centro de custo', (r) => (r.cc_code ? `${r.cc_code} — ${r.cc_name}` : '')], ['Projeto', 'project'], ['SKU', 'sku'], ['Produto', 'name'],
        ['Unidade', 'unit_code'], ['Qtd. solicitada', (r) => r.qty_requested, 'num'], ['Qtd. aprovada', (r) => r.qty_approved, 'num'], ['Responsável', 'reviewer'],
      ],
    };
  }
  if (tipo === 'reposicao') {
    const where = [];
    const params = [];
    const st = q.status || 'abertos';
    if (st === 'abertos') where.push("a.status IN ('aberto','em_cotacao','pedido_realizado')");
    else if (ALERT_STATUS[st]) { where.push('a.status=?'); params.push(st); }
    if (parseId(q.categoria)) { where.push('p.category_id=?'); params.push(parseId(q.categoria)); }
    const term = str(q.q, 200);
    if (term) { const like = `%${term}%`; where.push('(p.name LIKE ? OR p.sku LIKE ? OR s.name LIKE ?)'); params.push(like, like, like); }
    const cols = [
      ['Alerta', 'id', 'num'], ['Aberto em', (r) => fmtDateTime(r.created_at)], ['Status', (r) => ALERT_STATUS[r.status]], ['SKU', 'sku'], ['Produto', 'name'],
      ['Categoria', 'category_name'], ['Saldo atual', (r) => r.current_qty, 'num'], ['Estoque mínimo', (r) => r.min_stock, 'num'],
      ['Qtd. sugerida', (r) => r.suggested_qty, 'num'], ['Unidade', 'unit_code'],
    ];
    if (showCost) {
      cols.push(['Custo unit. (R$)', (r) => money(r.cost_cents), 'money']);
      cols.push(['Custo estimado (R$)', (r) => (r.cost_cents == null ? null : money(r.cost_cents * r.suggested_qty)), 'money']);
    }
    cols.push(['Fornecedor', 'supplier_name'], ['E-mail fornecedor', 'supplier_email'], ['Prazo (dias)', 'lead_time_days', 'num'], ['Pedido de compra', 'po_ref']);
    return {
      title: 'Itens para reposição',
      select: `a.*, p.sku, p.name, p.quantity current_qty, p.cost_cents, p.lead_time_days, un.code unit_code, c.name category_name, s.name supplier_name, s.email supplier_email,
               (SELECT reference FROM purchase_orders WHERE alert_id=a.id AND status<>'cancelado' ORDER BY id DESC LIMIT 1) po_ref`,
      from: 'replenishment_alerts a JOIN products p ON p.id=a.product_id JOIN units un ON un.id=p.unit_id JOIN categories c ON c.id=p.category_id LEFT JOIN suppliers s ON s.id=a.supplier_id',
      where, params, sorts: { data: 'a.created_at' }, defaultSort: 'data', defaultDir: 'desc', fixedQuery: { status: st },
      columns: cols,
    };
  }
  // estoque (padrão)
  const { where, params } = productFilters(q);
  const cols = [
    ['SKU', 'sku'], ['Produto', 'name'], ['Categoria', 'category_name'], ['Unidade', 'unit_code'], ['Localização', 'location'],
    ['Saldo', (r) => r.quantity, 'num'], ['Estoque mínimo', (r) => r.min_stock, 'num'],
    ['Situação', (r) => (r.quantity <= 0 ? 'Indisponível' : r.min_stock > 0 && r.quantity <= r.min_stock ? 'Baixo estoque' : 'Normal')],
  ];
  if (showCost) {
    cols.push(['Custo unit. (R$)', (r) => money(r.cost_cents), 'money']);
    cols.push(['Valor em estoque (R$)', (r) => (r.cost_cents == null ? null : money(r.cost_cents * r.quantity)), 'money']);
  }
  cols.push(['Fornecedor', 'supplier_name'], ['Prazo de reposição (dias)', 'lead_time_days', 'num']);
  return {
    title: 'Posição de estoque',
    select: 'p.*, c.name category_name, un.code unit_code, s.name supplier_name',
    from: 'products p JOIN categories c ON c.id=p.category_id JOIN units un ON un.id=p.unit_id LEFT JOIN suppliers s ON s.id=p.supplier_id',
    where, params, sorts: { nome: 'p.name' }, defaultSort: 'nome',
    columns: cols,
  };
}

const cell = (col, row) => (typeof col[1] === 'function' ? col[1](row) : row[col[1]]);

function csvEscape(v, kind) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return (kind === 'money' ? v.toFixed(2) : String(v)).replace('.', ',');
  const s = sanitizeSpreadsheetText(v);
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function xlsxSafeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  return sanitizeSpreadsheetText(v);
}

module.exports = function reportRoutes(svc) {
  const r = express.Router();
  const db = svc.db;
  r.use('/relatorios', requirePerm('reports.view'));
  const TIPOS = { estoque: 'Estoque', movimentacoes: 'Movimentações', solicitacoes: 'Solicitações', reposicao: 'Reposição' };

  r.get('/relatorios', wrap((req, res) => {
    const tipo = TIPOS[req.query.tipo] ? req.query.tipo : 'estoque';
    const rep = buildReport(db, tipo, req.query, { showCost: can(req.user, 'stock.cost') });
    const list = paginate(db, { ...rep, query: { ...req.query, ...(rep.fixedQuery || {}) }, pageSize: 25 });
    res.render('reports/index', {
      title: 'Relatórios', tipo, TIPOS, rep, list, cell,
      categories: db.prepare('SELECT id, name FROM categories ORDER BY name').all(),
      costCenters: db.prepare('SELECT id, code, name FROM cost_centers ORDER BY code').all(),
      suppliers: db.prepare('SELECT id, name FROM suppliers ORDER BY name').all(),
    });
  }));

  // ------------------------------------------- relatório mensal por embarcação
  const VR = svc.vesselReport;
  const vesselParam = (v) => (String(v) === '0' ? 0 : parseId(v));
  function unitsText(units) {
    return units.map(([u, q]) => `${fmtQty(q)} ${u}`).join(' · ');
  }

  r.get('/relatorios/embarcacoes', wrap((req, res) => {
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes : VR.currentMonth();
    const vesselId = req.query.embarcacao !== undefined && req.query.embarcacao !== '' ? vesselParam(req.query.embarcacao) : null;
    const rep = VR.monthly(mes, { vesselId: vesselId === null || Number.isNaN(vesselId) ? null : vesselId });
    res.render('reports/vessels', {
      title: 'Relatório por embarcação', rep, TIPOS, unitsText, showCost: can(req.user, 'stock.cost'),
      vessels: db.prepare('SELECT id, code, name, active FROM vessels ORDER BY code').all(),
      selected: vesselId,
    });
  }));

  r.get('/relatorios/embarcacoes/exportar', wrap(async (req, res) => {
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes : VR.currentMonth();
    const formato = req.query.formato === 'csv' ? 'csv' : 'xlsx';
    const showCost = can(req.user, 'stock.cost');
    const rep = VR.monthly(mes);
    const vname = (x) => (x.vessel_id == null ? 'Sem embarcação informada' : `${x.vessel_code} — ${x.vessel_name}`);
    const itemCols = [
      ['Embarcação', (x) => vname(x)], ['SKU', (x) => x.sku], ['Produto', (x) => x.name], ['Categoria', (x) => x.category_name],
      ['Unidade', (x) => x.unit_code], ['Quantidade recebida', (x) => x.qty, 'num'], ['Solicitações', (x) => x.requests, 'num'],
      ...(showCost ? [['Custo unit. (R$)', (x) => money(x.cost_cents), 'money'], ['Valor estimado (R$)', (x) => money(x.value_cents), 'money']] : []),
    ];
    const sumCols = [
      ['Embarcação', (x) => vname(x)], ['Solicitações atendidas', (x) => x.requests, 'num'], ['Produtos distintos', (x) => x.products, 'num'],
      ['Quantidades por unidade', (x) => unitsText(x.units)],
      ...(showCost ? [['Valor estimado (R$)', (x) => money(x.value_cents), 'money']] : []),
    ];
    const stamp = rep.range.mes.replace('-', '');
    svc.core.audit(req.user.id, 'relatorio.exportado', 'report', null, { tipo: 'embarcacoes', formato, mes: rep.range.mes, linhas: rep.items.length });
    res.setHeader('Content-Disposition', `attachment; filename="okean-embarcacoes-${stamp}.${formato}"`);
    if (formato === 'csv') {
      res.type('text/csv; charset=utf-8');
      const lines = [itemCols.map((c) => csvEscape(c[0])).join(';')];
      for (const x of rep.items) lines.push(itemCols.map((c) => csvEscape(c[1](x), c[2])).join(';'));
      return res.send('﻿' + lines.join('\r\n'));
    }
    const wb = new ExcelJS.Workbook();
    wb.creator = 'OKEAN Suprimentos';
    const sheet = (name, cols, rows, title) => {
      const ws = wb.addWorksheet(name);
      ws.addRow([title]).font = { bold: true, size: 13 };
      ws.addRow([]);
      const header = ws.addRow(cols.map((c) => c[0]));
      header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2236' } };
      for (const x of rows) ws.addRow(cols.map((c) => xlsxSafeValue(c[1](x))));
      cols.forEach((c, i) => {
        const col = ws.getColumn(i + 1);
        col.width = Math.max(14, c[0].length + 4, i === 0 ? 34 : 0, c[0] === 'Produto' ? 44 : 0, c[0] === 'Quantidades por unidade' ? 36 : 0);
        if (c[2] === 'money') col.numFmt = '"R$" #,##0.00';
        if (c[2] === 'num') col.numFmt = '#,##0.###';
      });
      ws.views = [{ state: 'frozen', ySplit: 3 }];
      ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
      return ws;
    };
    const titulo = `Materiais recebidos por embarcação — ${rep.range.label}`;
    sheet('Resumo', sumCols, rep.summary, titulo);
    sheet('Itens', itemCols, rep.items, `${titulo} (item a item)`);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  }));

  r.get('/relatorios/exportar', wrap(async (req, res) => {
    const tipo = TIPOS[req.query.tipo] ? req.query.tipo : 'estoque';
    const formato = req.query.formato === 'xlsx' ? 'xlsx' : 'csv';
    const rep = buildReport(db, tipo, req.query, { showCost: can(req.user, 'stock.cost') });
    const whereSql = rep.where.length ? `WHERE ${rep.where.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT ${rep.select} FROM ${rep.from} ${whereSql} ORDER BY ${rep.sorts[rep.defaultSort]} ${rep.defaultDir === 'desc' ? 'DESC' : 'ASC'} LIMIT 50000`).all(...rep.params);
    const stamp = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const filename = `okean-${tipo}-${stamp}.${formato}`;
    svc.core.audit(req.user.id, 'relatorio.exportado', 'report', null, { tipo, formato, linhas: rows.length, filtros: req.query });
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (formato === 'csv') {
      res.type('text/csv; charset=utf-8');
      const lines = [rep.columns.map((c) => csvEscape(c[0])).join(';')];
      for (const row of rows) lines.push(rep.columns.map((c) => csvEscape(cell(c, row), c[2])).join(';'));
      return res.send('\uFEFF' + lines.join('\r\n'));
    }
    const wb = new ExcelJS.Workbook();
    wb.creator = 'OKEAN Suprimentos';
    const ws = wb.addWorksheet(TIPOS[tipo]);
    ws.columns = rep.columns.map((c) => ({ header: c[0], key: c[0], width: Math.max(12, c[0].length + 4),
      style: c[2] === 'money' ? { numFmt: '"R$" #,##0.00' } : c[2] === 'num' ? { numFmt: '#,##0.###' } : {} }));
    for (const row of rows) ws.addRow(Object.fromEntries(rep.columns.map((c) => [c[0], xlsxSafeValue(cell(c, row))])));
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2236' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: rep.columns.length } };
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  }));

  return r;
};
module.exports.fmtQty = fmtQty;
module.exports.csvEscape = csvEscape;
module.exports.xlsxSafeValue = xlsxSafeValue;
