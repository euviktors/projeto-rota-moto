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

/* ---------------- Live route sharing ---------------- */

import {
  buildSharePayload,
  buildShareUrl,
  decryptPayload,
  deriveShareStatus,
  downsampleTrail,
  encryptPayload,
  findPlaceNearby,
  generateShareKey,
  appendShareEvents,
  generateShareTopic,
  LIVE_SHARE_DEFAULTS,
  LiveShareManager,
  MqttRelay,
  parseShareFragment,
  payloadEventSignature,
  SHARE_STATUS,
  shareTopicPath,
  shouldPublish
} from '../js/live-share.js';

test('Live share: link carries topic and key only in the #fragment, and round-trips', () => {
  const topic = generateShareTopic();
  const key = generateShareKey();
  assert.match(topic, /^fz15-[a-z0-9]{22}$/);
  const url = buildShareUrl('https://user.github.io/projeto-rota-moto/index.html?x=1', { topic, key });
  const u = new URL(url);
  assert.equal(u.pathname, '/projeto-rota-moto/share.html');
  assert.equal(u.search, '');
  const parsed = parseShareFragment(u.hash);
  assert.deepEqual(parsed, { topic, key });
  assert.equal(shareTopicPath(topic), `fz15trip/v1/${topic}`);
  assert.ok(LIVE_SHARE_DEFAULTS.brokers.every((b) => b.startsWith('wss://')));
  assert.equal(parseShareFragment('#s=bad topic!&k=x'), null);
  assert.equal(parseShareFragment(''), null);
});

test('Live share: AES-GCM encryption round-trips and rejects the wrong key', async () => {
  const key = generateShareKey();
  const msg = { v: 1, st: 'refuel', c: 'Gandu – BA' };
  const enc = await encryptPayload(msg, key);
  assert.ok(enc.startsWith('e1.'));
  assert.ok(!enc.includes('Gandu'));
  assert.deepEqual(await decryptPayload(enc, key), msg);
  assert.equal(await decryptPayload(enc, generateShareKey()), null);
  assert.equal(await decryptPayload('hello', key), null);
});

test('Live share: status comes from the active stop (refuel/food) or a manual status', () => {
  const trip = createInitialTripState(DEFAULT_CONFIG);
  assert.equal(deriveShareStatus(trip).status, SHARE_STATUS.WAITING);
  assert.equal(deriveShareStatus(trip, { reasonId: 'food', since: 1 }).status, SHARE_STATUS.FOOD);
  trip.status = TRIP_STATUS.IN_PROGRESS;
  assert.equal(deriveShareStatus(trip).status, SHARE_STATUS.MOVING);
  trip.status = TRIP_STATUS.PAUSED;
  trip.activeStop = { reasonId: 'refuel', startedAt: '2026-12-18T17:00:00.000Z', note: 'Posto BR' };
  const s = deriveShareStatus(trip);
  assert.equal(s.status, SHARE_STATUS.REFUEL);
  assert.equal(s.note, 'Posto BR');
  trip.activeStop = null;
  trip.status = TRIP_STATUS.COMPLETED;
  assert.equal(deriveShareStatus(trip).status, SHARE_STATUS.COMPLETED);
});

test('Live share: payload, trail downsampling and nearby place', () => {
  const pts = Array.from({ length: 100 }, (_, i) => ({ lat: -14 + i * 0.001, lon: -39.2, timestamp: i }));
  const trail = downsampleTrail(pts, 24);
  assert.equal(trail.length, 24);
  assert.deepEqual(trail[23], [-14 + 99 * 0.001, -39.2].map((n) => Math.round(n * 1e5) / 1e5));

  assert.equal(findPlaceNearby(-13.5, -39.4, [{ name: 'Posto Longe', lat: -13.6, lon: -39.4 }, { name: 'Posto Aqui', lat: -13.5005, lon: -39.4 }]), 'Posto Aqui');
  assert.equal(findPlaceNearby(-13.5, -39.4, [{ name: 'Posto Longe', lat: -13.6, lon: -39.4 }]), null);

  const trip = createInitialTripState(DEFAULT_CONFIG);
  trip.status = TRIP_STATUS.PAUSED;
  trip.activeStop = { reasonId: 'refuel', startedAt: '2026-12-18T17:00:00.000Z' };
  trip.lastFix = { lat: -13.123456789, lon: -39.98765432, accuracy: 8.4, timestamp: 1000 };
  const p = buildSharePayload({ trip, riderName: 'Viktor', city: 'Gandu – BA', place: 'Posto X', trail, now: 5 });
  assert.equal(p.st, SHARE_STATUS.REFUEL);
  assert.equal(p.lat, -13.12346);
  assert.equal(p.spd, 0);
  assert.equal(p.c, 'Gandu – BA');
  assert.equal(p.pl, 'Posto X');
  assert.equal(p.si, Date.parse('2026-12-18T17:00:00.000Z'));
  assert.ok(JSON.stringify(p).length < 2500, 'fits comfortably in one ntfy message');
});

