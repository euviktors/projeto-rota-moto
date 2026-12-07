import { GPS_LIMITS, STOP_REASONS, TRIP_STATUS } from './config.js';
import { buildRefuelRecord, calculateFuelStatus, summarizeRefuels } from './fuel.js';
import { haversineKm } from './utils.js';

export function createInitialTripState(config) {
  return {
    id: `trip-${Date.now()}`,
    status: TRIP_STATUS.NOT_STARTED,
    activeStage: 1,
    stage1Completed: false,
    stage1Summary: null,
    startedAt: null,
    endedAt: null,
    lastTickAt: null,
    movingSeconds: 0,
    pausedSeconds: 0,
    startOdometerKm: null,
    currentOdometerKm: null,
    manualOdometerKm: null,
    manualDistanceOverrideKm: null,
    distanceRecordedKm: 0,
    distanceSinceLastRefuelKm: 0,
    routeProgressKm: 0,
    initialFuelLiters: config.tankCapacityLiters,
    recordedFuelLiters: config.tankCapacityLiters,
    consumptionAvgKmL: config.consumptionAvgKmL,
    fuelPricePerLiter: config.fuelPricePerLiter,
    targetStationId: null,
    detouringToStation: false,
    activeStop: null,
    stops: [],
    refuels: [],
    waypointArrivals: {},
    gpsGaps: [],
    lastFix: null,
    currentSpeedKmh: null,
    smoothedSpeedKmh: null,
    maxRecordedSpeedKmh: 0,
    speedSamplesCount: 0,
    isSimulationUsed: false
  };
}

export class TripManager {
  constructor(initialState, config) {
    this.config = config;
    this.state = initialState || createInitialTripState(config);
  }

  getState() {
    return this.state;
  }

  updateConfig(config) {
    this.config = config;
  }

  canTransitionTo(nextStatus) {
    const cur = this.state.status;
    const allowed = {
      [TRIP_STATUS.NOT_STARTED]: [TRIP_STATUS.IN_PROGRESS],
      [TRIP_STATUS.IN_PROGRESS]: [TRIP_STATUS.PAUSED, TRIP_STATUS.COMPLETED],
      [TRIP_STATUS.PAUSED]: [TRIP_STATUS.IN_PROGRESS, TRIP_STATUS.COMPLETED],
      [TRIP_STATUS.COMPLETED]: []
    };
    return (allowed[cur] || []).includes(nextStatus);
  }

  startTrip({
    actualDepartureTime,
    startOdometerKm,
    initialFuelLiters,
    fuelPricePerLiter,
    estimatedConsumptionKmL
  }) {
    if (!this.canTransitionTo(TRIP_STATUS.IN_PROGRESS)) {
      throw new Error('A viagem já foi iniciada ou concluída.');
    }

    const nowIso = new Date().toISOString();
    const odo = Number(startOdometerKm);
    const fuel = Math.min(
      this.config.tankCapacityLiters,
      Math.max(0, Number(initialFuelLiters) || this.config.tankCapacityLiters)
    );
    const price = Math.max(0, Number(fuelPricePerLiter) || this.config.fuelPricePerLiter);
    const avg = Math.max(1, Number(estimatedConsumptionKmL) || this.config.consumptionAvgKmL);

    this.state = {
      ...this.state,
      status: TRIP_STATUS.IN_PROGRESS,
      activeStage: 1,
      startedAt: nowIso,
      actualDepartureTime: actualDepartureTime || nowIso.slice(11, 16),
      lastTickAt: Date.now(),
      startOdometerKm: Number.isFinite(odo) ? odo : 0,
      currentOdometerKm: Number.isFinite(odo) ? odo : 0,
      initialFuelLiters: fuel,
      recordedFuelLiters: fuel,
      fuelPricePerLiter: price,
      consumptionAvgKmL: avg,
      distanceRecordedKm: 0,
      distanceSinceLastRefuelKm: 0,
      currentSpeedKmh: null,
      smoothedSpeedKmh: null,
      maxRecordedSpeedKmh: 0,
      speedSamplesCount: 0,
      waypointArrivals: {
        ...this.state.waypointArrivals,
        'wp-s1-itabuna': { arrivedAt: nowIso, confirmed: true }
      }
    };

    return this.state;
  }

