/**
 * Live route sharing ("Compartilhar rota ao vivo").
 *
 * The app is a static site with no server of its own, so updates are relayed through two
 * free public MQTT brokers (HiveMQ and EMQX, over secure WebSocket, no account needed),
 * both at once for redundancy. Each update is published as a *retained* message, so whoever
 * opens the link later instantly gets the current state, the trail ridden so far and the
 * list of stops.
 *
 * Each share session gets a random topic plus an AES-GCM key. The key only lives in the
 * link's #fragment, which browsers never send to any server: the brokers only ever see
 * ciphertext, and only someone holding the link can read the position, city and stops.
 *
 * (ntfy.sh was the first choice, but since Dec 16, 2026 it rejects publishing from web pages.)
 *
 * This module holds the pure helpers shared by the rider's app and the viewer page
 * (share.html), and the LiveShareManager that publishes from the rider's app.
 */

import { MqttLiteClient } from './mqtt-lite.js';

export const LIVE_SHARE_STORAGE_KEY = 'fz15_live_share_v1';
export const LIVE_SHARE_NAME_KEY = 'fz15_live_share_name';
/** Presence (online/offline) lives on a sub-topic of the share topic. */
export const LIVE_SHARE_PRESENCE_SUFFIX = '/p';

export const LIVE_SHARE_DEFAULTS = Object.freeze({
  brokers: ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'],
  topicPrefix: 'fz15trip/v1/',
  // While riding: a position update every 45 s, once the bike moved at least 150 m.
  minMovingIntervalMs: 45 * 1000,
  minMoveM: 150,
  // Not moving: one "still here" heartbeat every 2 min.
  heartbeatMs: 2 * 60 * 1000,
  // Status changes (refuelling, eating, resumed…) go out right away, but never faster than this.
  minEventGapMs: 3 * 1000,
  retryAfterErrorMs: 15 * 1000,
  // Without signal: keep retrying, at least once a minute (and right away when the signal returns).
  maxBackoffMs: 60 * 1000,
  // Whole trail kept in every (retained) update, thinned to this many points (~6 KB).
  maxTrailPoints: 240,
  maxEvents: 40
});

export const SHARE_STATUS = Object.freeze({
  MOVING: 'moving',
  REFUEL: 'refuel',
  FOOD: 'food',
  REST: 'rest',
  BATHROOM: 'bathroom',
  OVERNIGHT: 'overnight',
  ARRIVED: 'arrived',
  STOPPED: 'stopped',
  WAITING: 'waiting',
  COMPLETED: 'completed',
  ENDED: 'ended'
});

/** Copy shown to whoever follows the link. `place` is filled with "Posto X • Gandu – BA". */
export const SHARE_STATUS_COPY = Object.freeze({
  moving: { icon: 'moto', tone: 'blue', title: 'Na estrada', short: 'Na estrada' },
  refuel: { icon: 'fuel', tone: 'amber', title: 'Abastecendo a moto', short: 'Abastecendo' },
  food: { icon: 'utensils', tone: 'green', title: 'Parou pra comer', short: 'Comendo' },
  rest: { icon: 'coffee', tone: 'green', title: 'Parou pra descansar', short: 'Descansando' },
  bathroom: { icon: 'pause-circle', tone: 'slate', title: 'Parada rápida', short: 'Parada rápida' },
  overnight: { icon: 'bed', tone: 'violet', title: 'Parou pra dormir', short: 'Pernoite' },
  arrived: { icon: 'map-pin', tone: 'green', title: 'Chegou em Cravolândia', short: 'Chegou' },
  stopped: { icon: 'pause-circle', tone: 'slate', title: 'Parado', short: 'Parado' },
  waiting: { icon: 'map-pin', tone: 'blue', title: 'Aguardando a partida', short: 'Aguardando' },
  completed: { icon: 'flag', tone: 'green', title: 'Chegou ao destino', short: 'Chegou' },
  ended: { icon: 'radio', tone: 'slate', title: 'Compartilhamento encerrado', short: 'Encerrado' }
});

