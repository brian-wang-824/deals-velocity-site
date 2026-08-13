self.addEventListener("push", function (event) {
  var payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (_err) { payload = {}; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};
  var title = typeof payload.title === "string" ? payload.title || "Order Up!" : "Order Up!";
  event.waitUntil(self.registration.showNotification(title, {
    body: typeof payload.body === "string" ? payload.body || "A deal reached one of your selected heat levels." : "A deal reached one of your selected heat levels.",
    icon: typeof payload.icon === "string" ? payload.icon || "/icons/app-icon-192.png" : "/icons/app-icon-192.png",
    badge: "/icons/notification-badge.png",
    tag: typeof payload.tag === "string" ? payload.tag || "deal-velocity-alert" : "deal-velocity-alert",
    renotify: false,
    data: { url: typeof payload.url === "string" ? payload.url || "/" : "/" },
  }));
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = event.notification.data && event.notification.data.url ? event.notification.data.url : "/";
  event.waitUntil(clients.openWindow(url));
});
