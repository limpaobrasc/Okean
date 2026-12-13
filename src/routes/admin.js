'use strict';
const express = require('express');
const { requirePerm, action, wrap } = require('../web/middleware');
const { paginate } = require('../web/list');
const { ROLES, PERMISSIONS } = require('../constants');
const { ServiceError, parseId, parseNumber, str, dayStartIso } = require('../util');

const LOOKUP_PAGES = {
  categorias: { table: 'categories', title: 'Categorias' },
  unidades: { table: 'units', title: 'Unidades de medida' },
  fornecedores: { table: 'suppliers', title: 'Fornecedores' },
  'centros-de-custo': { table: 'cost_centers', title: 'Centros de custo' },
  embarcacoes: { table: 'vessels', title: 'Embarcações' },
};

module.exports = function adminRoutes(svc) {
  const r = express.Router();
  const db = svc.db;
  r.use('/admin', requirePerm('admin.manage'));

  const paramId = (req, msg = 'Registro não encontrado.') => {
    const id = parseId(req.params.id);
    if (!id) throw new ServiceError(msg, 404);
    return id;
  };

  r.get('/admin', wrap((req, res) => {
    const stats = {
      users: db.prepare('SELECT role, COUNT(*) c FROM users WHERE active=1 GROUP BY role').all(),
      demo: db.prepare('SELECT COUNT(*) c FROM users WHERE is_demo=1 AND active=1').get().c,
    };
    res.render('admin/index', { title: 'Administração', stats, smtp: svc.core.mailer.isConfigured(), PERMISSIONS });
  }));

  // ---------------------------------------------------------------- usuários
  r.get('/admin/usuarios', wrap((req, res) => {
    const where = [];
    const params = [];
    const term = str(req.query.q, 200);
    if (term) { const like = `%${term}%`; where.push('(name LIKE ? OR email LIKE ? OR department LIKE ?)'); params.push(like, like, like); }
    if (ROLES[req.query.perfil]) { where.push('role=?'); params.push(req.query.perfil); }
    if (req.query.ativos !== '0') where.push('active=1');
    const list = paginate(db, {
      select: 'id, name, email, role, department, active, is_demo, last_login_at', from: 'users', where, params, query: req.query,
      sorts: { nome: 'name', email: 'email', perfil: 'role', acesso: 'last_login_at' }, defaultSort: 'nome',
    });
    res.render('admin/users', { title: 'Usuários', list });
  }));
  r.get('/admin/usuarios/novo', (req, res) => res.render('admin/user_form', { title: 'Novo usuário', u: null }));
  r.post('/admin/usuarios/novo', action((req, res) => {
    svc.users.createUser(req.user, req.body);
    req.flash('success', 'Usuário criado.');
    res.redirect('/admin/usuarios');
  }, { back: '/admin/usuarios/novo' }));
  r.get('/admin/usuarios/:id', action((req, res) => {
    const u = svc.users.getUser(paramId(req, 'Usuário não encontrado.'));
    if (!u) throw new ServiceError('Usuário não encontrado.', 404);
    res.render('admin/user_form', { title: `Editar ${u.name}`, u });
  }));
  r.post('/admin/usuarios/:id', action((req, res) => {
    const id = paramId(req, 'Usuário não encontrado.');
    svc.users.updateUser(req.user, id, req.body);
    req.flash('success', 'Usuário atualizado.');
    res.redirect('/admin/usuarios');
  }, { back: (req) => `/admin/usuarios/${parseId(req.params.id) || ''}` }));

  // ------------------------------------------------------ cadastros auxiliares
  r.get('/admin/cadastros/:tipo', action((req, res) => {
    const cfg = LOOKUP_PAGES[req.params.tipo];
    if (!cfg) throw new ServiceError('Cadastro não encontrado.', 404);
    const usage = { categories: 'category_id', units: 'unit_id', suppliers: 'supplier_id' }[cfg.table];
    const reqCol = cfg.table === 'vessels' ? 'vessel_id' : 'cost_center_id';
    const rows = db.prepare(`SELECT t.*${usage ? `, (SELECT COUNT(*) FROM products WHERE ${usage}=t.id) uso` : `, (SELECT COUNT(*) FROM requests WHERE ${reqCol}=t.id) uso`} FROM ${cfg.table} t ORDER BY ${['units', 'cost_centers', 'vessels'].includes(cfg.table) ? 'code' : 'name'}`).all();
    const editId = parseId(req.query.editar);
    const editing = editId ? rows.find((x) => x.id === editId) : null;
    res.render('admin/lookup', { title: cfg.title, cfg, tipo: req.params.tipo, rows, editing, LOOKUP_PAGES });
  }));
  r.post('/admin/cadastros/:tipo', action((req, res) => {
    const cfg = LOOKUP_PAGES[req.params.tipo];
    if (!cfg) throw new ServiceError('Cadastro não encontrado.', 404);
    svc.users.saveLookup(req.user, cfg.table, parseId(req.body.id), req.body);
    req.flash('success', 'Registro salvo.');
    res.redirect(`/admin/cadastros/${req.params.tipo}`);
  }, { back: (req) => `/admin/cadastros/${encodeURIComponent(req.params.tipo || '')}` }));
  r.post('/admin/cadastros/:tipo/:id/ativo', action((req, res) => {
    const cfg = LOOKUP_PAGES[req.params.tipo];
    if (!cfg) throw new ServiceError('Cadastro não encontrado.', 404);
    svc.users.toggleLookup(req.user, cfg.table, paramId(req));
    req.flash('success', 'Situação alterada.');
    res.redirect(`/admin/cadastros/${req.params.tipo}`);
  }, { back: (req) => `/admin/cadastros/${encodeURIComponent(req.params.tipo || '')}` }));

  // ---------------------------------------------------------- configurações
  r.get('/admin/configuracoes', (req, res) => {
    const s = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((x) => [x.key, x.value]));
    res.render('admin/settings', { title: 'Configurações', s, smtp: svc.core.mailer.isConfigured() });
  });
  r.post('/admin/configuracoes', action((req, res) => {
    const factor = parseNumber(req.body.reorder_factor);
    if (!Number.isFinite(factor) || factor < 1 || factor > 10) throw new ServiceError('O fator de reposição deve estar entre 1 e 10.', 422);
    const appName = str(req.body.app_name, 60);
    const orgName = str(req.body.org_name, 80);
    if (!appName || !orgName) throw new ServiceError('Informe o nome do sistema e da organização.', 422);
    svc.core.setSetting('app_name', appName);
    svc.core.setSetting('org_name', orgName);
    svc.core.setSetting('reorder_factor', factor);
    svc.core.setSetting('email_notifications', req.body.email_notifications === '1' ? '1' : '0');
    svc.core.audit(req.user.id, 'configuracoes.alteradas', 'settings', null, { app_name: appName, org_name: orgName, reorder_factor: factor, email: req.body.email_notifications === '1' });
    req.flash('success', 'Configurações salvas.');
    res.redirect('/admin/configuracoes');
  }, { back: '/admin/configuracoes' }));

  // -------------------------------------------------------------- auditoria
  r.get('/admin/auditoria', wrap((req, res) => {
    const where = [];
    const params = [];
    const term = str(req.query.q, 200);
    if (term) { const like = `%${term}%`; where.push('(a.action LIKE ? OR a.details LIKE ? OR u.name LIKE ?)'); params.push(like, like, like); }
    if (dayStartIso(req.query.de)) { where.push('a.created_at >= ?'); params.push(dayStartIso(req.query.de)); }
    if (dayStartIso(req.query.ate)) { where.push('a.created_at < ?'); params.push(dayStartIso(req.query.ate, 1)); }
    const list = paginate(db, {
      select: 'a.*, u.name user_name', from: 'audit_log a LEFT JOIN users u ON u.id=a.user_id', where, params, query: req.query, pageSize: 40,
      sorts: { data: 'a.created_at' }, defaultSort: 'data', defaultDir: 'desc',
    });
    res.render('admin/audit', { title: 'Trilha de auditoria', list });
  }));

  return r;
};