/** Stop reasons from config.STOP_REASONS → share statuses. */
const STOP_REASON_TO_STATUS = {
  refuel: SHARE_STATUS.REFUEL,
  food: SHARE_STATUS.FOOD,
  rest: SHARE_STATUS.REST,
  bathroom: SHARE_STATUS.BATHROOM,
  overnight: SHARE_STATUS.OVERNIGHT,
  cravolandia_arrival: SHARE_STATUS.ARRIVED,
  other: SHARE_STATUS.STOPPED
};

export const STOP_STATUSES = new Set([
  SHARE_STATUS.REFUEL,
  SHARE_STATUS.FOOD,
  SHARE_STATUS.REST,
  SHARE_STATUS.BATHROOM,
  SHARE_STATUS.OVERNIGHT,
  SHARE_STATUS.ARRIVED,
  SHARE_STATUS.STOPPED
]);

export function stopReasonToShareStatus(reasonId) {
  return STOP_REASON_TO_STATUS[reasonId] || SHARE_STATUS.STOPPED;
}

/** Side-view motorcycle drawing (body uses --moto-accent, the rest currentColor). */
export function motoSvg() {
  return `<svg class="lv-moto-svg" viewBox="0 0 48 32" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M14.5 21.5 L6.5 19.6" stroke="#94A3B8" stroke-width="2.4"/>
    <circle cx="11" cy="23" r="6.5" stroke="currentColor" stroke-width="3"/>
    <circle cx="37.5" cy="23" r="6.5" stroke="currentColor" stroke-width="3"/>
    <circle cx="11" cy="23" r="1.6" fill="currentColor"/>
    <circle cx="37.5" cy="23" r="1.6" fill="currentColor"/>
    <path d="M11 23 L20.5 18.5" stroke="currentColor" stroke-width="2.6"/>
    <path d="M37.5 23 L31.2 9.5" stroke="currentColor" stroke-width="2.6"/>
    <path d="M30.6 8 L29.2 5.4 M27.6 5.6 L30.8 5.2" stroke="currentColor" stroke-width="2.2"/>
    <path d="M17 19.5 H25.5 L24 23.5 H18.5 Z" fill="currentColor"/>
    <path d="M3.5 13 L14 12.2 Q17.5 9 22.5 9 L28.5 8.6 Q32 8.8 32.2 11.6 L30.2 15.6 L24.5 19 L16.5 19 L13.5 15.6 L6 15.2 Z" fill="var(--moto-accent, currentColor)"/>
    <path d="M5 13.2 L14 12.5" stroke="currentColor" stroke-width="1.8"/>
    <path d="M15.5 12 Q18.3 9.8 22.4 9.7" stroke="#fff" stroke-opacity=".55" stroke-width="1.2"/>
    <circle cx="33" cy="11.6" r="1.9" fill="#FDE047" stroke="currentColor" stroke-width="0.8"/>
  </svg>`;
}

/* ---------------- Encoding & crypto ---------------- */

