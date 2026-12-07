import { API_ENDPOINTS, CACHE_TTL_MS } from './config.js';
import { storage } from './storage.js';
import { fetchWithTimeout, haversineKm, projectPointOnRoute } from './utils.js';

let lastOverpassAttemptAt = 0;

function parseOpeningStatus(tags = {}, preset24h = null) {
  const hours = tags.opening_hours || null;
  if (hours === '24/7' || preset24h === true) {
    return {
      openingHours: hours || '24/7',
      is24h: true,
      statusLabel: 'Aberto 24h (informado)'
    };
  }
  if (hours) {
    return {
      openingHours: hours,
      is24h: false,
      statusLabel: `Horário informado: ${hours}`
    };
  }
  return {
    openingHours: null,
    is24h: null,
    statusLabel: 'Horário não confirmado'
  };
}

function buildAddressFromTags(tags = {}) {
  const parts = [
    tags['addr:street'],
    tags['addr:housenumber'],
    tags['addr:suburb'],
    tags['addr:city']
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Endereço não informado no OSM';
}

export function normalizeOverpassElement(el) {
  const tags = el.tags || {};
  if (
    tags['disused:amenity'] ||
    tags['abandoned:amenity'] ||
    tags.construction ||
    ['private', 'no'].includes((tags.access || '').toLowerCase()) ||
    ['closed', 'non_operational'].includes((tags.operational_status || '').toLowerCase())
  ) {
    return null;
  }

  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;

  const opening = parseOpeningStatus(tags);
  const services = [];
  const hasFood = tags.food === 'yes' || tags.restaurant === 'yes' || tags.fast_food === 'yes';
  const hasConvenience = tags.shop === 'convenience';
  const hasLodging = tags.hotel === 'yes' || tags.lodging === 'yes' || tags.motel === 'yes';
  if (opening.is24h) services.push('24 horas');
  if (hasConvenience) services.push('Conveniência');
  if (hasFood) services.push('Restaurante / Lanche');
  if (hasLodging) services.push('Pousada / Pernoite');

  return {
    id: `osm-${el.type}-${el.id}`,
    name: tags.name || tags.brand || 'Posto sem nome no OSM',
    brand: tags.brand || tags.operator || 'Não confirmada',
    city: tags['addr:city'] || 'Cidade não informada',
    address: buildAddressFromTags(tags),
    lat,
    lon,
    openingHours: opening.openingHours,
    is24h: opening.is24h,
    statusLabel: opening.statusLabel,
    hasFood: hasFood || null,
    hasConvenience: hasConvenience || null,
    hasLodging: hasLodging || null,
    services,
    priority: false,
    coordVerified: true,
    source: 'OpenStreetMap / Overpass API',
    note: tags.description || null
  };
}

function normalizePriorityStation(st) {
  const opening = parseOpeningStatus(
    { opening_hours: st.openingHours },
    st.is24h
  );
  return {
    ...st,
    openingHours: opening.openingHours,
    is24h: opening.is24h,
    statusLabel: opening.statusLabel
  };
}

/**
 * Merges priority stations with Overpass OSM stations without duplicating entries within 300m.
 */
export function mergeStations(priorityList, osmList) {
  const merged = priorityList.map(normalizePriorityStation);

  for (const osm of osmList) {
    const duplicate = merged.find((p) => {
      const distKm = haversineKm(p.lat, p.lon, osm.lat, osm.lon);
      if (distKm < 0.3) return true;
      const pLow = p.name.toLowerCase();
      const oLow = osm.name.toLowerCase();
      return distKm < 1.2 && (pLow.includes(oLow) || oLow.includes(pLow));
    });

    if (duplicate) {
      // Enrich priority entry if OSM has verified opening_hours or brand
      if (!duplicate.openingHours && osm.openingHours) {
        duplicate.openingHours = osm.openingHours;
        duplicate.is24h = osm.is24h;
        duplicate.statusLabel = osm.statusLabel;
      }
      if (duplicate.brand === 'Não confirmada' && osm.brand !== 'Não confirmada') {
        duplicate.brand = osm.brand;
      }
      duplicate.osmVerified = true;
    } else {
      merged.push(osm);
    }
  }
  return merged;
}

/**
 * Fetches amenity=fuel stations along the route bounding box from Overpass API with caching & rate-limiting.
 */
export async function loadStationsAlongRoute(priorityStations, routeBundle, forceRefresh = false) {
  const cacheKey = 'stations_corridor_v1';
  const cached = await storage.getCache(cacheKey, CACHE_TTL_MS.STATIONS);

  if (!forceRefresh && cached && !cached._stale && Array.isArray(cached.osmStations)) {
    const merged = mergeStations(priorityStations, cached.osmStations);
    return {
      stations: enrichStationsWithRoute(merged, routeBundle),
      fromCache: true,
      overpassOk: true,
      message: `Postos carregados do cache (${merged.length} no corredor).`
    };
  }

  // Respect public Overpass rate limit
  if (Date.now() - lastOverpassAttemptAt < CACHE_TTL_MS.OVERPASS_COOLDOWN && cached?.osmStations) {
    const merged = mergeStations(priorityStations, cached.osmStations);
    return {
      stations: enrichStationsWithRoute(merged, routeBundle),
      fromCache: true,
      overpassOk: true,
      message: 'Usando cache recente para respeitar limite de requisições da Overpass API.'
    };
  }

  // Corridor bounding box covering Itabuna -> Cravolândia -> Salvador
  const bbox = '-14.88,-39.92,-12.85,-38.40';
  const query = `[out:json][timeout:20];
(
  node["amenity"="fuel"](${bbox});
  way["amenity"="fuel"](${bbox});
);
out center tags;`;

  lastOverpassAttemptAt = Date.now();

  for (const endpoint of API_ENDPOINTS.OVERPASS_MIRRORS) {
    try {
      const body = new URLSearchParams({ data: query }).toString();
      const res = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body
        },
        8000
      );
      if (!res.ok) continue;
      const json = await res.json();
      const osmStations = (json.elements || [])
        .map(normalizeOverpassElement)
        .filter(Boolean);

      await storage.setCache(cacheKey, { osmStations });
      const merged = mergeStations(priorityStations, osmStations);
      return {
        stations: enrichStationsWithRoute(merged, routeBundle),
        fromCache: false,
        overpassOk: true,
        message: `${osmStations.length} postos reais carregados via Overpass API.`
      };
    } catch {
      // try next mirror
    }
  }

  // Fallback 1: live OpenStreetMap Photon API (amenity=fuel) along the route corridor
  const photonStations = await fetchStationsFromPhotonCorridor();
  if (photonStations.length > 0) {
    await storage.setCache(cacheKey, { osmStations: photonStations });
    const merged = mergeStations(priorityStations, photonStations);
    return {
      stations: enrichStationsWithRoute(merged, routeBundle),
      fromCache: false,
      overpassOk: true,
      message: `${photonStations.length} postos reais do OpenStreetMap carregados (via Photon OSM).`
    };
  }

  // Fallback 2: stale cache or priority verified stations
  const fallbackOsm = Array.isArray(cached?.osmStations) ? cached.osmStations : [];
  const merged = mergeStations(priorityStations, fallbackOsm);
  return {
    stations: enrichStationsWithRoute(merged, routeBundle),
    fromCache: true,
    overpassOk: false,
    message:
      fallbackOsm.length > 0
        ? 'Serviços externos indisponíveis no momento. Exibindo postos reais salvos em cache.'
        : 'Serviços de postos indisponíveis no momento. Exibindo os 5 postos prioritários do roteiro.'
  };
}

