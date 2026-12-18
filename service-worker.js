const CACHE_VERSION = 'fz15-roadtrip-v22';
const APP_SHELL = [
  './',
  './index.html',
  './share.html',
  './offline.html',
  './manifest.json',
  './css/variables.css',
  './css/global.css',
  './css/components.css',
  './css/responsive.css',
  './css/share.css',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/images/marker-icon.png',
  './vendor/leaflet/images/marker-icon-2x.png',
  './vendor/leaflet/images/marker-shadow.png',
  './vendor/lucide/lucide.min.js',
  './js/app.js',
  './js/config.js',
  './js/utils.js',
  './js/storage.js',
  './js/fuel.js',
  './js/routing.js',
  './js/stations.js',
  './js/places.js',
  './js/geolocation.js',
  './js/trip.js',
  './js/timeline.js',
  './js/map.js',
  './js/reports.js',
  './js/navigation.js',
  './js/offline.js',
  './js/hub-ui.js',
  './js/live-share.js',
  './js/mqtt-lite.js',
  './js/share-viewer.js',
  './data/itinerary.json',
  './assets/icons/icon.svg',
  './assets/icons/icon-180.png',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept or bulk-cache external tile servers or dynamic routing/Overpass APIs
  if (url.origin !== self.location.origin) {
    // Allow CDN assets (Leaflet, Lucide, Fonts) to use network-first with lightweight cache fallback
    if (
      url.hostname.includes('unpkg.com') ||
      url.hostname.includes('fonts.googleapis.com') ||
      url.hostname.includes('fonts.gstatic.com')
    ) {
      event.respondWith(
        fetch(request)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_VERSION).then((c) => c.put(request, copy)).catch(() => {});
            }
            return res;
          })
          .catch(() => caches.match(request))
      );
    }
    return;
  }

  // Navigation requests: network first, fallback to cached index.html, then offline.html
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((c) => c.put(request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cachedIndex = await caches.match('./index.html');
          return cachedIndex || caches.match('./offline.html');
        })
    );
    return;
  }

  // Local static assets: network-first (keeps ES modules consistent when online, falls back to cache offline)
  event.respondWith(
    fetch(request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put(request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(request))
  );
});