function bytesToB64url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlToBytes(str) {
  const norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function randomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

const TOPIC_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/** Random, unguessable topic name. */
export function generateShareTopic() {
  const bytes = randomBytes(22);
  let id = '';
  for (let i = 0; i < bytes.length; i += 1) id += TOPIC_ALPHABET[bytes[i] % TOPIC_ALPHABET.length];
  return `fz15-${id}`;
}

/** 128-bit AES key, base64url. */
export function generateShareKey() {
  return bytesToB64url(randomBytes(16));
}

const keyCache = new Map();
async function importAesKey(keyB64) {
  if (!keyCache.has(keyB64)) {
    keyCache.set(
      keyB64,
      globalThis.crypto.subtle.importKey('raw', b64urlToBytes(keyB64), 'AES-GCM', false, [
        'encrypt',
        'decrypt'
      ])
    );
  }
  return keyCache.get(keyB64);
}

export async function encryptPayload(obj, keyB64) {
  const key = await importAesKey(keyB64);
  const iv = randomBytes(12);
  const plain = new TextEncoder().encode(JSON.stringify(obj));
  const cipher = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return `e1.${bytesToB64url(packed)}`;
}

/** Returns the decoded object, or null if the message is not ours / the key is wrong. */
export async function decryptPayload(text, keyB64) {
  if (typeof text !== 'string' || !text.startsWith('e1.')) return null;
  try {
    const key = await importAesKey(keyB64);
    const packed = b64urlToBytes(text.slice(3));
    const iv = packed.slice(0, 12);
    const cipher = packed.slice(12);
    const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

/* ---------------- Links ---------------- */

export function buildShareUrl(appHref, session) {
  const url = new URL('./share.html', appHref);
  url.search = '';
  url.hash = new URLSearchParams({ s: session.topic, k: session.key }).toString();
  return url.toString();
}

export function parseShareFragment(hash) {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const topic = params.get('s');
  const key = params.get('k');
  if (!topic || !key || !/^[-_A-Za-z0-9]{1,64}$/.test(topic) || !/^[-_A-Za-z0-9]{16,64}$/.test(key)) return null;
  return { topic, key };
}

export function shareTopicPath(topic, settings = LIVE_SHARE_DEFAULTS) {
  return `${settings.topicPrefix}${topic}`;
}

/* ---------------- Payload building ---------------- */

function toMs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return ts;
  const ms = new Date(ts).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function round5(n) {
  return Math.round(n * 1e5) / 1e5;
}

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Evenly thins a breadcrumb to at most maxPoints, always keeping the newest point. */
export function downsampleTrail(points, maxPoints = LIVE_SHARE_DEFAULTS.maxTrailPoints) {
  const valid = (points || []).filter(
    (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)
  );
  if (valid.length <= maxPoints) {
    return valid.map((p) => [round5(p.lat), round5(p.lon)]);
  }
  const out = [];
  const step = (valid.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    const p = valid[Math.round(i * step)];
    out.push([round5(p.lat), round5(p.lon)]);
  }
  return out;
}

/** Works out what to tell followers from the trip state (or a share-only manual status). */
export function deriveShareStatus(trip, manualStop = null) {
  if (!trip) return { status: SHARE_STATUS.WAITING, since: null, note: '' };
  if (trip.status === 'completed') {
    return { status: SHARE_STATUS.COMPLETED, since: trip.endedAt || null, note: '' };
  }
  if (trip.activeStop) {
    return {
      status: stopReasonToShareStatus(trip.activeStop.reasonId),
      since: trip.activeStop.startedAt || null,
      note: trip.activeStop.note || ''
    };
  }
  if (manualStop?.reasonId) {
    return {
      status: stopReasonToShareStatus(manualStop.reasonId),
      since: manualStop.since || null,
      note: ''
    };
  }
  if (trip.status === 'in_progress') {
    return { status: SHARE_STATUS.MOVING, since: null, note: '' };
  }
  return { status: SHARE_STATUS.WAITING, since: null, note: '' };
}

/** Name of the station / restaurant the rider is standing at, if one is close enough. */
export function findPlaceNearby(lat, lon, places = [], maxKm = 0.35) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  let best = null;
  let bestM = maxKm * 1000;
  for (const p of places || []) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    const d = haversineM(lat, lon, p.lat, p.lon);
    if (d <= bestM) {
      bestM = d;
      best = p;
    }
  }
  return best?.name || null;
}

/** Nearest itinerary city — offline fallback when reverse geocoding is unavailable. */
export function nearestWaypointLabel(lat, lon, waypoints = []) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  let best = null;
  let bestM = Infinity;
  for (const w of waypoints || []) {
    if (!Number.isFinite(w?.lat) || !Number.isFinite(w?.lon)) continue;
    const d = haversineM(lat, lon, w.lat, w.lon);
    if (d < bestM) {
      bestM = d;
      best = w;
    }
  }
  if (!best) return null;
  const name = best.name || best.shortName;
  return bestM <= 4000 ? name : `Perto de ${name}`;
}

/**
 * Builds the (unencrypted) message. Keys are short to keep messages small.
 */
