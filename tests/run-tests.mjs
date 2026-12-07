import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG, TRIP_STATUS } from '../js/config.js';
import {
  buildRefuelRecord,
  calculateFuelStatus,
  compareConsumptionScenarios,
  FUEL_ALERT
} from '../js/fuel.js';
import { filterGpsPosition } from '../js/geolocation.js';
import { enrichStationsWithNearbyServices } from '../js/places.js';
import {
  evaluateAndFilterStations,
  mergeStations,
  normalizeOverpassElement
} from '../js/stations.js';
import {
  buildDynamicNavigationUrls,
  buildRoutePresets,
  fitWaypointsForProvider,
  generateAppleMapsURL,
  generateGoogleMapsURL
} from '../js/navigation.js';
import {
  buildAppleMapsLinksText,
  buildGeoJsonFromRoute,
  buildOfflineChecklistState,
  buildPlannedRouteGpx,
  buildStagesSummaryText,
  buildStationsContingencyText
} from '../js/offline.js';
import { buildTimelineItems, renderTimelineHtml } from '../js/timeline.js';
import {
  buildExternalNavigationUrl,
  estimateRemainingKmFromPosition
} from '../js/routing.js';
import { computeLiveTravelSpeed, createInitialTripState, TripManager } from '../js/trip.js';
import {
  buildCumulativeDistances,
  estimateMinutesAtSpeed,
  haversineKm,
  projectPointOnRoute
} from '../js/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

test('itinerary.json preserves mandatory BR-101, Laje BR-420 junction, and Mutuípe bridge waypoints', () => {
  const itinerary = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'itinerary.json'), 'utf8')
  );
  const s1 = itinerary.waypoints.filter((w) => w.stage === 1).map((w) => w.shortName);
  const s2 = itinerary.waypoints.filter((w) => w.stage === 2).map((w) => w.shortName);

  assert.ok(s1.includes('Itabuna'));
  assert.ok(s1.includes('Entroncamento BR-420'));
  assert.ok(s1.includes('Laje'));
  assert.ok(s1.includes('Mutuípe'));
  assert.ok(s1.includes('Cravolândia'));
  assert.ok(s1.indexOf('Entroncamento BR-420') < s1.indexOf('Laje'));
  assert.ok(s1.indexOf('Laje') < s1.indexOf('Mutuípe'));
  assert.ok(s1.indexOf('Mutuípe') < s1.indexOf('Cravolândia'));

  assert.equal(s2[0], 'Cravolândia');
  assert.equal(s2[s2.length - 1], 'Salvador');
  assert.ok(s2.includes('Sto. Antônio de Jesus'));

  assert.equal(itinerary.priorityStations.length, 5);
  const names = itinerary.priorityStations.map((s) => s.name);
  assert.ok(names.some((n) => n.includes('Nego Veio')));
  assert.ok(names.some((n) => n.includes('Novo Flecha')));
  assert.ok(names.some((n) => n.includes('Posto da Cidade')));
  assert.ok(names.some((n) => n.includes('Colonial')));
  assert.ok(names.some((n) => n.includes('Uirapuru')));
});

