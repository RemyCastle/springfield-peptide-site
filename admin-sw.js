/* SPBC admin service worker: installable PWA + native Web Push for operator alerts.
   Caches nothing (orders and money must always be live); offline it shows a short notice. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(
      () =>
        new Response(
          '<!doctype html><meta name="viewport" content="width=device-width"><body style="background:#113623;color:#fff;font-family:Arial,sans-serif;padding:24px"><h1 style="color:#FDDC0E">SPBC admin</h1><p>You are offline. Reconnect and pull down to reload.</p>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        )
    )
  );
});

// --- Native Web Push: operator alerts straight to the installed app ---
self.addEventListener('push', (event) => {
  let data = { title: 'SPBC', body: 'New alert', url: 'https://mail.springfieldpbc.com' };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch (_) {
    try { data.body = event.data.text(); } catch (_) {}
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'SPBC', {
      body: data.body || '',
      icon: '/assets/brand/icon-192.png',
      badge: '/assets/brand/icon-192.png',
      tag: 'spbc-alert',
      renotify: true,
      data: { url: data.url || 'https://mail.springfieldpbc.com' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || 'https://mail.springfieldpbc.com';
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of wins) {
        if ('focus' in c) {
          try { await c.navigate(url); } catch (_) {}
          return c.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })()
  );
});
