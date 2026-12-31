const hall = '/dispatch?view=hall';

// Recheck allowed buyer and staff routes even when clicking an older notification.
function dispatchLink(href) {
  if (typeof href === 'string' && /^\/support\?ticket=[a-zA-Z0-9_-]{1,36}$/.test(href)) return href;
  if (href === '/admin/generations?tab=support-tickets&queue=pending') return href;
  if (typeof href==='string' && /^\/admin\/generations\?tab=support-tickets&queue=pending&ticket=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(href)) return href;
  if (typeof href !== 'string' || !href.startsWith('/dispatch?') || href.includes('#')) return hall;
  const url = new URL(href, self.location.origin);
  const query = url.searchParams;
  const id = key => /^[a-zA-Z0-9_-]{1,128}$/.test(query.get(key) || '');
  const fields = [...query.keys()].sort().join(',');
  if (query.get('view') === 'mine' && (fields === 'view' || (fields === 'order,view' && id('order')))) return href;
  if (!['hall','mine'].includes(query.get('view'))) return hall;
  if (query.get('view') === 'hall' && fields === 'job,panel,view' && query.get('panel') === 'reviews' && id('job')) return href;
  if (id('order')) {
    if (fields === 'order,view') return href;
    if (query.get('chat') === '1' && (fields === 'chat,order,view' ||
        (fields === 'chat,message,order,view' && id('message')))) return href;
  }
  return hall;
}

self.addEventListener('push', event => {
  let message;
  try { message = event.data?.json(); } catch { /* Even malformed pushes must be visible. */ }
  const title = typeof message?.title === 'string' && message.title.trim().slice(0, 64);
  const tag = typeof message?.tag === 'string' && /^dispatch-(test|[a-f0-9]{24})$/.test(message.tag) ? message.tag : undefined;
  event.waitUntil(self.registration.showNotification(title || '造梦有新待办', {
    icon: '/assets/zaomeng-192.png', tag, data: { href: dispatchLink(message?.href) },
  }));
});

async function openDispatch(href) {
  const target = new URL(dispatchLink(href), self.location.origin).href;
  // An unrelated window may contain an unsent reply or a manual upload.
  try {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const match = windows.find(client => client.url === target);
    if (match) return await match.focus();
  } catch { /* A matching window may have closed before focus. */ }
  return self.clients.openWindow(target);
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(openDispatch(event.notification.data?.href));
});
