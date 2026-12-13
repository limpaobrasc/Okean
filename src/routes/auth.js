'use strict';
const express = require('express');
const { loginLimiter, requireAuth, action } = require('../web/middleware');
const { str, safeInternalPath } = require('../util');

module.exports = function authRoutes(svc, { demoMode, cookieOptions }) {
  const r = express.Router();
  const limiter = loginLimiter();

  r.get('/entrar', (req, res) => {
    if (req.user) return res.redirect('/');
    const demoUsers = demoMode
      ? svc.db.prepare('SELECT name, email, role FROM users WHERE is_demo=1 AND active=1 ORDER BY id').all()
      : [];
    res.render('login', { title: 'Entrar', demoUsers, email: '' });
  });

  r.post('/entrar', (req, res, next) => {
    const email = str(req.body.email, 200);
    const render = (msg, status = 401) => {
      const demoUsers = demoMode ? svc.db.prepare('SELECT name, email, role FROM users WHERE is_demo=1 AND active=1 ORDER BY id').all() : [];
      res.status(status).render('login', { title: 'Entrar', demoUsers, email, loginError: msg });
    };
    if (!limiter.check(req)) return render('Muitas tentativas. Aguarde 15 minutos e tente novamente.', 429);
    const u = svc.users.authenticate(email, req.body.password);
    if (!u) {
      limiter.fail(req);
      svc.core.audit(null, 'login.falha', 'user', null, { email }, req.ip);
      return render('E-mail ou senha incorretos, ou usuário inativo.');
    }
    limiter.reset(req);
    const returnTo = req.session.returnTo;
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = u.id;
      req.session.loginAt = Date.now();
      svc.core.audit(u.id, 'login.sucesso', 'user', u.id, null, req.ip);
      res.redirect(safeInternalPath(returnTo, '/'));
    });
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
