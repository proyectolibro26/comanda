// ta-ca: que la app abra aunque se corte internet en el local.
// La página y nucleo.js: primero la red (así siempre llega la última versión) y si no hay, la copia guardada.
// Librerías y tipografías de otros sitios: la copia guardada, y se actualiza por detrás.
// Nunca se guardan /api ni Supabase: esos datos los maneja la app con su propia cola de cambios.
const CACHE = 'taca-v33';
const BASE = ['/app', '/nucleo.js', '/manifest.webmanifest', '/icono-192.png', '/icono-512.png'];
const CDN = [
  '/assets/js/qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(
    BASE.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {}))
      .concat(CDN.map(u => fetch(u, { mode: 'no-cors' }).then(r => c.put(u, r)).catch(() => {})))
  )).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.pathname.startsWith('/api/') || /supabase\.(co|in)$/.test(u.hostname) || u.hostname.endsWith('mercadopago.com') || u.hostname.endsWith('mercadopago.com.ar')) return;
  const propio = u.origin === self.location.origin;
  if (propio && (r.mode === 'navigate' || u.pathname === '/nucleo.js')) {
    const clave = r.mode === 'navigate' && /^\/app(\/|\/index\.html)?$/.test(u.pathname) ? '/app' : r.mode === 'navigate' && /^\/mor\/?$/.test(u.pathname) ? '/mor' : u.pathname;
    // Primero la red, pero si tarda más de 4 segundos (señal floja) se abre la copia guardada y la red la actualiza por detrás.
    const red = fetch(r).then(res => {
      if (res.ok) { const copia = res.clone(); caches.open(CACHE).then(c => c.put(clave, copia)); }
      return res;
    });
    const guardada = () => caches.match(clave).then(x => x || (clave.startsWith('/app') ? caches.match('/app') : undefined));
    e.respondWith(new Promise(ok => {
      let listo = false;
      const t = setTimeout(() => guardada().then(x => { if (x && !listo) { listo = true; ok(x); } }), 4000);
      red.then(res => { if (!listo) { listo = true; clearTimeout(t); ok(res); } })
        .catch(() => guardada().then(x => { if (!listo) { listo = true; clearTimeout(t); ok(x || Response.error()); } }));
    }));
    return;
  }
  // Fotos, logo, tipografías y scripts propios: la copia guardada al instante y se actualiza por detrás.
  if (propio && (/^\/mor\/(fotos\/|logo|icono)/.test(u.pathname) || u.pathname.startsWith('/assets/'))) {
    e.respondWith(caches.open(CACHE).then(c => c.match(r).then(x => {
      const red = fetch(r).then(res => { if (res && res.ok) c.put(r, res.clone()); return res; }).catch(() => x);
      return x || red;
    })));
    return;
  }
  if (!propio && /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(u.hostname)) {
    e.respondWith(caches.open(CACHE).then(c => c.match(r).then(x => {
      const red = fetch(r).then(res => { if (res && (res.ok || res.type === 'opaque')) c.put(r, res.clone()); return res; }).catch(() => x);
      return x || red;
    })));
  }
});

// Avisos con la app cerrada (stock agotado, etc.): llegan cifrados desde /api/push.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { cuerpo: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.titulo || 'ta-ca', {
    body: d.cuerpo || '', icon: (d.url || '').startsWith('/mor') ? '/mor/icono-192.png' : '/icono-192.png', badge: '/icono-192.png', tag: d.tag || 'taca', renotify: true, data: { url: d.url || '/app' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/app';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const base = url.startsWith('/mor') ? '/mor' : '/app';
    const c = cs.find(x => new URL(x.url).pathname.startsWith(base));
    return c ? c.focus() : self.clients.openWindow(url);
  }));
});
