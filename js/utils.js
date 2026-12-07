/**
 * Shared geospatial, formatting, and network utilities.
 */

const EARTH_RADIUS_KM = 6371.0088;

export function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Computes cumulative distance array (in km) along a list of [lat, lon] points.
 */
export function buildCumulativeDistances(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const curr = coords[i];
    cum.push(cum[i - 1] + haversineKm(prev[0], prev[1], curr[0], curr[1]));
  }
  return cum;
}

/**
 * Projects a lat/lon point onto a polyline of [lat, lon] points.
 * Returns nearest vertex index, perpendicular distance (km), and route km from start.
 */
export function projectPointOnRoute(lat, lon, coords, cumDistances) {
  if (!coords || coords.length === 0) {
    return { index: -1, distanceFromRouteKm: Infinity, routeKm: 0 };
  }
  const cum = cumDistances || buildCumulativeDistances(coords);
  let bestIdx = 0;
  let bestDist = Infinity;

  // Coarse pass every N vertices for long geometries, then refine locally
  const step = coords.length > 800 ? 6 : 1;
  for (let i = 0; i < coords.length; i += step) {
    const d = haversineKm(lat, lon, coords[i][0], coords[i][1]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }

  const start = Math.max(0, bestIdx - step);
  const end = Math.min(coords.length - 1, bestIdx + step);
  for (let i = start; i <= end; i++) {
    const d = haversineKm(lat, lon, coords[i][0], coords[i][1]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }

  return {
    index: bestIdx,
    distanceFromRouteKm: bestDist,
    routeKm: cum[bestIdx] || 0
  };
}

export function getPointAtDistanceKm(coords, cumDistances, targetKm) {
  if (!coords || coords.length === 0) return null;
  const cum = cumDistances || buildCumulativeDistances(coords);
  if (targetKm <= 0) return { lat: coords[0][0], lon: coords[0][1], index: 0 };
  const last = coords.length - 1;
  if (targetKm >= cum[last]) return { lat: coords[last][0], lon: coords[last][1], index: last };

  for (let i = 1; i < cum.length; i++) {
    if (cum[i] >= targetKm) {
      const segLen = cum[i] - cum[i - 1];
      const t = segLen > 0 ? (targetKm - cum[i - 1]) / segLen : 0;
      const lat = coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0]);
      const lon = coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1]);
      return { lat, lon, index: i };
    }
  }
  return { lat: coords[last][0], lon: coords[last][1], index: last };
}

export function formatKm(km, decimals = 1) {
  if (km == null || !Number.isFinite(km)) return '-- km';
  return `${km.toFixed(decimals).replace('.', ',')} km`;
}

export function formatLiters(liters, decimals = 2) {
  if (liters == null || !Number.isFinite(liters)) return '-- L';
  return `${liters.toFixed(decimals).replace('.', ',')} L`;
}

export function formatCurrency(value) {
  if (value == null || !Number.isFinite(value)) return 'R$ --';
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

export function formatDuration(totalMinutes) {
  if (totalMinutes == null || !Number.isFinite(totalMinutes) || totalMinutes < 0) return '--';
  const mins = Math.round(totalMinutes);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} min`;
  return `${h}h ${String(m).padStart(2, '0')}min`;
}

export function estimateMinutesAtSpeed(distanceKm, speedKmh = 80) {
  if (distanceKm == null || !Number.isFinite(distanceKm)) return null;
  const safeSpeed = Math.max(10, Number(speedKmh) || 80);
  return (Math.max(0, distanceKm) / safeSpeed) * 60;
}

export function formatElapsedSeconds(totalSeconds) {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return '00:00:00';
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((v) => String(v).padStart(2, '0')).join(':');
}

export function formatClock(dateInput) {
  if (!dateInput) return '--:--';
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '--:--';
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

export function formatDateTime(dateInput) {
  if (!dateInput) return '--';
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function addMinutesToTimeString(dateStr, timeStr, minutesToAdd) {
  const base = parsePlannedDateTime(dateStr, timeStr);
  if (!base) return null;
  return new Date(base.getTime() + minutesToAdd * 60000);
}

export function parsePlannedDateTime(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const iso = `${dateStr}T${timeStr.length === 5 ? timeStr : '19:30'}:00`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

export function calculateBearingDeg(lat1, lon1, lat2, lon2) {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lon2 - lon1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