export function buildSharePayload({
  trip,
  manualStop = null,
  riderName = '',
  city = null,
  place = null,
  trail = [],
  coveredKm = null,
  remainingKm = null,
  nextName = null,
  eta = null,
  now = Date.now()
}) {
  const fix = trip?.lastFix || null;
  const { status, since, note } = deriveShareStatus(trip, manualStop);
  const lastRefuel = trip?.refuels?.length ? trip.refuels[trip.refuels.length - 1] : null;
  const speed = trip?.smoothedSpeedKmh ?? trip?.currentSpeedKmh ?? fix?.speedKmh ?? null;
  const num = (v, d = 1) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

  return {
    v: 1,
    k: 'u',
    t: now,
    n: riderName || '',
    st: status,
    si: toMs(since),
    no: note || '',
    lat: fix && Number.isFinite(fix.lat) ? round5(fix.lat) : null,
    lon: fix && Number.isFinite(fix.lon) ? round5(fix.lon) : null,
    ft: toMs(fix?.timestamp),
    acc: num(fix?.accuracy, 0),
    spd: status === SHARE_STATUS.MOVING || status === SHARE_STATUS.WAITING ? num(speed, 0) : 0,
    hdg: num(fix?.headingDeg, 0),
    c: city || null,
    pl: place || null,
    km: num(coveredKm),
    rem: num(remainingKm),
    nx: nextName || null,
    eta: toMs(eta),
    sg: trip?.activeStage || 1,
    rf: lastRefuel
      ? {
          id: lastRefuel.id || null,
          s: lastRefuel.stationName || '',
          l: num(lastRefuel.litersAdded, 2),
          at: toMs(lastRefuel.timestamp)
        }
      : null,
    tr: trail,
    ev: []
  };
}

/** Status changes that followers must see immediately. */
export function payloadEventSignature(p) {
  const ev = Array.isArray(p?.ev) ? p.ev : [];
  const lastEv = ev.length ? `${ev[ev.length - 1].s}@${ev[ev.length - 1].at}` : '';
  // Includes the event log, so stops made (and ended) while offline still count as news.
  return [p?.st, p?.si || '', p?.rf?.id || p?.rf?.at || '', ev.length, lastEv].join('|');
}

/**
 * Decides whether a new payload should go out now.
 * `last` = { sentAt, lat, lon, signature } of the last successful send.
 */
export function shouldPublish({ payload, last, now = Date.now(), blockedUntil = 0, force = false, settings = LIVE_SHARE_DEFAULTS }) {
  if (now < blockedUntil) return false;
  if (!last) return true;
  const elapsed = now - (last.sentAt || 0);
  if (force) return elapsed >= settings.minEventGapMs;
  if (payloadEventSignature(payload) !== last.signature) return elapsed >= settings.minEventGapMs;
  if (elapsed >= settings.heartbeatMs) return true;
  if (!Number.isFinite(payload.lat)) return false;
  // First real position after a status-only update: send it now.
  if (!Number.isFinite(last.lat)) return elapsed >= settings.minEventGapMs;
  if (elapsed < settings.minMovingIntervalMs) return false;
  // Any status (even before "Iniciar viagem"): only resend when the bike actually moved.
  return haversineM(payload.lat, payload.lon, last.lat, last.lon) >= settings.minMoveM;
}

/* ---------------- Follower event log ---------------- */

/**
 * Appends what followers should see in their timeline when the state changes:
 * a new stop, back on the road (with stop duration), a registered refuel, arrival.
 * Returns a new array (the caller commits it only after a successful send).
 */