async function fetchStationsFromPhotonCorridor() {
  // 4 well-spaced corridor anchors queried sequentially to respect public Photon rate limits
  const anchors = [
    [-14.5240, -39.3200], // Itabuna -> Ubaitaba -> Uruçuca
    [-13.6036, -39.4600], // Gandu -> Teolândia -> Pres. Tancredo Neves
    [-13.1810, -39.4500], // Laje -> Mutuípe -> Vale do Jiquiriçá -> Cravolândia
    [-12.6710, -39.1020]  // Sto. Antônio de Jesus -> Cruz das Almas -> BR-101/BR-324 -> Salvador
  ];

  const byId = new Map();
  for (const [lat, lon] of anchors) {
    try {
      const url = `https://photon.komoot.io/api/?q=posto&lat=${lat}&lon=${lon}&osm_tag=amenity:fuel&limit=15`;
      const res = await fetchWithTimeout(url, {}, 7000);
      if (!res.ok) continue;
      const json = await res.json();
      for (const f of json.features || []) {
        const p = f.properties || {};
        const coords = f.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const [stLon, stLat] = coords;
        if (stLat < -14.9 || stLat > -12.15 || stLon < -39.95 || stLon > -38.35) continue;
        const oid = `photon-${p.osm_type || 'N'}-${p.osm_id || `${stLat.toFixed(4)}_${stLon.toFixed(4)}`}`;
        if (byId.has(oid)) continue;

        const addr = [p.street, p.district, p.city].filter(Boolean).join(', ');
        byId.set(oid, {
          id: oid,
          name: p.name || 'Posto sem nome no OSM',
          brand: p.brand || 'Não confirmada',
          city: p.city || 'Bahia',
          address: addr || 'Rodovia / região no OpenStreetMap',
          lat: stLat,
          lon: stLon,
          openingHours: null,
          is24h: null,
          statusLabel: 'Horário não confirmado',
          priority: false,
          coordVerified: true,
          source: 'OpenStreetMap (Photon)',
          note: null
        });
      }
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      // ignore single anchor error
    }
  }

  return Array.from(byId.values());
}

