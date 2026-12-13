'use strict';

const ROLES = {
  solicitante: 'Solicitante',
  almoxarife: 'Almoxarife',
  comprador: 'Comprador',
  admin: 'Administrador',
};

const REQUEST_STATUS = {
  rascunho: 'Rascunho',
  enviado: 'Enviado',
  em_analise: 'Em análise',
  aceito: 'Aceito para atendimento',
  parcial: 'Parcialmente atendido',
  atendido: 'Atendido/Retirado',
  recusado: 'Recusado',
  cancelado: 'Cancelado',
};

const ALERT_STATUS = {
  aberto: 'Aberto',
  em_cotacao: 'Em cotação',
  pedido_realizado: 'Pedido de compra realizado',
  recebido: 'Recebido',
  encerrado: 'Encerrado',
};
const ALERT_OPEN = ['aberto', 'em_cotacao', 'pedido_realizado'];

const PO_STATUS = {
  aberto: 'Aguardando entrega',
  parcial: 'Recebido parcialmente',
  recebido: 'Recebido',
  cancelado: 'Cancelado',
};

const MOVEMENT_TYPES = {
  entrada: 'Entrada',
  saida: 'Saída',
  ajuste: 'Ajuste',
  transferencia: 'Transferência',
  estorno: 'Estorno',
};

/** Permissões por perfil. O administrador tem todas. */
const PERMISSIONS = {
  'dashboard.view': ['solicitante', 'almoxarife', 'comprador', 'admin'],
  'shop.use': ['solicitante', 'almoxarife', 'comprador', 'admin'],
  'requests.own': ['solicitante', 'almoxarife', 'comprador', 'admin'],
  'requests.manage': ['almoxarife', 'admin'],
  'stock.view': ['almoxarife', 'comprador', 'admin'],
  'stock.manage': ['almoxarife', 'admin'],
  'stock.cost': ['almoxarife', 'comprador', 'admin'],
  'purchasing.view': ['almoxarife', 'comprador', 'admin'],
  'purchasing.manage': ['comprador', 'admin'],
  'purchasing.receive': ['comprador', 'almoxarife', 'admin'],
  'reports.view': ['almoxarife', 'comprador', 'admin'],
  'admin.manage': ['admin'],
};

function can(user, perm) {
  if (!user) return false;
  const roles = PERMISSIONS[perm];
  if (!roles) throw new Error('Permissão desconhecida: ' + perm);
  return roles.includes(user.role);
}

module.exports = {
  ROLES, REQUEST_STATUS, ALERT_STATUS, ALERT_OPEN, PO_STATUS, MOVEMENT_TYPES, PERMISSIONS, can,
};
