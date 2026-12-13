'use strict';
/**
 * Gera DADOS DE DEMONSTRAÇÃO FICTÍCIOS.
 * Uso: npm run seed            (cria ./data/okean.db se estiver vazio)
 *      npm run seed -- --reset (apaga o banco e recria)
 *
 * Recusa rodar com NODE_ENV=production.
 * Todos os nomes de fornecedores, pessoas, projetos e valores são inventados.
 */
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { open } = require('../src/db');
const { createServices } = require('../src/services');
const { clock } = require('../src/util');

const DEMO_PASSWORD = process.env.DEMO_PASSWORD || 'Okean#Demo2026';

function seed({ db: existingDb, dbPath, reset = false, quiet = false } = {}) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Recusado: o gerador de dados de demonstração não roda com NODE_ENV=production.');
  }
  const file = dbPath || process.env.DB_PATH || path.join(__dirname, '..', 'data', 'okean.db');
  if (!existingDb && reset && file !== ':memory:') {
    for (const f of [file, file + '-wal', file + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  const db = existingDb || open(file);
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) {
    if (!quiet) console.log('O banco já possui dados. Use --reset para recriar.');
    return db;
  }
  const svc = createServices(db);
  const log = (...a) => { if (!quiet) console.log(...a); };

  // Relógio simulado: começa 75 dias atrás e avança a cada operação.
  let t = Date.now() - 75 * 86400e3;
  const advance = (hours) => { t += hours * 3600e3; };
  clock.now = () => new Date(t);

  db.transaction(() => {
    // ------------------------------------------------------------ cadastros
    const cat = {};
    for (const n of ['Fixadores', 'Elétrica', 'Hidráulica', 'Ferramentas', 'Segurança', 'Manutenção', 'Outros'])
      cat[n] = db.prepare('INSERT INTO categories(name) VALUES (?)').run(n).lastInsertRowid;
    const unit = {};
    for (const [code, name, frac] of [['UN', 'Unidade', 0], ['CX', 'Caixa', 0], ['PCT', 'Pacote', 0], ['PAR', 'Par', 0],
      ['M', 'Metro', 1], ['L', 'Litro', 1], ['KG', 'Quilograma', 1], ['RL', 'Rolo', 0]])
      unit[code] = db.prepare('INSERT INTO units(code,name,allows_fraction) VALUES (?,?,?)').run(code, name, frac).lastInsertRowid;
    const sup = {};
    for (const [k, name, contact, email] of [
      ['fix', 'Alfa Fixadores Navais Ltda. (fictício)', 'Marina Prado', 'vendas@alfafixadores.example'],
      ['ele', 'Beta Elétrica Marítima S.A. (fictício)', 'Rafael Nunes', 'comercial@betaeletrica.example'],
      ['hid', 'Gama Hidráulica & Conexões (fictício)', 'Paula Reis', 'contato@gamahidraulica.example'],
      ['fer', 'Delta Ferramentas Profissionais (fictício)', 'Jorge Lima', 'pedidos@deltaferramentas.example'],
      ['seg', 'Épsilon EPI e Segurança (fictício)', 'Carla Souza', 'epi@epsilonseg.example'],
      ['man', 'Zeta Química Náutica (fictício)', 'Bruno Alves', 'vendas@zetaquimica.example'],
    ]) sup[k] = db.prepare('INSERT INTO suppliers(name,contact,email,phone) VALUES (?,?,?,?)').run(name, contact, email, '(00) 0000-0000').lastInsertRowid;
    const cc = {};
    for (const [code, name] of [['CC-110', 'Laminação e casco'], ['CC-220', 'Montagem elétrica'], ['CC-330', 'Hidráulica e propulsão'],
      ['CC-440', 'Marcenaria e acabamento'], ['CC-550', 'Manutenção da fábrica'], ['CC-660', 'Pós-venda e garantia']])
      cc[code] = db.prepare('INSERT INTO cost_centers(code,name) VALUES (?,?)').run(code, name).lastInsertRowid;
    const ves = {};
    for (const [code, name] of [['C14', 'OKEAN 57 — Casco 14 (fictício)'], ['C31', 'OKEAN 52 — Casco 31 (fictício)'],
      ['C03', 'OKEAN 80 — Casco 03 (fictício)'], ['C22', 'OKEAN 57 — Casco 22 (fictício)']])
      ves[code] = db.prepare('INSERT INTO vessels(code,name) VALUES (?,?)').run(code, name).lastInsertRowid;

    // -------------------------------------------------------------- usuários
    const hash = bcrypt.hashSync(DEMO_PASSWORD, 10);
    const mk = (name, email, role, dept) => db.prepare('INSERT INTO users(name,email,password_hash,role,department,is_demo,created_at) VALUES (?,?,?,?,?,1,?)')
      .run(name, email, hash, role, dept, new Date(t).toISOString()).lastInsertRowid;
    const U = {
      admin: mk('Helena Martins (demo)', 'admin@demo.okean.local', 'admin', 'TI'),
      almox: mk('Rodrigo Teixeira (demo)', 'almoxarife@demo.okean.local', 'almoxarife', 'Almoxarifado'),
      comprador: mk('Fernanda Lopes (demo)', 'comprador@demo.okean.local', 'comprador', 'Suprimentos'),
      sol: mk('Lucas Ferreira (demo)', 'solicitante@demo.okean.local', 'solicitante', 'Montagem elétrica'),
      sol2: mk('Ana Beatriz Costa (demo)', 'solicitante2@demo.okean.local', 'solicitante', 'Laminação'),
    };
    const user = (k) => svc.users.getUser(U[k]);

    // -------------------------------------------------------------- produtos
    // [sku, nome, descrição, categoria, unidade, local, fornecedor, custo, saldo inicial, mínimo, lote]
    const products = [
      ['FIX-A4-M6x20', 'Parafuso sextavado inox A4 M6×20', 'Aço inox AISI 316, rosca total, DIN 933. Uso em ferragens de convés.', 'Fixadores', 'CX', 'A-01-01', 'fix', '89,90', 40, 10, 20],
      ['FIX-A4-M8x30', 'Parafuso sextavado inox A4 M8×30', 'Aço inox AISI 316, DIN 933, caixa com 50 un.', 'Fixadores', 'CX', 'A-01-02', 'fix', '124,50', 28, 8, 15],
      ['FIX-A4-M5x16-PH', 'Parafuso cabeça panela Phillips inox M5×16', 'Inox A4, ISO 7045, caixa com 100 un.', 'Fixadores', 'CX', 'A-01-03', 'fix', '67,00', 14, 6, 12],
      ['FIX-A2-AUTO-4x25', 'Parafuso autoatarraxante inox 4,2×25', 'Inox A2 cabeça chata, para fixação de painéis internos. Pacote com 200 un.', 'Fixadores', 'PCT', 'A-01-04', 'fix', '45,80', 22, 8, null],
      ['FIX-A4-PORCA-M8', 'Porca autotravante inox A4 M8', 'Com anel de nylon, DIN 985. Caixa com 100 un.', 'Fixadores', 'CX', 'A-02-01', 'fix', '58,40', 9, 5, 10],
      ['FIX-A4-ARR-M8', 'Arruela lisa inox A4 M8', 'DIN 125. Caixa com 200 un.', 'Fixadores', 'CX', 'A-02-02', 'fix', '32,10', 12, 5, null],
      ['FIX-REBITE-4.8', 'Rebite de repuxo inox 4,8×12', 'Rebite pop inox/inox. Caixa com 500 un.', 'Fixadores', 'CX', 'A-02-03', 'fix', '142,00', 6, 3, 6],
      ['FIX-ESTOJO-M10', 'Barra roscada inox A4 M10 × 1 m', 'Para suportes de motor e chumbadores.', 'Fixadores', 'UN', 'A-03-01', 'fix', '74,90', 18, 6, 12],
      ['ELE-CABO-2.5-ES', 'Cabo marítimo estanhado 2,5 mm²', 'Cobre estanhado, isolação dupla, vermelho. Vendido por metro.', 'Elétrica', 'M', 'B-01-01', 'ele', '6,85', 450, 150, 500],
      ['ELE-CABO-6-ES', 'Cabo marítimo estanhado 6 mm²', 'Cobre estanhado, preto. Vendido por metro.', 'Elétrica', 'M', 'B-01-02', 'ele', '15,20', 120, 80, 200],
      ['ELE-TERM-OLHAL-6', 'Terminal olhal estanhado 6 mm² M6', 'Com termorretrátil e adesivo. Pacote com 50 un.', 'Elétrica', 'PCT', 'B-02-01', 'ele', '39,90', 7, 4, 10],
      ['ELE-DISJ-15A', 'Disjuntor de painel 15 A 12/24 V', 'Para quadro de distribuição DC.', 'Elétrica', 'UN', 'B-02-02', 'ele', '68,00', 18, 10, 20],
      ['ELE-FITA-ISOL', 'Fita isolante de alta fusão', 'Rolo 19 mm × 10 m.', 'Elétrica', 'RL', 'B-03-01', 'ele', '27,50', 30, 10, null],
      ['HID-ABRAC-16-25', 'Abraçadeira inox A4 16–25 mm', 'Tipo rosca sem fim, banda 9 mm.', 'Hidráulica', 'UN', 'C-01-01', 'hid', '7,40', 140, 60, 200],
      ['HID-MANG-19-ATOX', 'Mangueira atóxica reforçada 3/4"', 'Para água potável. Vendida por metro.', 'Hidráulica', 'M', 'C-01-02', 'hid', '18,90', 75, 30, 100],
      ['HID-VALV-ESF-1', 'Válvula esfera bronze naval 1"', 'Passagem plena, para tomada de casco.', 'Hidráulica', 'UN', 'C-02-01', 'hid', '189,00', 5, 4, 8],
      ['HID-VEDA-ROSCA', 'Fita veda-rosca PTFE 18 mm × 50 m', '', 'Hidráulica', 'RL', 'C-02-02', 'hid', '9,90', 40, 12, null],
      ['FER-BROCA-HSS-SET', 'Jogo de brocas HSS-Co 1–10 mm', 'Cobalto 5%, 19 peças, estojo metálico.', 'Ferramentas', 'UN', 'D-01-01', 'fer', '249,00', 6, 2, 4],
      ['FER-DISCO-CORTE-115', 'Disco de corte inox 115 × 1,0 mm', 'Para esmerilhadeira 4½". Pacote com 10 un.', 'Ferramentas', 'PCT', 'D-01-02', 'fer', '54,00', 15, 6, 12],
      ['FER-CHAVE-COMB-SET', 'Jogo de chaves combinadas 6–22 mm', 'Cromo-vanádio, 12 peças.', 'Ferramentas', 'UN', 'D-02-01', 'fer', '319,00', 3, 1, 2],
      ['FER-TORQUIM-20-100', 'Torquímetro de estalo 20–100 N·m', 'Encaixe 1/2". Item de ferramentaria controlada.', 'Ferramentas', 'UN', 'D-02-02', 'fer', '689,00', 2, 1, 1],
      ['FER-LIXA-P120', 'Disco de lixa P120 Ø150 mm', 'Com velcro, 15 furos. Caixa com 100 un.', 'Ferramentas', 'CX', 'D-03-01', 'fer', '138,00', 11, 4, 8],
      ['SEG-LUVA-NITR-G', 'Luva nitrílica descartável (G)', 'Caixa com 100 un. CA fictício para demonstração.', 'Segurança', 'CX', 'E-01-01', 'seg', '46,00', 35, 12, 30],
      ['SEG-OCULOS-INC', 'Óculos de proteção incolor', 'Antiembaçante.', 'Segurança', 'UN', 'E-01-02', 'seg', '14,50', 48, 20, 50],
      ['SEG-PFF2-VO', 'Respirador PFF2 com válvula (vapores orgânicos)', 'Para laminação e pintura.', 'Segurança', 'UN', 'E-02-01', 'seg', '19,80', 70, 40, 100],
      ['SEG-PROT-AUR', 'Protetor auricular plug silicone', '', 'Segurança', 'PAR', 'E-02-02', 'seg', '3,90', 120, 40, null],
      ['MAN-SELANTE-PU', 'Selante poliuretano marítimo branco 300 ml', 'Cura úmida, para colagem e vedação acima e abaixo da linha d\'água.', 'Manutenção', 'UN', 'F-01-01', 'man', '78,00', 26, 12, 24],
      ['MAN-DESENG-5L', 'Desengraxante biodegradável', 'Galão de 5 L; controle por litro.', 'Manutenção', 'L', 'F-01-02', 'man', '12,40', 40, 15, 50],
      ['MAN-ACETONA', 'Acetona industrial', 'Para limpeza de ferramentas de laminação; controle por litro.', 'Manutenção', 'L', 'F-02-01', 'man', '16,90', 60, 45, 60],
      ['MAN-POLIDOR-GEL', 'Composto polidor para gelcoat 1 kg', 'Corte médio.', 'Manutenção', 'KG', 'F-02-02', 'man', '98,00', 8, 3, 6],
      ['MAN-PANO-MICRO', 'Pano de microfibra 40×40', 'Pacote com 10 un.', 'Manutenção', 'PCT', 'F-03-01', 'man', '36,00', 14, 6, null],
      ['OUT-ETIQ-PATRIM', 'Etiqueta patrimonial em alumínio', 'Pacote com 100 un.', 'Outros', 'PCT', 'G-01-01', null, null, 4, 0, null],
    ];
    const pid = {};
    for (const [sku, name, description, category, u, location, s, cost, initial, min, lote] of products) {
      pid[sku] = svc.stock.createProduct(user('almox'), {
        sku, name, description, category_id: cat[category], unit_id: unit[u], location, supplier_id: s ? sup[s] : '',
        cost: cost || '', initial_qty: String(initial), min_stock: String(min), reorder_qty: lote ? String(lote) : '', lead_time_days: s ? '7' : '',
      });
      advance(0.2);
    }

    // ------------------------------------------- histórico de solicitações
    const R = svc.requests;
    const projects = ['OKEAN 57 — Casco 14 (fictício)', 'OKEAN 52 — Casco 31 (fictício)', 'OKEAN 80 — Casco 03 (fictício)', 'Manutenção da linha de laminação'];
    const pick = (arr, i) => arr[i % arr.length];
    const scenarios = [
      // [solicitante, cc, itens, desfecho]
      ['sol', 'CC-220', [['ELE-CABO-2.5-ES', 60], ['ELE-TERM-OLHAL-6', 1], ['ELE-FITA-ISOL', 2]], 'atendido'],
      ['sol2', 'CC-110', [['SEG-PFF2-VO', 10], ['MAN-ACETONA', 8], ['SEG-LUVA-NITR-G', 3]], 'atendido'],
      ['sol', 'CC-220', [['ELE-DISJ-15A', 4], ['ELE-CABO-6-ES', 30]], 'atendido'],
      ['sol2', 'CC-330', [['HID-ABRAC-16-25', 40], ['HID-MANG-19-ATOX', 12]], 'atendido'],
      ['sol', 'CC-440', [['FIX-A2-AUTO-4x25', 4], ['FER-LIXA-P120', 2]], 'atendido'],
      ['sol2', 'CC-110', [['SEG-PFF2-VO', 12], ['MAN-ACETONA', 10]], 'atendido'],
      ['sol', 'CC-220', [['ELE-CABO-2.5-ES', 90], ['ELE-CABO-6-ES', 20]], 'atendido'],
      ['sol2', 'CC-330', [['HID-VALV-ESF-1', 2], ['HID-VEDA-ROSCA', 4]], 'recusado'],
      ['sol', 'CC-550', [['MAN-DESENG-5L', 6], ['MAN-PANO-MICRO', 3]], 'atendido'],
      ['sol2', 'CC-110', [['FIX-A4-M8x30', 6], ['FIX-A4-PORCA-M8', 3], ['FIX-A4-ARR-M8', 2]], 'atendido'],
      ['sol', 'CC-220', [['ELE-CABO-2.5-ES', 80], ['ELE-TERM-OLHAL-6', 2]], 'parcial_atendido'],
      ['sol2', 'CC-440', [['MAN-SELANTE-PU', 8], ['MAN-POLIDOR-GEL', 2]], 'atendido'],
      ['sol', 'CC-660', [['FIX-A4-M6x20', 5], ['FIX-A4-M5x16-PH', 2]], 'cancelado_aceito'],
      ['sol2', 'CC-110', [['SEG-PFF2-VO', 14], ['SEG-OCULOS-INC', 6]], 'atendido'],
      ['sol', 'CC-330', [['HID-ABRAC-16-25', 50], ['HID-VALV-ESF-1', 1]], 'atendido'],
      ['sol2', 'CC-550', [['FER-DISCO-CORTE-115', 4], ['SEG-PROT-AUR', 20]], 'atendido'],
      ['sol', 'CC-220', [['ELE-DISJ-15A', 6], ['ELE-FITA-ISOL', 3]], 'aceito'],
      ['sol2', 'CC-110', [['FIX-REBITE-4.8', 2], ['FIX-ESTOJO-M10', 4]], 'aceito'],
      ['sol', 'CC-440', [['FIX-A4-M6x20', 4], ['FER-LIXA-P120', 3], ['MAN-PANO-MICRO', 2]], 'em_analise'],
      ['sol2', 'CC-330', [['HID-MANG-19-ATOX', 18.5], ['HID-VEDA-ROSCA', 3]], 'esclarecimento'],
      ['sol', 'CC-220', [['ELE-CABO-6-ES', 25], ['ELE-TERM-OLHAL-6', 1]], 'enviado'],
      ['sol2', 'CC-110', [['SEG-LUVA-NITR-G', 4], ['MAN-ACETONA', 12]], 'enviado'],
      ['sol', 'CC-550', [['FER-TORQUIM-20-100', 1]], 'rascunho'],
    ];
    scenarios.forEach(([who, ccCode, items, outcome], i) => {
      advance(48 + (i % 3) * 20);
      const u = user(who);
      const id = R.createRequest(u, {
        cost_center_id: cc[ccCode], project: pick(projects, i),
        vessel_id: pick([ves.C14, ves.C31, ves.C03, ''], i),
        justification: pick(['Montagem do quadro elétrico de popa.', 'Reposição para a célula de laminação.', 'Instalação do sistema de água doce.', 'Acabamento interno da cabine.', ''], i),
        items: items.map(([sku, qty]) => ({ product_id: pid[sku], qty })),
      });
      if (outcome === 'rascunho') return;
      R.submitRequest(u, id);
      advance(2);
      if (outcome === 'enviado') return;
      R.startReview(user('almox'), id);
      advance(1);
      if (outcome === 'em_analise') return;
      if (outcome === 'esclarecimento') {
        R.requestClarification(user('almox'), id, 'A mangueira é para a linha de água potável ou para o dreno do ar-condicionado? Temos bitolas diferentes.');
        return;
      }
      if (outcome === 'recusado') {
        R.refuseRequest(user('almox'), id, 'Válvulas de casco só são liberadas com a ordem de serviço da engenharia. Anexe a OS e envie um novo pedido.');
        return;
      }
      const r = R.getRequest(user('almox'), id);
      if (outcome === 'parcial_atendido') {
        const q = {}; r.items.forEach((it, k) => { q[it.id] = k === 0 ? it.qty_requested / 2 : it.qty_requested; });
        R.acceptRequest(user('almox'), id, { quantities: q, notes: 'Liberada metade do cabo; o restante será entregue após o recebimento da compra.' });
      } else {
        R.acceptRequest(user('almox'), id, { notes: outcome === 'aceito' ? 'Separado no balcão 2.' : '' });
      }
      advance(3);
      if (outcome === 'cancelado_aceito') {
        R.cancelRequest(user('almox'), id, 'Serviço de garantia reagendado pelo cliente; material devolvido às prateleiras.');
        return;
      }
      if (outcome === 'atendido' || outcome === 'parcial_atendido') R.markDelivered(user('almox'), id, 'Retirado no balcão do almoxarifado.');
    });

    // ------------------------------------------------- entradas e compras
    advance(30);
    svc.stock.manualMovement(user('almox'), pid['SEG-LUVA-NITR-G'], { kind: 'entrada', quantity: '20', supplier_id: sup.seg, document_ref: 'NF 000.481 (fictícia)', reason: 'Compra avulsa' });
    advance(6);
    svc.stock.manualMovement(user('almox'), pid['FIX-A4-ARR-M8'], { kind: 'ajuste', new_quantity: '9', reason: 'Inventário cíclico: 1 caixa avariada descartada.' });
    advance(10);
    svc.stock.manualMovement(user('almox'), pid['FER-CHAVE-COMB-SET'], { kind: 'transferencia', to_location: 'Ferramentaria — armário 3', reason: 'Item passou a ser controlado pela ferramentaria' });

    // Trabalha alguns alertas de reposição criados pelo histórico.
    const alerts = db.prepare("SELECT a.id, p.sku FROM replenishment_alerts a JOIN products p ON p.id=a.product_id WHERE a.status='aberto' ORDER BY a.id").all();
    const P = svc.purchasing;
    alerts.forEach((a, i) => {
      advance(5);
      if (i === 0) {
        P.setAlertStatus(user('comprador'), a.id, 'em_cotacao', 'Cotação solicitada a 3 fornecedores.');
      } else if (i === 1) {
        const full = P.getAlert(a.id);
        const po = P.createPurchaseOrder(user('comprador'), { alert_id: a.id, reference: `PC-${2026}-${String(310 + i).padStart(4, '0')}`, qty_ordered: String(full.suggested_qty), expected_date: new Date(t + 7 * 86400e3).toISOString().slice(0, 10), unit_cost: '' });
        if (i === 1) { advance(48); P.receivePurchaseOrder(user('almox'), po, { quantity: String(full.suggested_qty), document_ref: 'NF 001.202 (fictícia)' }); }
      } else if (i === 2) {
        const full = P.getAlert(a.id);
        P.createPurchaseOrder(user('comprador'), { alert_id: a.id, reference: `PC-${2026}-${String(310 + i).padStart(4, '0')}`, qty_ordered: String(full.suggested_qty), expected_date: new Date(t + 10 * 86400e3).toISOString().slice(0, 10) });
      }
    });
    log(`Alertas gerados no histórico: ${alerts.length}`);

    // Movimento recente (mês corrente) para o relatório mensal por embarcação.
    t = Math.max(t, Date.now() - 9 * 86400e3);
    const stepH = Math.max(0.5, (Date.now() - 2 * 3600e3 - t) / 3600e3 / 6); // distribui até agora, sem datas futuras
    const recent = [
      ['sol', 'CC-220', 'C22', [['ELE-CABO-2.5-ES', 40], ['ELE-FITA-ISOL', 2], ['FIX-A4-M6x20', 2]]],
      ['sol2', 'CC-110', 'C14', [['SEG-OCULOS-INC', 4], ['SEG-PROT-AUR', 10], ['FIX-A2-AUTO-4x25', 2]]],
      ['sol', 'CC-330', 'C31', [['HID-ABRAC-16-25', 12], ['HID-MANG-19-ATOX', 6.5]]],
      ['sol2', 'CC-440', 'C22', [['MAN-PANO-MICRO', 2], ['FER-LIXA-P120', 1], ['MAN-DESENG-5L', 4]]],
      ['sol', 'CC-220', 'C14', [['ELE-CABO-6-ES', 15], ['ELE-TERM-OLHAL-6', 1]]],
      ['sol2', 'CC-550', '', [['SEG-LUVA-NITR-G', 2], ['MAN-ACETONA', 5]]],
    ];
    recent.forEach(([who, ccCode, vCode, items], i) => {
      advance(stepH * 0.7);
      const u = user(who);
      const id = R.createRequest(u, {
        cost_center_id: cc[ccCode], vessel_id: vCode ? ves[vCode] : '', project: vCode ? '' : 'Manutenção da linha de laminação',
        items: items.map(([sku, qty]) => ({ product_id: pid[sku], qty })),
      });
      R.submitRequest(u, id);
      advance(stepH * 0.1);
      try {
        R.acceptRequest(user('almox'), id, { notes: 'Separado no balcão 1.' });
        advance(stepH * 0.2);
        R.markDelivered(user('almox'), id, 'Retirado no balcão do almoxarifado.');
      } catch (e) { log('Pedido recente mantido em análise:', e.message); }
    });

    // Favoritos iniciais dos solicitantes no aplicativo móvel (/app)
    const favIns = db.prepare('INSERT OR IGNORE INTO user_favorites(user_id, product_id) VALUES (?, ?)');
    for (const sku of ['ELE-CABO-2.5-ES', 'ELE-TERM-OLHAL-6', 'ELE-DISJ-15A', 'SEG-LUVA-NITR-G', 'FIX-A4-M6x20']) {
      favIns.run(U.sol, pid[sku]);
    }
    for (const sku of ['SEG-PFF2-VO', 'MAN-ACETONA', 'MAN-SELANTE-PU', 'FIX-A2-AUTO-4x25']) {
      favIns.run(U.sol2, pid[sku]);
    }
    for (const sku of ['FIX-A4-M6x20', 'ELE-CABO-2.5-ES', 'SEG-LUVA-NITR-G']) {
      favIns.run(U.admin, pid[sku]);
    }

    // Mensagem do sistema para a central de notificações do administrador.
    svc.core.notify(U.admin, { type: 'sistema', title: 'Bem-vindo ao ambiente de demonstração', body: 'Todos os dados deste banco são fictícios. As notificações por e-mail estão desativadas até que um servidor SMTP seja configurado.', link: '/admin' });
  })();

  clock.now = () => new Date();
  log('Banco de demonstração criado em', file);
  log('Usuários (senha:', DEMO_PASSWORD + '):');
  for (const u of db.prepare('SELECT email, role FROM users ORDER BY id').all()) log(`  ${u.role.padEnd(12)} ${u.email}`);
  return db;
}

if (require.main === module) {
  if (process.env.NODE_ENV === 'production') {
    console.error('Recusado: o gerador de dados de demonstração não roda com NODE_ENV=production.');
    process.exit(1);
  }
  seed({ reset: process.argv.includes('--reset') });
}

module.exports = { seed, DEMO_PASSWORD };
