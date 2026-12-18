/**
 * Viewer page for a shared live trip (share.html).
 * Reads topic + key from the link's #fragment and subscribes to the rider's topic on the
 * public MQTT brokers. The broker first hands over the stored (retained) latest state —
 * position, trail ridden so far and stops — then pushes every new update live.
 */
import { API_ENDPOINTS } from './config.js';
import {
  decryptPayload,
  LIVE_SHARE_DEFAULTS,
  LIVE_SHARE_PRESENCE_SUFFIX,
  motoSvg,
  parseShareFragment,
  SHARE_STATUS,
  SHARE_STATUS_COPY,
  shareTopicPath,
  STOP_STATUSES
} from './live-share.js';
import { MqttLiteClient } from './mqtt-lite.js';

const STALE_MS = 4 * 60 * 1000;
const ZOOM_MIN = 5;
const ZOOM_MAX = 19;
const ALERTS_KEY = 'fz15_share_alerts';

const $ = (id) => document.getElementById(id);

const state = {
  share: null,
  map: null,
  riderMarker: null,
  trailLine: null,
  plannedLayer: null,
  trail: [],
  last: null,
  lastT: 0,
  events: [],
  knownEventKeys: new Set(),
  ended: false,
  follow: true,
  firstFixDone: false,
  initialShown: false,
  clients: [],
  connectedCount: 0,
  presence: {},
  lastSeenAt: 0,
  wasOffline: null,
  currentEvent: null
};

/* ---------------- Formatting ---------------- */

