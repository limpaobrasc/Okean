'use strict';
/** Auditoria, notificações e configurações. */
const mailer = require('./mailer');
const { nowIso } = require('../util');

module.exports = function core(db) {
  const getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? null;
  const setSetting = (key, value) =>
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));

  function audit(userId, action, entity = null, entityId = null, details = null, ip = null) {
    db.prepare(`INSERT INTO audit_log(user_id, action, entity, entity_id, details, ip, created_at)
                VALUES (?,?,?,?,?,?,?)`)
      .run(userId || null, action, entity, entityId, details ? JSON.stringify(details) : null, ip, nowIso());
  }

  const pendingEmails = [];
  function flushEmails() {
    if (!db.open) { pendingEmails.length = 0; return; }
    if (db.inTransaction) { setImmediate(flushEmails); return; }
    const batch = pendingEmails.splice(0);
    const existsStmt = db.prepare('SELECT 1 FROM notifications WHERE id=?');
    for (const job of batch) {
      // Ignora notificações cuja transação sofreu rollback.
      if (!existsStmt.get(job.id)) continue;
      mailer.send(job.mail)
        .then((r) => {
          if (db.open) db.prepare('UPDATE notifications SET email_status=? WHERE id=?').run(r.sent ? 'enviado' : r.reason, job.id);
        })
        .catch(() => {
          if (db.open) db.prepare("UPDATE notifications SET email_status='falha' WHERE id=?").run(job.id);
        });
    }
  }

  function notify(userId, { type, title, body = null, link = null }) {
    const wantEmail = mailer.isConfigured() && getSetting('email_notifications') === '1';
    const status = wantEmail ? 'pendente' : 'nao_configurado';
    const info = db.prepare(`INSERT INTO notifications(user_id, type, title, body, link, email_status, created_at)
                             VALUES (?,?,?,?,?,?,?)`).run(userId, type, title, body, link, status, nowIso());
    if (wantEmail) {
      const u = db.prepare('SELECT email FROM users WHERE id=?').get(userId);
      if (u) {
        pendingEmails.push({ id: info.lastInsertRowid, mail: { to: u.email, subject: title, text: `${body || ''}\n\n${link || ''}` } });
        setImmediate(flushEmails);
      }
    }
    return info.lastInsertRowid;
  }

  function notifyRoles(roles, payload, { exceptUserId } = {}) {
    const placeholders = roles.map(() => '?').join(',');
    const users = db.prepare(`SELECT id FROM users WHERE active=1 AND role IN (${placeholders})`).all(...roles);
    for (const u of users) if (u.id !== exceptUserId) notify(u.id, payload);
    return users.length;
  }

  function listNotifications(userId, { unreadOnly = false, limit = 50, offset = 0 } = {}) {
    return db.prepare(`SELECT * FROM notifications WHERE user_id=? ${unreadOnly ? 'AND read_at IS NULL' : ''}
                       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(userId, limit, offset);
  }
  const countNotifications = (userId, unreadOnly = false) =>
    db.prepare(`SELECT COUNT(*) c FROM notifications WHERE user_id=? ${unreadOnly ? 'AND read_at IS NULL' : ''}`).get(userId).c;
  const unreadCount = (userId) => countNotifications(userId, true);

  function markRead(userId, id) {
    return db.prepare('UPDATE notifications SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL').run(nowIso(), id, userId).changes;
  }
  function markAllRead(userId) {
    return db.prepare('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL').run(nowIso(), userId).changes;
  }

  return { audit, notify, notifyRoles, listNotifications, countNotifications, unreadCount, markRead, markAllRead, getSetting, setSetting, mailer };
};
