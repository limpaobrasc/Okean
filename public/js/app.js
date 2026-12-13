// Comportamentos progressivos de interface (sem scripts inline; CSP estrita 'self').
// A aplicação continua funcional mesmo com JavaScript desativado.
(function () {
  'use strict';

  var dialog = document.getElementById('confirm-dialog');
  var dialogMsg = document.getElementById('confirm-dialog-msg');
  var dialogOk = document.getElementById('confirm-dialog-ok');
  var dialogCancel = document.getElementById('confirm-dialog-cancel');
  var pendingSubmit = null;

  function markSubmitting(form, submitter) {
    form.setAttribute('aria-busy', 'true');
    // Preserva name/value do botão clicado antes de desabilitar os botões.
    if (submitter && submitter.name) {
      var hidden = document.createElement('input');
      hidden.type = 'hidden';
      hidden.name = submitter.name;
      hidden.value = submitter.value || '';
      hidden.setAttribute('data-temp-submitter', '1');
      form.appendChild(hidden);
    }
    var btns = form.querySelectorAll('button[type=submit], button:not([type])');
    setTimeout(function () {
      btns.forEach(function (b) {
        b.disabled = true;
        if (!submitter || b === submitter) b.classList.add('is-loading');
      });
    }, 0);
  }

  // Restaura estado dos botões se a página voltar do histórico do navegador (bfcache).
  window.addEventListener('pageshow', function () {
    document.querySelectorAll('form[aria-busy="true"]').forEach(function (f) {
      f.removeAttribute('aria-busy');
      f.querySelectorAll('[data-temp-submitter]').forEach(function (el) { el.remove(); });
      f.querySelectorAll('button[disabled]').forEach(function (b) {
        b.disabled = false;
        b.classList.remove('is-loading');
      });
    });
  });

  // Confirmação acessível para ações destrutivas/sensíveis (<form data-confirm="...">)
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var submitter = e.submitter || null;
    if (form.dataset.confirmed === '1') {
      delete form.dataset.confirmed;
      markSubmitting(form, submitter);
      return;
    }
    var msg = (submitter && submitter.getAttribute('data-confirm')) || form.getAttribute('data-confirm');
    if (msg) {
      if (dialog && typeof dialog.showModal === 'function') {
        e.preventDefault();
        pendingSubmit = { form: form, submitter: submitter };
        dialogMsg.textContent = msg;
        dialog.showModal();
        dialogCancel.focus();
        return;
      }
      if (!window.confirm(msg)) {
        e.preventDefault();
        return;
      }
    }
    markSubmitting(form, submitter);
  });

  if (dialog) {
    dialogOk.addEventListener('click', function () {
      var target = pendingSubmit;
      pendingSubmit = null;
      dialog.close();
      if (target && target.form) {
        target.form.dataset.confirmed = '1';
        if (typeof target.form.requestSubmit === 'function') {
          target.form.requestSubmit(target.submitter || undefined);
        } else {
          markSubmitting(target.form, target.submitter);
          target.form.submit();
        }
      }
    });
    dialogCancel.addEventListener('click', function () {
      pendingSubmit = null;
      dialog.close();
    });
  }

  // Fechar alertas flash e botões utilitários
  document.addEventListener('click', function (e) {
    var closeBtn = e.target.closest('[data-dismiss-flash]');
    if (closeBtn) {
      var box = closeBtn.closest('.flash');
      if (box) box.remove();
      return;
    }

    // Mostrar/ocultar senha
    var pwBtn = e.target.closest('[data-toggle-pw]');
    if (pwBtn) {
      var input = document.getElementById(pwBtn.getAttribute('data-toggle-pw'));
      if (input) {
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        pwBtn.textContent = show ? 'Ocultar' : 'Mostrar';
        pwBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
      }
      return;
    }

    // Preenchimento rápido de e-mail (e senha padrão, quando disponível) na demonstração
    var demoBtn = e.target.closest('[data-fill-email]');
    if (demoBtn) {
      var emailInput = document.getElementById('email');
      var pwInput = document.getElementById('password');
      var demoPw = demoBtn.getAttribute('data-fill-pw') || '';
      if (emailInput) emailInput.value = demoBtn.getAttribute('data-fill-email');
      if (pwInput) {
        if (demoPw) pwInput.value = demoPw;
        pwInput.focus();
      }
      return;
    }

    // Botões +/- de quantidade na lojinha
    var stepBtn = e.target.closest('[data-qty-delta]');
    if (stepBtn) {
      var wrap = stepBtn.closest('.qty-stepper');
      var qtyInput = wrap && wrap.querySelector('input[type=number]');
      if (qtyInput) {
        var delta = Number(stepBtn.getAttribute('data-qty-delta')) || 0;
        var step = Number(qtyInput.step) || 1;
        var min = Number(qtyInput.min) || (step < 1 ? step : 1);
        var cur = Number(qtyInput.value) || min;
        var next = Math.max(min, Math.round((cur + delta * (step < 1 ? 1 : step)) * 1000) / 1000);
        qtyInput.value = String(next);
      }
      return;
    }

    // Preencher quantidades do aceite parcial com o saldo disponível
    var fillAvail = e.target.closest('[data-fill-available]');
    if (fillAvail) {
      var aForm = fillAvail.closest('form');
      if (aForm) {
        aForm.querySelectorAll('input[data-avail-cap]').forEach(function (inp) {
          inp.value = inp.getAttribute('data-avail-cap');
        });
      }
    }
  });

  // Filtros que se aplicam ao mudar: <select data-autosubmit>
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-autosubmit]') && e.target.form) e.target.form.submit();
  });

  // Aceite integral x parcial
  document.querySelectorAll('[data-accept-form]').forEach(function (form) {
    var update = function () {
      var radio = form.querySelector('input[name=mode][value=parcial]');
      var partial = Boolean(radio && radio.checked);
      form.querySelectorAll('[data-partial-only]').forEach(function (el) {
        el.hidden = !partial;
        el.querySelectorAll('input').forEach(function (i) { i.disabled = !partial; });
      });
    };
    form.addEventListener('change', update);
    update();
  });

  // Tipo de movimentação manual: mostra só os campos do tipo escolhido e pede confirmação em ajustes
  document.querySelectorAll('[data-movement-form]').forEach(function (form) {
    var select = form.querySelector('select[name=kind]');
    if (!select) return;
    var update = function () {
      var kind = select.value;
      form.querySelectorAll('[data-kinds]').forEach(function (el) {
        var on = el.getAttribute('data-kinds').split(' ').indexOf(kind) >= 0;
        el.hidden = !on;
        el.querySelectorAll('input,select,textarea').forEach(function (i) { i.disabled = !on; });
      });
      var reason = form.querySelector('[data-reason-label]');
      if (reason) {
        reason.textContent = kind === 'ajuste'
          ? 'Justificativa do ajuste de inventário'
          : kind === 'saida'
            ? 'Motivo da saída manual'
            : 'Observação (opcional)';
        reason.classList.toggle('req', kind === 'ajuste' || kind === 'saida');
      }
      if (kind === 'ajuste') {
        form.setAttribute('data-confirm', 'Confirmar o ajuste manual de inventário? A diferença em relação ao saldo atual será registrada no histórico.');
      } else {
        form.removeAttribute('data-confirm');
      }
    };
    select.addEventListener('change', update);
    update();
  });

  // Fecha o menu móvel ao navegar ou pressionar Escape
  var toggle = document.getElementById('nav-toggle');
  if (toggle) {
    document.querySelectorAll('.sidebar a').forEach(function (a) {
      a.addEventListener('click', function () { toggle.checked = false; });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && toggle.checked) toggle.checked = false;
    });
  }

  // Fallback opcional para pré-visualização em iframe com cookies de terceiros bloqueados (DEV_IFRAME_PREVIEW=1)
  var psid = document.body && document.body.getAttribute('data-psid');
  if (psid) {
    document.querySelectorAll('a[href]').forEach(function (a) {
      var raw = a.getAttribute('href');
      if (!raw || raw.charAt(0) !== '/' || raw.slice(0, 2) === '//' || raw.slice(0, 8) === '/static/') return;
      try {
        var u = new URL(raw, window.location.origin);
        u.searchParams.set('_psid', psid);
        a.setAttribute('href', u.pathname + u.search + u.hash);
      } catch (_err) { /* ignora */ }
    });
    document.querySelectorAll('form').forEach(function (f) {
      if (f.querySelector('input[name="_psid"]')) return;
      var inp = document.createElement('input');
      inp.type = 'hidden';
      inp.name = '_psid';
      inp.value = psid;
      f.appendChild(inp);
    });
  }
})();
