'use strict';

class ServiceError extends Error {
  constructor(message, status = 400, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const EPS = 1e-9;
/** Arredonda quantidades a 3 casas para evitar erros de ponto flutuante. */
function round(n) {
  return Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
}

/** Relógio substituível (usado apenas pelo gerador de dados de demonstração). */
const clock = { now: () => new Date() };
function nowIso() {
  return clock.now().toISOString();
}

const TZ = 'America/Sao_Paulo';
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString('pt-BR', { timeZone: TZ });
}
function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtQty(n) {
  if (n === null || n === undefined || n === '') return '';
  return Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
}
function fmtMoney(cents) {
  if (cents === null || cents === undefined) return '—';
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

/** Converte texto digitado em formato brasileiro ("1.234,5" ou "12,5") para número. */
function parseNumber(v) {
  if (v === null || v === undefined) return NaN;
  if (typeof v === 'number') return v;
  let s = String(v).trim();
  if (s === '') return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

/** Converte "R$ 1.234,56" / "12,50" em centavos. Vazio => null. */
function parseMoneyToCents(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = parseNumber(String(v).replace(/R\$\s?/i, ''));
  if (isNaN(n) || n < 0) throw new ServiceError('Valor monetário inválido.');
  return Math.round(n * 100);
}

/** Converte uma data AAAA-MM-DD (dia em São Paulo, UTC-3) para o instante ISO de início do dia. */
function dayStartIso(d, plusDays = 0) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return null;
  const t = new Date(`${d}T03:00:00Z`);
  if (isNaN(t)) return null;
  return new Date(t.getTime() + plusDays * 86400e3).toISOString();
}

function str(v, max = 500) {
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, max);
}

module.exports = {
  ServiceError, EPS, round, nowIso, clock, fmtDate, fmtDateTime, fmtQty, fmtMoney,
  parseNumber, parseMoneyToCents, str, TZ, dayStartIso,
};
