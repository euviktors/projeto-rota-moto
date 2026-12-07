import { API_ENDPOINTS, CACHE_TTL_MS } from './config.js';
import { storage } from './storage.js';
import {
  buildCumulativeDistances,
  fetchWithTimeout,
  haversineKm,
  projectPointOnRoute
} from './utils.js';

function hashWaypoints(waypoints) {
  return waypoints
    .map((w) => `${w.id}:${w.lat.toFixed(5)},${w.lon.toFixed(5)}`)
    .join('|');
}

function extractRoadNames(steps = []) {
  const seen = [];
  for (const s of steps) {
    const label = s.ref || s.name || '';
    if (label && seen[seen.length - 1] !== label) {
      seen.push(label);
    }
  }
  return seen;
}

/**
 * Validates that Stage 1 and Stage 2 geometry follow BR-101 and BR-420 via Laje & Mutuípe
 * without substituting rural/unpaved shortcuts.
 */
function validateRouteCorridor(stageNumber, legs, waypoints) {
  const warnings = [];
  const allRefs = new Set();

  legs.forEach((leg) => {
    (leg.steps || []).forEach((s) => {
      if (s.ref) {
        s.ref.split(';').forEach((r) => allRefs.add(r.trim().toUpperCase()));
      }
      const mode = (s.mode || '').toLowerCase();
      if (mode === 'ferry') {
        warnings.push('Trecho com balsa detectado na rota retornada.');
      }
    });
  });

  const hasBr101 = Array.from(allRefs).some((r) => r.includes('BR-101'));
  const hasBr420 = Array.from(allRefs).some((r) => r.includes('BR-420'));

  if (!hasBr101) {
    warnings.push(`Etapa ${stageNumber}: não foi possível confirmar a passagem pela BR-101 nos dados do roteador.`);
  }
  if (!hasBr420) {
    warnings.push(`Etapa ${stageNumber}: não foi possível confirmar a passagem pela BR-420 (acesso Laje/Mutuípe). Confira os waypoints.`);
  }

  // Verify mandatory Laje junction and Mutuípe bridge waypoints exist in Stage 1
  if (stageNumber === 1) {
    const hasLajeJunction = waypoints.some((w) => w.id === 'wp-s1-acesso-br420' || w.shortName.includes('Laje'));
    const hasMutuipe = waypoints.some((w) => w.shortName.includes('Mutuípe'));
    if (!hasLajeJunction || !hasMutuipe) {
      warnings.push('Waypoints obrigatórios de Laje/Mutuípe não estão todos ativos; risco de desvio para estrada de terra.');
    }
  }

  return {
    valid: warnings.length === 0,
    corridorsConfirmed: Array.from(allRefs),
    warnings
  };
}

/**
 * Queries Overpass for highway surface tags along the route bounding box.
 * Never claims a road is paved without explicit OSM surface tags.
 */
export async function checkCorridorSurface(coords) {
  if (!coords || coords.length < 2) {
    return {
      status: 'unconfirmed',
      pavedSamples: 0,
      unpavedSamples: 0,
      message: 'Pavimentação não confirmada (sem geometria).'
    };
  }

  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const [lat, lon] of coords) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const cacheKey = `surface_${minLat.toFixed(2)}_${minLon.toFixed(2)}_${maxLat.toFixed(2)}_${maxLon.toFixed(2)}`;
  const cached = await storage.getCache(cacheKey, CACHE_TTL_MS.ROUTE);
  if (cached && !cached._stale) {
    return cached;
  }

  const query = `[out:json][timeout:12];
(
  way["highway"~"trunk|primary|secondary"]["ref"~"BR-101|BR-420|BA-120|BA-046|BR-324"](${minLat.toFixed(3)},${minLon.toFixed(3)},${maxLat.toFixed(3)},${maxLon.toFixed(3)});
);
out tags center;`;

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
        12000
      );
      if (!res.ok) continue;
      const data = await res.json();
      const elements = data.elements || [];
      let paved = 0;
      let unpaved = 0;
      let unknown = 0;
      const unpavedRefs = [];

      for (const el of elements) {
        const surface = (el.tags?.surface || '').toLowerCase();
        if (['asphalt', 'paved', 'concrete', 'chipseal'].includes(surface)) {
          paved++;
        } else if (['unpaved', 'dirt', 'gravel', 'earth', 'ground', 'sand', 'mud'].includes(surface)) {
          unpaved++;
          unpavedRefs.push(el.tags?.ref || el.tags?.name || 'Trecho sem nome');
        } else {
          unknown++;
        }
      }

      const total = elements.length;
      let status = 'unconfirmed';
      let message = 'Dados insuficientes de pavimentação no OpenStreetMap.';

      if (unpaved > 0) {
        status = 'partial_unpaved';
        message = `Atenção: ${unpaved} segmento(s) com tag de piso não pavimentado detectado(s) (${unpavedRefs.slice(0, 3).join(', ')}).`;
      } else if (total > 0 && paved > 0 && unknown === 0) {
        status = 'confirmed_paved';
        message = `Pavimentação asfaltada confirmada no OSM em ${paved} segmentos consultados.`;
      } else if (paved > 0) {
        status = 'partially_confirmed';
        message = `${paved} segmentos com asfalto confirmado no OSM, mas ${unknown} sem tag de superfície (pavimentação não confirmada em todo o percurso).`;
      }

      const result = { status, pavedSamples: paved, unpavedSamples: unpaved, unknownSamples: unknown, message };
      await storage.setCache(cacheKey, result);
      return result;
    } catch {
      // Try next mirror
    }
  }

  return cached || {
    status: 'unconfirmed',
    pavedSamples: 0,
    unpavedSamples: 0,
    unknownSamples: 0,
    message: 'Não foi possível consultar o OSM para confirmar a pavimentação de todos os trechos.'
  };
}