function fmtClock(ms) {
  if (!ms) return '--';
  return new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function fmtAgo(ms, now = Date.now()) {
  if (!ms) return '';
  const min = Math.max(0, Math.round((now - ms) / 60000));
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `há ${h} h ${String(m).padStart(2, '0')} min` : `há ${h} h`;
}

function fmtDuration(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${String(m).padStart(2, '0')} min` : `${h} h`;
}

function fmtKm(v) {
  return Number.isFinite(v) ? Math.round(v).toLocaleString('pt-BR') : '--';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function refreshIcons() {
  window.lucide?.createIcons();
}

function copyFor(status) {
  return SHARE_STATUS_COPY[status] || SHARE_STATUS_COPY.stopped;
}

function placeLine(p) {
  const parts = [p?.pl, p?.c].filter(Boolean);
  return parts.join(' • ');
}

function firstName(p) {
  return (p?.n || '').trim().split(/\s+/)[0] || '';
}

/* ---------------- Screens & toasts ---------------- */

function showScreen(title, text) {
  $('lv-screen-title').textContent = title;
  $('lv-screen-text').textContent = text;
  $('lv-screen').classList.remove('hidden');
}

function hideScreen() {
  $('lv-screen').classList.add('hidden');
}

function toast(message, tone = 'blue', ms = 5000) {
  const el = document.createElement('div');
  el.className = `lv-toast tone-${tone}`;
  el.textContent = message;
  $('lv-toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

/* ---------------- Map ---------------- */

function initMap() {
  const map = L.map('lv-map', {
    zoomControl: false,
    attributionControl: true,
    zoomSnap: 0.5,
    minZoom: ZOOM_MIN,
    maxZoom: ZOOM_MAX
  }).setView([-13.6, -39.4], 8);
  // OpenStreetMap tiles (they require the page's Referer, so no "no-referrer" policy here).
  // If they still fail to load, switch to CARTO's OSM-based tiles so the map never stays blank.
  const osm = L.tileLayer(API_ENDPOINTS.OSM_TILE_URL, {
    maxZoom: 19,
    attribution: API_ENDPOINTS.OSM_ATTRIBUTION
  }).addTo(map);
  let loaded = 0;
  let failed = 0;
  osm.on('tileload', () => {
    loaded += 1;
  });
  osm.on('tileerror', () => {
    failed += 1;
    if (failed >= 4 && loaded === 0 && map.hasLayer(osm)) {
      map.removeLayer(osm);
      L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
        maxZoom: 20,
        subdomains: 'abcd',
        attribution: `${API_ENDPOINTS.OSM_ATTRIBUTION} &copy; <a href="https://carto.com/attributions" target="_blank" rel="noopener">CARTO</a>`
      }).addTo(map);
    }
  });
  map.on('dragstart', () => setFollow(false));
  state.map = map;
  state.trailLine = L.polyline([], { color: '#2979FF', weight: 5, opacity: 0.9, lineJoin: 'round' }).addTo(map);
}

/* ---------------- Zoom regulator ---------------- */

function initZoomRegulator() {
  const map = state.map;
  const track = $('lv-zoom-track');
  const thumb = $('lv-zoom-thumb');
  const fill = $('lv-zoom-fill');
  const range = ZOOM_MAX - ZOOM_MIN;

  const sync = () => {
    const z = map.getZoom();
    const pct = Math.min(100, Math.max(0, ((z - ZOOM_MIN) / range) * 100));
    thumb.style.bottom = `${pct}%`;
    fill.style.height = `${pct}%`;
    track.setAttribute('aria-valuemin', String(ZOOM_MIN));
    track.setAttribute('aria-valuemax', String(ZOOM_MAX));
    track.setAttribute('aria-valuenow', String(z));
    $('lv-zoom-in').disabled = z >= ZOOM_MAX;
    $('lv-zoom-out').disabled = z <= ZOOM_MIN;
  };

  // While following the rider, zoom around the bike; otherwise around the map centre.
  const zoomTo = (z, animate = true) => {
    const target = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    if (target === map.getZoom()) return;
    const p = state.last;
    if (state.follow && p && Number.isFinite(p.lat)) map.setView([p.lat, p.lon], target, { animate });
    else map.setZoom(target, { animate });
  };

  const fromPointer = (e) => {
    const r = track.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (r.bottom - e.clientY) / r.height));
    zoomTo(Math.round((ZOOM_MIN + f * range) * 2) / 2, false);
  };

  let dragging = false;
  track.addEventListener('pointerdown', (e) => {
    dragging = true;
    track.setPointerCapture?.(e.pointerId);
    track.classList.add('dragging');
    fromPointer(e);
    e.preventDefault();
  });
  track.addEventListener('pointermove', (e) => {
    if (dragging) fromPointer(e);
  });
  const end = () => {
    dragging = false;
    track.classList.remove('dragging');
  };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
  track.addEventListener('keydown', (e) => {
    const z = map.getZoom();
    const keys = { ArrowUp: z + 0.5, ArrowRight: z + 0.5, ArrowDown: z - 0.5, ArrowLeft: z - 0.5, PageUp: z + 2, PageDown: z - 2, Home: ZOOM_MAX, End: ZOOM_MIN };
    if (e.key in keys) {
      e.preventDefault();
      zoomTo(keys[e.key]);
    }
  });
  $('lv-zoom-in').addEventListener('click', () => zoomTo(Math.floor(map.getZoom()) + 1));
  $('lv-zoom-out').addEventListener('click', () => zoomTo(Math.ceil(map.getZoom()) - 1));

  map.on('zoom zoomend', sync);
  sync();

  layoutZoomRegulator();
  window.addEventListener('resize', layoutZoomRegulator);
  if ('ResizeObserver' in window) new ResizeObserver(layoutZoomRegulator).observe($('lv-card'));
}

/** Fits the bar into the free space between the status card and the round buttons. */
function layoutZoomRegulator() {
  const box = document.querySelector('.lv-zoom');
  const track = $('lv-zoom-track');
  if (!box || !track) return;
  const full = 150;
  box.style.setProperty('--zoom-track-h', `${full}px`);
  track.classList.remove('hidden');
  if (document.body.classList.contains('lv-focus')) return;

  const card = $('lv-card').getBoundingClientRect();
  const z = box.getBoundingClientRect();
  const sideBySide = card.right <= z.left || card.left >= z.right;
  if (sideBySide) return;
  const room = full - (card.bottom + 10 - z.top); // track height that still clears the card
  if (room >= full) return;
  if (room < 48) track.classList.add('hidden'); // tiny screens: just + and −
  else box.style.setProperty('--zoom-track-h', `${Math.floor(room)}px`);
}

function setFollow(on) {
  state.follow = on;
  $('lv-btn-center').classList.toggle('active', on);
}

/** All brokers that know the rider's presence say "offline" (their phone lost signal). */
function presenceOffline() {
  const vals = Object.values(state.presence);
  return vals.length > 0 && vals.every((v) => v.on === false);
}

/** Why the rider went quiet: 'away' = closed the app / switched apps, 'signal' = no internet. */
function offlineReason() {
  const vals = Object.values(state.presence);
  return vals.length > 0 && vals.some((v) => v.bg) && vals.every((v) => v.on === false || v.bg) ? 'away' : 'signal';
}

/** false, 'signal' or 'away'. */
function riderOfflineKind(now = Date.now()) {
  return isRiderOffline(now) ? offlineReason() : false;
}

/**
 * Rider without signal: the broker said so (and nothing arrived in the last 30 s), or no
 * update for longer than two heartbeats. Uses the time updates *arrived* here, so a wrong
 * clock on the rider's phone can't fake "sem sinal".
 */
function isRiderOffline(now = Date.now()) {
  const p = state.last;
  if (!p || state.ended || p.st === SHARE_STATUS.COMPLETED) return false;
  if (state.connectedCount === 0) return false; // it's this device that is offline, not the rider
  const silentFor = now - (state.lastSeenAt || p.t);
  return (presenceOffline() && silentFor > 30000) || silentFor > STALE_MS;
}

/** Lucide icon, or the motorcycle drawing for 'moto' (Lucide only has a bicycle). */
function iconHtml(name, size) {
  if (name === 'moto') return motoSvg();
  return `<i data-lucide="${name}" width="${size}" height="${size}"></i>`;
}

function riderIcon(p, offline) {
  const away = offline === 'away';
  const c = copyFor(p.st);
  const name = firstName(p);
  const flip = Number.isFinite(p.hdg) && p.hdg > 180 && p.hdg < 360 ? ' is-west' : '';
  const statusBadge =
    offline
      ? `<span class="lv-moto-status tone-slate"><i data-lucide="${away ? 'eye-off' : 'wifi-off'}" width="12" height="12"></i></span>`
      : p.st !== SHARE_STATUS.MOVING && p.st !== SHARE_STATUS.WAITING
        ? `<span class="lv-moto-status tone-${c.tone}"><i data-lucide="${c.icon}" width="12" height="12"></i></span>`
        : '';
  const label = name ? `<span class="lv-rider-label">${escapeHtml(name)}${offline ? (away ? ' • app fechado' : ' • sem sinal') : ''}</span>` : '';
  return L.divIcon({
    className: '',
    html: `<div class="lv-moto tone-${offline ? 'slate' : c.tone}${offline ? ' is-offline' : ''}${flip}">
      <span class="lv-rider-pulse"></span>
      <span class="lv-moto-badge">${motoSvg()}</span>
      ${statusBadge}${label}
    </div>`,
    iconSize: [58, 58],
    iconAnchor: [29, 29]
  });
}

function updateRiderMarker() {
  const p = state.last;
  if (!p || !Number.isFinite(p.lat)) return;
  const ll = [p.lat, p.lon];
  if (!state.riderMarker) {
    state.riderMarker = L.marker(ll, { icon: riderIcon(p, riderOfflineKind()), zIndexOffset: 1000 }).addTo(state.map);
    state.riderMarker.on('click', () => state.last && openEvent(eventFromPayload(state.last), { manual: true }));
  } else {
    state.riderMarker.setLatLng(ll);
    state.riderMarker.setIcon(riderIcon(p, riderOfflineKind()));
  }
  refreshIcons();

  if (!state.firstFixDone) {
    state.firstFixDone = true;
    state.map.setView(ll, 13);
  } else if (state.follow) {
    state.map.panTo(ll, { animate: true });
  }
}

/** Flies to the rider's exact last known position and keeps following it. */
function goToRider(zoom = 16) {
  const p = state.last;
  setFollow(true);
  if (!p || !Number.isFinite(p.lat)) {
    toast(
      state.ended
        ? 'A localização não é mais compartilhada.'
        : 'A localização ainda não chegou. Assim que chegar, o mapa vai direto até ela.',
      'slate'
    );
    return false;
  }
  state.map.flyTo([p.lat, p.lon], Math.max(zoom, state.map.getZoom()), { duration: 0.8 });
  return true;
}

/** Clean full-screen map zoomed on the rider: hides the card and buttons. */
function enterFocusMode() {
  closeEvent();
  toggleTimeline(false);
  document.body.classList.add('lv-focus');
  const el = document.documentElement;
  const request = el.requestFullscreen || el.webkitRequestFullscreen;
  if (request && !document.fullscreenElement) {
    try {
      const r = request.call(el);
      r?.catch?.(() => {});
    } catch {
      // iPhone Safari has no full-screen API for pages: the clean mode still applies.
    }
  }
  setTimeout(() => {
    state.map.invalidateSize();
    layoutZoomRegulator();
    goToRider(17);
  }, 250);
}

function exitFocusMode() {
  if (!document.body.classList.contains('lv-focus')) return;
  document.body.classList.remove('lv-focus');
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if ((document.fullscreenElement || document.webkitFullscreenElement) && exit) {
    try {
      exit.call(document)?.catch?.(() => {});
    } catch {
      // ignore
    }
  }
  setTimeout(() => {
    state.map.invalidateSize();
    layoutZoomRegulator();
  }, 250);
}

function fitAll() {
  const layers = [state.trailLine, state.riderMarker, state.plannedLayer].filter(Boolean);
  const group = L.featureGroup(layers);
  const b = group.getBounds();
  if (b.isValid()) {
    setFollow(false);
    state.map.fitBounds(b, { padding: [40, 40] });
  }
}

/** Planned route (dashed) for context. Cached per device; failures are silent. */
async function drawPlannedRoute() {
  try {
    const res = await fetch('./data/itinerary.json');
    const itin = await res.json();
    const wps = (itin.waypoints || []).slice().sort((a, b) => a.stage - b.stage || a.order - b.order);
    const layer = L.featureGroup();

    const sig = wps.map((w) => `${w.stage}:${w.lat.toFixed(4)},${w.lon.toFixed(4)}`).join(';');
    let hash = 5381;
    for (let i = 0; i < sig.length; i += 1) hash = ((hash * 33) ^ sig.charCodeAt(i)) >>> 0;
    const cacheKey = `fz15_share_route_${hash.toString(36)}`;
    let lines = null;
    try {
      lines = JSON.parse(localStorage.getItem(cacheKey) || 'null');
    } catch {
      lines = null;
    }
    if (!lines) {
      lines = [];
      for (const stage of [1, 2]) {
        const sw = wps.filter((w) => w.stage === stage);
        if (sw.length < 2) continue;
        const coords = sw.map((w) => `${w.lon},${w.lat}`).join(';');
        const r = await fetch(`${API_ENDPOINTS.OSRM_BASE}/${coords}?overview=full&geometries=geojson`);
        if (!r.ok) throw new Error('osrm');
        const data = await r.json();
        const geo = data.routes?.[0]?.geometry?.coordinates || [];
        lines.push(geo.filter((_, i) => i % 3 === 0 || i === geo.length - 1).map(([lon, lat]) => [+lat.toFixed(5), +lon.toFixed(5)]));
      }
      try {
        localStorage.setItem(cacheKey, JSON.stringify(lines));
      } catch {
        // ignore quota errors
      }
    }

    lines.forEach((ll) => {
      L.polyline(ll, { color: '#64748B', weight: 4, opacity: 0.55, dashArray: '8 8' }).addTo(layer);
    });
    const seen = new Set();
    wps.forEach((w) => {
      if (seen.has(w.shortName)) return;
      seen.add(w.shortName);
      L.circleMarker([w.lat, w.lon], {
        radius: 4,
        color: '#FFFFFF',
        weight: 2,
        fillColor: '#64748B',
        fillOpacity: 1
      })
        .bindTooltip(w.shortName || w.name, { direction: 'top', offset: [0, -4] })
        .addTo(layer);
    });
    layer.addTo(state.map);
    layer.bringToBack();
    state.plannedLayer = layer;
    if (!state.firstFixDone) state.map.fitBounds(layer.getBounds(), { padding: [30, 30] });
  } catch {
    // The live position still works without the planned route.
  }
}

/* ---------------- Status card ---------------- */

function renderCard() {
  const p = state.last;
  const now = Date.now();

  if (p?.n) $('lv-name').textContent = p.n;

  const liveEl = $('lv-live');
  const lastAt = p ? state.lastSeenAt || p.t : null;
  const stale = riderOfflineKind(now);
  const away = stale === 'away';
  liveEl.classList.toggle('is-stale', Boolean(stale));
  liveEl.classList.toggle('is-ended', state.ended || p?.st === SHARE_STATUS.COMPLETED);
  liveEl.classList.toggle('is-offline', state.connectedCount === 0 && !state.ended);
  if (state.ended) $('lv-live-text').textContent = 'Compartilhamento encerrado';
  else if (state.connectedCount === 0) $('lv-live-text').textContent = p ? `Reconectando… • atualizado ${fmtAgo(lastAt, now)}` : 'Conectando…';
  else if (!p) $('lv-live-text').textContent = 'Aguardando a primeira atualização';
  else if (stale) $('lv-live-text').textContent = `${away ? 'App fechado' : 'Sem sinal'} • última posição ${fmtAgo(lastAt, now)}`;
  else $('lv-live-text').textContent = `Ao vivo • atualizado ${fmtAgo(lastAt, now)}`;

  if (!p) return;

  const status = state.ended ? SHARE_STATUS.ENDED : p.st;
  const c = copyFor(status);
  const statusBtn = $('lv-status');
  statusBtn.className = `lv-status tone-${c.tone}`;
  statusBtn.querySelector('.lv-status-icon').innerHTML = iconHtml(c.icon, 16);
  $('lv-status-title').textContent = c.title;

  let sub = '';
  if (stale) sub = `última informação às ${fmtClock(lastAt)}`;
  else if (STOP_STATUSES.has(status) && p.si) sub = `desde ${fmtClock(p.si)} (${fmtDuration(now - p.si)})`;
  else if (status === SHARE_STATUS.MOVING && Number.isFinite(p.spd) && p.spd > 0) sub = `a ${p.spd} km/h`;
  else if (status === SHARE_STATUS.COMPLETED && p.si) sub = `às ${fmtClock(p.si)}`;
  $('lv-status-sub').textContent = sub;

  $('lv-city').textContent = state.ended
    ? 'A localização não é mais compartilhada'
    : placeLine(p) || (Number.isFinite(p.lat) ? 'Cidade não identificada' : 'Localização ainda não disponível');
  $('lv-speed').textContent = Number.isFinite(p.spd) && !stale ? p.spd : '--';
  $('lv-km').textContent = fmtKm(p.km);
  $('lv-rem').textContent = fmtKm(p.rem);
  $('lv-eta').textContent = p.eta && status !== SHARE_STATUS.COMPLETED ? fmtClock(p.eta) : '--';
  $('lv-next-row').classList.toggle('hidden', !p.nx || status === SHARE_STATUS.COMPLETED);
  $('lv-next').textContent = p.nx || '--';

  const staleRow = $('lv-stale');
  staleRow.classList.toggle('hidden', !stale);
  const who = firstName(p);
  if (stale) {
    const where = placeLine(p);
    $('lv-stale-title').textContent = away
      ? `${who || 'O piloto'} saiu do app da viagem`
      : `${who || 'O piloto'} está sem sinal de internet`;
    $('lv-stale-text').textContent =
      (away ? 'Com o app fechado ou em segundo plano, o celular não envia a localização. ' : '') +
      `Mostrando a última posição conhecida${where ? ` (${where})` : ''}, enviada às ${fmtClock(lastAt)}` +
      `${now - lastAt >= 60000 ? ` (${fmtAgo(lastAt, now)})` : ''}. ` +
      (away
        ? 'Assim que o app for aberto de novo, a gente te atualiza automaticamente.'
        : 'Assim que o sinal voltar, a gente te atualiza automaticamente.');
    const icon = staleRow.querySelector('.lv-offline-icon');
    if (icon && icon.dataset.kind !== stale) {
      icon.dataset.kind = stale;
      icon.innerHTML = `<i data-lucide="${away ? 'eye-off' : 'wifi-off'}" width="18" height="18"></i>`;
    }
  }
  if (state.riderMarker && Number.isFinite(p.lat)) state.riderMarker.setIcon(riderIcon(p, stale));
  checkOfflineTransition(stale, who);

  document.title = `${stale ? (away ? 'App fechado' : 'Sem sinal') : c.short}${who ? ` — ${who}` : ''} | Viagem ao vivo`;
  refreshIcons();
}

/** Tells the follower when the rider drops off / comes back (not on first load). */
function checkOfflineTransition(offline, who) {
  const prev = state.wasOffline;
  state.wasOffline = offline;
  if (!state.initialShown || prev === null || prev === offline) return;
  if (offline === 'away') {
    toast(`${who || 'O piloto'} saiu do app da viagem. Quando ele abrir de novo, a gente te atualiza.`, 'amber', 9000);
    notify('App fechado', `${who || 'O piloto'} saiu do app. Mostrando a última posição conhecida.`);
  } else if (offline) {
    toast(`${who || 'O piloto'} está sem sinal de internet. Assim que o sinal voltar, a gente te atualiza.`, 'amber', 9000);
    notify('Sem sinal de internet', `${who || 'O piloto'} ficou sem sinal. Mostrando a última posição conhecida.`);
  } else if (prev === 'away') {
    toast(`${who || 'O piloto'} voltou ao app! Posição atualizada.`, 'green', 6000);
    notify('De volta ao app', 'A posição foi atualizada.');
  } else {
    toast('O sinal voltou! Posição atualizada.', 'green', 6000);
    notify('O sinal voltou', 'A posição foi atualizada.');
  }
}

/* ---------------- Events (stops, refuels) ---------------- */

function eventFromPayload(p, kind = p.st) {
  return {
    key: `${kind}|${p.si || p.t}`,
    status: kind,
    at: p.si || p.t,
    place: placeLine(p),
    note: p.no || '',
    lat: p.lat,
    lon: p.lon,
    name: firstName(p)
  };
}

/** Events logged by the rider's app (p.ev) → timeline entries. */
function eventFromLog(e, p) {
  let extra = '';
  if (e.s === SHARE_STATUS.MOVING && Number.isFinite(e.d)) extra = `depois de ${fmtDuration(e.d)} parado`;
  if (e.s === 'refueled' && Number.isFinite(e.l)) extra = `${e.l.toLocaleString('pt-BR')} L`;
  return {
    key: `${e.s}|${e.at}`,
    status: e.s,
    at: e.at,
    place: [e.pl, e.c].filter(Boolean).join(' • '),
    note: e.no || '',
    lat: e.lat,
    lon: e.lon,
    extra,
    name: firstName(p)
  };
}

function eventTitle(ev) {
  if (ev.status === 'refueled') return 'Abasteceu a moto';
  if (ev.status === SHARE_STATUS.MOVING) return 'Voltou pra estrada';
  return copyFor(ev.status).title;
}

function eventVisual(ev) {
  if (ev.status === 'refueled') return { icon: 'fuel', tone: 'amber' };
  return copyFor(ev.status);
}

function renderTimeline() {
  const list = $('lv-timeline-list');
  const items = state.events.slice().reverse();
  const count = $('lv-timeline-count');
  count.textContent = String(items.length);
  count.classList.toggle('hidden', items.length === 0);

  if (!items.length) {
    list.innerHTML = '<li class="lv-tl-empty">Nenhuma parada ainda. As paradas aparecem aqui assim que forem marcadas.</li>';
    return;
  }
  list.innerHTML = items
    .map((ev, i) => {
      const v = eventVisual(ev);
      return `
      <li class="lv-tl-item" data-idx="${items.length - 1 - i}">
        <span class="lv-tl-icon tone-${v.tone}">${iconHtml(v.icon, 15)}</span>
        <span class="lv-tl-text">
          <strong>${escapeHtml(eventTitle(ev))}</strong>
          <span>${escapeHtml([fmtClock(ev.at), ev.place, ev.extra].filter(Boolean).join(' • '))}</span>
        </span>
      </li>`;
    })
    .join('');
  list.querySelectorAll('.lv-tl-item').forEach((li) => {
    li.addEventListener('click', () => {
      const ev = state.events[Number(li.dataset.idx)];
      if (ev && Number.isFinite(ev.lat)) {
        setFollow(false);
        state.map.setView([ev.lat, ev.lon], 15);
        toggleTimeline(false);
      }
    });
  });
  refreshIcons();
}

function isCurrentStop(ev) {
  const p = state.last;
  return Boolean(p && !state.ended && STOP_STATUSES.has(p.st) && ev.key === eventFromPayload(p).key);
}

function openEvent(ev, { manual = false } = {}) {
  if (!ev) return;
  const v = eventVisual(ev);
  state.currentEvent = ev;
  $('lv-event-icon').className = `lv-event-icon tone-${v.tone}`;
  $('lv-event-icon').innerHTML = iconHtml(v.icon, 34);
  const active = isCurrentStop(ev);
  $('lv-event-kicker').textContent = active ? `${ev.name || 'Agora'} • agora` : ev.name || 'Atualização';
  $('lv-event-title').textContent = eventTitle(ev);
  $('lv-event-place').textContent = ev.place ? `em ${ev.place}` : '';
  const timeText = active ? `Desde ${fmtClock(ev.at)} • ${fmtAgo(ev.at)}` : `${fmtClock(ev.at)} • ${fmtAgo(ev.at)}`;
  $('lv-event-time').textContent = ev.extra ? `${timeText} • ${ev.extra}` : timeText;
  const noteEl = $('lv-event-note');
  noteEl.textContent = ev.note ? `“${ev.note}”` : '';
  noteEl.classList.toggle('hidden', !ev.note);
  $('lv-event-map').classList.toggle('hidden', !Number.isFinite(ev.lat));
  $('lv-event').classList.remove('hidden');
  refreshIcons();
  if (!manual) navigator.vibrate?.([120, 60, 120]);
}

function closeEvent() {
  $('lv-event').classList.add('hidden');
}

function notify(title, body) {
  if (localStorage.getItem(ALERTS_KEY) !== '1') return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (!document.hidden) return;
  try {
    new Notification(title, { body, icon: './assets/icons/icon-192.png', tag: 'fz15-live' });
  } catch {
    // Some mobile browsers only allow notifications from a service worker.
  }
}

/** Applies one decrypted update. `live` = pushed in real time (not the stored state). */
function applyPayload(p, { live }) {
  if (!p || !Number.isFinite(p.t) || p.t <= state.lastT) return; // duplicate (2 brokers) or older
  state.lastT = p.t;

  const logged = Array.isArray(p.ev) ? p.ev.map((e) => eventFromLog(e, p)) : state.events;
  const fresh = logged.filter((e) => !state.knownEventKeys.has(e.key));
  state.events = logged;
  logged.forEach((e) => state.knownEventKeys.add(e.key));

  if (p.k === 'end') {
    const wasEnded = state.ended;
    state.ended = true;
    // The rider stopped sharing: stop showing where they are.
    if (state.riderMarker) {
      state.riderMarker.remove();
      state.riderMarker = null;
    }
    if (state.last) state.last = { ...state.last, lat: null, lon: null, c: null, pl: null, spd: null };
    if (live && !wasEnded) {
      closeEvent();
      toast('O compartilhamento da viagem foi encerrado.', 'slate', 8000);
      notify('Compartilhamento encerrado', 'A viagem deixou de ser compartilhada.');
    }
    return;
  }
  if (p.k !== 'u') return;
  state.ended = false;

  state.trail = Array.isArray(p.tr) ? p.tr.slice() : state.trail;
  if (Number.isFinite(p.lat)) {
    const tail = state.trail[state.trail.length - 1];
    if (!tail || tail[0] !== p.lat || tail[1] !== p.lon) state.trail.push([p.lat, p.lon]);
  }
  state.last = p;

  if (!live || !fresh.length) return;
  const ev = fresh[fresh.length - 1];
  if (ev.status === SHARE_STATUS.MOVING) {
    closeEvent();
    toast(`${ev.name || 'A moto'} voltou pra estrada${ev.extra ? ` ${ev.extra}` : ''}.`, 'blue', 7000);
    notify('De volta à estrada', [ev.place, ev.extra].filter(Boolean).join(' • '));
  } else {
    openEvent(ev);
    notify(eventTitle(ev), ev.place ? `em ${ev.place}` : 'Toque para ver no mapa');
  }
}

function render() {
  state.trailLine.setLatLngs(state.trail);
  updateRiderMarker();
  renderCard();
  renderTimeline();
}

async function handleMessage(payloadText, { retain }) {
  const p = await decryptPayload(payloadText, state.share.key);
  if (!p) return;
  const before = state.lastT;
  applyPayload(p, { live: !retain && state.initialShown });
  if (state.lastT !== before) {
    // When it arrived here (live), or when it was sent (stored state from before we opened).
    state.lastSeenAt = retain ? Math.min(Date.now(), p.t) : Date.now();
  }
  render();
  showInitialState();
}

/** First time we know the state: drop the loading screen; mid-stop → show the stop screen. */
function showInitialState() {
  if (state.initialShown) return;
  state.initialShown = true;
  hideScreen();
  if (state.last && !state.ended && STOP_STATUSES.has(state.last.st)) {
    openEvent(eventFromPayload(state.last), { manual: true });
  }
  // No position yet: the card already says "Aguardando a primeira atualização".
  // The map jumps to the bike as soon as it arrives.
}

/* ---------------- MQTT transport ---------------- */

async function handlePresence(url, payloadText) {
  if (!payloadText) {
    delete state.presence[url];
  } else {
    const msg = await decryptPayload(payloadText, state.share.key);
    if (!msg || msg.k !== 'p') return;
    const ct = Number.isFinite(msg.ct) ? msg.ct : msg.t || 0;
    const prev = state.presence[url];
    // A late "offline" (or "online") from an older connection than the one we know: ignore it.
    if (prev && ct < prev.ct) return;
    // App closed: the connection then times out and the broker sends its "offline" will for the
    // same connection — that still means "app fechado", not "sem sinal".
    const bg = Boolean(msg.bg) || (!msg.on && prev?.bg && ct === prev.ct);
    state.presence[url] = { on: Boolean(msg.on), ct, bg };
  }
  if (state.last) renderCard();
}

function connectBroker(url, attempt = 0) {
  const topicPath = shareTopicPath(state.share.topic);
  const presencePath = topicPath + LIVE_SHARE_PRESENCE_SUFFIX;
  const client = new MqttLiteClient(url, {
    onMessage: (topic, payload, meta) => {
      if (topic === topicPath && payload) handleMessage(payload, meta);
      else if (topic === presencePath) handlePresence(url, payload);
    },
    onClose: () => {
      state.connectedCount = Math.max(0, state.connectedCount - 1);
      delete state.presence[url];
      renderCard();
      setTimeout(() => connectBroker(url, 1), 3000);
    }
  });
  client
    .connect()
    .then(() => {
      state.connectedCount += 1;
      client.subscribe(topicPath);
      client.subscribe(presencePath);
      renderCard();
    })
    .catch(() => {
      const delay = Math.min(30000, 3000 * 2 ** Math.min(attempt, 4));
      setTimeout(() => connectBroker(url, attempt + 1), delay);
    });
  state.clients.push(client);
}

/* ---------------- UI bindings ---------------- */

function toggleTimeline(force) {
  const el = $('lv-timeline');
  const open = force ?? !el.classList.contains('open');
  el.classList.toggle('open', open);
  el.setAttribute('aria-hidden', String(!open));
  $('lv-btn-timeline').classList.toggle('active', open);
}

function renderAlertsButton() {
  const on = localStorage.getItem(ALERTS_KEY) === '1' && 'Notification' in window && Notification.permission === 'granted';
  const btn = $('lv-btn-alerts');
  btn.classList.toggle('active', on);
  btn.innerHTML = `<i data-lucide="${on ? 'bell-ring' : 'bell'}" width="19" height="19"></i>`;
  refreshIcons();
}

function bindUi() {
  $('lv-btn-center').addEventListener('click', () => goToRider(16));
  $('lv-btn-fit').addEventListener('click', enterFocusMode);
  $('lv-exit-focus').addEventListener('click', exitFocusMode);
  const onFsChange = () => {
    // Left full screen with the browser's own gesture/key: leave the clean mode too.
    if (!document.fullscreenElement && !document.webkitFullscreenElement) exitFocusMode();
  };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  $('lv-btn-timeline').addEventListener('click', () => toggleTimeline());
  $('lv-timeline-close').addEventListener('click', () => toggleTimeline(false));
  $('lv-status').addEventListener('click', () => {
    if (state.last) openEvent(eventFromPayload(state.last), { manual: true });
  });
  $('lv-collapse').addEventListener('click', () => {
    const collapsed = $('lv-card').classList.toggle('collapsed');
    $('lv-collapse').innerHTML = `<i data-lucide="${collapsed ? 'chevron-down' : 'chevron-up'}" width="18" height="18"></i>`;
    refreshIcons();
  });
  $('lv-event-ok').addEventListener('click', closeEvent);
  $('lv-event').addEventListener('click', (e) => {
    if (e.target.id === 'lv-event') closeEvent();
  });
  $('lv-event-map').addEventListener('click', () => {
    const ev = state.currentEvent;
    closeEvent();
    if (ev && Number.isFinite(ev.lat)) {
      setFollow(false);
      state.map.setView([ev.lat, ev.lon], 16);
    }
  });
  $('lv-btn-alerts').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      toast('Este navegador não permite avisos. Deixe esta página aberta para ver as paradas na hora.', 'slate', 7000);
      return;
    }
    if (localStorage.getItem(ALERTS_KEY) === '1' && Notification.permission === 'granted') {
      localStorage.removeItem(ALERTS_KEY);
      toast('Avisos desativados.', 'slate');
    } else {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        localStorage.setItem(ALERTS_KEY, '1');
        toast('Pronto! Você recebe um aviso quando houver uma parada (com esta página aberta em segundo plano).', 'green', 7000);
      } else {
        toast('Permissão de avisos negada no navegador.', 'amber');
      }
    }
    renderAlertsButton();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      exitFocusMode();
      closeEvent();
      toggleTimeline(false);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) renderCard();
  });
}

/* ---------------- Boot ---------------- */

async function boot() {
  refreshIcons();
  state.share = parseShareFragment(window.location.hash);
  if (!state.share) {
    showScreen('Link de acompanhamento inválido', 'Peça um novo link de compartilhamento para quem está viajando.');
    return;
  }

  const avatar = document.querySelector('#lv-card .lv-avatar');
  if (avatar) avatar.innerHTML = motoSvg();
  initMap();
  initZoomRegulator();
  bindUi();
  renderAlertsButton();
  renderTimeline();
  drawPlannedRoute();

  LIVE_SHARE_DEFAULTS.brokers.forEach((url) => connectBroker(url));
  // No stored state after a few seconds: nothing was sent yet (or servers are slow).
  setTimeout(showInitialState, 7000);
  setInterval(renderCard, 10000);
}

boot();
