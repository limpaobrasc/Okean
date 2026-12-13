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

/** Extrai valor escalar caso query/body envie array ou objeto. */
function scalar(v) {
  if (Array.isArray(v)) return scalar(v[0]);
  if (v !== null && typeof v === 'object') return '';
  return v;
}

/** Converte ID de rota/formulário em inteiro positivo seguro, ou null. */
function parseId(v) {
  const s = String(scalar(v) ?? '').trim();
  if (!/^[1-9]\d{0,14}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Converte texto digitado em formato brasileiro ("1.234,5" ou "12,5") para número. */
function parseNumber(v) {
  v = scalar(v);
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
  v = scalar(v);
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = parseNumber(String(v).replace(/R\$\s?/i, ''));
  if (isNaN(n) || n < 0) throw new ServiceError('Valor monetário inválido.');
  return Math.round(n * 100);
}

/** Valida uma data real de calendário no formato AAAA-MM-DD (rejeita ex.: 2026-02-31). */
function isValidIsoDate(d) {
  const s = String(scalar(d) || '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return !isNaN(dt) && dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/** Converte uma data AAAA-MM-DD (dia em São Paulo, UTC-3) para o instante ISO de início do dia. */
function dayStartIso(d, plusDays = 0) {
  const s = String(scalar(d) || '').trim();
  if (!isValidIsoDate(s)) return null;
  const t = new Date(`${s}T03:00:00Z`);
  if (isNaN(t)) return null;
  return new Date(t.getTime() + plusDays * 86400e3).toISOString();
}

function str(v, max = 500) {
  v = scalar(v);
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, max);
}

/**
 * Garante que um caminho de redirecionamento seja estritamente interno à aplicação,
 * bloqueando //dominio, /\dominio, caracteres de controle e prefixos indevidos.
 */
function safeInternalPath(raw, fallback = '/', prefix = '/') {
  const s = String(scalar(raw) || '').trim();
  if (!s || !s.startsWith('/') || s.startsWith('//') || s.includes('\\') || /[\x00-\x1f\x7f]/.test(s)) {
    return fallback;
  }
  try {
    const u = new URL(s, 'http://okean.internal');
    if (u.origin !== 'http://okean.internal') return fallback;
    if (!u.pathname.startsWith(prefix) || u.pathname.startsWith('//')) return fallback;
    return u.pathname + u.search + u.hash;
  } catch {
    return fallback;
  }
}

/** Neutraliza valores textuais que planilhas (Excel/Calc) poderiam interpretar como fórmula. */
function sanitizeSpreadsheetText(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /^[\t\r\n ]*[=+\-@|]/.test(s) ? `'${s}` : s;
}

module.exports = {
  ServiceError, EPS, round, nowIso, clock, fmtDate, fmtDateTime, fmtQty, fmtMoney,
  scalar, parseId, parseNumber, parseMoneyToCents, str, TZ, isValidIsoDate, dayStartIso,
  safeInternalPath, sanitizeSpreadsheetText,
};
