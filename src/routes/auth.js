'use strict';
const express = require('express');
const { loginLimiter, requireAuth, action } = require('../web/middleware');
const { str, safeInternalPath } = require('../util');

module.exports = function authRoutes(svc, { demoMode, cookieOptions }) {
  const r = express.Router();
  const limiter = loginLimiter();
  const isNonProd = () => process.env.NODE_ENV !== 'production';

  const loginState = () => {
    const nonProd = isNonProd();
    const demoUsers = (demoMode || nonProd)
      ? svc.db.prepare('SELECT name, email, role FROM users WHERE is_demo=1 AND active=1 ORDER BY id').all()
      : [];
    const emptyDb = nonProd && svc.db.prepare('SELECT COUNT(*) c FROM users').get().c === 0;
    const demoDefaultPw = (nonProd && !process.env.DEMO_PASSWORD) ? 'Okean#Demo2026' : '';
    return { demoUsers, emptyDb, demoDefaultPw };
  };

  const finishLogin = (req, res, next, u, extraAudit = null) => {
    limiter.reset(req);
    const wantApp = req.body.destino === 'app' || req.query.destino === 'app';
    const fallback = wantApp ? '/app' : '/';
    const returnTo = wantApp ? '/app' : req.session.returnTo;
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = u.id;
      req.session.loginAt = Date.now();
      svc.core.audit(u.id, 'login.sucesso', 'user', u.id, extraAudit, req.ip);
      res.redirect(safeInternalPath(returnTo, fallback));
    });
  };

  r.get('/entrar', (req, res) => {
    if (req.user) return res.redirect(req.query.destino === 'app' ? '/app' : '/');
    res.render('login', { title: 'Entrar', email: '', destino: req.query.destino === 'app' ? 'app' : '', ...loginState() });
  });

  r.post('/entrar', (req, res, next) => {
    const email = str(req.body.email, 200);
    const destino = req.body.destino === 'app' ? 'app' : '';
    const render = (msg, status = 401) => {
      res.status(status).render('login', { title: 'Entrar', email, destino, loginError: msg, ...loginState() });
    };
    if (!limiter.check(req)) return render('Muitas tentativas. Aguarde 15 minutos e tente novamente.', 429);
    const u = svc.users.authenticate(email, req.body.password);
    if (!u) {
      limiter.fail(req);
      svc.core.audit(null, 'login.falha', 'user', null, { email }, req.ip);
      return render('E-mail ou senha incorretos, ou usuário inativo.');
    }
    finishLogin(req, res, next, u);
  });

  r.post('/entrar/demo', (req, res, next) => {
    if (!isNonProd()) {
      return res.status(404).render('error', { title: 'Página não encontrada', status: 404, message: 'A página solicitada não existe.' });
    }
    const email = str(req.body.email, 200);
    const render = (msg, status = 401) => {
      res.status(status).render('login', { title: 'Entrar', email, loginError: msg, ...loginState() });
    };
    if (!limiter.check(req)) return render('Muitas tentativas. Aguarde 15 minutos e tente novamente.', 429);
    const demoRow = svc.db.prepare('SELECT id FROM users WHERE lower(email)=lower(?) AND is_demo=1 AND active=1').get(email);
    const demoPw = process.env.DEMO_PASSWORD || 'Okean#Demo2026';
    const u = demoRow ? svc.users.authenticate(email, demoPw) : null;
    if (!u) {
      limiter.fail(req);
      return render('Acesso rápido indisponível para este perfil (verifique DEMO_PASSWORD ou informe a senha manualmente).');
    }
    finishLogin(req, res, next, u, { modo: 'demo' });
  });

  r.post('/entrar/popular-demo', (req, res, next) => {
    if (!isNonProd()) {
      return res.status(404).render('error', { title: 'Página não encontrada', status: 404, message: 'A página solicitada não existe.' });
    }
    try {
      const count = svc.db.prepare('SELECT COUNT(*) c FROM users').get().c;
      if (count > 0) {
        req.flash('info', 'O banco de dados já possui usuários cadastrados.');
        return res.redirect('/entrar');
      }
      const { seed } = require('../../scripts/seed-demo');
      seed({ db: svc.db, quiet: true });
      req.flash('success', 'Dados fictícios de demonstração carregados. Escolha um perfil abaixo para entrar.');
      res.redirect('/entrar');
    } catch (e) {
      next(e);
    }
  });

  r.post('/sair', (req, res) => {
    if (req.user) svc.core.audit(req.user.id, 'logout', 'user', req.user.id, null, req.ip);
    req.session.destroy(() => {
      res.clearCookie('okean.sid', cookieOptions ? cookieOptions() : { path: '/' });
      res.redirect('/entrar');
    });
  });

  r.get('/conta', requireAuth, (req, res) => res.render('account', { title: 'Minha conta' }));
  r.post('/conta/senha', requireAuth, action((req, res, next) => new Promise((resolve, reject) => {
    if (req.body.password !== req.body.password_confirm) {
      req.flash('error', 'A confirmação não confere com a nova senha.');
      res.redirect('/conta');
      return resolve();
    }
    try {
      svc.users.changeOwnPassword(req.user, req.body.current, req.body.password);
    } catch (e) {
      return reject(e);
    }
    const uid = req.user.id;
    req.session.regenerate((err) => {
      if (err) return next ? next(err) : reject(err);
      req.session.userId = uid;
      req.session.loginAt = Date.now();
      req.session.flash = [{ type: 'success', message: 'Senha alterada com sucesso. Outras sessões ativas foram encerradas.' }];
      res.redirect('/conta');
      resolve();
    });
  }), { back: '/conta' }));

  return r;
};
