// Controlador do Aplicativo Mobile/PWA do Solicitante (/app).
// Compatível com CSP estrita ('self'): sem eval, sem scripts inline e sem atributos style inline.
(function () {
  'use strict';

  var body = document.body;
  if (!body || !document.getElementById('mapp')) return;

  var csrfToken = body.getAttribute('data-csrf') || '';
  var previewSid = body.getAttribute('data-psid') || '';
  var initialTab = body.getAttribute('data-initial-tab') || 'inicio';
  var initialOrder = body.getAttribute('data-initial-order') || '';

  var state = {
    tab: initialTab,
    user: null,
    summary: { activeCount: 0, pickupCount: 0, clarifyCount: 0, draftCount: 0, unreadCount: 0 },
    categories: [],
    costCenters: [],
    vessels: [],
    defaults: { cost_center_id: '', vessel_id: '', project: '', justification: '' },
    editingDraft: null,
    favoriteIds: new Set(),
    favorites: [],
    cart: [],
    cartMap: {},
    highlights: { clarifyRequests: [], pickupRequests: [], recentRequests: [] },
    catalog: { items: [], page: 1, pages: 1, total: 0, q: '', categoria: '', favoritos: false, disponivel: false },
    orders: { items: [], filtro: 'ativos', q: '' },
    notifs: { items: [] },
    bagFormDirty: false,
    submitIntent: 'enviar'
  };

  var toastTimer = null;
  var searchTimer = null;
  var orderSearchTimer = null;
  var deferredInstallPrompt = null;
  var scanStream = null;
  var scanRaf = null;

  // ------------------------------------------------------------- utilitários
  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtQty(n) {
    if (n === null || n === undefined || n === '') return '0';
    return Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function showToast(msg, kind) {
    var el = document.getElementById('mapp-toast');
    if (!el || !msg) return;
    el.textContent = msg;
    el.className = 'mapp-toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3600);
  }

  function apiFetch(url, opts) {
    opts = opts || {};
    var headers = Object.assign({ 'Accept': 'application/json' }, opts.headers || {});
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
    if (previewSid) headers['x-preview-sid'] = previewSid;
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    return fetch(url, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body,
      credentials: 'same-origin'
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: 'Resposta inválida do servidor.' }; })
        .then(function (data) {
          if (res.status === 401 && data && data.loginUrl) {
            var nextLogin = data.loginUrl;
            if (previewSid) nextLogin += (nextLogin.indexOf('?') >= 0 ? '&' : '?') + '_psid=' + encodeURIComponent(previewSid);
            window.location.href = nextLogin;
            throw new Error('Sessão expirada.');
          }
          if (!res.ok || (data && data.ok === false)) {
            var err = new Error((data && data.error) || 'Não foi possível concluir a operação.');
            err.details = data && data.details;
            throw err;
          }
          return data;
        });
    });
  }

  function syncCartIndex(cartItems) {
    state.cart = cartItems || [];
    var map = {};
    state.cart.forEach(function (it) { map[it.product_id] = it.qty; });
    state.cartMap = map;
  }

  function statusTone(st) {
    if (st === 'aceito' || st === 'atendido') return 'ok';
    if (st === 'parcial' || st === 'em_analise') return 'low';
    if (st === 'recusado' || st === 'cancelado') return 'out';
    if (st === 'enviado') return 'info';
    return 'neutral';
  }

  // ------------------------------------------------ navegação entre as abas
  function switchTab(tab, skipHistory) {
    var valid = ['inicio', 'catalogo', 'sacola', 'pedidos', 'avisos'];
    if (valid.indexOf(tab) < 0) tab = 'inicio';
    state.tab = tab;

    valid.forEach(function (t) {
      var view = document.getElementById('view-' + t);
      var btn = document.getElementById('tab-' + t);
      if (view) view.hidden = (t !== tab);
      if (btn) btn.setAttribute('aria-selected', t === tab ? 'true' : 'false');
    });

    if (!skipHistory && window.history && window.history.replaceState) {
      var u = new URL(window.location.href);
      if (tab === 'inicio') u.searchParams.delete('aba');
      else u.searchParams.set('aba', tab);
      u.searchParams.delete('pedido');
      window.history.replaceState(null, '', u.pathname + u.search);
    }

    if (tab === 'catalogo') loadCatalog();
    else if (tab === 'sacola') renderBag();
    else if (tab === 'pedidos') loadOrders();
    else if (tab === 'avisos') loadNotifs();
    else if (tab === 'inicio') renderHome();

    window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  }

  // ------------------------------------------------ atualização de badges
  function renderBadges() {
    var bBag = document.getElementById('badge-bag');
    var bOrd = document.getElementById('badge-orders');
    var bUnr = document.getElementById('badge-unread');
    var sAct = document.getElementById('stat-active');
    var sPic = document.getElementById('stat-pickup');
    var sDra = document.getElementById('stat-draft');

    var bagLen = state.cart.length;
    if (bBag) {
      bBag.textContent = String(bagLen);
      bBag.hidden = bagLen === 0;
    }

    var attCount = (state.summary.clarifyCount || 0) + (state.summary.pickupCount || 0);
    if (bOrd) {
      bOrd.textContent = String(attCount);
      bOrd.hidden = attCount === 0;
    }

    var unread = state.summary.unreadCount || 0;
    if (bUnr) {
      bUnr.textContent = unread > 99 ? '99+' : String(unread);
      bUnr.hidden = unread === 0;
    }

    if (sAct) sAct.textContent = String(state.summary.activeCount || 0);
    if (sPic) sPic.textContent = String(state.summary.pickupCount || 0);
    if (sDra) sDra.textContent = String(state.summary.draftCount || 0);

    var floatBar = document.getElementById('catalog-bag-bar');
    var floatLbl = document.getElementById('catalog-bag-label');
    if (floatBar && floatLbl) {
      floatBar.hidden = bagLen === 0;
      floatLbl.textContent = bagLen === 1 ? '1 material na sacola' : bagLen + ' materiais na sacola';
    }
  }

  // ------------------------------------------------ cartão reutilizável item
  function renderProductCard(p) {
    var pid = p.id || p.product_id;
    var inBag = state.cartMap[pid] || 0;
    var isFav = state.favoriteIds.has(pid);
    var qtyStock = Number(p.quantity);
    var stockBadge = qtyStock <= 0
      ? '<span class="mapp-pill out">Sem saldo</span>'
      : (p.min_stock > 0 && qtyStock <= p.min_stock
        ? '<span class="mapp-pill low">Saldo: ' + esc(fmtQty(qtyStock)) + ' ' + esc(p.unit_code) + '</span>'
        : '<span class="mapp-pill ok">Disponível: ' + esc(fmtQty(qtyStock)) + ' ' + esc(p.unit_code) + '</span>');

    var step = p.allows_fraction ? '0.5' : '1';
    var controls = inBag > 0
      ? '<div class="mapp-stepper">'
          + '<button type="button" class="mapp-step-btn" data-bag-delta="-' + step + '" data-pid="' + pid + '" aria-label="Diminuir quantidade">−</button>'
          + '<input type="text" inputmode="decimal" class="mapp-step-input" value="' + esc(fmtQty(inBag)) + '" data-bag-input="' + pid + '" aria-label="Quantidade na sacola">'
          + '<button type="button" class="mapp-step-btn" data-bag-delta="' + step + '" data-pid="' + pid + '" aria-label="Aumentar quantidade">+</button>'
        + '</div>'
      : '<button type="button" class="mapp-add-btn" data-bag-add="' + pid + '" data-step="1">+ Sacola</button>';

    return '<article class="mapp-item-card">'
      + '<div class="mapp-item-top">'
        + '<div>'
          + '<div class="mapp-sku-row">'
            + '<span class="mapp-sku">' + esc(p.sku) + '</span>'
            + '<span class="mapp-cat-tag">' + esc(p.category_name || '') + '</span>'
          + '</div>'
          + '<h3 class="mapp-item-name">' + esc(p.name) + '</h3>'
          + (p.description ? '<p class="mapp-item-desc">' + esc(p.description) + '</p>' : '')
        + '</div>'
        + '<button type="button" class="mapp-fav-btn' + (isFav ? ' is-fav' : '') + '" data-fav-toggle="' + pid + '" aria-pressed="' + (isFav ? 'true' : 'false') + '" title="' + (isFav ? 'Remover dos favoritos' : 'Salvar nos favoritos') + '">'
          + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2.5 15 8.6 21.7 9.6 16.8 14.3 18 21 12 17.8 6 21 7.2 14.3 2.3 9.6 9 8.6 12 2.5"/></svg>'
        + '</button>'
      + '</div>'
      + '<div class="mapp-item-foot">'
        + '<div class="mapp-stock-meta">'
          + stockBadge
          + (p.location ? '<span class="mapp-loc">Local ' + esc(p.location) + '</span>' : '')
        + '</div>'
        + controls
      + '</div>'
    + '</article>';
  }

  function renderOrderCard(r) {
    var tone = statusTone(r.status);
    var subtitle = [r.cost_center_code, r.project].filter(Boolean).join(' · ') || 'Sem centro/projeto';
    return '<article class="mapp-order-card">'
      + '<div class="mapp-order-top">'
        + '<span class="mapp-order-code">' + esc(r.code) + '</span>'
        + '<span class="mapp-pill ' + tone + '">' + esc(r.needs_clarification ? 'Responder dúvida' : r.status_label) + '</span>'
      + '</div>'
      + '<div class="mapp-order-proj">' + esc(subtitle) + '</div>'
      + (r.items_preview ? '<div class="mapp-order-preview">' + esc(r.items_preview) + '</div>' : '')
      + '<div class="mapp-order-foot">'
        + '<span>' + esc(r.item_count) + (r.item_count === 1 ? ' item' : ' itens') + ' · ' + esc(fmtDateTime(r.updated_at)) + '</span>'
        + '<div class="mapp-order-btns">'
          + '<button type="button" class="mapp-mini-btn" data-repeat-order="' + r.id + '" title="Copiar itens para a sacola">↻ Repetir</button>'
          + '<button type="button" class="mapp-mini-btn primary" data-open-order="' + r.id + '">Abrir</button>'
        + '</div>'
      + '</div>'
    + '</article>';
  }

  // ------------------------------------------------------- renderizar INÍCIO
  function renderHome() {
    // 1. Esclarecimentos pendentes
    var clarifyBox = document.getElementById('home-clarify-box');
    var clarifies = state.highlights.clarifyRequests || [];
    if (clarifyBox) {
      if (!clarifies.length) {
        clarifyBox.hidden = true;
        clarifyBox.innerHTML = '';
      } else {
        clarifyBox.hidden = false;
        clarifyBox.innerHTML = '<div class="mapp-callout warn">'
          + '<div class="mapp-callout-head"><span class="mapp-callout-title">Atenção: almoxarifado aguarda sua resposta (' + clarifies.length + ')</span></div>'
          + clarifies.map(function (r) {
            return '<div class="mapp-pickup-ticket" data-open-order="' + r.id + '">'
              + '<div><div class="mapp-order-code">' + esc(r.code) + '</div><div class="mapp-pickup-meta">' + esc(r.project || r.items_preview || 'Toque para responder') + '</div></div>'
              + '<span class="btn xs sand">Responder</span>'
            + '</div>';
          }).join('')
        + '</div>';
      }
    }

    // 2. Prontos para retirada no balcão
    var pickupBox = document.getElementById('home-pickup-box');
    var pickups = state.highlights.pickupRequests || [];
    if (pickupBox) {
      if (!pickups.length) {
        pickupBox.hidden = true;
        pickupBox.innerHTML = '';
      } else {
        pickupBox.hidden = false;
        pickupBox.innerHTML = '<div class="mapp-callout ready">'
          + '<div class="mapp-callout-head"><span class="mapp-callout-title">Material separado para retirada no balcão!</span></div>'
          + pickups.map(function (r) {
            return '<div class="mapp-pickup-ticket" data-open-order="' + r.id + '">'
              + '<div>'
                + '<div class="mapp-pickup-code">' + esc(r.code) + '</div>'
                + '<div class="mapp-pickup-meta">' + esc(r.status_label) + (r.project ? ' · ' + esc(r.project) : '') + '</div>'
              + '</div>'
              + '<span class="mapp-mini-btn">Ver vale</span>'
            + '</div>';
          }).join('')
        + '</div>';
      }
    }

    // 3. Favoritos
    var favList = document.getElementById('home-favorites-list');
    if (favList) {
      if (!state.favorites.length) {
        favList.innerHTML = '<div class="mapp-empty"><strong>Nenhum favorito salvo</strong>Toque na estrela ★ em qualquer item do Catálogo para tê-lo sempre à mão aqui.</div>';
      } else {
        favList.innerHTML = state.favorites.slice(0, 5).map(renderProductCard).join('');
      }
    }

    // 4. Últimas solicitações
    var recList = document.getElementById('home-recent-list');
    var recents = state.highlights.recentRequests || [];
    if (recList) {
      if (!recents.length) {
        recList.innerHTML = '<div class="mapp-empty"><strong>Nenhuma solicitação ainda</strong>Monte sua primeira solicitação na aba Catálogo.</div>';
      } else {
        recList.innerHTML = recents.slice(0, 4).map(renderOrderCard).join('');
      }
    }
  }

  // ----------------------------------------------------- renderizar CATÁLOGO
  function renderCategoryChips() {
    var bar = document.getElementById('cat-filter-chips');
    if (!bar) return;
    var html = '<button type="button" class="mapp-chip' + (!state.catalog.categoria && !state.catalog.favoritos ? ' is-active' : '') + '" data-cat-id="">Todos</button>'
      + '<button type="button" class="mapp-chip' + (state.catalog.favoritos ? ' is-active' : '') + '" data-toggle-fav="1">★ Favoritos</button>'
      + '<button type="button" class="mapp-chip' + (state.catalog.disponivel ? ' is-active' : '') + '" data-toggle-avail="1">Com saldo</button>';

    state.categories.forEach(function (c) {
      var active = String(state.catalog.categoria) === String(c.id);
      html += '<button type="button" class="mapp-chip' + (active ? ' is-active' : '') + '" data-cat-id="' + c.id + '">'
        + esc(c.name) + '</button>';
    });
    bar.innerHTML = html;
  }

  function loadCatalog() {
    var listEl = document.getElementById('catalog-list');
    var pagerEl = document.getElementById('catalog-pager');
    renderCategoryChips();
    var params = new URLSearchParams();
    if (state.catalog.q) params.set('q', state.catalog.q);
    if (state.catalog.categoria) params.set('categoria', state.catalog.categoria);
    if (state.catalog.favoritos) params.set('favoritos', '1');
    if (state.catalog.disponivel) params.set('disponivel', '1');
    params.set('page', String(state.catalog.page || 1));

    return apiFetch('/app/api/catalogo?' + params.toString()).then(function (data) {
      state.catalog.items = data.items || [];
      state.catalog.page = data.page || 1;
      state.catalog.pages = data.pages || 1;
      state.catalog.total = data.total || 0;
      renderCatalogList();
      if (pagerEl) {
        pagerEl.hidden = state.catalog.pages <= 1;
        var info = document.getElementById('cat-page-info');
        var prev = document.getElementById('cat-prev');
        var next = document.getElementById('cat-next');
        if (info) info.textContent = 'Página ' + state.catalog.page + ' de ' + state.catalog.pages + ' (' + state.catalog.total + ')';
        if (prev) prev.disabled = state.catalog.page <= 1;
        if (next) next.disabled = state.catalog.page >= state.catalog.pages;
      }
    }).catch(function (err) {
      if (listEl) listEl.innerHTML = '<div class="mapp-empty"><strong>Falha ao carregar catálogo</strong>' + esc(err.message) + '</div>';
    });
  }

  function renderCatalogList() {
    var listEl = document.getElementById('catalog-list');
    if (!listEl) return;
    if (!state.catalog.items.length) {
      listEl.innerHTML = '<div class="mapp-empty"><strong>Nenhum material encontrado</strong>Ajuste os filtros ou limpe o termo de busca.</div>';
      return;
    }
    listEl.innerHTML = state.catalog.items.map(renderProductCard).join('');
  }

  // ------------------------------------------------------- renderizar SACOLA
  function populateCostCenters() {
    var sel = document.getElementById('bag-cc');
    if (!sel) return;
    var current = sel.value || state.defaults.cost_center_id || '';
    var opts = '<option value="">Selecione o centro de custo…</option>';
    state.costCenters.forEach(function (cc) {
      var selected = String(current) === String(cc.id) ? ' selected' : '';
      opts += '<option value="' + cc.id + '"' + selected + '>' + esc(cc.code + ' — ' + cc.name) + '</option>';
    });
    sel.innerHTML = opts;

    var vsel = document.getElementById('bag-vessel');
    if (vsel) {
      var vcur = vsel.value || state.defaults.vessel_id || '';
      var vopts = '<option value="">Não se aplica (uso geral da fábrica)</option>';
      (state.vessels || []).forEach(function (v) {
        var selected = String(vcur) === String(v.id) ? ' selected' : '';
        vopts += '<option value="' + v.id + '"' + selected + '>' + esc(v.code + ' — ' + v.name) + '</option>';
      });
      vsel.innerHTML = vopts;
    }

    if (!state.bagFormDirty) {
      var proj = document.getElementById('bag-project');
      var just = document.getElementById('bag-just');
      if (proj && state.defaults.project !== undefined) proj.value = state.defaults.project || '';
      if (just && state.defaults.justification !== undefined) just.value = state.defaults.justification || '';
    }
  }

  function renderBag() {
    var listEl = document.getElementById('bag-items-list');
    var formEl = document.getElementById('bag-submit-form');
    var clearBtn = document.getElementById('btn-clear-bag');
    var draftBanner = document.getElementById('bag-draft-banner');
    var draftText = document.getElementById('bag-draft-text');

    if (draftBanner && draftText) {
      if (state.editingDraft) {
        draftBanner.hidden = false;
        draftText.textContent = 'Editando rascunho ' + state.editingDraft.code;
      } else {
        draftBanner.hidden = true;
      }
    }

    if (!state.cart.length) {
      if (clearBtn) clearBtn.hidden = true;
      if (formEl) formEl.hidden = true;
      if (listEl) {
        listEl.innerHTML = '<div class="mapp-empty">'
          + '<strong>Sua sacola está vazia</strong>'
          + 'Adicione materiais pelo Catálogo ou use "Repetir" em um pedido anterior.'
          + '<div class="mt"><button type="button" class="btn sand xs" data-nav-tab="catalogo">Ir para o Catálogo</button></div>'
        + '</div>';
      }
      return;
    }

    if (clearBtn) clearBtn.hidden = false;
    if (formEl) formEl.hidden = false;
    populateCostCenters();

    if (listEl) {
      listEl.innerHTML = state.cart.map(function (it) {
        var step = it.allows_fraction ? '0.5' : '1';
        var warnBadge = it.over_stock
          ? '<span class="mapp-pill low">Acima do saldo (' + esc(fmtQty(it.stock_qty)) + ' ' + esc(it.unit_code) + ')</span>'
          : '<span class="mapp-pill ok">Saldo: ' + esc(fmtQty(it.stock_qty)) + ' ' + esc(it.unit_code) + '</span>';

        return '<article class="mapp-item-card">'
          + '<div class="mapp-item-top">'
            + '<div>'
              + '<div class="mapp-sku-row"><span class="mapp-sku">' + esc(it.sku) + '</span><span class="mapp-cat-tag">' + esc(it.unit_code) + '</span></div>'
              + '<h3 class="mapp-item-name">' + esc(it.name) + '</h3>'
            + '</div>'
            + '<button type="button" class="mapp-mini-btn" data-bag-remove="' + it.product_id + '" aria-label="Remover item">Remover</button>'
          + '</div>'
          + '<div class="mapp-item-foot">'
            + '<div class="mapp-stock-meta">' + warnBadge + '</div>'
            + '<div class="mapp-stepper">'
              + '<button type="button" class="mapp-step-btn" data-bag-delta="-' + step + '" data-pid="' + it.product_id + '" aria-label="Diminuir">−</button>'
              + '<input type="text" inputmode="decimal" class="mapp-step-input" value="' + esc(fmtQty(it.qty)) + '" data-bag-input="' + it.product_id + '" aria-label="Quantidade">'
              + '<button type="button" class="mapp-step-btn" data-bag-delta="' + step + '" data-pid="' + it.product_id + '" aria-label="Aumentar">+</button>'
            + '</div>'
          + '</div>'
        + '</article>';
      }).join('');
    }
  }

  // ------------------------------------------------------ renderizar PEDIDOS
  function loadOrders() {
    var listEl = document.getElementById('orders-list');
    var params = new URLSearchParams();
    params.set('filtro', state.orders.filtro || 'ativos');
    if (state.orders.q) params.set('q', state.orders.q);

    document.querySelectorAll('[data-order-filter]').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-order-filter') === state.orders.filtro);
    });

    return apiFetch('/app/api/pedidos?' + params.toString()).then(function (data) {
      state.orders.items = data.items || [];
      if (data.summary) state.summary = data.summary;
      renderBadges();
      if (!listEl) return;
      if (!state.orders.items.length) {
        listEl.innerHTML = '<div class="mapp-empty"><strong>Nenhuma solicitação neste filtro</strong>Altere o filtro acima ou envie uma nova solicitação.</div>';
        return;
      }
      listEl.innerHTML = state.orders.items.map(renderOrderCard).join('');
    }).catch(function (err) {
      if (listEl) listEl.innerHTML = '<div class="mapp-empty"><strong>Erro ao carregar pedidos</strong>' + esc(err.message) + '</div>';
    });
  }

  // ---------------------------------------------- gaveta DETALHE DO PEDIDO
  function buildStepperHtml(st) {
    if (st === 'recusado' || st === 'cancelado') {
      return '<div class="mapp-callout warn"><div class="mapp-callout-title">Solicitação ' + esc(st === 'recusado' ? 'recusada' : 'cancelada') + '</div></div>';
    }
    var stage = st === 'rascunho' ? 1
      : (st === 'enviado' || st === 'em_analise') ? 2
      : (st === 'aceito' || st === 'parcial') ? 3
      : 4;
    var labels = ['1. Rascunho', '2. Análise', '3. Separado', '4. Retirado'];
    return '<div class="mapp-steps">' + labels.map(function (lbl, idx) {
      var n = idx + 1;
      var cls = n < stage ? 'done' : (n === stage ? 'current' : '');
      return '<div class="mapp-step-dot ' + cls + '">' + lbl + '</div>';
    }).join('') + '</div>';
  }

  function renderOrderSheet(rq) {
    var titleEl = document.getElementById('sheet-order-title');
    var bodyEl = document.getElementById('sheet-order-body');
    var dlg = document.getElementById('sheet-order');
    if (!bodyEl || !dlg) return;

    if (titleEl) titleEl.textContent = rq.code + ' · ' + rq.status_label;

    var pickupBanner = (rq.status === 'aceito' || rq.status === 'parcial')
      ? '<div class="mapp-callout ready">'
          + '<div class="mapp-callout-title">Pronto para retirada no almoxarifado</div>'
          + '<div class="mapp-pickup-ticket">'
            + '<div><div class="mapp-pickup-code">' + esc(rq.code) + '</div><div class="mapp-pickup-meta">Apresente este código no balcão de entrega</div></div>'
            + '<span class="mapp-pill ok">' + esc(rq.status_label) + '</span>'
          + '</div>'
          + (rq.reviewer_notes ? '<p class="mt muted">Obs. do almoxarifado: ' + esc(rq.reviewer_notes) + '</p>' : '')
        + '</div>'
      : '';

    var metaHtml = '<div class="mapp-item-card">'
      + '<div class="mapp-sku-row"><span class="mapp-pill ' + statusTone(rq.status) + '">' + esc(rq.status_label) + '</span>'
      + (rq.needs_clarification ? '<span class="mapp-pill low">Dúvida pendente</span>' : '') + '</div>'
      + (rq.cost_center_code ? '<div><strong>Centro de custo:</strong> ' + esc(rq.cost_center_code + ' — ' + rq.cost_center_name) + '</div>' : '')
      + (rq.project ? '<div><strong>Casco / Projeto:</strong> ' + esc(rq.project) + '</div>' : '')
      + (rq.justification ? '<div><strong>Aplicação:</strong> ' + esc(rq.justification) + '</div>' : '')
      + (rq.reviewer_notes && rq.status !== 'aceito' && rq.status !== 'parcial' ? '<div class="mt"><strong>Parecer:</strong> ' + esc(rq.reviewer_notes) + '</div>' : '')
    + '</div>';

    var itemsHtml = '<div class="mapp-sec mt"><div class="mapp-sec-head"><h2>Materiais (' + rq.items.length + ')</h2></div><div class="mapp-list">'
      + rq.items.map(function (it) {
        var appr = it.qty_approved !== null && it.qty_approved !== undefined
          ? ' · <strong>Liberado: ' + esc(fmtQty(it.qty_approved)) + ' ' + esc(it.unit_code) + '</strong>'
          : '';
        return '<div class="mapp-item-card">'
          + '<div class="mapp-sku-row"><span class="mapp-sku">' + esc(it.sku) + '</span>'
          + (it.location ? '<span class="mapp-loc">Local ' + esc(it.location) + '</span>' : '') + '</div>'
          + '<div class="mapp-item-name">' + esc(it.name) + '</div>'
          + '<div class="mapp-stock-meta">Solicitado: ' + esc(fmtQty(it.qty_requested)) + ' ' + esc(it.unit_code) + appr + '</div>'
        + '</div>';
      }).join('')
      + '</div></div>';

    var msgsHtml = '';
    if (rq.messages.length || rq.actions.canReply) {
      msgsHtml = '<div class="mapp-sec mt"><div class="mapp-sec-head"><h2>Mensagens e esclarecimentos</h2></div>'
        + (rq.messages.length
          ? '<div class="mapp-msg-list">' + rq.messages.map(function (m) {
              return '<div class="mapp-msg' + (m.is_mine ? ' mine' : '') + '">'
                + '<div class="mapp-msg-meta">' + esc(m.user_name) + ' (' + esc(m.user_role) + ') · ' + esc(fmtDateTime(m.created_at)) + '</div>'
                + '<div>' + esc(m.body) + '</div>'
              + '</div>';
            }).join('') + '</div>'
          : '<p class="muted">Nenhuma mensagem registrada ainda.</p>')
        + (rq.actions.canReply
          ? '<form data-reply-form="' + rq.id + '" class="stack mt">'
              + '<div class="field"><label for="reply-msg">Responder ao almoxarifado</label>'
              + '<textarea id="reply-msg" name="message" rows="2" required maxlength="1000" placeholder="Digite o esclarecimento ou complemento…"></textarea></div>'
              + '<button type="submit" class="btn sand block">Enviar resposta</button>'
            + '</form>'
          : '')
      + '</div>';
    }

    var actionsHtml = '<div class="mapp-sec mt"><div class="mapp-submit-row">'
      + (rq.actions.canSubmitDraft ? '<button type="button" class="btn sand block" data-draft-submit="' + rq.id + '">Enviar rascunho ao almoxarifado</button>' : '')
      + (rq.actions.canEditDraft ? '<button type="button" class="btn secondary block" data-draft-edit="' + rq.id + '">Editar rascunho na sacola</button>' : '')
      + (rq.actions.canRepeat ? '<button type="button" class="btn secondary block" data-repeat-order="' + rq.id + '">↻ Repetir este pedido na sacola</button>' : '')
      + (rq.actions.canDeleteDraft ? '<button type="button" class="btn ghost block" data-draft-delete="' + rq.id + '">Excluir rascunho</button>' : '')
      + (rq.actions.canCancel && !rq.actions.canDeleteDraft
          ? '<form data-cancel-form="' + rq.id + '" class="stack mt">'
              + '<div class="field"><label for="cancel-reason">Cancelar solicitação (opcional: motivo)</label>'
              + '<input id="cancel-reason" name="reason" type="text" maxlength="500" placeholder="Ex.: Material não será mais aplicado neste casco"></div>'
              + '<button type="submit" class="btn ghost block">Cancelar solicitação</button>'
            + '</form>'
          : '')
      + '</div></div>';

    bodyEl.innerHTML = buildStepperHtml(rq.status) + pickupBanner + metaHtml + msgsHtml + itemsHtml + actionsHtml;
    if (!dlg.open && typeof dlg.showModal === 'function') dlg.showModal();
  }

  function openOrder(id) {
    return apiFetch('/app/api/pedidos/' + id).then(function (data) {
      renderOrderSheet(data.request);
    }).catch(function (err) {
      showToast(err.message, 'error');
    });
  }

  // ------------------------------------------------------- renderizar AVISOS
  function loadNotifs() {
    var listEl = document.getElementById('notifs-list');
    return apiFetch('/app/api/avisos').then(function (data) {
      state.notifs.items = data.items || [];
      state.summary.unreadCount = data.unreadCount || 0;
      renderBadges();
      if (!listEl) return;
      if (!state.notifs.items.length) {
        listEl.innerHTML = '<div class="mapp-empty"><strong>Nenhum aviso no momento</strong>Quando o almoxarifado aprovar, separar ou pedir esclarecimentos, você verá aqui.</div>';
        return;
      }
      listEl.innerHTML = state.notifs.items.map(function (n) {
        return '<article class="mapp-notif-card' + (!n.read ? ' is-unread' : '') + '" data-notif-id="' + n.id + '" data-notif-req="' + (n.request_id || '') + '">'
          + '<div class="mapp-notif-title">' + esc(n.title) + '</div>'
          + (n.body ? '<div class="mapp-notif-body">' + esc(n.body) + '</div>' : '')
          + '<div class="mapp-notif-time">' + esc(fmtDateTime(n.created_at)) + (n.request_id ? ' · Toque para abrir o pedido' : '') + '</div>'
        + '</article>';
      }).join('');
    }).catch(function (err) {
      if (listEl) listEl.innerHTML = '<div class="mapp-empty"><strong>Erro ao carregar avisos</strong>' + esc(err.message) + '</div>';
    });
  }

  // ------------------------------------------------- mutações sacola/favorito
  function updateBagItem(pid, qty, mode) {
    return apiFetch('/app/api/sacola/item', {
      method: 'POST',
      body: { product_id: pid, qty: qty, mode: mode || 'set' }
    }).then(function (data) {
      syncCartIndex(data.cart);
      renderBadges();
      if (state.tab === 'inicio') renderHome();
      else if (state.tab === 'catalogo') renderCatalogList();
      else if (state.tab === 'sacola') renderBag();
      if (data.warning) showToast(data.warning, 'warn');
      else if (mode === 'add') showToast(data.message || 'Adicionado à sacola.');
    }).catch(function (err) {
      showToast(err.message, 'error');
      if (state.tab === 'sacola') renderBag();
      else if (state.tab === 'catalogo') renderCatalogList();
    });
  }

  function toggleFavorite(pid) {
    return apiFetch('/app/api/favoritos/' + pid, { method: 'POST' }).then(function (data) {
      state.favoriteIds = new Set(data.favoriteIds || []);
      state.favorites = data.favorites || [];
      if (state.tab === 'inicio') renderHome();
      else if (state.tab === 'catalogo') {
        if (state.catalog.favoritos) loadCatalog();
        else renderCatalogList();
      }
      showToast(data.favored ? 'Salvo nos seus favoritos ★' : 'Removido dos favoritos.');
    }).catch(function (err) {
      showToast(err.message, 'error');
    });
  }

  function repeatOrder(orderId) {
    return apiFetch('/app/api/pedidos/' + orderId + '/repetir', { method: 'POST' }).then(function (data) {
      syncCartIndex(data.cart);
      state.editingDraft = null;
      if (data.preset) {
        state.defaults = data.preset;
        state.bagFormDirty = false;
      }
      var dlg = document.getElementById('sheet-order');
      if (dlg && dlg.open) dlg.close();
      renderBadges();
      switchTab('sacola');
      showToast(data.message);
    }).catch(function (err) {
      showToast(err.message, 'error');
    });
  }

  function refreshAllState() {
    return apiFetch('/app/api/estado').then(function (data) {
      state.user = data.user;
      state.summary = data.summary || state.summary;
      state.categories = data.categories || [];
      state.costCenters = data.costCenters || [];
      state.vessels = data.vessels || [];
      state.defaults = data.defaults || state.defaults;
      state.editingDraft = data.editingDraft || null;
      state.favoriteIds = new Set(data.favoriteIds || []);
      state.favorites = data.favorites || [];
      state.highlights = data.highlights || state.highlights;
      syncCartIndex(data.cart || []);
      renderBadges();
      renderHome();
      if (state.tab === 'catalogo') loadCatalog();
      else if (state.tab === 'sacola') renderBag();
      else if (state.tab === 'pedidos') loadOrders();
      else if (state.tab === 'avisos') loadNotifs();
    }).catch(function (err) {
      showToast(err.message, 'error');
    });
  }

  // ------------------------------------------------ leitor / busca por SKU
  function stopCamera() {
    if (scanRaf) { cancelAnimationFrame(scanRaf); scanRaf = null; }
    if (scanStream) {
      scanStream.getTracks().forEach(function (t) { t.stop(); });
      scanStream = null;
    }
    var v = document.getElementById('scan-video');
    if (v) { v.srcObject = null; v.hidden = true; }
  }

  function lookupSku(skuText) {
    var code = String(skuText || '').trim();
    if (!code) return;
    apiFetch('/app/api/catalogo?sku=' + encodeURIComponent(code)).then(function (data) {
      stopCamera();
      var dlg = document.getElementById('sheet-scan');
      if (dlg && dlg.open) dlg.close();
      state.catalog.q = code;
      state.catalog.categoria = '';
      state.catalog.favoritos = false;
      state.catalog.page = 1;
      var sInput = document.getElementById('cat-search');
      var sClear = document.getElementById('cat-search-clear');
      if (sInput) sInput.value = code;
      if (sClear) sClear.hidden = false;
      switchTab('catalogo');
      if (data.items && data.items.length === 1) {
        showToast('Encontrado: ' + data.items[0].name);
      } else if (!data.items || !data.items.length) {
        showToast('Código "' + code + '" exato não localizado; exibindo busca aproximada.', 'warn');
      }
    }).catch(function (err) {
      showToast(err.message, 'error');
    });
  }

  // ---------------------------------------------------- eventos delegados
  document.addEventListener('click', function (e) {
    var tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      e.preventDefault();
      switchTab(tabBtn.getAttribute('data-tab'));
      return;
    }

    var navTab = e.target.closest('[data-nav-tab]');
    if (navTab) {
      e.preventDefault();
      switchTab(navTab.getAttribute('data-nav-tab'));
      return;
    }

    var goOrd = e.target.closest('[data-go-orders]');
    if (goOrd) {
      state.orders.filtro = goOrd.getAttribute('data-go-orders') || 'ativos';
      switchTab('pedidos');
      return;
    }

    var goFav = e.target.closest('[data-go-catalog-fav]');
    if (goFav) {
      state.catalog.favoritos = true;
      state.catalog.categoria = '';
      state.catalog.page = 1;
      switchTab('catalogo');
      return;
    }

    var catChip = e.target.closest('[data-cat-id]');
    if (catChip) {
      var cid = catChip.getAttribute('data-cat-id') || '';
      state.catalog.categoria = cid;
      if (!cid) state.catalog.favoritos = false;
      state.catalog.page = 1;
      loadCatalog();
      return;
    }

    var favChip = e.target.closest('[data-toggle-fav]');
    if (favChip) {
      state.catalog.favoritos = !state.catalog.favoritos;
      state.catalog.page = 1;
      loadCatalog();
      return;
    }

    var availChip = e.target.closest('[data-toggle-avail]');
    if (availChip) {
      state.catalog.disponivel = !state.catalog.disponivel;
      state.catalog.page = 1;
      loadCatalog();
      return;
    }

    var ordChip = e.target.closest('[data-order-filter]');
    if (ordChip) {
      state.orders.filtro = ordChip.getAttribute('data-order-filter') || 'ativos';
      loadOrders();
      return;
    }

    var favToggle = e.target.closest('[data-fav-toggle]');
    if (favToggle) {
      toggleFavorite(favToggle.getAttribute('data-fav-toggle'));
      return;
    }

    var addBtn = e.target.closest('[data-bag-add]');
    if (addBtn) {
      updateBagItem(addBtn.getAttribute('data-bag-add'), 1, 'add');
      return;
    }

    var deltaBtn = e.target.closest('[data-bag-delta]');
    if (deltaBtn) {
      var pid = Number(deltaBtn.getAttribute('data-pid'));
      var delta = Number(deltaBtn.getAttribute('data-bag-delta'));
      var cur = Number(state.cartMap[pid] || 0);
      var next = Math.round((cur + delta) * 1000) / 1000;
      updateBagItem(pid, Math.max(0, next), 'set');
      return;
    }

    var remBtn = e.target.closest('[data-bag-remove]');
    if (remBtn) {
      updateBagItem(remBtn.getAttribute('data-bag-remove'), 0, 'set');
      return;
    }

    var openOrd = e.target.closest('[data-open-order]');
    if (openOrd && !e.target.closest('[data-repeat-order]')) {
      openOrder(openOrd.getAttribute('data-open-order'));
      return;
    }

    var repBtn = e.target.closest('[data-repeat-order]');
    if (repBtn) {
      repeatOrder(repBtn.getAttribute('data-repeat-order'));
      return;
    }

    var draftSub = e.target.closest('[data-draft-submit]');
    if (draftSub) {
      var dId = draftSub.getAttribute('data-draft-submit');
      apiFetch('/app/api/pedidos/' + dId + '/enviar-rascunho', { method: 'POST' }).then(function (data) {
        state.summary = data.summary || state.summary;
        renderOrderSheet(data.request);
        refreshAllState();
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
      return;
    }

    var draftEd = e.target.closest('[data-draft-edit]');
    if (draftEd) {
      var edId = draftEd.getAttribute('data-draft-edit');
      apiFetch('/app/api/pedidos/' + edId + '/editar-rascunho', { method: 'POST' }).then(function (data) {
        syncCartIndex(data.cart);
        state.editingDraft = data.editingDraft;
        state.defaults = data.defaults || state.defaults;
        state.bagFormDirty = false;
        var dlg = document.getElementById('sheet-order');
        if (dlg && dlg.open) dlg.close();
        renderBadges();
        switchTab('sacola');
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
      return;
    }

    var draftDel = e.target.closest('[data-draft-delete]');
    if (draftDel) {
      var delId = draftDel.getAttribute('data-draft-delete');
      apiFetch('/app/api/pedidos/' + delId + '/excluir-rascunho', { method: 'POST' }).then(function (data) {
        var dlg = document.getElementById('sheet-order');
        if (dlg && dlg.open) dlg.close();
        refreshAllState();
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
      return;
    }

    var notifCard = e.target.closest('[data-notif-id]');
    if (notifCard) {
      var nid = notifCard.getAttribute('data-notif-id');
      var nreq = notifCard.getAttribute('data-notif-req');
      notifCard.classList.remove('is-unread');
      apiFetch('/app/api/avisos/' + nid + '/lida', { method: 'POST' }).then(function (data) {
        state.summary.unreadCount = data.unreadCount || 0;
        renderBadges();
      }).catch(function () {});
      if (nreq) openOrder(nreq);
      return;
    }

    var closeBtn = e.target.closest('[data-close-sheet]');
    if (closeBtn) {
      var sheetId = closeBtn.getAttribute('data-close-sheet');
      if (sheetId === 'sheet-scan') stopCamera();
      var d = document.getElementById(sheetId);
      if (d && d.open) d.close();
      return;
    }

    var subIntentBtn = e.target.closest('[data-submit-intent]');
    if (subIntentBtn) {
      state.submitIntent = subIntentBtn.getAttribute('data-submit-intent') || 'enviar';
    }
  });

  // Alteração direta nos campos de quantidade da sacola/catálogo
  document.addEventListener('change', function (e) {
    var bagInp = e.target.closest('[data-bag-input]');
    if (bagInp) {
      var pid = bagInp.getAttribute('data-bag-input');
      updateBagItem(pid, bagInp.value, 'set');
      return;
    }
    if (e.target.closest('#bag-submit-form')) {
      state.bagFormDirty = true;
    }
  });

  // Submissão de formulários (sacola, esclarecimento, cancelamento, SKU)
  document.addEventListener('submit', function (e) {
    var form = e.target;

    if (form.id === 'bag-submit-form') {
      e.preventDefault();
      var ccVal = document.getElementById('bag-cc').value;
      var vesselEl = document.getElementById('bag-vessel');
      var vesselVal = vesselEl ? vesselEl.value : '';
      var projVal = document.getElementById('bag-project').value;
      var justVal = document.getElementById('bag-just').value;
      var intent = (e.submitter && e.submitter.getAttribute('data-submit-intent')) || state.submitIntent || 'enviar';
      apiFetch('/app/api/sacola/enviar', {
        method: 'POST',
        body: { intent: intent, cost_center_id: ccVal, vessel_id: vesselVal, project: projVal, justification: justVal }
      }).then(function (data) {
        syncCartIndex([]);
        state.editingDraft = null;
        state.bagFormDirty = false;
        state.summary = data.summary || state.summary;
        renderBadges();
        switchTab('pedidos');
        renderOrderSheet(data.request);
        refreshAllState();
        showToast(data.message);
      }).catch(function (err) {
        showToast(err.message, 'error');
      });
      return;
    }

    if (form.hasAttribute('data-reply-form')) {
      e.preventDefault();
      var rid = form.getAttribute('data-reply-form');
      var msgField = form.querySelector('textarea[name="message"]');
      apiFetch('/app/api/pedidos/' + rid + '/responder', {
        method: 'POST',
        body: { message: msgField ? msgField.value : '' }
      }).then(function (data) {
        state.summary = data.summary || state.summary;
        renderBadges();
        renderOrderSheet(data.request);
        refreshAllState();
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
      return;
    }

    if (form.hasAttribute('data-cancel-form')) {
      e.preventDefault();
      var cid = form.getAttribute('data-cancel-form');
      var rField = form.querySelector('input[name="reason"]');
      apiFetch('/app/api/pedidos/' + cid + '/cancelar', {
        method: 'POST',
        body: { reason: rField ? rField.value : '' }
      }).then(function (data) {
        state.summary = data.summary || state.summary;
        renderBadges();
        renderOrderSheet(data.request);
        refreshAllState();
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
      return;
    }

    if (form.id === 'scan-form') {
      e.preventDefault();
      var skuInp = document.getElementById('scan-sku-input');
      if (skuInp) lookupSku(skuInp.value);
    }
  });

  // Controles fixos (busca, paginação, limpar sacola, marcar avisos, leitor SKU, PWA)
  var catSearch = document.getElementById('cat-search');
  var catClear = document.getElementById('cat-search-clear');
  if (catSearch) {
    catSearch.addEventListener('input', function () {
      var v = catSearch.value;
      if (catClear) catClear.hidden = !v;
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        state.catalog.q = v.trim();
        state.catalog.page = 1;
        loadCatalog();
      }, 220);
    });
  }
  if (catClear && catSearch) {
    catClear.addEventListener('click', function () {
      catSearch.value = '';
      catClear.hidden = true;
      state.catalog.q = '';
      state.catalog.page = 1;
      loadCatalog();
      catSearch.focus();
    });
  }

  var prevBtn = document.getElementById('cat-prev');
  var nextBtn = document.getElementById('cat-next');
  if (prevBtn) prevBtn.addEventListener('click', function () {
    if (state.catalog.page > 1) { state.catalog.page--; loadCatalog(); }
  });
  if (nextBtn) nextBtn.addEventListener('click', function () {
    if (state.catalog.page < state.catalog.pages) { state.catalog.page++; loadCatalog(); }
  });

  var ordSearch = document.getElementById('orders-search');
  if (ordSearch) {
    ordSearch.addEventListener('input', function () {
      if (orderSearchTimer) clearTimeout(orderSearchTimer);
      orderSearchTimer = setTimeout(function () {
        state.orders.q = ordSearch.value.trim();
        loadOrders();
      }, 240);
    });
  }

  var clearBagBtn = document.getElementById('btn-clear-bag');
  if (clearBagBtn) {
    clearBagBtn.addEventListener('click', function () {
      apiFetch('/app/api/sacola/limpar', { method: 'POST' }).then(function (data) {
        syncCartIndex([]);
        state.editingDraft = null;
        renderBadges();
        renderBag();
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
    });
  }

  var markAllBtn = document.getElementById('btn-mark-all-read');
  if (markAllBtn) {
    markAllBtn.addEventListener('click', function () {
      apiFetch('/app/api/avisos/marcar-todas', { method: 'POST' }).then(function (data) {
        state.summary.unreadCount = 0;
        renderBadges();
        loadNotifs();
        showToast(data.message);
      }).catch(function (err) { showToast(err.message, 'error'); });
    });
  }

  // Modal SKU + Câmera opcional (BarcodeDetector)
  var openScanBtn = document.getElementById('btn-open-scan');
  var startCamBtn = document.getElementById('btn-start-camera');
  var scanDlg = document.getElementById('sheet-scan');
  var hasBarcodeApi = typeof window.BarcodeDetector === 'function' && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
  if (startCamBtn && hasBarcodeApi) startCamBtn.hidden = false;

  if (openScanBtn && scanDlg) {
    openScanBtn.addEventListener('click', function () {
      var inp = document.getElementById('scan-sku-input');
      if (inp) inp.value = '';
      if (typeof scanDlg.showModal === 'function') scanDlg.showModal();
      if (inp) inp.focus();
    });
    scanDlg.addEventListener('close', stopCamera);
  }

  if (startCamBtn && hasBarcodeApi) {
    startCamBtn.addEventListener('click', function () {
      var video = document.getElementById('scan-video');
      if (!video) return;
      var detector = new window.BarcodeDetector({ formats: ['qr_code', 'code_128', 'code_39', 'ean_13'] });
      navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function (stream) {
        scanStream = stream;
        video.srcObject = stream;
        video.hidden = false;
        video.play();
        var tick = function () {
          if (!scanStream) return;
          detector.detect(video).then(function (codes) {
            if (codes && codes.length && codes[0].rawValue) {
              lookupSku(codes[0].rawValue);
              return;
            }
            scanRaf = requestAnimationFrame(tick);
          }).catch(function () {
            scanRaf = requestAnimationFrame(tick);
          });
        };
        scanRaf = requestAnimationFrame(tick);
      }).catch(function () {
        showToast('Câmera indisponível neste dispositivo; digite o código SKU.', 'warn');
      });
    });
  }

  // Rede offline / online
  var netBanner = document.getElementById('mapp-offline-banner');
  function updateNet() {
    if (netBanner) netBanner.hidden = navigator.onLine !== false;
  }
  window.addEventListener('online', function () { updateNet(); refreshAllState(); });
  window.addEventListener('offline', updateNet);
  updateNet();

  // Instalação PWA (Android / Desktop Chrome + dica iOS)
  var isStandalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  var topInstall = document.getElementById('btn-install-top');
  var pwaBanner = document.getElementById('pwa-banner');
  var bannerInstall = document.getElementById('btn-install-banner');

  function triggerInstall() {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.finally(function () {
        deferredInstallPrompt = null;
        if (topInstall) topInstall.hidden = true;
        if (pwaBanner) pwaBanner.hidden = true;
      });
      return;
    }
    var tip = document.getElementById('sheet-install-tip');
    if (tip && typeof tip.showModal === 'function') tip.showModal();
  }

  if (!isStandalone && isIos) {
    if (topInstall) topInstall.hidden = false;
    if (pwaBanner) pwaBanner.hidden = false;
  }

  window.addEventListener('beforeinstallprompt', function (ev) {
    ev.preventDefault();
    deferredInstallPrompt = ev;
    if (!isStandalone) {
      if (topInstall) topInstall.hidden = false;
      if (pwaBanner) pwaBanner.hidden = false;
    }
  });

  if (topInstall) topInstall.addEventListener('click', triggerInstall);
  if (bannerInstall) bannerInstall.addEventListener('click', triggerInstall);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/app-sw.js', { scope: '/app' }).catch(function () { /* ignora em HTTP não-localhost */ });
  }

  // Inicialização
  refreshAllState().then(function () {
    switchTab(initialTab, true);
    if (initialOrder) openOrder(initialOrder);
  });
})();