/**
 * Projects stations onto the route polyline to compute routeKm and perpendicular detour.
 */
export function enrichStationsWithRoute(stations, routeBundle) {
  if (!routeBundle?.available || !routeBundle.combinedCoords?.length) {
    return stations.map((s) => ({
      ...s,
      routeKm: null,
      distanceFromRouteKm: null,
      detourKm: null
    }));
  }

  return stations.map((s) => {
    const proj = projectPointOnRoute(
      s.lat,
      s.lon,
      routeBundle.combinedCoords,
      routeBundle.cumDistances
    );
    return {
      ...s,
      routeKm: proj.routeKm,
      distanceFromRouteKm: proj.distanceFromRouteKm,
      detourKm: proj.distanceFromRouteKm * 2
    };
  });
}

/**
 * Computes dynamic distances, smart refuel recommendations (using 30 km/L safe range),
 * and applies UI filters.
 */
export function evaluateAndFilterStations({
  stations,
  userLat,
  userLon,
  currentRouteKm = 0,
  safeRangeKm = 267,
  maxDetourKm = 4.0,
  recommendedMinKm = 150,
  recommendedMaxKm = 200,
  distanceSinceLastRefuelKm = 0,
  preferredStationIds = [],
  filter = 'all'
}) {
  const enriched = stations
    .map((s) => {
      const distFromUser =
        userLat != null && userLon != null
          ? haversineKm(userLat, userLon, s.lat, s.lon)
          : null;
      const aheadKm = s.routeKm != null ? s.routeKm - currentRouteKm : null;
      const withinDetour =
        s.priority || s.distanceFromRouteKm == null || s.distanceFromRouteKm <= maxDetourKm;

      // Smart recommendation: ahead on route, within detour, reachable with conservative safeRangeKm
      const isAhead = aheadKm != null && aheadKm > 0.5;
      const reachableSafely = aheadKm != null && aheadKm <= Math.max(15, safeRangeKm * 0.9);
      const totalKmSinceRefuelAtStation = distanceSinceLastRefuelKm + (aheadKm || 0);
      const inIdealWindow =
        totalKmSinceRefuelAtStation >= recommendedMinKm * 0.75 &&
        totalKmSinceRefuelAtStation <= recommendedMaxKm + 40;
      const preferred = preferredStationIds.includes(s.id);

      const recommended =
        isAhead &&
        withinDetour &&
        reachableSafely &&
        (inIdealWindow || s.priority || preferred || safeRangeKm < 90);

      return {
        ...s,
        distanceFromUserKm: distFromUser,
        aheadKm,
        withinDetour,
        preferred,
        recommended
      };
    })
    .filter((s) => s.withinDetour);

  // Sort by route order ahead first, then distance from user
  enriched.sort((a, b) => {
    const aAhead = a.aheadKm != null && a.aheadKm >= -0.5;
    const bAhead = b.aheadKm != null && b.aheadKm >= -0.5;
    if (aAhead !== bAhead) return aAhead ? -1 : 1;
    if (a.routeKm != null && b.routeKm != null) return a.routeKm - b.routeKm;
    return (a.distanceFromUserKm ?? 9999) - (b.distanceFromUserKm ?? 9999);
  });

  switch (filter) {
    case 'ahead':
      return enriched.filter((s) => s.aheadKm != null && s.aheadKm > 0.2);
    case 'nearby':
      return [...enriched]
        .filter((s) => (s.distanceFromUserKm ?? 999) <= 35)
        .sort((a, b) => (a.distanceFromUserKm ?? 999) - (b.distanceFromUserKm ?? 999));
    case '24h':
      return enriched.filter((s) => s.is24h === true);
    case 'recommended':
      return enriched.filter((s) => s.recommended);
    case 'all':
    default:
      return enriched;
  }
}

/**
 * Estimates road distance to a station using OSRM (falls back to null if offline).
 */
export async function fetchRoadDistanceToStation(fromLat, fromLon, station) {
  try {
    const url = `${API_ENDPOINTS.OSRM_BASE}/${fromLon},${fromLat};${station.lon},${station.lat}?overview=false`;
    const res = await fetchWithTimeout(url, {}, 7000);
    if (!res.ok) return null;
    const data = await res.json();
    if (data.code === 'Ok' && data.routes?.[0]) {
      return {
        roadDistanceKm: data.routes[0].distance / 1000,
        roadDurationMin: data.routes[0].duration / 60
      };
    }
  } catch {
    // ignore
  }
  return null;
}
