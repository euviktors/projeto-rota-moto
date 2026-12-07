import { estimateMinutesAtSpeed } from './utils.js';

/**
 * External Navigation Integration (Apple Maps Unified URLs, Google Maps, and Dynamic GPS).
 * Prioritizes Apple Maps on iPhone while preserving mandatory highway coordinates
 * (BR-101 -> BR-420 Laje junction -> Ponte de Mutuípe -> Cravolândia -> Salvador).
 */

export const NAV_PROVIDERS = Object.freeze({
  APPLE_MAPS: 'apple_maps',
  GOOGLE_MAPS: 'google_maps',
  INTERNAL_MAP: 'internal_map'
});

export const NAV_PROVIDER_LABELS = Object.freeze({
  [NAV_PROVIDERS.APPLE_MAPS]: 'Apple Maps (iPhone)',
  [NAV_PROVIDERS.GOOGLE_MAPS]: 'Google Maps',
  [NAV_PROVIDERS.INTERNAL_MAP]: 'Mapa interno FZ15'
});

export const APPLE_MAPS_MAX_WAYPOINTS = 14;
export const GOOGLE_MAPS_MAX_WAYPOINTS = 9;
export const APPLE_OFFLINE_SUPPORT_URL = 'https://support.apple.com/pt-br/105084';

/**
 * Formats [lat, lon] as exact verified coordinate string for external map URLs
 * instead of city names alone, preventing urban center detours.
 */
export function toCoordParam(point) {
  if (!point) return '';
  if (typeof point === 'string') return point;
  const lat = Number(point.lat);
  const lon = Number(point.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  return `${lat.toFixed(6)},${lon.toFixed(6)}`;
}

/**
 * Official Apple Unified Maps URLs generator:
 * https://developer.apple.com/documentation/mapkit/unified-map-urls
 */
export function generateAppleMapsURL(origin, destination, waypoints = []) {
  const url = new URL('https://maps.apple.com/directions');

  if (origin) {
    url.searchParams.set('source', origin);
  }

  url.searchParams.set('destination', destination);
  url.searchParams.set('mode', 'driving');

  waypoints.forEach((point) => {
    if (point) {
      url.searchParams.append('waypoint', point);
    }
  });

  return url.toString();
}

export function generateGoogleMapsURL(origin, destination, waypoints = []) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  if (origin) {
    url.searchParams.set('origin', origin);
  }
  url.searchParams.set('destination', destination);
  url.searchParams.set('travelmode', 'driving');
  if (waypoints.length > 0) {
    url.searchParams.set('waypoints', waypoints.join('|'));
  }
  return url.toString();
}

/**
 * Validates and compresses intermediate waypoints when exceeding provider limits,
 * ALWAYS preserving strategic mandatory junctions (BR-420 Laje & Ponte de Mutuípe).
 */
export function fitWaypointsForProvider(waypointObjects, maxCount) {
  if (waypointObjects.length <= maxCount) {
    return {
      selected: waypointObjects,
      trimmed: false,
      originalCount: waypointObjects.length
    };
  }

  const strategicIds = new Set([
    'wp-s1-acesso-br420',
    'wp-s1-laje',
    'wp-s1-mutuipe',
    'wp-s1-cravolandia',
    'wp-s2-mutuipe',
    'wp-s2-laje',
    'wp-s2-saj'
  ]);

  const mustKeep = waypointObjects.filter(
    (w) => strategicIds.has(w.id) || w.role === 'junction' || w.role === 'bridge_waypoint' || w.role === 'stage_destination'
  );
  const optionalPool = waypointObjects.filter((w) => !mustKeep.includes(w));

  const remainingSlots = Math.max(0, maxCount - mustKeep.length);
  const extras = [];
  if (remainingSlots > 0 && optionalPool.length > 0) {
    const step = optionalPool.length / remainingSlots;
    for (let i = 0; i < remainingSlots; i++) {
      const candidate = optionalPool[Math.floor(i * step)];
      if (candidate && !extras.includes(candidate)) extras.push(candidate);
    }
  }

  const combinedSet = new Set([...mustKeep, ...extras]);
  const selected = waypointObjects.filter((w) => combinedSet.has(w)).slice(0, maxCount);

  return {
    selected,
    trimmed: true,
    originalCount: waypointObjects.length
  };
}

function findWaypoint(waypoints, id) {
  return waypoints.find((w) => w.id === id);
}

function sliceWaypoints(waypoints, startId, endId) {
  const sorted = waypoints.slice().sort((a, b) => a.order - b.order);
  const startIdx = sorted.findIndex((w) => w.id === startId);
  const endIdx = sorted.findIndex((w) => w.id === endId);
  if (startIdx < 0 || endIdx <= startIdx) return [];
  return sorted.slice(startIdx, endIdx + 1);
}