test('Fuel formulas compute exact remaining liters, range, safeRange, and alert levels', () => {
  // Normal state: 11.9L tank, 70km ridden at 35 km/L => 2L consumed, 9.9L remaining (~83.2%)
  const normal = calculateFuelStatus({
    tankCapacityLiters: 11.9,
    reserveLiters: 3.0,
    consumptionAvgKmL: 35,
    consumptionConservativeKmL: 30,
    recordedFuelLiters: 11.9,
    distanceSinceLastRefuelKm: 70,
    distanceToNextStationKm: 50
  });
  assert.ok(Math.abs(normal.fuelConsumedLiters - 2) < 1e-6);
  assert.ok(Math.abs(normal.fuelRemainingLiters - 9.9) < 1e-6);
  assert.ok(Math.abs(normal.rangeKm - 9.9 * 35) < 1e-6);
  assert.ok(Math.abs(normal.safeRangeKm - (9.9 - 3.0) * 30) < 1e-6);
  assert.equal(normal.alertLevel, FUEL_ALERT.NORMAL);

  // Warning state (< 40%): 11.9 * 0.35 = 4.165L remaining => 270.725 km ridden at 35 km/L
  const warn = calculateFuelStatus({
    tankCapacityLiters: 11.9,
    reserveLiters: 3.0,
    consumptionAvgKmL: 35,
    consumptionConservativeKmL: 30,
    recordedFuelLiters: 11.9,
    distanceSinceLastRefuelKm: 271,
    distanceToNextStationKm: 10
  });
  assert.equal(warn.alertLevel, FUEL_ALERT.WARNING);

  // Critical by safeRange < nextStation: 5L remaining (42% > 40%), safeRange = (5-3)*30 = 60 km < 80 km
  const critStation = calculateFuelStatus({
    tankCapacityLiters: 11.9,
    reserveLiters: 3.0,
    consumptionAvgKmL: 35,
    consumptionConservativeKmL: 30,
    recordedFuelLiters: 5.0,
    distanceSinceLastRefuelKm: 0,
    distanceToNextStationKm: 80
  });
  assert.equal(critStation.alertLevel, FUEL_ALERT.CRITICAL);

  // Critical by < 25%
  const critLow = calculateFuelStatus({
    tankCapacityLiters: 11.9,
    reserveLiters: 3.0,
    consumptionAvgKmL: 35,
    consumptionConservativeKmL: 30,
    recordedFuelLiters: 2.5,
    distanceSinceLastRefuelKm: 0
  });
  assert.equal(critLow.alertLevel, FUEL_ALERT.CRITICAL);
  assert.equal(critLow.inReserve, true);
});

test('Scenario comparison and refuel record calculation', () => {
  const scenarios = compareConsumptionScenarios({
    totalDistanceKm: 600,
    tankCapacityLiters: 11.9,
    reserveLiters: 3.0,
    fuelPricePerLiter: 7.0
  });
  assert.equal(scenarios.length, 3);
  assert.equal(scenarios[0].kmPerL, 30);
  assert.equal(scenarios[0].litersNeeded, 20);
  assert.equal(scenarios[0].totalCost, 140);

  const rec = buildRefuelRecord({
    litersAdded: 6.5,
    pricePerLiter: 7.0,
    fullTank: true,
    stationName: 'Posto Novo Flecha',
    tankCapacityLiters: 11.9,
    currentEstimatedFuelLiters: 5.2
  });
  assert.equal(rec.totalCost, 45.5);
  assert.equal(rec.resultingFuelLiters, 11.9);
});

test('TripManager enforces valid state machine transitions and prevents duplicates', () => {
  const tm = new TripManager(createInitialTripState(DEFAULT_CONFIG), DEFAULT_CONFIG);
  assert.equal(tm.getState().status, TRIP_STATUS.NOT_STARTED);

  // Cannot pause before starting
  assert.throws(() => tm.confirmStop({ reasonId: 'rest' }));

  tm.startTrip({
    actualDepartureTime: '19:45',
    startOdometerKm: 1000,
    initialFuelLiters: 11.9,
    fuelPricePerLiter: 7.0,
    estimatedConsumptionKmL: 35
  });
  assert.equal(tm.getState().status, TRIP_STATUS.IN_PROGRESS);
  assert.equal(tm.getState().waypointArrivals['wp-s1-itabuna'].confirmed, true);
  // Duplicate confirmation returns false
  assert.equal(tm.confirmWaypointArrival('wp-s1-itabuna'), false);

  // Stop & Resume
  tm.confirmStop({ reasonId: 'refuel', note: 'Posto Nego Veio' });
  assert.equal(tm.getState().status, TRIP_STATUS.PAUSED);
  assert.throws(() => tm.confirmStop({ reasonId: 'rest' }));

  tm.registerRefuel({
    litersAdded: 3.5,
    pricePerLiter: 7.0,
    fullTank: true,
    stationName: 'Posto Nego Veio'
  });

  tm.resumeTrip();
  assert.equal(tm.getState().status, TRIP_STATUS.IN_PROGRESS);
  assert.equal(tm.getState().stops.length, 1);

  // Stage 1 -> Stage 2
  const s1Summary = tm.completeStage1();
  assert.equal(tm.getState().stage1Completed, true);
  assert.equal(tm.getState().activeStage, 2);
  assert.equal(s1Summary.refuelsCount, 1);
  assert.throws(() => tm.completeStage1());

  // Complete trip
  const report = tm.completeTrip({ totalDistanceKm: 601.6 });
  assert.equal(tm.getState().status, TRIP_STATUS.COMPLETED);
  assert.equal(report.stopsCount, 1);
  assert.equal(report.refuelsCount, 1);
  assert.throws(() => tm.resumeTrip());
});

