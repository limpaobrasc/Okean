'use strict';
const express = require('express');
const { wrap } = require('../web/middleware');

module.exports = function notificationRoutes(svc) {
  const r = express.Router();
  const C = svc.core;
  const PAGE = 25;

  r.get('/notificacoes', wrap((req, res) => {
    const unreadOnly = req.query.filtro === 'nao_lidas';
    const total = C.countNotifications(req.user.id, unreadOnly);
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const page = Math.min(Math.max(1, parseInt(req.query.page, 10) || 1), pages);
    const items = C.listNotifications(req.user.id, { unreadOnly, limit: PAGE, offset: (page - 1) * PAGE });
    res.render('notifications', { title: 'Notificações', items, unreadOnly, list: { page, pages, total } });
  }));

  // Abre o link da notificação e a marca como lida.
  r.get('/notificacoes/:id/abrir', (req, res) => {
    const n = svc.db.prepare('SELECT * FROM notifications WHERE id=? AND user_id=?').get(Number(req.params.id), req.user.id);
    if (!n) return res.redirect('/notificacoes');
    C.markRead(req.user.id, n.id);
    res.redirect(n.link && n.link.startsWith('/') && !n.link.startsWith('//') ? n.link : '/notificacoes');
  });
  r.post('/notificacoes/:id/lida', (req, res) => {
    C.markRead(req.user.id, Number(req.params.id));
    res.redirect('/notificacoes' + (req.body.filtro ? `?filtro=${encodeURIComponent(req.body.filtro)}` : ''));
  });
  r.post('/notificacoes/marcar-todas', (req, res) => {
    const n = C.markAllRead(req.user.id);
    req.flash('success', n ? `${n} notificação(ões) marcada(s) como lida(s).` : 'Não havia notificações não lidas.');
    res.redirect('/notificacoes');
  });

  return r;
};