test('Live share: publish throttling sends events now and positions every 45 s / 150 m', () => {
  const base = { st: SHARE_STATUS.MOVING, si: null, rf: null, lat: -14, lon: -39 };
  const last = { sentAt: 0, lat: -14, lon: -39, signature: payloadEventSignature(base) };
  assert.equal(shouldPublish({ payload: base, last: null, now: 1 }), true);
  // Moved far but too soon
  assert.equal(shouldPublish({ payload: { ...base, lat: -14.01 }, last, now: 30_000 }), false);
  // Moved far, interval passed
  assert.equal(shouldPublish({ payload: { ...base, lat: -14.01 }, last, now: 46_000 }), true);
  // Interval passed but barely moved (~55 m)
  assert.equal(shouldPublish({ payload: { ...base, lat: -14.0005 }, last, now: 46_000 }), false);
  // Heartbeat
  assert.equal(shouldPublish({ payload: base, last, now: 300_001 }), true);
  // Status change (refuel) goes out after the short event gap
  const refuel = { ...base, st: SHARE_STATUS.REFUEL, si: 50 };
  assert.equal(shouldPublish({ payload: refuel, last, now: 1_000 }), false);
  assert.equal(shouldPublish({ payload: refuel, last, now: 3_500 }), true);
  // Error backoff blocks everything
  assert.equal(shouldPublish({ payload: refuel, last, now: 3_500, blockedUntil: 20_000 }), false);
});

test('Live share: follower timeline logs stops, back-on-road duration and refuels', () => {
  const t0 = 1_000_000;
  const moving = { st: SHARE_STATUS.MOVING, si: null, t: t0, c: 'Ubaitaba – BA', rf: null };
  let ev = appendShareEvents([], null, moving);
  assert.equal(ev.length, 0);
  const prev1 = { st: moving.st, si: null, rfKey: null };
  const food = { st: SHARE_STATUS.FOOD, si: t0 + 60_000, t: t0 + 61_000, c: 'Gandu – BA', pl: 'Restaurante X', no: '', rf: null };
  ev = appendShareEvents(ev, prev1, food);
  assert.deepEqual(ev.map((e) => e.s), ['food']);
  assert.equal(ev[0].pl, 'Restaurante X');
  const prev2 = { st: food.st, si: food.si, rfKey: null };
  const back = { st: SHARE_STATUS.MOVING, si: null, t: t0 + 60_000 + 20 * 60_000, c: 'Gandu – BA', rf: { id: 'r1', s: 'Posto Y', l: 6.5, at: t0 + 30 * 60_000 } };
  ev = appendShareEvents(ev, prev2, back);
  assert.deepEqual(ev.map((e) => e.s), ['food', 'moving', 'refueled']);
  assert.equal(ev[1].d, 20 * 60_000);
  assert.equal(ev[2].pl, 'Posto Y');
  // Re-sending the same state adds nothing
  const prev3 = { st: back.st, si: null, rfKey: 'r1' };
  assert.equal(appendShareEvents(ev, prev3, back).length, 3);
});