test('GPS filter rejects poor accuracy and teleport jumps while computing fallback speed', () => {
  const poor = filterGpsPosition({ lat: -14.79, lon: -39.27, accuracy: 220, timestamp: 1000 }, null);
  assert.equal(poor.accepted, false);

  // Coarse Wi-Fi / Desktop positioning is allowed for map display when allowCoarse=true
  const coarse = filterGpsPosition(
    { lat: -12.9822, lon: -38.4812, accuracy: 850, timestamp: 1000 },
    null,
    { allowCoarse: true }
  );
  assert.equal(coarse.accepted, true);

  const fix1 = { lat: -14.793, lon: -39.275, accuracy: 10, timestamp: 1000000 };
  const v1 = filterGpsPosition(fix1, null);
  assert.equal(v1.accepted, true);

  // Valid ~1 km movement in 50 seconds => ~72 km/h
  const fix2 = { lat: -14.784, lon: -39.275, accuracy: 12, speedMs: null, timestamp: 1050000 };
  const v2 = filterGpsPosition(fix2, fix1);
  assert.equal(v2.accepted, true);
  assert.ok(v2.distanceDeltaKm > 0.9 && v2.distanceDeltaKm < 1.1);
  assert.ok(v2.computedSpeedKmh > 65 && v2.computedSpeedKmh < 80);

  // Unrealistic jump: 50 km in 5 seconds
  const jump = { lat: -14.3, lon: -39.275, accuracy: 10, timestamp: 1055000 };
  const vJump = filterGpsPosition(jump, fix2);
  assert.equal(vJump.accepted, false);
});

test('Stations filter supports ahead, 24h, nearby, recommended, and preserves unknown hours', () => {
  const stations = [
    {
      id: 'st-1',
      name: 'Posto A',
      lat: -14.76,
      lon: -39.3,
      routeKm: 5,
      distanceFromRouteKm: 0.2,
      detourKm: 0.4,
      is24h: null,
      priority: true,
      statusLabel: 'Horário não confirmado'
    },
    {
      id: 'st-2',
      name: 'Posto B 24h',
      lat: -13.78,
      lon: -39.49,
      routeKm: 135,
      distanceFromRouteKm: 0.3,
      detourKm: 0.6,
      is24h: true,
      priority: true,
      statusLabel: 'Aberto 24h (informado)'
    },
    {
      id: 'st-3',
      name: 'Posto Longe',
      lat: -13.0,
      lon: -39.0,
      routeKm: 400,
      distanceFromRouteKm: 10,
      detourKm: 20,
      is24h: false,
      priority: false,
      statusLabel: 'Horário informado: 06:00-22:00'
    }
  ];

  const only24 = evaluateAndFilterStations({
    stations,
    userLat: -14.79,
    userLon: -39.27,
    currentRouteKm: 20,
    safeRangeKm: 200,
    maxDetourKm: 4,
    filter: '24h'
  });
  assert.equal(only24.length, 1);
  assert.equal(only24[0].id, 'st-2');

  const ahead = evaluateAndFilterStations({
    stations,
    userLat: -14.79,
    userLon: -39.27,
    currentRouteKm: 20,
    safeRangeKm: 200,
    maxDetourKm: 4,
    filter: 'ahead'
  });
  assert.equal(ahead.length, 1);
  assert.equal(ahead[0].id, 'st-2');
  assert.equal(ahead[0].recommended, true);
});

