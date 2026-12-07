import { DEFAULT_CONFIG, STORAGE_KEYS } from './config.js';

const DB_NAME = 'fz15_road_trip_db';
const DB_VERSION = 1;
const STORES = {
  CACHE: 'api_cache',
  TRACK: 'gps_track',
  HISTORY: 'trip_history'
};

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORES.CACHE)) {
          db.createObjectStore(STORES.CACHE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORES.TRACK)) {
          db.createObjectStore(STORES.TRACK, { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains(STORES.HISTORY)) {
          db.createObjectStore(STORES.HISTORY, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function idbAction(storeName, mode, executor) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = executor(store);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readLs(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLs(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export const storage = {
  loadConfig() {
    const saved = readLs(STORAGE_KEYS.CONFIG, {});
    return { ...DEFAULT_CONFIG, ...saved };
  },

  saveConfig(config) {
    return writeLs(STORAGE_KEYS.CONFIG, config);
  },

  loadTripState() {
    return readLs(STORAGE_KEYS.TRIP_STATE, null);
  },

  saveTripState(state) {
    return writeLs(STORAGE_KEYS.TRIP_STATE, state);
  },

  loadCustomWaypoints() {
    return readLs(STORAGE_KEYS.WAYPOINTS, null);
  },

  saveCustomWaypoints(waypoints) {
    return writeLs(STORAGE_KEYS.WAYPOINTS, waypoints);
  },

  loadPlanner() {
    return readLs(STORAGE_KEYS.PLANNER, null);
  },

  savePlanner(planner) {
    return writeLs(STORAGE_KEYS.PLANNER, planner);
  },

  loadOfflineChecklist() {
    return readLs(STORAGE_KEYS.OFFLINE_CHECKLIST, null);
  },

  saveOfflineChecklist(checklist) {
    return writeLs(STORAGE_KEYS.OFFLINE_CHECKLIST, checklist);
  },

  async getCache(key, maxAgeMs) {
    const item = await idbAction(STORES.CACHE, 'readonly', (s) => s.get(key));
    if (!item) return null;
    if (maxAgeMs && Date.now() - item.savedAt > maxAgeMs) {
      return { ...item.data, _stale: true, _savedAt: item.savedAt };
    }
    return { ...item.data, _stale: false, _savedAt: item.savedAt };
  },

  async setCache(key, data) {
    return idbAction(STORES.CACHE, 'readwrite', (s) =>
      s.put({ key, data, savedAt: Date.now() })
    );
  },

  async appendTrackPoint(point) {
    return idbAction(STORES.TRACK, 'readwrite', (s) => s.add(point));
  },

  async getAllTrackPoints() {
    const res = await idbAction(STORES.TRACK, 'readonly', (s) => s.getAll());
    return Array.isArray(res) ? res : [];
  },

  async clearTrackPoints() {
    return idbAction(STORES.TRACK, 'readwrite', (s) => s.clear());
  },

  async saveCompletedTrip(report) {
    return idbAction(STORES.HISTORY, 'readwrite', (s) => s.put(report));
  },

  async getCompletedTrips() {
    const res = await idbAction(STORES.HISTORY, 'readonly', (s) => s.getAll());
    const list = Array.isArray(res) ? res : [];
    return list.sort((a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0));
  },

  async clearAllData() {
    Object.values(STORAGE_KEYS).forEach((k) => {
      try {
        localStorage.removeItem(k);
      } catch {
        // ignore
      }
    });
    await idbAction(STORES.CACHE, 'readwrite', (s) => s.clear());
    await idbAction(STORES.TRACK, 'readwrite', (s) => s.clear());
    await idbAction(STORES.HISTORY, 'readwrite', (s) => s.clear());
  }
};
