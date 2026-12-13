'use strict';
const { REQUEST_STATUS, ALERT_STATUS, PO_STATUS, MOVEMENT_TYPES } = require('../constants');

const COLORS = {
  request: { rascunho: 'gray', enviado: 'blue', em_analise: 'amber', aceito: 'green', parcial: 'sand', atendido: 'navy', recusado: 'red', cancelado: 'gray' },
  alert: { aberto: 'red', em_cotacao: 'amber', pedido_realizado: 'blue', recebido: 'green', encerrado: 'gray' },
  po: { aberto: 'blue', parcial: 'amber', recebido: 'green', cancelado: 'gray' },
  movement: { entrada: 'green', saida: 'amber', ajuste: 'blue', transferencia: 'gray', estorno: 'sand' },
};
const LABELS = { request: REQUEST_STATUS, alert: ALERT_STATUS, po: PO_STATUS, movement: MOVEMENT_TYPES };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Selo de status com cor + texto (a cor nunca é a única pista). */
function pill(kind, status) {
  const color = (COLORS[kind] || {})[status] || 'gray';
  const label = (LABELS[kind] || {})[status] || status;
  return `<span class="pill ${color}">${esc(label)}</span>`;
}

/** Situação de estoque de um produto. */
function stockPill(p) {
  if (p.quantity <= 0) return '<span class="pill red">Indisponível</span>';
  if (p.min_stock > 0 && p.quantity <= p.min_stock) return '<span class="pill amber">Baixo estoque</span>';
  return '<span class="pill green">Disponível</span>';
}

function initials(name) {
  return String(name || '?').replace(/\(.*?\)/g, '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
}

module.exports = { pill, stockPill, initials, esc };