test('Polyline projection and relative GitHub Pages asset paths are valid', () => {
  const coords = [
    [-14.79, -39.27],
    [-14.31, -39.32],
    [-13.74, -39.48]
  ];
  const cum = buildCumulativeDistances(coords);
  assert.ok(cum[2] > 100);
  const proj = projectPointOnRoute(-14.31, -39.32, coords, cum);
  assert.equal(proj.index, 1);
  assert.ok(haversineKm(-14.79, -39.27, -14.31, -39.32) > 50);

  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.ok(html.includes('href="./manifest.json"'));
  assert.ok(html.includes('href="./css/variables.css"'));
  assert.ok(html.includes('src="./js/app.js"'));
  assert.ok(!html.includes('href="/css/'));
  assert.ok(!html.includes('src="/js/'));
});

test('Timeline builder computes ETAs and renders Stage 1 and Stage 2 HTML cleanly', () => {
  const itinerary = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'itinerary.json'), 'utf8')
  );
  const tripState = createInitialTripState(DEFAULT_CONFIG);
  const routeBundle = {
    waypointMetrics: {
      'wp-s1-itabuna': { cumDistanceKm: 0, cumDurationMin: 0, legDistanceKm: 0, roads: [] },
      'wp-s1-ubaitaba': { cumDistanceKm: 63.4, cumDurationMin: 62, legDistanceKm: 63.4, roads: ['BR-101'] }
    }
  };
  const items = buildTimelineItems({
    waypoints: itinerary.waypoints,
    routeBundle,
    tripState,
    config: DEFAULT_CONFIG
  });
  assert.equal(items.length, itinerary.waypoints.length);
  assert.equal(items[1].cumDistanceKm, 63.4);
  const html = renderTimelineHtml(items, tripState);
  assert.ok(html.includes('Etapa 1'));
  assert.ok(html.includes('Etapa 2'));
  assert.ok(html.includes('63,4 km'));
});

test('Apple Maps URL generator uses official Unified Maps URLs with repeated waypoint params', () => {
  const urlStr = generateAppleMapsURL('-14.793173,-39.275034', '-13.357760,-39.814762', [
    '-13.173420,-39.317525',
    '-13.226830,-39.506053'
  ]);
  const parsed = new URL(urlStr);
  assert.equal(parsed.origin + parsed.pathname, 'https://maps.apple.com/directions');
  assert.equal(parsed.searchParams.get('source'), '-14.793173,-39.275034');
  assert.equal(parsed.searchParams.get('destination'), '-13.357760,-39.814762');
  assert.equal(parsed.searchParams.get('mode'), 'driving');
  assert.deepEqual(parsed.searchParams.getAll('waypoint'), [
    '-13.173420,-39.317525',
    '-13.226830,-39.506053'
  ]);

  const gUrl = generateGoogleMapsURL('-14.793173,-39.275034', '-13.357760,-39.814762', [
    '-13.173420,-39.317525'
  ]);
  assert.ok(gUrl.includes('https://www.google.com/maps/dir/'));
});