function computePresetMetrics(segmentWps, routeBundle, stations, config) {
  if (!segmentWps.length) {
    return {
      distanceKm: null,
      durationMin: null,
      fuelLiters: null,
      fuelCost: null,
      stationsAlongSegment: []
    };
  }

  const metrics = routeBundle?.waypointMetrics || {};
  const firstWp = segmentWps[0];
  const lastWp = segmentWps[segmentWps.length - 1];
  const startMetric = metrics[firstWp.id];
  const endMetric = metrics[lastWp.id];

  let distanceKm = null;
  let durationMin = null;

  if (
    routeBundle?.available &&
    startMetric &&
    endMetric &&
    Number.isFinite(startMetric.cumDistanceKm) &&
    Number.isFinite(endMetric.cumDistanceKm)
  ) {
    distanceKm = Math.max(0, endMetric.cumDistanceKm - startMetric.cumDistanceKm);
    durationMin = estimateMinutesAtSpeed(distanceKm, config?.cruiseSpeedKmh || 80);
  }

  const avgKmL = Math.max(1, Number(config?.consumptionAvgKmL) || 35);
  const pricePerL = Math.max(0, Number(config?.fuelPricePerLiter) || 7.0);
  const fuelLiters = distanceKm != null ? distanceKm / avgKmL : null;
  const fuelCost = fuelLiters != null ? fuelLiters * pricePerL : null;

  const startKm = startMetric?.cumDistanceKm ?? 0;
  const endKm = endMetric?.cumDistanceKm ?? 9999;

  const stationsAlongSegment = (stations || []).filter((st) => {
    if (st.routeKm == null) return false;
    return st.routeKm >= startKm - 2.5 && st.routeKm <= endKm + 2.5;
  });

  return {
    distanceKm,
    durationMin,
    fuelLiters,
    fuelCost,
    stationsAlongSegment
  };
}

/**
 * Builds the 5 ready-to-launch route cards with real OSRM routing metrics and Apple/Google Maps links.
 */
export function buildRoutePresets({ waypoints, routeBundle, stations, config, currentLocation = null }) {
  const defs = [
    {
      id: 'full-trip',
      title: 'Viagem completa',
      subtitle: 'Itabuna → Laje → Mutuípe → Cravolândia → Laje → Salvador',
      highwayBadge: 'BR-101 + BR-420 + BA-120',
      startId: 'wp-s1-itabuna',
      endId: 'wp-s2-salvador',
      stageFocus: null,
      // Explicitly omit duplicate Cravolândia-start node from external waypoints
      excludeIds: ['wp-s2-cravolandia']
    },
    {
      id: 'stage-1',
      title: 'Etapa 01',
      subtitle: 'Itabuna → Cravolândia (Ubaitaba, Gandu, Teolândia, Pres. Tancredo Neves, Laje, Mutuípe, Jiquiriçá, Ubaíra e Santa Inês)',
      highwayBadge: 'BR-101 → BR-420 → BA-120',
      startId: 'wp-s1-itabuna',
      endId: 'wp-s1-cravolandia',
      stageFocus: 1,
      excludeIds: []
    },
    {
      id: 'stretch-1',
      title: 'Trecho 01',
      subtitle: 'Itabuna → Laje pela BR-101 (acesso pavimentado BR-420)',
      highwayBadge: 'BR-101',
      startId: 'wp-s1-itabuna',
      endId: 'wp-s1-laje',
      stageFocus: 1,
      excludeIds: []
    },
    {
      id: 'stretch-2',
      title: 'Trecho 02',
      subtitle: 'Laje → Cravolândia pela BR-420 passando pela ponte de Mutuípe',
      highwayBadge: 'BR-420 → BA-120',
      startId: 'wp-s1-laje',
      endId: 'wp-s1-cravolandia',
      stageFocus: 1,
      excludeIds: []
    },
    {
      id: 'stage-2',
      title: 'Etapa 02',
      subtitle: 'Cravolândia → Salvador retornando por Mutuípe, Laje e Santo Antônio de Jesus',
      highwayBadge: 'BA-120 → BR-420 → BR-101',
      startId: 'wp-s2-cravolandia',
      endId: 'wp-s2-salvador',
      stageFocus: 2,
      excludeIds: []
    }
  ];

  return defs.map((def) => {
    const rawSegment = sliceWaypoints(waypoints, def.startId, def.endId);
    const filteredSegment = rawSegment.filter((w) => !def.excludeIds.includes(w.id));

    const originWp = filteredSegment[0] || findWaypoint(waypoints, def.startId);
    const destWp = filteredSegment[filteredSegment.length - 1] || findWaypoint(waypoints, def.endId);
    const intermediateWps = filteredSegment.slice(1, -1);

    const appleFit = fitWaypointsForProvider(intermediateWps, APPLE_MAPS_MAX_WAYPOINTS);
    const googleFit = fitWaypointsForProvider(intermediateWps, GOOGLE_MAPS_MAX_WAYPOINTS);

    const originCoord = toCoordParam(originWp);
    const destCoord = toCoordParam(destWp);

    const appleMapsUrl = generateAppleMapsURL(
      originCoord,
      destCoord,
      appleFit.selected.map(toCoordParam)
    );
    const googleMapsUrl = generateGoogleMapsURL(
      originCoord,
      destCoord,
      googleFit.selected.map(toCoordParam)
    );

    // Dynamic "from my current location" URL (keeps pending intermediate waypoints of this preset)
    const userSource = currentLocation ? toCoordParam(currentLocation) : null;
    const fromHereAppleUrl = generateAppleMapsURL(
      userSource,
      destCoord,
      appleFit.selected.map(toCoordParam)
    );
    const fromHereGoogleUrl = generateGoogleMapsURL(
      userSource,
      destCoord,
      googleFit.selected.map(toCoordParam)
    );

    const metrics = computePresetMetrics(rawSegment, routeBundle, stations, config);

    return {
      ...def,
      originName: originWp?.name || '',
      destinationName: destWp?.name || '',
      intermediateNames: intermediateWps.map((w) => w.shortName || w.name),
      segmentWaypoints: rawSegment,
      appleMapsUrl,
      googleMapsUrl,
      fromHereAppleUrl,
      fromHereGoogleUrl,
      appleWaypointCount: appleFit.selected.length,
      appleTrimmed: appleFit.trimmed,
      googleTrimmed: googleFit.trimmed,
      hasMultiWaypoints: intermediateWps.length > 1,
      ...metrics
    };
  });
}

