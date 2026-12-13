'use strict';
const { scalar } = require('../util');

/**
 * Auxiliar de listagens com busca, filtros, ordenação e paginação.
 * `sorts` mapeia o nome público da coluna para a expressão SQL (lista branca, sem injeção).
 */
function paginate(db, { select, from, where = [], params = [], sorts, defaultSort, defaultDir = 'asc', query, pageSize = 20 }) {
  const qSort = scalar(query.sort);
  const qDir = scalar(query.dir);
  const sort = sorts[qSort] ? qSort : defaultSort;
  const dir = qDir === 'desc' ? 'desc' : qDir === 'asc' ? 'asc' : (qSort ? 'asc' : defaultDir);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM ${from} ${whereSql}`).get(...params).c;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, parseInt(scalar(query.page), 10) || 1), pages);
  const rows = db.prepare(`SELECT ${select} FROM ${from} ${whereSql} ORDER BY ${sorts[sort]} ${dir.toUpperCase()}, 1 DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize);
  return { rows, total, page, pages, sort, dir, pageSize, query };
}

/** Monta uma URL preservando a query atual, com substituições. */
function urlWith(path, query, changes) {
  const q = { ...query, ...changes };
  const sp = new URLSearchParams();
  for (const [k, raw] of Object.entries(q)) {
    const v = scalar(raw);
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `${path}?${s}` : path;
}

module.exports = { paginate, urlWith };