test('Route presets & dynamic in-trip navigation exclude completed cities and preserve Laje/Mutuípe', () => {
  const itinerary = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'itinerary.json'), 'utf8')
  );
  const routeBundle = {
    available: true,
    waypointMetrics: {
      'wp-s1-itabuna': { cumDistanceKm: 0, cumDurationMin: 0 },
      'wp-s1-laje': { cumDistanceKm: 233.7, cumDurationMin: 231 },
      'wp-s1-cravolandia': { cumDistanceKm: 306.25, cumDurationMin: 308 },
      'wp-s2-cravolandia': { cumDistanceKm: 306.25, cumDurationMin: 308 },
      'wp-s2-salvador': { cumDistanceKm: 601.59, cumDurationMin: 596 }
    }
  };

  const presets = buildRoutePresets({
    waypoints: itinerary.waypoints,
    routeBundle,
    stations: itinerary.priorityStations.map((s, i) => ({ ...s, routeKm: i * 100 })),
    config: DEFAULT_CONFIG
  });
  assert.equal(presets.length, 5);
  assert.deepEqual(
    presets.map((p) => p.id),
    ['full-trip', 'stage-1', 'stretch-1', 'stretch-2', 'stage-2']
  );
  assert.ok(Math.abs(presets[0].distanceKm - 601.59) < 0.01);
  assert.ok(Math.abs(presets[2].distanceKm - 233.7) < 0.01);
  assert.ok(Math.abs(presets[3].distanceKm - (306.25 - 233.7)) < 0.01);
  assert.ok(presets[1].appleMapsUrl.includes('-13.173420%2C-39.317525')); // Laje BR-420 junction
  assert.ok(presets[1].appleMapsUrl.includes('-13.226830%2C-39.506053')); // Mutuípe bridge

  // Provider waypoint limit trims while preserving mandatory junctions
  const fitted = fitWaypointsForProvider(itinerary.waypoints.slice(0, 12), 5);
  assert.equal(fitted.trimmed, true);
  assert.ok(fitted.selected.some((w) => w.id === 'wp-s1-acesso-br420'));
  assert.ok(fitted.selected.some((w) => w.id === 'wp-s1-mutuipe'));

  // Dynamic in-trip navigation strips confirmed waypoints and keeps pending ones
  const tm = new TripManager(createInitialTripState(DEFAULT_CONFIG), DEFAULT_CONFIG);
  tm.startTrip({
    actualDepartureTime: '19:45',
    startOdometerKm: 1000,
    initialFuelLiters: 11.9,
    fuelPricePerLiter: 7.0,
    estimatedConsumptionKmL: 35
  });
  tm.confirmWaypointArrival('wp-s1-ubaitaba');
  tm.confirmWaypointArrival('wp-s1-gandu');
  tm.setTargetStation('st-posto-cidade-ptn', true);

  const dyn = buildDynamicNavigationUrls({
    tripState: tm.getState(),
    waypoints: itinerary.waypoints,
    currentLocation: { lat: -13.7448, lon: -39.4844 },
    targetStation: itinerary.priorityStations[2]
  });
  assert.ok(!dyn.pendingWaypointNames.includes('Ubaitaba'));
  assert.ok(!dyn.pendingWaypointNames.includes('Gandu'));
  assert.ok(dyn.pendingWaypointNames.includes('Entroncamento BR-420'));
  assert.ok(dyn.pendingWaypointNames.includes('Mutuípe'));
  assert.ok(dyn.stationAppleMapsUrl.includes('-13.450000%2C-39.420000'));
  assert.ok(dyn.resumeAppleMapsUrl.includes('-13.173420%2C-39.317525'));
});

test('Manual odometer correction separates GPS, Route, and Manual distances cleanly', () => {
  const tm = new TripManager(createInitialTripState(DEFAULT_CONFIG), DEFAULT_CONFIG);
  tm.startTrip({
    actualDepartureTime: '19:45',
    startOdometerKm: 5000,
    initialFuelLiters: 11.9,
    fuelPricePerLiter: 7.0,
    estimatedConsumptionKmL: 35
  });
  tm.applyLocationFix({ lat: -14.79, lon: -39.27, distanceDeltaKm: 40, timestamp: 1000 }, { routeKm: 42 }, []);
  const b1 = tm.getDistanceBreakdown();
  assert.equal(b1.gpsRecordedKm, 40);
  assert.equal(b1.routeEstimatedKm, 42);
  assert.equal(b1.manualDistanceKm, null);

  const b2 = tm.correctOdometer(5150);
  assert.equal(b2.gpsRecordedKm, 40);
  assert.equal(b2.manualDistanceKm, 150);
  assert.equal(b2.effectiveDistanceKm, 150);
  assert.throws(() => tm.correctOdometer(4900));
});

