'use strict';
/** Usuários, autenticação e cadastros auxiliares (categorias, unidades, fornecedores, centros de custo). */
const bcrypt = require('bcryptjs');
const { ServiceError, nowIso, str } = require('../util');
const { ROLES } = require('../constants');

const BCRYPT_ROUNDS = 12;

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'A senha deve ter pelo menos 10 caracteres.';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'A senha deve conter letras e números.';
  return null;
}

module.exports = function users(db, core) {
  const DUMMY_HASH = bcrypt.hashSync('senha-inexistente-para-tempo-constante', 10);

  function authenticate(email, password) {
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(str(email, 200));
    // Compara sempre para não revelar, pelo tempo de resposta, se o e-mail existe.
    const ok = bcrypt.compareSync(String(password || ''), u ? u.password_hash : DUMMY_HASH);
    if (!u || !ok || !u.active) return null;
    db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(nowIso(), u.id);
    return u;
  }

  const getUser = (id) => db.prepare('SELECT id, name, email, role, department, active, is_demo, created_at, last_login_at FROM users WHERE id=?').get(id);

  function parseUser(input, { isNew }) {
    const errors = {};
    const d = {
      name: str(input.name, 100),
      email: str(input.email, 200).toLowerCase(),
      role: str(input.role, 20),
      department: str(input.department, 80) || null,
    };
    if (!d.name) errors.name = 'Informe o nome.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) errors.email = 'E-mail inválido.';
    if (!ROLES[d.role]) errors.role = 'Selecione o perfil.';
    if (isNew || input.password) {
      const e = validatePassword(input.password);
      if (e) errors.password = e;
    }
    if (Object.keys(errors).length) throw new ServiceError('Verifique os campos destacados.', 422, errors);
    return d;
  }

  function createUser(actor, input) {
    const d = parseUser(input, { isNew: true });
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(d.email))
      throw new ServiceError('Verifique os campos destacados.', 422, { email: 'E-mail já cadastrado.' });
    const id = db.prepare('INSERT INTO users(name,email,password_hash,role,department,created_at) VALUES (?,?,?,?,?,?)')
      .run(d.name, d.email, bcrypt.hashSync(input.password, BCRYPT_ROUNDS), d.role, d.department, nowIso()).lastInsertRowid;
    core.audit(actor ? actor.id : null, 'usuario.criado', 'user', id, { email: d.email, perfil: d.role });
    return id;
  }

  function updateUser(actor, id, input) {
    const d = parseUser(input, { isNew: false });
    const before = getUser(id);
    if (!before) throw new ServiceError('Usuário não encontrado.', 404);
    if (db.prepare('SELECT 1 FROM users WHERE email=? AND id<>?').get(d.email, id))
      throw new ServiceError('Verifique os campos destacados.', 422, { email: 'E-mail já cadastrado.' });
    const active = input.active === '1' || input.active === true ? 1 : 0;
    if (actor.id === id && (d.role !== 'admin' || !active))
      throw new ServiceError('Você não pode remover seu próprio acesso de administrador.', 409);
    if (before.role === 'admin' && (d.role !== 'admin' || !active)) {
      const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND active=1 AND id<>?").get(id).c;
      if (!admins) throw new ServiceError('É necessário manter ao menos um administrador ativo.', 409);
    }
    db.prepare('UPDATE users SET name=?, email=?, role=?, department=?, active=? WHERE id=?').run(d.name, d.email, d.role, d.department, active, id);
    if (input.password) {
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(input.password, BCRYPT_ROUNDS), id);
      // encerra as sessões do usuário cuja senha mudou
      db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(id);
    }
    if (!active) db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(id);
    core.audit(actor.id, 'usuario.editado', 'user', id, {
      perfil: before.role !== d.role ? { de: before.role, para: d.role } : undefined,
      ativo: before.active !== active ? active : undefined,
      senha_redefinida: input.password ? true : undefined,
    });
  }

  function changeOwnPassword(user, current, next) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!bcrypt.compareSync(String(current || ''), u.password_hash)) throw new ServiceError('Senha atual incorreta.', 422, { current: 'Incorreta.' });
    const e = validatePassword(next);
    if (e) throw new ServiceError(e, 422, { password: e });
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(next, BCRYPT_ROUNDS), user.id);
    core.audit(user.id, 'usuario.senha_alterada', 'user', user.id);
  }

  // ------------------------------------------------- cadastros auxiliares
  const LOOKUPS = {
    categories: { fields: ['name'], label: 'Categoria', unique: 'name' },
    units: { fields: ['code', 'name', 'allows_fraction'], label: 'Unidade', unique: 'code' },
    suppliers: { fields: ['name', 'contact', 'email', 'phone'], label: 'Fornecedor', unique: 'name' },
    cost_centers: { fields: ['code', 'name'], label: 'Centro de custo', unique: 'code' },
  };

  function saveLookup(actor, table, id, input) {
    const cfg = LOOKUPS[table];
    if (!cfg) throw new ServiceError('Cadastro inválido.', 404);
    const d = {};
    for (const f of cfg.fields) d[f] = f === 'allows_fraction' ? (input[f] === '1' ? 1 : 0) : (str(input[f], 120) || null);
    if (!d[cfg.unique]) throw new ServiceError(`Informe ${cfg.unique === 'code' ? 'o código' : 'o nome'}.`, 422);
    if (table !== 'categories' && 'name' in d && !d.name) throw new ServiceError('Informe o nome.', 422);
    const dup = db.prepare(`SELECT id FROM ${table} WHERE ${cfg.unique}=? AND id<>?`).get(d[cfg.unique], id || 0);
    if (dup) throw new ServiceError(`${cfg.label} já cadastrado(a).`, 422);
    if (id) {
      if (table === 'units' && !d.allows_fraction) {
        const frac = db.prepare('SELECT COUNT(*) c FROM products WHERE unit_id=? AND (quantity <> CAST(quantity AS INTEGER) OR min_stock <> CAST(min_stock AS INTEGER))').get(id).c;
        if (frac) throw new ServiceError('Há produtos com saldo fracionado nesta unidade; não é possível desativar frações.', 409);
      }
      db.prepare(`UPDATE ${table} SET ${cfg.fields.map((f) => `${f}=?`).join(',')} WHERE id=?`).run(...cfg.fields.map((f) => d[f]), id);
    } else {
      id = db.prepare(`INSERT INTO ${table}(${cfg.fields.join(',')}) VALUES (${cfg.fields.map(() => '?').join(',')})`).run(...cfg.fields.map((f) => d[f])).lastInsertRowid;
    }
    core.audit(actor.id, `cadastro.${table}`, table, id, d);
    return id;
  }

  function toggleLookup(actor, table, id) {
    if (!['categories', 'suppliers', 'cost_centers'].includes(table)) throw new ServiceError('Cadastro inválido.', 404);
    const r = db.prepare(`UPDATE ${table} SET active = 1 - active WHERE id=?`).run(id);
    if (!r.changes) throw new ServiceError('Registro não encontrado.', 404);
    core.audit(actor.id, `cadastro.${table}.ativo`, table, id);
  }

  return { authenticate, getUser, createUser, updateUser, changeOwnPassword, validatePassword, saveLookup, toggleLookup, LOOKUPS, BCRYPT_ROUNDS };
};
