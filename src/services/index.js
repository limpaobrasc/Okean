'use strict';
const core = require('./core');
const stock = require('./stock');
const requests = require('./requests');
const purchasing = require('./purchasing');
const users = require('./users');

function createServices(db) {
  const c = core(db);
  const s = stock(db, c);
  return {
    db,
    core: c,
    stock: s,
    requests: requests(db, c, s),
    purchasing: purchasing(db, c, s),
    users: users(db, c),
  };
}

module.exports = { createServices };