export function appendShareEvents(events, prev, p, maxEvents = LIVE_SHARE_DEFAULTS.maxEvents) {
  const out = [...(events || [])];
  const push = (e) => {
    const key = `${e.s}|${e.at}`;
    if (!out.some((x) => `${x.s}|${x.at}` === key)) out.push(e);
  };
  const changed = !prev || prev.st !== p.st || (prev.si || 0) !== (p.si || 0);

  if (changed && (STOP_STATUSES.has(p.st) || p.st === SHARE_STATUS.COMPLETED)) {
    push({ s: p.st, at: p.si || p.t, c: p.c, pl: p.pl, no: p.no || '', lat: p.lat, lon: p.lon });
  } else if (changed && p.st === SHARE_STATUS.MOVING && prev && STOP_STATUSES.has(prev.st)) {
    push({ s: SHARE_STATUS.MOVING, at: p.t, c: p.c, lat: p.lat, lon: p.lon, d: prev.si ? p.t - prev.si : null });
  }

  const rfKey = p.rf ? p.rf.id || p.rf.at : null;
  if (prev && rfKey && rfKey !== prev.rfKey) {
    push({ s: 'refueled', at: p.rf.at || p.t, c: p.c, pl: p.rf.s || null, l: p.rf.l, lat: p.lat, lon: p.lon });
  }
  return out.slice(-maxEvents);
}

/* ---------------- Reverse geocoding (city name) ---------------- */

function formatCityLabel(addr = {}) {
  const city =
    addr.city || addr.town || addr.village || addr.municipality || addr.city_district || addr.county;
  if (!city) return null;
  const iso = addr['ISO3166-2-lvl4'] || '';
  const uf = iso.startsWith('BR-') ? iso.slice(3) : addr.state || '';
  return uf ? `${city} – ${uf}` : city;
}

/* ---------------- Transport ---------------- */

/**
 * Keeps a connection open to every broker while sharing and publishes the same retained
 * message to all of them (success if at least one confirms).
 *
 * Presence: each connection registers a "last will" saying "offline" on `<topic>/p`, then
 * publishes "online" there (or "away", bg: true, while the app is closed / in the background). If the phone loses signal (or the app is killed), the broker
 * notices the missing keep-alive within ~45 s and publishes the "offline" will by itself, so
 * followers learn about it even though the phone can't send anything.
 */
export class MqttRelay {
  constructor(brokers = LIVE_SHARE_DEFAULTS.brokers, { ClientImpl = MqttLiteClient, presenceTopic = null, makePresence = null, onStatus = () => {} } = {}) {
    this.presenceTopic = presenceTopic;
    this.makePresence = makePresence;
    this.onStatus = onStatus;
    this.closed = false;
    this.away = false;
    this.timer = null;
    this.connecting = new Map();
    this.clients = brokers.map((url) => new ClientImpl(url, { onClose: () => this.handleClientClose() }));
  }