async function fetchOsrmStage(stageNumber, stageWaypoints) {
  const coordsParam = stageWaypoints.map((w) => `${w.lon},${w.lat}`).join(';');
  const url = `${API_ENDPOINTS.OSRM_BASE}/${coordsParam}?overview=full&geometries=geojson&steps=true`;

  const response = await fetchWithTimeout(url, {}, 18000);
  if (!response.ok) {
    throw new Error(`OSRM retornou status ${response.status}`);
  }
  const data = await response.json();
  if (data.code !== 'Ok' || !data.routes || !data.routes.length) {
    throw new Error(`OSRM não retornou rota válida (${data.code || 'sem código'})`);
  }

  const route = data.routes[0];
  // Convert GeoJSON [lon, lat] -> Leaflet [lat, lon]
  const coords = route.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
  const legs = (route.legs || []).map((leg, idx) => ({
    fromId: stageWaypoints[idx]?.id,
    toId: stageWaypoints[idx + 1]?.id,
    distanceKm: leg.distance / 1000,
    durationMin: leg.duration / 60,
    roads: extractRoadNames(leg.steps),
    instructions: (leg.steps || [])
      .filter((s) => (s.distance || 0) > 15)
      .map((s) => ({
        maneuver: s.maneuver?.type || 'continue',
        modifier: s.maneuver?.modifier || '',
        road: s.ref || s.name || 'Rodovia',
        distanceKm: (s.distance || 0) / 1000,
        durationMin: (s.duration || 0) / 60
      }))
  }));

  const validation = validateRouteCorridor(stageNumber, route.legs || [], stageWaypoints);

  return {
    stage: stageNumber,
    coords,
    distanceKm: route.distance / 1000,
    durationMin: route.duration / 60,
    legs,
    validation
  };
}

/**
 * Loads full 2-stage route from OSRM (with IndexedDB cache fallback).
 * Never fabricates straight-line road geometry.
 */
export async function loadFullRoute(waypoints, forceRefresh = false) {
  const cacheKey = `route_${hashWaypoints(waypoints)}`;
  if (!forceRefresh) {
    const cached = await storage.getCache(cacheKey, CACHE_TTL_MS.ROUTE);
    if (cached && !cached._stale && cached.available) {
      return { ...cached, fromCache: true };
    }
  }

  const s1Waypoints = waypoints.filter((w) => w.stage === 1).sort((a, b) => a.order - b.order);
  const s2Waypoints = waypoints.filter((w) => w.stage === 2).sort((a, b) => a.order - b.order);

  try {
    const [stage1, stage2] = await Promise.all([
      fetchOsrmStage(1, s1Waypoints),
      fetchOsrmStage(2, s2Waypoints)
    ]);

    const combinedCoords = [...stage1.coords, ...stage2.coords.slice(1)];
    const cumDistances = buildCumulativeDistances(combinedCoords);

    // Map cumulative distance & duration onto each waypoint
    let runningKm = 0;
    let runningMin = 0;
    const waypointMetrics = {};

    const processStageMetrics = (stageData, stageWps) => {
      if (stageWps.length > 0) {
        waypointMetrics[stageWps[0].id] = {
          cumDistanceKm: runningKm,
          cumDurationMin: runningMin,
          legDistanceKm: 0,
          legDurationMin: 0,
          roads: []
        };
      }
      stageData.legs.forEach((leg, i) => {
        runningKm += leg.distanceKm;
        runningMin += leg.durationMin;
        const targetWp = stageWps[i + 1];
        if (targetWp) {
          waypointMetrics[targetWp.id] = {
            cumDistanceKm: runningKm,
            cumDurationMin: runningMin,
            legDistanceKm: leg.distanceKm,
            legDurationMin: leg.durationMin,
            roads: leg.roads
          };
        }
      });
    };

    processStageMetrics(stage1, s1Waypoints);
    processStageMetrics(stage2, s2Waypoints);

    const surface = await checkCorridorSurface(combinedCoords);

    const routeBundle = {
      available: true,
      fromCache: false,
      fetchedAt: new Date().toISOString(),
      stage1,
      stage2,
      combinedCoords,
      cumDistances,
      totalDistanceKm: stage1.distanceKm + stage2.distanceKm,
      totalDurationMin: stage1.durationMin + stage2.durationMin,
      waypointMetrics,
      warnings: [...stage1.validation.warnings, ...stage2.validation.warnings],
      surface
    };

    await storage.setCache(cacheKey, routeBundle);
    return routeBundle;
  } catch (err) {
    // Fallback to stale cache if offline or OSRM unavailable
    const stale = await storage.getCache(cacheKey);
    if (stale && stale.available) {
      return {
        ...stale,
        fromCache: true,
        offlineFallback: true,
        errorMessage: `Usando rota em cache local (${err.message}).`
      };
    }

    return {
      available: false,
      fromCache: false,
      errorMessage: `Serviço de roteamento OSRM indisponível (${err.message}). Verifique sua conexão para carregar a geometria rodoviária real.`,
      stage1: null,
      stage2: null,
      combinedCoords: [],
      cumDistances: [],
      totalDistanceKm: null,
      totalDurationMin: null,
      waypointMetrics: {},
      warnings: ['Rota rodoviária ainda não carregada. Conecte-se para baixar a geometria real pelo OSRM.'],
      surface: {
        status: 'unconfirmed',
        message: 'Pavimentação não confirmada sem conexão.'
      }
    };
  }
}