  tickTimers(nowMs = Date.now()) {
    if (
      this.state.status !== TRIP_STATUS.IN_PROGRESS &&
      this.state.status !== TRIP_STATUS.PAUSED
    ) {
      return;
    }
    if (!this.state.lastTickAt) {
      this.state.lastTickAt = nowMs;
      return;
    }
    const deltaSec = Math.max(0, (nowMs - this.state.lastTickAt) / 1000);
    // Cap absurd single-tick jumps at 1 hour if reopened after long suspension
    const boundedDelta = Math.min(deltaSec, 3600);
    if (this.state.status === TRIP_STATUS.IN_PROGRESS) {
      this.state.movingSeconds += boundedDelta;
    } else if (this.state.status === TRIP_STATUS.PAUSED) {
      this.state.pausedSeconds += boundedDelta;
    }
    this.state.lastTickAt = nowMs;
  }

  confirmStop({ reasonId, reasonLabel, note = '', lat = null, lon = null, waypointId = null }) {
    if (!this.canTransitionTo(TRIP_STATUS.PAUSED)) {
      throw new Error('Só é possível registrar uma parada com a viagem em andamento.');
    }
    if (this.state.activeStop) {
      throw new Error('Já existe uma parada ativa em aberto.');
    }

    this.tickTimers();
    const reasonObj = STOP_REASONS.find((r) => r.id === reasonId) || {
      id: reasonId || 'other',
      label: reasonLabel || 'Parada'
    };

    const stopId = `stop-${Date.now()}`;
    this.state.status = TRIP_STATUS.PAUSED;
    this.state.activeStop = {
      id: stopId,
      stage: this.state.activeStage,
      reasonId: reasonObj.id,
      reasonLabel: reasonObj.label,
      note: note.trim(),
      lat,
      lon,
      waypointId,
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMin: 0
    };

    if (waypointId) {
      this.confirmWaypointArrival(waypointId, this.state.activeStop.startedAt);
    }

    return this.state.activeStop;
  }

  resumeTrip() {
    if (!this.canTransitionTo(TRIP_STATUS.IN_PROGRESS)) {
      throw new Error('A viagem não está pausada no momento.');
    }

    this.tickTimers();
    if (this.state.activeStop) {
      const endedAt = new Date().toISOString();
      const durationMin = Math.max(
        0,
        (new Date(endedAt) - new Date(this.state.activeStop.startedAt)) / 60000
      );
      const closedStop = {
        ...this.state.activeStop,
        endedAt,
        durationMin
      };
      // Prevent duplicate IDs
      if (!this.state.stops.some((s) => s.id === closedStop.id)) {
        this.state.stops.push(closedStop);
      }
      this.state.activeStop = null;
    }

    this.state.status = TRIP_STATUS.IN_PROGRESS;
    return this.state;
  }

  confirmWaypointArrival(waypointId, timestampIso = new Date().toISOString()) {
    if (!waypointId) return false;
    if (this.state.waypointArrivals[waypointId]?.confirmed) {
      return false; // Prevent duplicate confirmation
    }
    this.state.waypointArrivals[waypointId] = {
      arrivedAt: timestampIso,
      confirmed: true
    };
    return true;
  }

  registerRefuel({
    litersAdded,
    pricePerLiter,
    totalCost,
    odometerKm,
    fullTank,
    stationName,
    timestamp
  }) {
    const fuelBefore = calculateFuelStatus({
      tankCapacityLiters: this.config.tankCapacityLiters,
      reserveLiters: this.config.reserveLiters,
      consumptionAvgKmL: this.state.consumptionAvgKmL || this.config.consumptionAvgKmL,
      consumptionConservativeKmL: this.config.consumptionConservativeKmL,
      recordedFuelLiters: this.state.recordedFuelLiters,
      distanceSinceLastRefuelKm: this.state.distanceSinceLastRefuelKm
    });

    const record = buildRefuelRecord({
      litersAdded,
      pricePerLiter: pricePerLiter ?? this.state.fuelPricePerLiter,
      totalCost,
      odometerKm,
      fullTank,
      stationName,
      timestamp,
      tankCapacityLiters: this.config.tankCapacityLiters,
      currentEstimatedFuelLiters: fuelBefore.fuelRemainingLiters
    });

    this.state.refuels.push(record);
    this.state.recordedFuelLiters = record.resultingFuelLiters;
    this.state.distanceSinceLastRefuelKm = 0;
    if (record.pricePerLiter > 0) {
      this.state.fuelPricePerLiter = record.pricePerLiter;
    }
    if (record.odometerKm != null && record.odometerKm > (this.state.currentOdometerKm || 0)) {
      this.state.currentOdometerKm = record.odometerKm;
    }

    // Attach refuel info to activeStop if currently paused
    if (this.state.activeStop) {
      this.state.activeStop.refuelId = record.id;
      this.state.activeStop.refuelSummary = `${record.litersAdded.toFixed(2)} L (${record.stationName})`;
    }

    return record;
  }

