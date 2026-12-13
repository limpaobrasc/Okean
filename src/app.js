'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const signature = require('cookie-signature');
const { createServices } = require('./services');
const { MAX_SESSION_LIFETIME_MS, SqliteStore, csrf, flash, requireAuth, formState } = require('./web/middleware');
const { can, ROLES, REQUEST_STATUS, ALERT_STATUS, PO_STATUS, MOVEMENT_TYPES } = require('./constants');
const util = require('./util');
const { urlWith } = require('./web/list');
const { icon } = require('./web/icons');
const helpers = require('./web/helpers');

function sessionSecret(dataDir) {
  if (process.env.NODE_ENV === 'production') {
    if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.trim().length < 32) {
      throw new Error('Em produção (NODE_ENV=production), defina SESSION_SECRET com no mínimo 32 caracteres aleatórios.');
    }
    return process.env.SESSION_SECRET;
  }
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // Sem variável definida: gera um segredo aleatório e guarda localmente (nunca um valor fixo no código).
  const file = path.join(dataDir, '.session-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch { /* cria */ }
  const s = crypto.randomBytes(48).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}

function parseTrustProxy(val) {
  if (!val || val === '0' || val === 'false') return false;
  if (val === 'true') return true;
  if (/^\d+$/.test(String(val))) return Number(val);
  return val;
}

function isDevIframePreview() {
  return process.env.NODE_ENV !== 'production' && process.env.DEV_IFRAME_PREVIEW === '1';
}

function cookieOptions() {
  if (isDevIframePreview()) {
    return {
      httpOnly: true,
      sameSite: 'auto',
      secure: 'auto',
      partitioned: true,
      path: '/',
    };
  }
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === '1',
    path: '/',
  };
}

