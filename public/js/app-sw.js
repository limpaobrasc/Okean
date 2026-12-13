'use strict';
// Service Worker do App do Solicitante (/app).
// Cacheia apenas ativos estáticos públicos e a tela offline; nunca armazena respostas autenticadas.
var CACHE_NAME = 'okean-app-shell-v2';
var SHELL_ASSETS = [
  '/app/offline',
  '/static/css/app.css',
  '/static/css/requester-app.css',
  '/static/js/requester-app.js',
  '/static/img/logo-mark.svg',
  '/static/img/app-icon-192.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(SHELL_ASSETS);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== CACHE_NAME; })
            .map(function (k) { return caches.delete(k); })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Ativos estáticos (/static/*): network-first com fallback no cache local
  if (url.pathname.indexOf('/static/') === 0) {
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {
          var clone = res.clone();
          caches.open(CACHE_NAME).then(function (cache) { cache.put(req, clone); });
        }
        return res;
      }).catch(function () {
        return caches.match(req);
      })
    );
    return;
  }

  // Navegação HTML em /app: nunca cacheia dados autenticados; exibe tela offline se sem rede
  if (req.mode === 'navigate' && url.pathname.indexOf('/app') === 0) {
    event.respondWith(
      fetch(req).catch(function () {
        return caches.match('/app/offline');
      })
    );
  }
});