  /** Connect now and keep reconnecting (every 15 s, and as soon as the phone is back online). */
  start() {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => this.ensureConnected(), 15000);
    if (typeof globalThis.addEventListener === 'function') {
      this.onlineHandler = () => this.ensureConnected();
      globalThis.addEventListener('online', this.onlineHandler);
    }
    this.ensureConnected();
  }

  connectedCount() {
    return this.clients.filter((c) => c.connected).length;
  }

  connectClient(c) {
    if (c.connected) return Promise.resolve();
    if (this.connecting.has(c)) return this.connecting.get(c);
    const p = (async () => {
      const withPresence = Boolean(this.presenceTopic && this.makePresence);
      // Every connection is stamped with its start time: a late "offline" will from an
      // older, already-replaced connection can then be recognised and ignored by viewers.
      const ct = Date.now();
      const will = withPresence
        ? { topic: this.presenceTopic, payload: await this.makePresence(false, ct), retain: true }
        : null;
      // Prepared ahead of time: when the app is closed there is no time left to encrypt.
      const awayPayload = withPresence ? await this.makePresence(false, ct, { bg: true }) : null;
      await c.connect({ will });
      c.presenceCt = ct;
      c.awayPayload = awayPayload;
      if (withPresence) {
        if (this.away) this.sendAway(c);
        else await this.announceOnline(c);
      }
      this.onStatus();
    })().finally(() => this.connecting.delete(c));
    this.connecting.set(c, p);
    return p;
  }

  async announceOnline(c) {
    if (!c.connected || !this.presenceTopic || !this.makePresence || this.away) return;
    await c.publish(this.presenceTopic, await this.makePresence(true, c.presenceCt), { retain: true, qos: 1 });
    c.presenceAnnouncedAt = Date.now();
  }

  sendAway(c) {
    if (!c.connected || !this.presenceTopic || !c.awayPayload) return;
    c.publish(this.presenceTopic, c.awayPayload, { retain: true, qos: 1 }).catch(() => {});
    c.presenceAnnouncedAt = 0;
  }

  /**
   * The rider closed the app or switched to another one: the browser stops the GPS and the
   * timers, so followers are told "app fechado" (not "sem sinal"). Synchronous on purpose —
   * it runs while the page is being hidden.
   */
  setAway(away) {
    if (this.closed) return;
    this.away = Boolean(away);
    if (this.away) {
      this.clients.forEach((c) => this.sendAway(c));
    } else {
      this.clients.forEach((c) => {
        c.presenceAnnouncedAt = 0;
      });
      this.ensureConnected();
    }
  }

  ensureConnected() {
    if (this.closed) return Promise.resolve([]);
    return Promise.allSettled(
      this.clients.map(async (c) => {
        if (c.connected) {
          // Re-announce "online" every minute: overwrites any stale "offline" left by an old connection.
          if (!this.away && Date.now() - (c.presenceAnnouncedAt || 0) > 60000) await this.announceOnline(c);
          return;
        }
        await this.connectClient(c);
      })
    );
  }

  handleClientClose() {
    this.onStatus();
    if (!this.closed) setTimeout(() => this.ensureConnected(), 3000);
  }

  async publish(topicPath, message) {
    const results = await Promise.allSettled(
      this.clients.map(async (c) => {
        await this.connectClient(c);
        await c.publish(topicPath, message, { retain: true, qos: 1 });
      })
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    if (!ok) {
      throw new Error(results.find((r) => r.status === 'rejected')?.reason?.message || 'Sem conexão');
    }
    return ok;
  }

  /** Clean goodbye: clears the presence flag; a clean disconnect does not fire the will. */
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = null;
    if (this.onlineHandler) globalThis.removeEventListener?.('online', this.onlineHandler);
    if (this.presenceTopic) {
      await Promise.allSettled(
        this.clients.filter((c) => c.connected).map((c) => c.publish(this.presenceTopic, '', { retain: true, qos: 1 }))
      );
    }
    this.clients.forEach((c) => c.close());
  }
}

/* ---------------- Publisher (rider's app) ---------------- */

export class LiveShareManager {
  constructor({
    storageImpl = globalThis.localStorage,
    fetchImpl = (...a) => globalThis.fetch(...a),
    relay = null,
    settings = LIVE_SHARE_DEFAULTS,
    onChange = () => {}
  } = {}) {
    this.ls = storageImpl;
    this.fetch = fetchImpl;
    this.settings = settings;
    this.relay = relay;
    this.onChange = onChange;
    this.session = this.load();
    this.sending = false;
    this.blockedUntil = 0;
    this.backoffMs = 0;
    this.lastError = null;
    this.cityCache = new Map();
    this.lastGeocodeAt = 0;
  }

  getRelay() {
    if (!this.relay && this.session) {
      const { key, topic } = this.session;
      this.relay = new MqttRelay(this.settings.brokers, {
        presenceTopic: shareTopicPath(topic, this.settings) + LIVE_SHARE_PRESENCE_SUFFIX,
        makePresence: (online, ct = Date.now(), extra = {}) =>
          encryptPayload({ v: 1, k: 'p', on: online, ct, t: Date.now(), ...extra }, key),
        onStatus: () => this.onChange()
      });
      if (this.away) this.relay.away = true;
    }
    this.relay?.start?.();
    return this.relay;
  }

  load() {
    try {
      const raw = this.ls?.getItem(LIVE_SHARE_STORAGE_KEY);
      const s = raw ? JSON.parse(raw) : null;
      return s?.topic && s?.key ? s : null;
    } catch {
      return null;
    }
  }

  save() {
    try {
      if (this.session) this.ls?.setItem(LIVE_SHARE_STORAGE_KEY, JSON.stringify(this.session));
      else this.ls?.removeItem(LIVE_SHARE_STORAGE_KEY);
    } catch {
      // storage full / unavailable: sharing still works for this session
    }
  }