test('Offline checklist never auto-marks Apple Maps manual download and exports valid GeoJSON/GPX', () => {
  const itinerary = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'itinerary.json'), 'utf8')
  );
  const routeBundle = {
    available: true,
    combinedCoords: [
      [-14.793173, -39.275034],
      [-13.1734198, -39.3175248],
      [-13.2268303, -39.5060534]
    ],
    stage1: {
      distanceKm: 306.25,
      durationMin: 308,
      coords: [
        [-14.793173, -39.275034],
        [-13.1734198, -39.3175248]
      ]
    },
    stage2: {
      distanceKm: 295.34,
      durationMin: 288,
      coords: [
        [-13.3577604, -39.8147624],
        [-12.9822499, -38.4812772]
      ]
    },
    waypointMetrics: {}
  };

  const checklist = buildOfflineChecklistState({
    savedChecklist: {},
    routeBundle,
    presets: [{}, {}, {}, {}, {}],
    stations: itinerary.priorityStations,
    gpsPermissionState: 'granted'
  });
  assert.equal(checklist.routeStored, true);
  assert.equal(checklist.stationsStored, true);
  assert.equal(checklist.gpsAuthorized, true);
  assert.equal(checklist.appleMapsDownloadedManual, false);

  const gj = buildGeoJsonFromRoute(routeBundle, itinerary.waypoints);
  assert.equal(gj.type, 'FeatureCollection');
  assert.ok(gj.features.some((f) => f.geometry.type === 'LineString'));

  const gpx = buildPlannedRouteGpx(routeBundle, itinerary.waypoints);
  assert.ok(gpx.includes('<gpx'));
  assert.ok(gpx.includes('<trkpt'));

  const linksTxt = buildAppleMapsLinksText([
    { title: 'Trecho 01', subtitle: 'Itabuna -> Laje', highwayBadge: 'BR-101', appleMapsUrl: 'https://maps.apple.com/directions', googleMapsUrl: 'https://www.google.com/maps' }
  ]);
  assert.ok(linksTxt.includes('https://maps.apple.com/directions'));
  assert.ok(buildStationsContingencyText(itinerary.priorityStations).includes('Posto Nego Veio'));
  assert.ok(buildStagesSummaryText([], itinerary.waypoints).includes('BR-420'));
});

test('Active-stage projection never snaps Stage 1 user in Salvador onto Stage 2 km 601', () => {
  const routeBundle = {
    available: true,
    totalDistanceKm: 601.59,
    stage1: {
      distanceKm: 306.25,
      coords: [
        [-14.793173, -39.2750341],
        [-13.3577604, -39.8147624]
      ]
    },
    stage2: {
      distanceKm: 295.34,
      coords: [
        [-13.3577604, -39.8147624],
        [-12.9822499, -38.4812772]
      ]
    },
    combinedCoords: [
      [-14.793173, -39.2750341],
      [-13.3577604, -39.8147624],
      [-12.9822499, -38.4812772]
    ],
    cumDistances: [0, 170, 320]
  };

  // User sitting in Salvador (-12.9822, -38.4812) during Stage 1 is >100km from Stage 1 corridor
  const projSalvadorInS1 = estimateRemainingKmFromPosition(-12.9822499, -38.4812772, routeBundle, 1);
  assert.ok(projSalvadorInS1.distanceFromRouteKm > 100);

  const tm = new TripManager(createInitialTripState(DEFAULT_CONFIG), DEFAULT_CONFIG);
  tm.startTrip({
    actualDepartureTime: '19:45',
    startOdometerKm: 1000,
    initialFuelLiters: 11.9,
    fuelPricePerLiter: 7.0,
    estimatedConsumptionKmL: 35
  });
  tm.applyLocationFix(
    { lat: -12.9822499, lon: -38.4812772, distanceDeltaKm: 0, timestamp: 1000 },
    projSalvadorInS1,
    []
  );
  // routeProgressKm must remain 0 because Salvador is off Stage 1 corridor
  assert.equal(tm.getState().routeProgressKm, 0);
});