  completeStage1() {
    if (this.state.activeStage !== 1 || this.state.stage1Completed) {
      throw new Error('A Etapa 1 já foi concluída.');
    }
    if (
      this.state.status !== TRIP_STATUS.IN_PROGRESS &&
      this.state.status !== TRIP_STATUS.PAUSED
    ) {
      throw new Error('Inicie a viagem antes de concluir a Etapa 1.');
    }

    this.tickTimers();
    const nowIso = new Date().toISOString();
    this.confirmWaypointArrival('wp-s1-cravolandia', nowIso);

    this.state.stage1Completed = true;
    this.state.stage1Summary = {
      completedAt: nowIso,
      distanceRecordedKm: this.state.distanceRecordedKm,
      movingSeconds: this.state.movingSeconds,
      pausedSeconds: this.state.pausedSeconds,
      stopsCount: this.state.stops.length + (this.state.activeStop ? 1 : 0),
      refuelsCount: this.state.refuels.length
    };
    this.state.activeStage = 2;
    this.confirmWaypointArrival('wp-s2-cravolandia', nowIso);

    return this.state.stage1Summary;
  }

  completeTrip(routeBundle) {
    if (!this.canTransitionTo(TRIP_STATUS.COMPLETED)) {
      throw new Error('A viagem não está ativa para ser concluída.');
    }

    if (this.state.status === TRIP_STATUS.PAUSED && this.state.activeStop) {
      this.resumeTrip();
    } else {
      this.tickTimers();
    }

    const endedAt = new Date().toISOString();
    this.confirmWaypointArrival('wp-s2-salvador', endedAt);
    this.state.status = TRIP_STATUS.COMPLETED;
    this.state.endedAt = endedAt;

    return this.generateFinalReport(routeBundle);
  }

  applyLocationFix(fix, routeProjection, waypoints = []) {
    if (this.state.status !== TRIP_STATUS.IN_PROGRESS) {
      // Still update lastFix for map display without accumulating moving odometer
      this.state.lastFix = fix;
      return { nearbyWaypoint: null };
    }

    this.tickTimers();
    const delta = Math.max(0, fix.distanceDeltaKm || 0);
    this.state.distanceRecordedKm += delta;
    this.state.distanceSinceLastRefuelKm += delta;
    if (this.state.currentOdometerKm != null) {
      this.state.currentOdometerKm += delta;
    }
    if (fix.isSimulated) {
      this.state.isSimulationUsed = true;
    }
    if (fix.gapDetected) {
      this.state.gpsGaps.push({
        at: new Date(fix.timestamp).toISOString(),
        durationSec: Math.round((fix.gapDurationMs || 0) / 1000)
      });
    }

    const onCorridor =
      routeProjection &&
      Number.isFinite(routeProjection.routeKm) &&
      (routeProjection.distanceFromRouteKm == null || routeProjection.distanceFromRouteKm <= 5.0);

    if (onCorridor) {
      this.state.routeProgressKm = Math.max(this.state.routeProgressKm || 0, routeProjection.routeKm);
    }

    if (fix.speedKmh != null && Number.isFinite(fix.speedKmh)) {
      const clampedSpeed = Math.max(0, Math.min(GPS_LIMITS.MAX_SPEED_KMH, fix.speedKmh));
      this.state.currentSpeedKmh = clampedSpeed;
      if (clampedSpeed > (this.state.maxRecordedSpeedKmh || 0)) {
        this.state.maxRecordedSpeedKmh = clampedSpeed;
      }
      if (clampedSpeed >= 5) {
        this.state.smoothedSpeedKmh =
          this.state.smoothedSpeedKmh == null
            ? clampedSpeed
            : this.state.smoothedSpeedKmh * 0.65 + clampedSpeed * 0.35;
        this.state.speedSamplesCount = (this.state.speedSamplesCount || 0) + 1;
      }
    }

    this.state.lastFix = fix;

    // Proximity suggestion (does NOT auto-confirm stop)
    const nearbyWaypoint = waypoints.find((wp) => {
      if (wp.stage !== this.state.activeStage) return false;
      if (this.state.waypointArrivals[wp.id]?.confirmed) return false;
      return haversineKm(fix.lat, fix.lon, wp.lat, wp.lon) <= GPS_LIMITS.PROXIMITY_SUGGEST_KM;
    });

    return { nearbyWaypoint: nearbyWaypoint || null };
  }