/**
 * Splits route geometry into completed vs remaining polyline relative to current routeKm.
 */
export function splitRouteByProgress(routeBundle, currentRouteKm) {
  if (!routeBundle?.available || !routeBundle.combinedCoords?.length) {
    return { completedCoords: [], remainingCoords: [] };
  }
  const coords = routeBundle.combinedCoords;
  const cum = routeBundle.cumDistances;

  if (!currentRouteKm || currentRouteKm <= 0) {
    return { completedCoords: [], remainingCoords: coords };
  }

  let splitIdx = 0;
  for (let i = 0; i < cum.length; i++) {
    if (cum[i] >= currentRouteKm) {
      splitIdx = i;
      break;
    }
    splitIdx = i;
  }

  return {
    completedCoords: coords.slice(0, splitIdx + 1),
    remainingCoords: coords.slice(splitIdx)
  };
}

/**
 * Generates an external navigation URL (Google Maps) preserving intermediate waypoints.
 */
export function buildExternalNavigationUrl(waypoints, activeStage = 1, destinationOverride = null) {
  if (destinationOverride) {
    return `https://www.google.com/maps/dir/?api=1&destination=${destinationOverride.lat},${destinationOverride.lon}&travelmode=driving`;
  }
  const stageWps = waypoints
    .filter((w) => w.stage === activeStage)
    .sort((a, b) => a.order - b.order);
  if (stageWps.length < 2) return 'https://www.google.com/maps';

  const origin = stageWps[0];
  const dest = stageWps[stageWps.length - 1];
  const mids = stageWps.slice(1, -1).map((w) => `${w.lat},${w.lon}`).join('|');

  const params = new URLSearchParams({
    api: '1',
    origin: `${origin.lat},${origin.lon}`,
    destination: `${dest.lat},${dest.lon}`,
    travelmode: 'driving'
  });
  if (mids) params.set('waypoints', mids);
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function estimateRemainingKmFromPosition(lat, lon, routeBundle, activeStage = null) {
  if (!routeBundle?.available || !routeBundle.combinedCoords?.length) {
    return { routeKm: 0, remainingKm: null, distanceFromRouteKm: null };
  }

  let routeKm = 0;
  let distanceFromRouteKm = Infinity;

  if (activeStage === 1 && routeBundle.stage1?.coords?.length) {
    const cum1 = buildCumulativeDistances(routeBundle.stage1.coords);
    const proj = projectPointOnRoute(lat, lon, routeBundle.stage1.coords, cum1);
    routeKm = proj.routeKm;
    distanceFromRouteKm = proj.distanceFromRouteKm;
  } else if (activeStage === 2 && routeBundle.stage2?.coords?.length) {
    const cum2 = buildCumulativeDistances(routeBundle.stage2.coords);
    const proj = projectPointOnRoute(lat, lon, routeBundle.stage2.coords, cum2);
    const s1Dist = routeBundle.stage1?.distanceKm || 0;
    routeKm = s1Dist + proj.routeKm;
    distanceFromRouteKm = proj.distanceFromRouteKm;
  } else {
    const proj = projectPointOnRoute(lat, lon, routeBundle.combinedCoords, routeBundle.cumDistances);
    routeKm = proj.routeKm;
    distanceFromRouteKm = proj.distanceFromRouteKm;
  }

  const total = routeBundle.totalDistanceKm;
  return {
    routeKm,
    remainingKm: Math.max(0, total - routeKm),
    distanceFromRouteKm
  };
}

export function distanceBetweenPointsKm(a, b) {
  return haversineKm(a.lat, a.lon, b.lat, b.lon);
}