test('Travel time and ETAs compute at configured 80 km/h cruising speed', () => {
  assert.equal(DEFAULT_CONFIG.cruiseSpeedKmh, 80);
  assert.equal(estimateMinutesAtSpeed(80, 80), 60);
  assert.ok(Math.abs(estimateMinutesAtSpeed(601.5, 80) - 451.125) < 1e-6);

  const itinerary = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'itinerary.json'), 'utf8')
  );
  const routeBundle = {
    available: true,
    waypointMetrics: {
      'wp-s1-itabuna': { cumDistanceKm: 0, cumDurationMin: 0 },
      'wp-s1-laje': { cumDistanceKm: 240, cumDurationMin: 240 },
      'wp-s1-cravolandia': { cumDistanceKm: 320, cumDurationMin: 320 },
      'wp-s2-cravolandia': { cumDistanceKm: 320, cumDurationMin: 320 },
      'wp-s2-salvador': { cumDistanceKm: 600, cumDurationMin: 600 }
    }
  };
  const presets = buildRoutePresets({
    waypoints: itinerary.waypoints,
    routeBundle,
    stations: [],
    config: DEFAULT_CONFIG
  });
  // 600 km at 80 km/h = 450 min (7h30), NOT 600 min
  assert.equal(presets[0].durationMin, 450);
  // 240 km at 80 km/h = 180 min (3h00)
  assert.equal(presets[2].durationMin, 180);
});

test('Operational station filter excludes disused/private fuel stations', () => {
  const closed = normalizeOverpassElement({
    type: 'node',
    id: 101,
    lat: -12.98,
    lon: -38.48,
    tags: { amenity: 'fuel', 'disused:amenity': 'fuel', name: 'Posto Fechado' }
  });
  assert.equal(closed, null);

  const priv = normalizeOverpassElement({
    type: 'node',
    id: 102,
    lat: -12.98,
    lon: -38.48,
    tags: { amenity: 'fuel', access: 'private', name: 'Garagem Empresa' }
  });
  assert.equal(priv, null);

  const open = normalizeOverpassElement({
    type: 'node',
    id: 103,
    lat: -12.98,
    lon: -38.48,
    tags: {
      amenity: 'fuel',
      name: 'Posto Aberto BR-101',
      opening_hours: '24/7',
      restaurant: 'yes',
      shop: 'convenience'
    }
  });
  assert.ok(open);
  assert.equal(open.is24h, true);
  assert.equal(open.hasFood, true);
  assert.equal(open.hasConvenience, true);

  const merged = mergeStations(
    [{ id: 'prio-1', name: 'Posto Prioritário', lat: -14.76, lon: -39.3, priority: true }],
    [open]
  );
  assert.equal(merged.length, 2);
});

test('enrichStationsWithNearbyServices attaches nearby restaurant and lodging POIs', () => {
  const stations = [
    {
      id: 'st-laje',
      name: 'Posto Colonial 101',
      lat: -13.185,
      lon: -39.423,
      is24h: true,
      hasConvenience: true,
      hasFood: null,
      hasLodging: null,
      services: []
    }
  ];
  const foodPlaces = [
    { id: 'food-1', name: 'Restaurante Sabor da Estrada', lat: -13.1855, lon: -39.4232 }, // ~60m away
    { id: 'food-far', name: 'Lanchonete Distante', lat: -13.21, lon: -39.42 } // >2km away
  ];
  const lodgingPlaces = [
    { id: 'lodg-1', name: 'Pousada Colonial', lat: -13.1862, lon: -39.4235 } // ~140m away
  ];

  const enriched = enrichStationsWithNearbyServices(stations, foodPlaces, lodgingPlaces);
  assert.equal(enriched[0].hasFood, true);
  assert.equal(enriched[0].hasLodging, true);
  assert.deepEqual(enriched[0].nearbyFoodNames, ['Restaurante Sabor da Estrada']);
  assert.deepEqual(enriched[0].nearbyLodgingNames, ['Pousada Colonial']);
  assert.ok(enriched[0].services.includes('24 horas'));
  assert.ok(enriched[0].services.includes('Conveniência'));
  assert.ok(enriched[0].services.includes('Restaurante / Lanche'));
  assert.ok(enriched[0].services.includes('Pousada / Pernoite'));
});