/**
 * Generates live in-trip navigation links from current location while stripping
 * already-completed waypoints and preserving all pending mandatory highway points.
 */
export function buildDynamicNavigationUrls({
  tripState,
  waypoints,
  currentLocation = null,
  targetStation = null
}) {
  const activeStage = tripState?.activeStage || 1;
  const arrivals = tripState?.waypointArrivals || {};

  const stageWps = waypoints
    .filter((w) => w.stage === activeStage)
    .sort((a, b) => a.order - b.order);

  const destWp = stageWps[stageWps.length - 1];
  const pendingWaypoints = stageWps.slice(0, -1).filter((w) => {
    if (w.role === 'origin' || w.role === 'stage_origin') return false;
    return !arrivals[w.id]?.confirmed;
  });

  const nextPendingWp = pendingWaypoints[0] || destWp;
  const sourceCoord = currentLocation ? toCoordParam(currentLocation) : null;
  const destCoord = toCoordParam(destWp);

  const appleFit = fitWaypointsForProvider(pendingWaypoints, APPLE_MAPS_MAX_WAYPOINTS);
  const googleFit = fitWaypointsForProvider(pendingWaypoints, GOOGLE_MAPS_MAX_WAYPOINTS);

  const resumeAppleMapsUrl = generateAppleMapsURL(
    sourceCoord,
    destCoord,
    appleFit.selected.map(toCoordParam)
  );
  const resumeGoogleMapsUrl = generateGoogleMapsURL(
    sourceCoord,
    destCoord,
    googleFit.selected.map(toCoordParam)
  );

  // Single-stretch fallback (next pending mandatory point or stage destination) for older iOS
  const singleLegAppleMapsUrl = generateAppleMapsURL(
    sourceCoord,
    toCoordParam(nextPendingWp),
    []
  );

  let stationAppleMapsUrl = null;
  let stationGoogleMapsUrl = null;
  if (targetStation) {
    const stCoord = toCoordParam(targetStation);
    stationAppleMapsUrl = generateAppleMapsURL(sourceCoord, stCoord, []);
    stationGoogleMapsUrl = generateGoogleMapsURL(sourceCoord, stCoord, []);
  }

  return {
    activeStage,
    nextPendingWaypoint: nextPendingWp,
    pendingMandatoryCount: pendingWaypoints.filter((w) => w.mandatory).length,
    pendingWaypointNames: pendingWaypoints.map((w) => w.shortName || w.name),
    destinationName: destWp?.name || 'Destino',
    resumeAppleMapsUrl,
    resumeGoogleMapsUrl,
    singleLegAppleMapsUrl,
    stationAppleMapsUrl,
    stationGoogleMapsUrl,
    appleTrimmed: appleFit.trimmed
  };
}

/**
 * Selects provider URL and triggers external navigation cleanly.
 */
export function getPreferredExternalUrl(provider, appleUrl, googleUrl) {
  return provider === NAV_PROVIDERS.GOOGLE_MAPS ? googleUrl : appleUrl;
}