function createApp(db, {
  dataDir = path.join(__dirname, '..', 'data'),
  demoMode = process.env.NODE_ENV !== 'production' && (process.env.DEMO_MODE === '1' || process.env.DEMO_HINTS === '1'),
} = {}) {
  const svc = createServices(db);
  const app = express();
  const sessionStore = new SqliteStore(db);
  const devIframe = isDevIframePreview();
  const secret = sessionSecret(dataDir);
  const signPreviewSid = (sid) => `s:${signature.sign(String(sid), secret)}`;
  const unsignPreviewSid = (raw) => (typeof raw === 'string' && raw.startsWith('s:') ? signature.unsign(raw.slice(2), secret) : false);
  app.locals.svc = svc;
  app.locals.sessionStore = sessionStore;
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    if (devIframe) {
      const host = req.get('host') || '';
      const isRemoteOrIframe = req.get('sec-fetch-dest') === 'iframe'
        || req.get('sec-fetch-site') === 'cross-site'
        || Boolean(host && !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host));
      if (isRemoteOrIframe) {
        req.headers['x-forwarded-proto'] = 'https';
      }
    }
    const csp = [
      "default-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      "style-src 'self'",
      "script-src 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
      "object-src 'none'",
      "form-action 'self'",
      ...(devIframe ? [] : ["frame-ancestors 'none'"]),
      "base-uri 'self'",
    ].join('; ');
    const headers = {
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=()',
    };
    if (!devIframe) {
      headers['X-Frame-Options'] = 'DENY';
      headers['Cross-Origin-Opener-Policy'] = 'same-origin';
      headers['Cross-Origin-Resource-Policy'] = 'same-origin';
    }
    if (process.env.COOKIE_SECURE === '1' || req.secure) {
      headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    }
    res.set(headers);
    next();
  });

  // Verificação leve de saúde operacional (não cria sessão nem expõe detalhes internos).
  app.get('/saude', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const ok = db.open && db.prepare('SELECT 1 AS ok').get()?.ok === 1;
      return res.status(ok ? 200 : 503).json({ ok: Boolean(ok) });
    } catch {
      return res.status(503).json({ ok: false });
    }
  });

  const { publicAppRoutes, requesterAppRoutes } = require('./routes/requester-app');
  app.use(publicAppRoutes(svc));
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));

  // Rotas dinâmicas nunca devem ser cacheadas em disco/histórico (protege terminais compartilhados).
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.query && typeof req.query === 'object') {
      const clean = {};
      for (const [k, v] of Object.entries(req.query)) {
        const s = util.scalar(v);
        if (s !== undefined && s !== null) clean[k] = String(s);
      }
      req.query = clean;
    }
    next();
  });

  app.use(express.urlencoded({ extended: true, limit: '200kb' }));
  app.use(express.json({ limit: '100kb' }));
  if (devIframe) {
    app.use((req, res, next) => {
      const cookieHeader = req.headers.cookie || '';
      const hasCookie = /(?:^|;\s*)okean\.sid=/.test(cookieHeader);
      req._hadSessionCookie = hasCookie;
      const rawPsid = util.scalar((req.body && req.body._psid) || (req.query && req.query._psid) || req.get('x-preview-sid'));
      if (req.query && Object.prototype.hasOwnProperty.call(req.query, '_psid')) delete req.query._psid;
      if (req.body && typeof req.body === 'object' && Object.prototype.hasOwnProperty.call(req.body, '_psid')) delete req.body._psid;
      if (!hasCookie && rawPsid && unsignPreviewSid(String(rawPsid))) {
        const encoded = encodeURIComponent(String(rawPsid));
        req.headers.cookie = cookieHeader ? `${cookieHeader}; okean.sid=${encoded}` : `okean.sid=${encoded}`;
      }
      const origRedirect = res.redirect.bind(res);
      res.redirect = function previewRedirect(statusOrUrl, maybeUrl) {
        const hasStatus = typeof statusOrUrl === 'number';
        const target = hasStatus ? maybeUrl : statusOrUrl;
        if (!req._hadSessionCookie && req.session && req.sessionID && typeof target === 'string' && target.startsWith('/') && !target.startsWith('//')) {
          try {
            const u = new URL(target, 'http://okean.preview');
            u.searchParams.set('_psid', signPreviewSid(req.sessionID));
            const nextUrl = u.pathname + u.search + u.hash;
            return hasStatus ? origRedirect(statusOrUrl, nextUrl) : origRedirect(nextUrl);
          } catch { /* fallback normal */ }
        }
        return hasStatus ? origRedirect(statusOrUrl, maybeUrl) : origRedirect(statusOrUrl);
      };
      next();
    });
  }
  app.use(session({
    store: sessionStore,
    secret,
    name: 'okean.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { ...cookieOptions(), maxAge: 8 * 3600e3 },
  }));

  // Usuário atual, expiração absoluta de sessão e variáveis disponíveis em todas as views.
  app.use((req, res, next) => {
    if (req.session && req.session.userId) {
      const expired = req.session.loginAt && (Date.now() - req.session.loginAt > MAX_SESSION_LIFETIME_MS);
      const u = !expired ? svc.users.getUser(req.session.userId) : null;
      if (u && u.active) {
        req.user = u;
      } else {
        delete req.session.userId;
        delete req.session.loginAt;
      }
    }
    Object.assign(res.locals, {
      user: req.user || null,
      can: (perm) => can(req.user, perm),
      unread: req.user ? svc.core.unreadCount(req.user.id) : 0,
      cartCount: req.session && req.session.cart ? Object.keys(req.session.cart).length : 0,
      path: req.path,
      query: req.query,
      urlWith: (changes) => urlWith(req.path, req.query, changes),
      sortTh: (list, key, label, cls = '') => {
        const active = list.sort === key;
        const dir = active && list.dir === 'asc' ? 'desc' : 'asc';
        const arrow = active ? (list.dir === 'asc' ? ' ↑' : ' ↓') : '';
        const aria = active ? ` aria-sort="${list.dir === 'asc' ? 'ascending' : 'descending'}"` : '';
        const classAttr = cls ? ` class="${helpers.esc(cls)}"` : '';
        return `<th${classAttr}${aria}><a class="${active ? 'sorted' : ''}" href="${helpers.esc(urlWith(req.path, req.query, { sort: key, dir, page: 1 }))}">${helpers.esc(label)}${arrow}</a></th>`;
      },
      ROLES, REQUEST_STATUS, ALERT_STATUS, PO_STATUS, MOVEMENT_TYPES,
      fmt: util,
      icon,
      ...helpers,
      navCounts: req.user && can(req.user, 'requests.manage')
        ? { queue: db.prepare("SELECT COUNT(*) c FROM requests WHERE status IN ('enviado','em_analise')").get().c,
            alerts: db.prepare("SELECT COUNT(*) c FROM replenishment_alerts WHERE status='aberto'").get().c }
        : req.user && can(req.user, 'purchasing.view')
          ? { alerts: db.prepare("SELECT COUNT(*) c FROM replenishment_alerts WHERE status='aberto'").get().c }
          : {},
      appName: svc.core.getSetting('app_name'),
      orgName: svc.core.getSetting('org_name'),
      demoMode,
      previewSid: '',
      title: '',
      flash: [], errors: {}, old: null,
    });
    next();
  });
  app.use(csrf);
  if (devIframe) {
    app.use((req, res, next) => {
      if (!req._hadSessionCookie && req.session && req.sessionID && (req.user || req.session.csrf)) {
        res.locals.previewSid = signPreviewSid(req.sessionID);
      }
      next();
    });
  }
  app.use(flash);
  app.use(formState);

  app.use(require('./routes/auth')(svc, { demoMode, cookieOptions }));
  app.use(requireAuth);
  app.use(requesterAppRoutes(svc));
  app.use(require('./routes/dashboard')(svc));
  app.use(require('./routes/shop')(svc));
  app.use(require('./routes/requests')(svc));
  app.use(require('./routes/stock')(svc));
  app.use(require('./routes/purchasing')(svc));
  app.use(require('./routes/reports')(svc));
  app.use(require('./routes/notifications')(svc));
  app.use(require('./routes/admin')(svc));

  const isAppApi = (req) => req.path && (req.path === '/app/api' || req.path.startsWith('/app/api/'));
  app.use((req, res) => {
    if (isAppApi(req)) return res.status(404).json({ ok: false, error: 'Recurso não encontrado.' });
    res.status(404).render('error', { title: 'Página não encontrada', status: 404, message: 'A página solicitada não existe.' });
  });
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof util.ServiceError) {
      if (isAppApi(req)) return res.status(err.status).json({ ok: false, error: err.message, details: err.details || null });
      return res.status(err.status).render('error', { title: 'Não foi possível concluir', status: err.status, message: err.message });
    }
    if (err && err.type === 'entity.too.large') {
      if (isAppApi(req)) return res.status(413).json({ ok: false, error: 'Os dados enviados excedem o limite permitido.' });
      return res.status(413).render('error', { title: 'Dados acima do limite', status: 413, message: 'Os dados enviados excedem o limite permitido.' });
    }
    console.error('[erro interno]', err && err.stack ? err.stack : err);
    if (isAppApi(req)) return res.status(500).json({ ok: false, error: 'Ocorreu um erro inesperado. A operação não foi concluída.' });
    res.status(500).render('error', { title: 'Erro interno', status: 500, message: 'Ocorreu um erro inesperado. A operação não foi concluída.' });
  });
  return app;
}

module.exports = { createApp, cookieOptions };