  setTargetStation(stationId, isDetouring = false) {
    this.state.targetStationId = stationId;
    this.state.detouringToStation = Boolean(isDetouring);
  }

  clearStationDetour() {
    this.state.detouringToStation = false;
  }

  /**
   * Manually corrects traveled distance using the motorcycle's physical odometer
   * when iOS/Android background suspension causes GPS recording gaps.
   * Never fabricates GPS track points; preserves GPS vs Route vs Manual distinction.
   */
  correctOdometer(panelOdometerKm) {
    const panelVal = Number(panelOdometerKm);
    if (!Number.isFinite(panelVal) || panelVal < 0) {
      throw new Error('Informe uma quilometragem válida do painel.');
    }
    const baseStart = this.state.startOdometerKm ?? 0;
    if (panelVal < baseStart) {
      throw new Error(`O hodômetro informado (${panelVal} km) é menor que o inicial (${baseStart} km).`);
    }
    const manualDistance = panelVal - baseStart;
    const prevEffective = this.getDistanceBreakdown().effectiveDistanceKm;
    const extraKm = Math.max(0, manualDistance - prevEffective);

    this.state.manualOdometerKm = panelVal;
    this.state.manualDistanceOverrideKm = manualDistance;
    this.state.currentOdometerKm = panelVal;
    if (extraKm > 0) {
      this.state.distanceSinceLastRefuelKm += extraKm;
    }
    return this.getDistanceBreakdown();
  }

  getDistanceBreakdown() {
    const gpsRecordedKm = this.state.distanceRecordedKm || 0;
    const routeEstimatedKm = this.state.routeProgressKm || 0;
    const manualDistanceKm = this.state.manualDistanceOverrideKm;
    const effectiveDistanceKm =
      manualDistanceKm != null
        ? Math.max(manualDistanceKm, gpsRecordedKm)
        : Math.max(gpsRecordedKm, routeEstimatedKm);

    return {
      gpsRecordedKm,
      routeEstimatedKm,
      manualDistanceKm,
      effectiveDistanceKm
    };
  }

  generateFinalReport(routeBundle) {
    const totalSeconds = this.state.movingSeconds + this.state.pausedSeconds;
    const movingHours = this.state.movingSeconds / 3600;
    const breakdown = this.getDistanceBreakdown();
    const avgMovingSpeedKmh =
      movingHours > 0.01 ? breakdown.effectiveDistanceKm / movingHours : 0;

    const refuelStats = summarizeRefuels(this.state.refuels);
    const fuelConsumedTotal =
      breakdown.effectiveDistanceKm /
      Math.max(1, this.state.consumptionAvgKmL || this.config.consumptionAvgKmL);

    const actualConsumptionKmL =
      refuelStats.totalLiters > 0 && breakdown.effectiveDistanceKm > 0
        ? breakdown.effectiveDistanceKm / refuelStats.totalLiters
        : this.state.consumptionAvgKmL;

    return {
      id: this.state.id,
      tripName: this.config.tripName,
      motorcycle: this.config.motorcycle,
      startedAt: this.state.startedAt,
      endedAt: this.state.endedAt || new Date().toISOString(),
      plannedDistanceKm: routeBundle?.totalDistanceKm || 601.6,
      recordedDistanceKm: breakdown.effectiveDistanceKm,
      gpsRecordedKm: breakdown.gpsRecordedKm,
      routeEstimatedKm: breakdown.routeEstimatedKm,
      manualDistanceKm: breakdown.manualDistanceKm,
      totalSeconds,
      movingSeconds: this.state.movingSeconds,
      pausedSeconds: this.state.pausedSeconds,
      avgMovingSpeedKmh,
      stopsCount: this.state.stops.length,
      stops: [...this.state.stops],
      refuelsCount: refuelStats.count,
      refuels: [...this.state.refuels],
      estimatedFuelConsumedLiters: fuelConsumedTotal,
      averageConsumptionKmL: actualConsumptionKmL,
      totalFuelSpent: refuelStats.totalSpent,
      isSimulationUsed: this.state.isSimulationUsed
    };
  }
}