test('Live share: manager publishes encrypted retained updates and retries after errors', async () => {
  const store = new Map();
  const ls = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const sent = [];
  let fail = false;
  const relay = {
    publish: async (topicPath, body) => {
      if (fail) throw new Error('Sem conexão');
      sent.push({ topicPath, body });
      return 2;
    },
    close: () => {}
  };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ address: { town: 'Gandu', 'ISO3166-2-lvl4': 'BR-BA' } }) });
  const mgr = new LiveShareManager({ storageImpl: ls, fetchImpl, relay });
  const session = mgr.start({ riderName: 'Viktor' });
  assert.ok(mgr.isActive());

  const trip = createInitialTripState(DEFAULT_CONFIG);
  trip.status = TRIP_STATUS.IN_PROGRESS;
  trip.lastFix = { lat: -13.74, lon: -39.47, timestamp: Date.now() };
  assert.equal(await mgr.pump({ trip, waypoints: [] }), true);

  trip.status = TRIP_STATUS.PAUSED;
  trip.activeStop = { reasonId: 'refuel', startedAt: new Date().toISOString() };
  trip.lastFix = { lat: -13.75, lon: -39.48, timestamp: Date.now() };
  mgr.session.last.sentAt -= 10_000;
  const trackPoints = [
    { lat: -14.0, lon: -39.3, timestamp: Date.now() },
    { lat: -13.75, lon: -39.48, timestamp: Date.now() }
  ];
  assert.equal(await mgr.pump({ trip, trackPoints, stations: [{ name: 'Posto Gandu', lat: -13.7501, lon: -39.4801 }], waypoints: [] }), true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].topicPath, `fz15trip/v1/${session.topic}`);
  const msg = await decryptPayload(sent[1].body, session.key);
  assert.equal(msg.st, 'refuel');
  assert.equal(msg.c, 'Gandu – BA');
  assert.equal(msg.pl, 'Posto Gandu');
  assert.equal(msg.n, 'Viktor');
  assert.equal(msg.tr.length, 2);
  assert.deepEqual(msg.ev.map((e) => e.s), ['refuel']);

  // Same state right after: nothing new to send.
  assert.equal(await mgr.pump({ trip, waypoints: [] }), false);

  // Network error: recorded, retried later, event not lost.
  trip.activeStop = null;
  trip.status = TRIP_STATUS.IN_PROGRESS;
  mgr.session.last.sentAt -= 10_000;
  fail = true;
  assert.equal(await mgr.pump({ trip, waypoints: [] }), false);
  assert.ok(mgr.getStatusInfo().lastError);
  assert.ok(mgr.blockedUntil > Date.now());
  fail = false;
  mgr.clearBackoff();
  assert.equal(await mgr.pump({ trip, waypoints: [] }), true);
  const back = await decryptPayload(sent[sent.length - 1].body, session.key);
  assert.deepEqual(back.ev.map((e) => e.s), ['refuel', 'moving']);

  // Stop sends an "end" message without coordinates and forgets the session.
  await mgr.stop();
  assert.equal(mgr.isActive(), false);
  const end = await decryptPayload(sent[sent.length - 1].body, session.key);
  assert.equal(end.k, 'end');
  assert.equal(end.lat, undefined);
  assert.ok(end.ev.every((e) => e.lat === undefined));
  assert.equal(store.size, 0);
});

test('Live share: stops made with no signal are delivered later with their real times', async () => {
  const store = new Map();
  const ls = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const sent = [];
  let offline = false;
  const relay = { publish: async (t, body) => { if (offline) throw new Error('Sem conexão'); sent.push(body); }, close: async () => {} };
  const mgr = new LiveShareManager({ storageImpl: ls, relay, fetchImpl: async () => ({ ok: false }) });
  const session = mgr.start({ riderName: 'Russo' });
  const wps = [{ name: 'Gandu – BA', lat: -13.744, lon: -39.486 }];

  const trip = createInitialTripState(DEFAULT_CONFIG);
  trip.status = TRIP_STATUS.IN_PROGRESS;
  trip.lastFix = { lat: -13.74, lon: -39.48, timestamp: Date.now() };
  assert.equal(await mgr.pump({ trip, waypoints: wps }), true);

  // Signal lost: stop to eat, then ride on, all offline.
  offline = true;
  const stopAt = new Date(Date.now() - 20 * 60_000).toISOString();
  trip.status = TRIP_STATUS.PAUSED;
  trip.activeStop = { reasonId: 'food', startedAt: stopAt };
  mgr.session.last.sentAt -= 10_000;
  assert.equal(await mgr.pump({ trip, waypoints: wps, foodPlaces: [{ name: 'Restaurante Z', lat: -13.7401, lon: -39.4801 }] }), false);
  trip.status = TRIP_STATUS.IN_PROGRESS;
  trip.activeStop = null;
  mgr.clearBackoff();
  assert.equal(await mgr.pump({ trip, waypoints: wps }), false);

  // Signal back: one send carries the whole story.
  offline = false;
  mgr.clearBackoff();
  assert.equal(await mgr.pump({ trip, waypoints: wps }), true);
  const msg = await decryptPayload(sent[sent.length - 1], session.key);
  assert.deepEqual(msg.ev.map((e) => e.s), ['food', 'moving']);
  assert.equal(msg.ev[0].at, Date.parse(stopAt));
  assert.equal(msg.ev[0].pl, 'Restaurante Z');
  assert.equal(msg.ev[0].c, 'Gandu – BA');
});