test('filterGpsPosition reads coords.speed on first fix and drops to 0 km/h when stationary', () => {
  const first = filterGpsPosition(
    { lat: -14.793, lon: -39.275, accuracy: 8, speedMs: 25, timestamp: 1000000 },
    null
  );
  assert.equal(first.accepted, true);
  assert.equal(first.computedSpeedKmh, 90); // 25 m/s * 3.6 = 90 km/h

  const stopped = filterGpsPosition(
    { lat: -14.79301, lon: -39.27501, accuracy: 8, speedMs: null, timestamp: 1006000 },
    { lat: -14.793, lon: -39.275, accuracy: 8, timestamp: 1000000 }
  );
  assert.equal(stopped.accepted, true);
  assert.equal(stopped.computedSpeedKmh, 0);
});

test('computeLiveTravelSpeed switches from 80 km/h planned ref to real speed when trip is IN_PROGRESS and recalculates timeline ETAs', () => {
  const itinerary = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'itinerary.json'), 'utf8')
  );
  const tm = new TripManager(createInitialTripState(DEFAULT_CONFIG), DEFAULT_CONFIG);

  // Before starting -> planned 80 km/h
  const before = computeLiveTravelSpeed({ tripState: tm.getState(), config: DEFAULT_CONFIG });
  assert.equal(before.isUsingRealSpeed, false);
  assert.equal(before.effectiveSpeedKmh, 80);

  // Start trip and feed real speed samples ~100 km/h
  tm.startTrip({
    actualDepartureTime: '19:30',
    startOdometerKm: 1000,
    initialFuelLiters: 11.9,
    fuelPricePerLiter: 7.0,
    estimatedConsumptionKmL: 35
  });
  tm.applyLocationFix(
    { lat: -14.78, lon: -39.27, speedKmh: 100, distanceDeltaKm: 1.5, timestamp: Date.now() },
    { routeKm: 10, distanceFromRouteKm: 0.1 },
    itinerary.waypoints
  );

  const live = computeLiveTravelSpeed({ tripState: tm.getState(), config: DEFAULT_CONFIG });
  assert.equal(live.isUsingRealSpeed, true);
  assert.equal(live.currentSpeedKmh, 100);
  assert.equal(live.effectiveSpeedKmh, 100);

  // Route remaining ETA at 100 km/h over 100 km = 60 min (instead of 75 min at 80 km/h)
  assert.equal(estimateMinutesAtSpeed(100, live.effectiveSpeedKmh), 60);

  // Timeline pending waypoints update dynamically from anchor nowDate
  const anchorNow = new Date('2026-12-18T20:00:00-03:00');
  const items = buildTimelineItems({
    waypoints: itinerary.waypoints,
    routeBundle: {
      available: true,
      waypointMetrics: {
        'wp-s1-itabuna': { cumDistanceKm: 0 },
        'wp-s1-ubaitaba': { cumDistanceKm: 110 } // 100 km remaining from routeKm 10
      }
    },
    tripState: tm.getState(),
    config: DEFAULT_CONFIG,
    liveSpeedInfo: live,
    nowDate: anchorNow
  });
  const ubaitaba = items.find((w) => w.id === 'wp-s1-ubaitaba');
  // 100 km remaining at 100 km/h = 60 minutes after 20:00 -> 21:00
  assert.equal(ubaitaba.etaDate.getTime(), anchorNow.getTime() + 60 * 60000);
});
