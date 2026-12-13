'use strict';
const crypto = require('crypto');
const session = require('express-session');
const { can } = require('../constants');
const { ServiceError } = require('../util');

/** Armazena sessões no próprio SQLite. */
class SqliteStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.getStmt = db.prepare('SELECT sess, expires FROM sessions WHERE sid=?');
    this.setStmt = db.prepare('INSERT INTO sessions(sid, sess, expires) VALUES (?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expires=excluded.expires');
    this.delStmt = db.prepare('DELETE FROM sessions WHERE sid=?');
    this.timer = setInterval(() => db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now()), 3600e3);
    this.timer.unref();
  }
  get(sid, cb) {
    try {
      const row = this.getStmt.get(sid);
      if (!row || row.expires < Date.now()) return cb(null, null);
      cb(null, JSON.parse(row.sess));
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600e3;
      this.setStmt.run(sid, JSON.stringify(sess), exp);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) {
    try { this.delStmt.run(sid); cb && cb(null); } catch (e) { cb && cb(e); }
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

function csrf(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrfToken = req.session.csrf;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
    const a = Buffer.from(String(token || ''));
    const b = Buffer.from(req.session.csrf);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).render('error', { title: 'Sessão expirada', status: 403, message: 'O formulário expirou. Volte, recarregue a página e tente novamente.' });
    }
  }
  next();
}

function flash(req, res, next) {
  res.locals.flash = req.session.flash || [];
  delete req.session.flash;
  req.flash = (type, message) => {
    req.session.flash = req.session.flash || [];
    req.session.flash.push({ type, message });
  };
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    if (req.method === 'GET') req.session.returnTo = req.originalUrl;
    return res.redirect('/entrar');
  }
  next();
}

function requirePerm(...perms) {
  return (req, res, next) => {
    if (!req.user) return res.redirect('/entrar');
    if (!perms.some((p) => can(req.user, p))) {
      return res.status(403).render('error', { title: 'Acesso negado', status: 403, message: 'Seu perfil não tem permissão para acessar esta página.' });
    }
    next();
  };
}

/** Limite simples de tentativas de login por IP+e-mail (em memória). */
function loginLimiter({ max = 5, windowMs = 15 * 60e3 } = {}) {
  const hits = new Map();
  const key = (req) => `${req.ip}|${String(req.body.email || '').toLowerCase()}`;
  return {
    check(req) {
      const h = hits.get(key(req));
      if (!h) return true;
      if (Date.now() - h.first > windowMs) { hits.delete(key(req)); return true; }
      return h.count < max;
    },
    fail(req) {
      const k = key(req);
      const h = hits.get(k);
      if (!h || Date.now() - h.first > windowMs) hits.set(k, { first: Date.now(), count: 1 });
      else h.count++;
    },
    reset(req) { hits.delete(key(req)); },
  };
}

/** Envolve handlers async e converte ServiceError em resposta amigável. */
const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

/** Executa a ação; em erro de regra de negócio mostra a mensagem e volta. */
function action(fn, { back } = {}) {
  return wrap(async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
      if (e.status === 404) return res.status(404).render('error', { title: 'Não encontrado', status: 404, message: e.message });
      if (e.status === 403) return res.status(403).render('error', { title: 'Acesso negado', status: 403, message: e.message });
      req.flash('error', e.message);
      if (e.details && !e.details.shortages) req.session.formErrors = e.details;
      req.session.oldInput = req.body;
      res.redirect(typeof back === 'function' ? back(req) : (back || safeBack(req)));
    }
  });
}

/** Volta para a página anterior, aceitando apenas caminhos internos. */
function safeBack(req, fallback = '/') {
  try {
    const u = new URL(req.get('referer') || '', `http://${req.get('host')}`);
    if (u.host !== req.get('host')) return fallback;
    return u.pathname + u.search;
  } catch { return fallback; }
}

/** Disponibiliza erros e valores anteriores de formulário (após redirect). */
function formState(req, res, next) {
  res.locals.errors = req.session.formErrors || {};
  res.locals.old = req.session.oldInput || null;
  delete req.session.formErrors;
  delete req.session.oldInput;
  next();
}

/**
 * Lê campos indexados por ID enviados como name="campo[p123]".
 * (O prefixo evita que o parser converta chaves numéricas em listas e perca os IDs.)
 */
function keyed(obj, prefix) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) if (k.startsWith(prefix) && /^\d+$/.test(k.slice(prefix.length))) out[Number(k.slice(prefix.length))] = v;
  return out;
}

module.exports = { keyed, SqliteStore, csrf, flash, requireAuth, requirePerm, loginLimiter, wrap, action, formState, safeBack };