test('Live share: relay registers an encrypted "offline" last will and announces "online"', async () => {
  const made = [];
  class FakeClient {
    constructor(url) { this.url = url; this.connected = false; this.published = []; made.push(this); }
    async connect({ will }) { this.will = will; this.connected = true; }
    async publish(topic, payload, opts) { this.published.push({ topic, payload, opts }); }
    close() { this.connected = false; }
  }
  const key = generateShareKey();
  const relay = new MqttRelay(['wss://a', 'wss://b'], {
    ClientImpl: FakeClient,
    presenceTopic: 'fz15trip/v1/x/p',
    makePresence: (on, ct) => encryptPayload({ v: 1, k: 'p', on, ct, t: 1 }, key)
  });
  assert.equal(await relay.publish('fz15trip/v1/x', 'e1.state'), 2);
  for (const c of made) {
    assert.equal(c.will.topic, 'fz15trip/v1/x/p');
    assert.equal(c.will.retain, true);
    assert.equal((await decryptPayload(c.will.payload, key)).on, false);
    assert.equal((await decryptPayload(c.published[0].payload, key)).on, true);
    // Will and "online" carry the same connection start time, so viewers can tell a late
    // "offline" from an older, replaced connection apart and ignore it.
    const willCt = (await decryptPayload(c.will.payload, key)).ct;
    assert.ok(Number.isFinite(willCt));
    assert.equal((await decryptPayload(c.published[0].payload, key)).ct, willCt);
    assert.deepEqual(c.published[1], { topic: 'fz15trip/v1/x', payload: 'e1.state', opts: { retain: true, qos: 1 } });
  }
  await relay.close();
  // Clean goodbye clears the presence flag (empty retained message).
  assert.ok(made.every((c) => c.published.some((p) => p.topic === 'fz15trip/v1/x/p' && p.payload === '')));
});

test('Live share: closing the app announces "app fechado" (bg) and reopening announces "online"', async () => {
  const made = [];
  class FakeClient {
    constructor(url) { this.url = url; this.connected = false; this.published = []; made.push(this); }
    async connect({ will }) { this.will = will; this.connected = true; }
    publish(topic, payload, opts) { this.published.push({ topic, payload, opts }); return Promise.resolve(); }
    close() { this.connected = false; }
  }
  const key = generateShareKey();
  const relay = new MqttRelay(['wss://a'], {
    ClientImpl: FakeClient,
    presenceTopic: 'fz15trip/v1/x/p',
    makePresence: (on, ct, extra = {}) => encryptPayload({ v: 1, k: 'p', on, ct, t: 1, ...extra }, key)
  });
  await relay.publish('fz15trip/v1/x', 'e1.state');
  const c = made[0];
  const willCt = (await decryptPayload(c.will.payload, key)).ct;
  const before = c.published.length;

  relay.setAway(true); // synchronous: runs while the page is being hidden
  assert.equal(c.published.length, before + 1);
  const away = await decryptPayload(c.published.at(-1).payload, key);
  assert.equal(away.on, false);
  assert.equal(away.bg, true);
  assert.equal(away.ct, willCt);
  // While away, the periodic check must not flip it back to "online".
  await relay.ensureConnected();
  assert.equal(c.published.length, before + 1);

  relay.setAway(false);
  await relay.ensureConnected();
  const back = await decryptPayload(c.published.at(-1).payload, key);
  assert.equal(back.on, true);
  assert.ok(!back.bg);
  await relay.close();
});