  isActive() {
    return Boolean(this.session);
  }

  getSession() {
    return this.session;
  }

  getShareUrl(appHref) {
    return this.session ? buildShareUrl(appHref, this.session) : null;
  }

  start({ riderName = '' } = {}) {
    if (this.session) return this.session;
    this.session = {
      topic: generateShareTopic(),
      key: generateShareKey(),
      riderName: riderName.trim().slice(0, 40),
      startedAt: Date.now(),
      manualStop: null,
      last: null,
      events: [],
      sentCount: 0
    };
    this.lastError = null;
    this.blockedUntil = 0;
    this.backoffMs = 0;
    this.save();
    this.getRelay();
    this.onChange();
    return this.session;
  }

  /** App hidden/closed (true) or back on screen (false): tells followers via presence. */
  setAway(away) {
    this.away = Boolean(away);
    if (!this.session) return;
    this.relay?.setAway?.(away);
  }

  setManualStop(reasonId) {
    if (!this.session) return;
    this.session.manualStop = reasonId ? { reasonId, since: Date.now() } : null;
    this.save();
  }

  getManualStop() {
    return this.session?.manualStop || null;
  }

  /** Best city name available right now, without any network request. */
  quickCity(lat, lon, waypoints) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const cached = this.cityCache.get(`${lat.toFixed(2)},${lon.toFixed(2)}`);
    if (cached) return cached;
    const last = this.session?.last;
    if (last?.city && Number.isFinite(last.lat) && haversineM(lat, lon, last.lat, last.lon) <= 3000) {
      return last.city;
    }
    return nearestWaypointLabel(lat, lon, waypoints);
  }

  placeFor(status, lat, lon, input) {
    if (status === SHARE_STATUS.REFUEL) return findPlaceNearby(lat, lon, input.stations);
    if (STOP_STATUSES.has(status)) {
      return findPlaceNearby(lat, lon, [...(input.foodPlaces || []), ...(input.stations || [])]);
    }
    return null;
  }

  /**
   * Logs status changes (stop, back on the road, refuel) the moment they happen, even with no
   * signal, so followers get the full story with the real times once the phone reconnects.
   */
  observe(draft, input) {
    const s = this.session;
    const prev = s.observed || null;
    const rfKey = draft.rf ? draft.rf.id || draft.rf.at : null;
    const changed =
      !prev || prev.st !== draft.st || (prev.si || 0) !== (draft.si || 0) || (rfKey && rfKey !== prev.rfKey);
    if (!changed) return;
    const p = {
      ...draft,
      c: this.quickCity(draft.lat, draft.lon, input.waypoints),
      pl: this.placeFor(draft.st, draft.lat, draft.lon, input)
    };
    s.events = appendShareEvents(s.events, prev, p, this.settings.maxEvents);
    s.observed = { st: draft.st, si: draft.si, rfKey };
    this.save();
  }

  /** City name ("Gandu – BA"), or a "Perto de X" fallback; never blocks for long. */
  async resolveCity(lat, lon, waypoints) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const cell = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    if (this.cityCache.has(cell)) return this.cityCache.get(cell);
    const last = this.session?.last;
    const nearLast =
      last?.city && Number.isFinite(last.lat) && haversineM(lat, lon, last.lat, last.lon) <= 3000;
    const fallback = nearLast ? last.city : nearestWaypointLabel(lat, lon, waypoints);
    const now = Date.now();
    // Nominatim policy: at most ~1 request/s; we stay far below (one per new ~1 km cell, ≥ 20 s apart).
    if (now - this.lastGeocodeAt < 20000 || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      return fallback;
    }
    this.lastGeocodeAt = now;
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&addressdetails=1&accept-language=pt-BR&lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await this.fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const label = formatCityLabel(data.address) || fallback;
      this.cityCache.set(cell, label);
      return label;
    } catch {
      return fallback;
    }
  }

  /**
   * Called on every render / GPS fix. Cheap when nothing needs sending.
   * input: { trip, trackPoints, stations, foodPlaces, waypoints, coveredKm, remainingKm, nextName, eta }
   */
  async pump(input, { force = false } = {}) {
    if (!this.session || !input?.trip) return false;
    this.getRelay();
    const now = Date.now();
    const draft = buildSharePayload({
      trip: input.trip,
      manualStop: this.session.manualStop,
      riderName: this.session.riderName,
      now
    });
    this.observe(draft, input);
    draft.ev = this.session.events || [];
    if (this.sending) return false;
    if (!shouldPublish({ payload: draft, last: this.session.last, now, blockedUntil: this.blockedUntil, force, settings: this.settings })) {
      return false;
    }

    this.sending = true;
    const session = this.session;
    try {
      const { lat, lon } = draft;
      const city = await this.resolveCity(lat, lon, input.waypoints);
      const place = this.placeFor(draft.st, lat, lon, input);

      // Whole trail since sharing started (thinned), so late viewers see the full path.
      const since = session.startedAt || 0;
      const ridden = (input.trackPoints || []).filter((p) => (toMs(p.timestamp) || 0) >= since);
      const trail = downsampleTrail(ridden, this.settings.maxTrailPoints);

      const payload = buildSharePayload({
        trip: input.trip,
        manualStop: session.manualStop,
        riderName: session.riderName,
        city,
        place,
        trail,
        coveredKm: input.coveredKm,
        remainingKm: input.remainingKm,
        nextName: input.nextName,
        eta: input.eta,
        now
      });
      payload.ev = session.events || [];

      await this.send(payload);
      if (this.session !== session) return false; // stopped meanwhile
      session.last = {
        sentAt: now,
        lat: payload.lat,
        lon: payload.lon,
        st: payload.st,
        si: payload.si,
        rfKey: payload.rf ? payload.rf.id || payload.rf.at : null,
        signature: payloadEventSignature(payload),
        city: payload.c
      };
      session.sentCount = (session.sentCount || 0) + 1;
      this.lastError = null;
      this.backoffMs = 0;
      this.save();
      return true;
    } catch (err) {
      this.lastError = err.message || 'Falha ao enviar';
      this.backoffMs = Math.min(
        this.settings.maxBackoffMs,
        this.backoffMs ? this.backoffMs * 2 : this.settings.retryAfterErrorMs
      );
      this.blockedUntil = Date.now() + this.backoffMs;
      return false;
    } finally {
      this.sending = false;
      this.onChange();
    }
  }

  async send(payload) {
    const s = this.session;
    if (!s) throw new Error('Compartilhamento inativo');
    const body = await encryptPayload(payload, s.key);
    await this.getRelay().publish(shareTopicPath(s.topic, this.settings), body);
  }

  /** Tells followers the share is over (kept as the stored message), then forgets the session. */
  async stop() {
    if (!this.session) return;
    try {
      // Keep the stop list for followers, but without coordinates: the link no longer shows where you are.
      const ev = (this.session.events || []).map(({ lat, lon, ...rest }) => rest);
      await this.send({ v: 1, k: 'end', t: Date.now(), n: this.session.riderName || '', ev });
    } catch {
      // Offline: followers will just see the last update go stale.
    }
    const relay = this.relay;
    this.session = null;
    this.relay = null;
    this.lastError = null;
    this.blockedUntil = 0;
    this.backoffMs = 0;
    this.save();
    await relay?.close();
    this.onChange();
  }

  /** Lets a failed send be retried right away (e.g. "Enviar agora"). */
  clearBackoff() {
    this.blockedUntil = 0;
  }

  getStatusInfo() {
    return {
      active: Boolean(this.session),
      startedAt: this.session?.startedAt || null,
      lastSentAt: this.session?.last?.sentAt || null,
      lastCity: this.session?.last?.city || null,
      sentCount: this.session?.sentCount || 0,
      lastError: this.lastError,
      connected: this.relay?.connectedCount ? this.relay.connectedCount() > 0 : null,
      sending: this.sending,
      blockedUntil: this.blockedUntil
    };
  }
}
