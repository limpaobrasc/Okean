'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const { createServices } = require('./services');
const { SqliteStore, csrf, flash, requireAuth, formState } = require('./web/middleware');
const { can, ROLES, REQUEST_STATUS, ALERT_STATUS, PO_STATUS, MOVEMENT_TYPES } = require('./constants');
const util = require('./util');
const { urlWith } = require('./web/list');
const { icon } = require('./web/icons');
const helpers = require('./web/helpers');

function sessionSecret(dataDir) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  // Sem variável definida: gera um segredo aleatório e guarda localmente (nunca um valor fixo no código).
  const file = path.join(dataDir, '.session-secret');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* cria */ }
  const s = crypto.randomBytes(48).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}

function createApp(db, { dataDir = path.join(__dirname, '..', 'data'), demoMode = process.env.DEMO_MODE === '1' } = {}) {
  const svc = createServices(db);
  const app = express();
  app.locals.svc = svc;
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    next();
  });
  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
  app.use(express.urlencoded({ extended: true, limit: '200kb' }));
  app.use(express.json({ limit: '100kb' }));
  app.use(session({
    store: new SqliteStore(db),
    secret: sessionSecret(dataDir),
    name: 'okean.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 8 * 3600e3 },
  }));
  app.use((req, res, next) => {
    // garante que a sessão exista para o token CSRF na tela de login
    if (!req.session.started) req.session.started = Date.now();
    next();
  });

  // Usuário atual + variáveis disponíveis em todas as views.
  app.use((req, res, next) => {
    if (req.session.userId) {
      const u = svc.users.getUser(req.session.userId);
      if (u && u.active) req.user = u;
      else delete req.session.userId;
    }
    Object.assign(res.locals, {
      user: req.user || null,
      can: (perm) => can(req.user, perm),
      unread: req.user ? svc.core.unreadCount(req.user.id) : 0,
      cartCount: req.session.cart ? Object.keys(req.session.cart).length : 0,
      path: req.path,
      query: req.query,
      urlWith: (changes) => urlWith(req.path, req.query, changes),
      sortTh: (list, key, label, cls = '') => {
        const active = list.sort === key;
        const dir = active && list.dir === 'asc' ? 'desc' : 'asc';
        const arrow = active ? (list.dir === 'asc' ? ' ▲' : ' ▼') : '';
        const aria = active ? ` aria-sort="${list.dir === 'asc' ? 'ascending' : 'descending'}"` : '';
        return `<th class="${cls}"${aria}><a class="${active ? 'sorted' : ''}" href="${helpers.esc(urlWith(req.path, req.query, { sort: key, dir, page: 1 }))}">${helpers.esc(label)}${arrow}</a></th>`;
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
      title: '',
      flash: [], errors: {}, old: null,
    });
    next();
  });
  app.use(csrf);
  app.use(flash);
  app.use(formState);

  app.use(require('./routes/auth')(svc, { demoMode }));
  app.use(requireAuth);
  app.use(require('./routes/dashboard')(svc));
  app.use(require('./routes/shop')(svc));
  app.use(require('./routes/requests')(svc));
  app.use(require('./routes/stock')(svc));
  app.use(require('./routes/purchasing')(svc));
  app.use(require('./routes/reports')(svc));
  app.use(require('./routes/notifications')(svc));
  app.use(require('./routes/admin')(svc));

  app.use((req, res) => res.status(404).render('error', { title: 'Página não encontrada', status: 404, message: 'A página solicitada não existe.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof util.ServiceError) {
      return res.status(err.status).render('error', { title: 'Não foi possível concluir', status: err.status, message: err.message });
    }
    console.error(err);
    res.status(500).render('error', { title: 'Erro interno', status: 500, message: 'Ocorreu um erro inesperado. A operação não foi concluída.' });
  });
  return app;
}

module.exports = { createApp };
