'use strict';
const crypto = require('crypto');
const session = require('express-session');
const { can } = require('../constants');
const { ServiceError, str, scalar, safeInternalPath } = require('../util');

const MAX_SESSION_LIFETIME_MS = 24 * 3600e3;
const SENSITIVE_FIELDS = new Set(['_csrf', '_psid', 'password', 'password_confirm', 'current', 'new_password']);
const KNOWN_AUTH_PREFIXES = ['/app', '/lojinha', '/solicitacoes', '/estoque', '/compras', '/relatorios', '/notificacoes', '/admin', '/conta'];

/** Armazena sessões no próprio SQLite. */
class SqliteStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.getStmt = db.prepare('SELECT sess, expires FROM sessions WHERE sid=?');
    this.setStmt = db.prepare('INSERT INTO sessions(sid, sess, expires) VALUES (?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, expires=excluded.expires');
    this.delStmt = db.prepare('DELETE FROM sessions WHERE sid=?');
    this.pruneStmt = db.prepare('DELETE FROM sessions WHERE expires < ?');
    this.prune();
    this.timer = setInterval(() => this.prune(), 3600e3);
    this.timer.unref();
  }
  prune() {
    try {
      if (this.db && this.db.open) this.pruneStmt.run(Date.now());
    } catch { /* ignora caso o banco esteja fechando */ }
  }
  close() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
  get(sid, cb) {
    try {
      if (!this.db.open) return cb(null, null);
      const row = this.getStmt.get(sid);
      if (!row || row.expires < Date.now()) return cb(null, null);
      cb(null, JSON.parse(row.sess));
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      if (!this.db.open) return cb && cb(null);
      const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600e3;
      this.setStmt.run(sid, JSON.stringify(sess), exp);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) {
    try {
      if (this.db.open) this.delStmt.run(sid);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

function isAppJsonReq(req) {
  return req.path && (req.path === '/app/api' || req.path.startsWith('/app/api/'));
}

function csrf(req, res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const expected = req.session && req.session.csrf;
    const token = scalar((req.body && req.body._csrf) || req.get('x-csrf-token'));
    if (!expected || !token) {
      res.locals.csrfToken = expected || '';
      if (isAppJsonReq(req)) return res.status(403).json({ ok: false, error: 'Sessão expirada. Recarregue o aplicativo e tente novamente.' });
      return res.status(403).render('error', { title: 'Sessão expirada', status: 403, message: 'O formulário expirou. Volte, recarregue a página e tente novamente.' });
    }
    const a = Buffer.from(String(token));
    const b = Buffer.from(String(expected));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.locals.csrfToken = expected;
      if (isAppJsonReq(req)) return res.status(403).json({ ok: false, error: 'Sessão expirada. Recarregue o aplicativo e tente novamente.' });
      return res.status(403).render('error', { title: 'Sessão expirada', status: 403, message: 'O formulário expirou. Volte, recarregue a página e tente novamente.' });
    }
    res.locals.csrfToken = expected;
    return next();
  }
  // Em GET/HEAD, só persiste token CSRF em sessão quando autenticado, na tela de login ou se a sessão já existir.
  if (req.user || req.path === '/entrar' || (req.session && req.session.csrf)) {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
    res.locals.csrfToken = req.session.csrf;
  } else {
    res.locals.csrfToken = '';
  }
  next();
}

function flash(req, res, next) {
  res.locals.flash = (req.session && req.session.flash) || [];
  if (req.session && req.session.flash) delete req.session.flash;
  req.flash = (type, message) => {
    req.session.flash = req.session.flash || [];
    req.session.flash.push({ type, message });
  };
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) {
    if (isAppJsonReq(req)) {
      return res.status(401).json({ ok: false, error: 'Sua sessão expirou. Entre novamente.', loginUrl: '/entrar?destino=app' });
    }
    if (req.method === 'GET') {
      const target = safeInternalPath(req.originalUrl, '');
      if (target && (target === '/' || KNOWN_AUTH_PREFIXES.some((p) => target === p || target.startsWith(p + '/') || target.startsWith(p + '?')))) {
        if (target !== '/') req.session.returnTo = target;
      }
    }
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

/**
 * Limite de tentativas de login por IP+e-mail (normalizado com trim) e global por IP,
 * com limpeza de chaves expiradas e teto de entradas em memória.
 */
function loginLimiter({ max = 5, maxIp = 20, windowMs = 15 * 60e3, maxEntries = 10000 } = {}) {
  const hits = new Map();
  let ops = 0;

  const prune = (now) => {
    for (const [k, v] of hits) {
      if (now - v.first > windowMs) hits.delete(k);
    }
    while (hits.size > maxEntries) {
      const oldest = hits.keys().next().value;
      if (oldest === undefined) break;
      hits.delete(oldest);
    }
  };

  const acctKey = (req) => `acct:${req.ip || 'unknown'}|${str(req.body && req.body.email, 200).toLowerCase()}`;
  const ipKey = (req) => `ip:${req.ip || 'unknown'}`;

  const isUnder = (k, limit, now) => {
    const h = hits.get(k);
    if (!h) return true;
    if (now - h.first > windowMs) { hits.delete(k); return true; }
    return h.count < limit;
  };

  const bump = (k, now) => {
    const h = hits.get(k);
    if (!h || now - h.first > windowMs) hits.set(k, { first: now, count: 1 });
    else h.count++;
  };

  return {
    check(req) {
      const now = Date.now();
      if (++ops % 100 === 0 || hits.size > maxEntries) prune(now);
      return isUnder(acctKey(req), max, now) && isUnder(ipKey(req), maxIp, now);
    },
    fail(req) {
      const now = Date.now();
      bump(acctKey(req), now);
      bump(ipKey(req), now);
      if (hits.size > maxEntries) prune(now);
    },
    reset(req) {
      hits.delete(acctKey(req));
    },
  };
}

/** Remove campos sensíveis (senhas e CSRF) antes de guardar valores de formulário na sessão. */
function sanitizeOldInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (SENSITIVE_FIELDS.has(k)) continue;
    out[k] = v;
  }
  return out;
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
      req.session.oldInput = sanitizeOldInput(req.body);
      const target = typeof back === 'function' ? safeInternalPath(back(req), '/') : (back ? safeInternalPath(back, '/') : safeBack(req));
      res.redirect(target);
    }
  });
}

/** Volta para a página anterior, aceitando apenas caminhos internos do mesmo host. */
function safeBack(req, fallback = '/') {
  const ref = req.get('referer');
  const host = req.get('host');
  if (!ref || !host) return fallback;
  try {
    const u = new URL(ref, `http://${host}`);
    if (u.host !== host) return fallback;
    return safeInternalPath(u.pathname + u.search, fallback);
  } catch { return fallback; }
}

/** Disponibiliza erros e valores anteriores de formulário (após redirect). */
function formState(req, res, next) {
  res.locals.errors = (req.session && req.session.formErrors) || {};
  res.locals.old = (req.session && req.session.oldInput) || {};
  if (req.session) {
    delete req.session.formErrors;
    delete req.session.oldInput;
  }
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

module.exports = {
  MAX_SESSION_LIFETIME_MS, keyed, SqliteStore, csrf, flash, requireAuth, requirePerm,
  loginLimiter, sanitizeOldInput, wrap, action, formState, safeBack,
};
