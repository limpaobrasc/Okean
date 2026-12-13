// Comportamentos leves de interface. A aplicação funciona sem JavaScript; isto só melhora a experiência.
(function () {
  'use strict';

  // Confirmação antes de ações sensíveis: <form data-confirm="Mensagem">
  document.addEventListener('submit', function (e) {
    var form = e.target;
    var msg = form.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) { e.preventDefault(); return; }
    // evita envio duplo
    var btns = form.querySelectorAll('button[type=submit], button:not([type])');
    setTimeout(function () { btns.forEach(function (b) { b.disabled = true; }); }, 0);
  });

  // Filtros que se aplicam ao mudar: <select data-autosubmit>
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-autosubmit]')) e.target.form.submit();
  });

  // Aceite integral x parcial
  document.querySelectorAll('[data-accept-form]').forEach(function (form) {
    var update = function () {
      var partial = form.querySelector('input[name=mode][value=parcial]').checked;
      form.querySelectorAll('[data-partial-only]').forEach(function (el) {
        el.hidden = !partial;
        el.querySelectorAll('input').forEach(function (i) { i.disabled = !partial; });
      });
    };
    form.addEventListener('change', update);
    update();
  });

  // Tipo de movimentação manual: mostra só os campos do tipo escolhido
  document.querySelectorAll('[data-movement-form]').forEach(function (form) {
    var update = function () {
      var kind = form.querySelector('select[name=kind]').value;
      form.querySelectorAll('[data-kinds]').forEach(function (el) {
        var on = el.getAttribute('data-kinds').split(' ').indexOf(kind) >= 0;
        el.hidden = !on;
        el.querySelectorAll('input,select,textarea').forEach(function (i) { i.disabled = !on; });
      });
      var reason = form.querySelector('[data-reason-label]');
      if (reason) reason.textContent = kind === 'ajuste' ? 'Justificativa (obrigatória)' : kind === 'saida' ? 'Motivo da saída (obrigatório)' : 'Observação';
    };
    form.querySelector('select[name=kind]').addEventListener('change', update);
    update();
  });

  // Fecha o menu móvel ao navegar
  var toggle = document.getElementById('nav-toggle');
  if (toggle) document.querySelectorAll('.sidebar a').forEach(function (a) { a.addEventListener('click', function () { toggle.checked = false; }); });
})();