/**
 * Resolves the active calculation speed for ETA and route projections.
 * Before the ride starts (or before real movement begins), uses configured cruise speed (80 km/h).
 * Once IN_PROGRESS with live speed samples, recalculates the remaining route dynamically
 * from smoothed live GPS speed blended with moving trip average.
 */
export function computeLiveTravelSpeed({ tripState, config, effectiveDistanceKm = null }) {
  const referenceSpeedKmh = Math.max(10, Number(config?.cruiseSpeedKmh) || 80);
  const rawFixSpeed = tripState?.lastFix?.speedKmh;
  const currentSpeedKmh =
    rawFixSpeed != null && Number.isFinite(rawFixSpeed)
      ? Math.max(0, rawFixSpeed)
      : tripState?.currentSpeedKmh ?? null;

  const isSim = Boolean(tripState?.lastFix?.isSimulated || tripState?.isSimulationUsed);
  const movingHours = (tripState?.movingSeconds || 0) / 3600;
  const coveredKm =
    effectiveDistanceKm != null
      ? effectiveDistanceKm
      : Math.max(tripState?.distanceRecordedKm || 0, tripState?.routeProgressKm || 0);
  const averageMovingSpeedKmh =
    !isSim && movingHours >= 0.015 && coveredKm >= 0.3
      ? Math.min(150, coveredKm / movingHours)
      : null;

  if (tripState?.status !== TRIP_STATUS.IN_PROGRESS) {
    return {
      mode: 'planned',
      isUsingRealSpeed: false,
      currentSpeedKmh,
      smoothedSpeedKmh: tripState?.smoothedSpeedKmh ?? null,
      averageMovingSpeedKmh,
      effectiveSpeedKmh: referenceSpeedKmh,
      referenceSpeedKmh,
      label: `Ref. ${Math.round(referenceSpeedKmh)} km/h`
    };
  }

  const smoothed = tripState?.smoothedSpeedKmh;
  const liveSeed =
    smoothed != null && Number.isFinite(smoothed) && smoothed >= 5
      ? smoothed
      : currentSpeedKmh != null && currentSpeedKmh >= 5
        ? currentSpeedKmh
        : null;

  if (liveSeed != null) {
    const blended =
      averageMovingSpeedKmh != null && averageMovingSpeedKmh >= 5
        ? liveSeed * 0.65 + averageMovingSpeedKmh * 0.35
        : liveSeed;
    const effectiveSpeedKmh = Math.max(12, Math.round(blended * 10) / 10);
    return {
      mode: tripState?.lastFix?.isSimulated ? 'simulated_live' : 'live',
      isUsingRealSpeed: true,
      currentSpeedKmh,
      smoothedSpeedKmh: smoothed ?? liveSeed,
      averageMovingSpeedKmh,
      effectiveSpeedKmh,
      referenceSpeedKmh,
      label:
        currentSpeedKmh != null && currentSpeedKmh < 5
          ? `Parado • calc. ${Math.round(effectiveSpeedKmh)} km/h`
          : `Vel. real ${Math.round(effectiveSpeedKmh)} km/h`
    };
  }

  return {
    mode: 'awaiting_movement',
    isUsingRealSpeed: false,
    currentSpeedKmh,
    smoothedSpeedKmh: null,
    averageMovingSpeedKmh,
    effectiveSpeedKmh: referenceSpeedKmh,
    referenceSpeedKmh,
    label: `Aguardando mov. (ref. ${Math.round(referenceSpeedKmh)} km/h)`
  };
}
