"use strict";

const CACHE = "travel-reminder-v1";
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      Promise.all(
        ASSETS.map((url) => cache.add(url).catch(() => { /* skip missing asset */ }))
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  event.respondWith(
    caches.match(req).then((cached) => {
      const networked = fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => cached);
      return cached || networked;
    })
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SHOW_ALARM") {
    event.waitUntil(showAlarmNotification(data));
  } else if (data.type === "SHOW_TRACKING") {
    event.waitUntil(showTrackingNotification(data));
  } else if (data.type === "CLEAR_NOTIFICATIONS") {
    event.waitUntil(clearAppNotifications());
  }
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.postMessage({ type: "NOTIFICATION_CLICK", tag: event.notification.tag });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow("./index.html");
      }
    })
  );
});

async function showAlarmNotification(data) {
  const title = data.title || "Almost at your stop!";
  const body = data.body || "You are near your destination. Time to get ready!";
  await self.registration.showNotification(title, {
    body,
    icon: "./icon.svg",
    badge: "./icon.svg",
    tag: "travel-alarm",
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [400, 200, 400, 200, 400, 200, 400],
    actions: [{ action: "open", title: "Open app" }],
    data: { kind: "alarm" },
  });
}

async function showTrackingNotification(data) {
  const title = data.title || "Travel Reminder is active";
  const body = data.body || "Watching your location in the background…";
  await self.registration.showNotification(title, {
    body,
    icon: "./icon.svg",
    badge: "./icon.svg",
    tag: "travel-tracking",
    renotify: false,
    requireInteraction: false,
    silent: true,
    data: { kind: "tracking" },
  });
}

async function clearAppNotifications() {
  const notes = await self.registration.getNotifications();
  for (const n of notes) {
    if (n.tag === "travel-tracking" || n.tag === "travel-alarm") n.close();
  }
}
