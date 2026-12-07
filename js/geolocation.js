import { GPS_LIMITS } from './config.js';
import { calculateBearingDeg, getPointAtDistanceKm, haversineKm } from './utils.js';

/**
 * Validates incoming GPS fix against accuracy limits, stale timestamps,
 * and unrealistic teleportation jumps.
 */
export function filterGpsPosition(fix, lastValidFix, { allowCoarse = false } = {}) {
  if (!fix || typeof fix.lat !== 'number' || typeof fix.lon !== 'number') {
    return { accepted: false, reason: 'Coordenadas inválidas' };
  }

  const accuracy = typeof fix.accuracy === 'number' ? fix.accuracy : 999;
  const timestamp = fix.timestamp || Date.now();
  const maxAcc = allowCoarse
    ? GPS_LIMITS.MAX_DISPLAY_ACCURACY_M
    : GPS_LIMITS.MAX_ACCEPTABLE_ACCURACY_M;

  if (accuracy > maxAcc) {
    return {
      accepted: false,
      reason: `Precisão insuficiente (${Math.round(accuracy)} m)`
    };
  }

  if (!lastValidFix) {
    const firstSpeedKmh =
      fix.speedMs != null && Number.isFinite(fix.speedMs) && fix.speedMs >= 0
        ? Math.min(GPS_LIMITS.MAX_SPEED_KMH, fix.speedMs * 3.6)
        : fix.speedKmh ?? null;
    return {
      accepted: true,
      distanceDeltaKm: 0,
      computedSpeedKmh: firstSpeedKmh,
      headingDeg: fix.headingDeg ?? null,
      gapDetected: false
    };
  }

  const dtMs = timestamp - lastValidFix.timestamp;
  if (dtMs <= 0) {
    return { accepted: false, reason: 'Timestamp desatualizado' };
  }

  const distKm = haversineKm(lastValidFix.lat, lastValidFix.lon, fix.lat, fix.lon);
  const distM = distKm * 1000;
  const dtHours = dtMs / 3600000;
  const impliedSpeedKmh = dtHours > 0 ? distKm / dtHours : 0;

  if (impliedSpeedKmh > GPS_LIMITS.MAX_SPEED_KMH && distM > 80) {
    return {
      accepted: false,
      reason: `Salto de GPS descartado (${impliedSpeedKmh.toFixed(0)} km/h)`
    };
  }

  const gapDetected = dtMs > GPS_LIMITS.GAP_THRESHOLD_MS;

  // Estimate speed from consecutive valid positions if device doesn't report speed
  let speedKmh =
    fix.speedMs != null && Number.isFinite(fix.speedMs) && fix.speedMs >= 0
      ? Math.min(GPS_LIMITS.MAX_SPEED_KMH, fix.speedMs * 3.6)
      : null;
  if (speedKmh == null && dtMs >= 1500 && distM >= GPS_LIMITS.MIN_MOVEMENT_M) {
    speedKmh = Math.min(GPS_LIMITS.MAX_SPEED_KMH, impliedSpeedKmh);
  } else if (speedKmh == null && dtMs >= 4000 && distM < GPS_LIMITS.MIN_MOVEMENT_M) {
    speedKmh = 0;
  }

  // Heading fallback
  let headingDeg =
    fix.headingDeg != null && Number.isFinite(fix.headingDeg)
      ? fix.headingDeg
      : null;
  if (headingDeg == null && distM >= GPS_LIMITS.MIN_MOVEMENT_M) {
    headingDeg = calculateBearingDeg(lastValidFix.lat, lastValidFix.lon, fix.lat, fix.lon);
  }

  return {
    accepted: true,
    distanceDeltaKm: distM >= GPS_LIMITS.MIN_MOVEMENT_M ? distKm : 0,
    computedSpeedKmh: speedKmh,
    headingDeg,
    gapDetected,
    gapDurationMs: gapDetected ? dtMs : 0
  };
}

export class GeolocationManager {
  constructor({ onFix, onStatus, onError, onResume }) {
    this.onFix = onFix;
    this.onStatus = onStatus;
    this.onError = onError;
    this.onResume = onResume;
    this.watchId = null;
    this.lastValidFix = null;
    this.lastRawTimestamp = null;
    this.staleTimer = null;
    this.wakeLock = null;
    this.permissionState = 'prompt';
    this.hiddenAt = null;

    this._handleVisibilityChange = this._handleVisibilityChange.bind(this);
  }

  async checkPermission() {
    if (!('geolocation' in navigator)) {
      this.permissionState = 'unsupported';
      return 'unsupported';
    }
    if (navigator.permissions?.query) {
      try {
        const status = await navigator.permissions.query({ name: 'geolocation' });
        this.permissionState = status.state;
        status.onchange = () => {
          this.permissionState = status.state;
          this.onStatus?.({ permission: status.state });
        };
        return status.state;
      } catch {
        return 'prompt';
      }
    }
    return 'prompt';
  }

  start() {
    if (!('geolocation' in navigator)) {
      this.onError?.('Geolocalização não é suportada neste navegador.');
      return false;
    }
    if (this.watchId != null) return true;

    document.addEventListener('visibilitychange', this._handleVisibilityChange);

    this.onStatus?.({ state: 'searching', message: 'Buscando sinal GPS...' });

    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this._handlePosition(pos),
      (err) => this._handleGeoError(err),
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 12000
      }
    );

    this._resetStaleWatchdog();
    return true;
  }

  stop() {
    if (this.watchId != null && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (this.staleTimer) {
      clearInterval(this.staleTimer);
      this.staleTimer = null;
    }
    document.removeEventListener('visibilitychange', this._handleVisibilityChange);
    this.releaseWakeLock();
  }

  async requestWakeLock() {
    if (!('wakeLock' in navigator)) return false;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
      return true;
    } catch {
      return false;
    }
  }

  async releaseWakeLock() {
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {
        // ignore
      }
      this.wakeLock = null;
    }
  }

  _handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = Date.now();
    } else if (document.visibilityState === 'visible') {
      const elapsedHidden = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
      if (elapsedHidden > GPS_LIMITS.GAP_THRESHOLD_MS) {
        this.onStatus?.({
          state: 'gap',
          message:
            'O navegador ficou suspenso em segundo plano. Pode haver lacuna no registro contínuo do trajeto.'
        });
      }
      this.hiddenAt = null;
      this.onResume?.({ elapsedHiddenMs: elapsedHidden });
    }
  }

  getCurrentPositionOnce(timeoutMs = 7000) {
    return new Promise((resolve) => {
      if (!('geolocation' in navigator)) {
        this.onError?.('Geolocalização não é suportada neste navegador.');
        resolve(null);
        return;
      }
      this.onStatus?.({ state: 'searching', message: 'Buscando localização...' });

      const onSuccess = (pos) => {
        this._handlePosition(pos);
        resolve(this.lastValidFix);
      };

      navigator.geolocation.getCurrentPosition(
        onSuccess,
        (err) => {
          if (err.code === 1) {
            this._handleGeoError(err);
            resolve(null);
            return;
          }
          // Fallback to network/Wi-Fi coarse positioning if high-accuracy timed out or unavailable
          navigator.geolocation.getCurrentPosition(
            onSuccess,
            (fallbackErr) => {
              this._handleGeoError(fallbackErr);
              resolve(this.lastValidFix);
            },
            { enableHighAccuracy: false, maximumAge: 60000, timeout: 8000 }
          );
        },
        { enableHighAccuracy: true, maximumAge: 10000, timeout: timeoutMs }
      );
    });
  }

  _resetStaleWatchdog() {
    if (this.staleTimer) clearInterval(this.staleTimer);
    this.staleTimer = setInterval(() => {
      if (this.lastRawTimestamp && Date.now() - this.lastRawTimestamp > GPS_LIMITS.STALE_MS) {
        this.onStatus?.({
          state: 'stale',
          message: 'Sinal GPS sem atualização recente.'
        });
      }
    }, 10000);
  }

  _handlePosition(position) {
    const c = position.coords;
    this.lastRawTimestamp = position.timestamp || Date.now();

    const candidate = {
      lat: c.latitude,
      lon: c.longitude,
      accuracy: c.accuracy,
      speedMs: c.speed,
      headingDeg: c.heading,
      timestamp: this.lastRawTimestamp,
      isSimulated: false
    };

    const isCoarse = candidate.accuracy > GPS_LIMITS.MAX_ACCEPTABLE_ACCURACY_M;
    const verdict = filterGpsPosition(candidate, this.lastValidFix, { allowCoarse: true });
    if (!verdict.accepted) {
      this.onStatus?.({
        state: 'filtered',
        message: verdict.reason
      });
      return;
    }

    const hasReliableHardwareSpeed =
      candidate.speedMs != null &&
      Number.isFinite(candidate.speedMs) &&
      candidate.speedMs >= 0 &&
      candidate.accuracy <= 250;

    const validFix = {
      lat: candidate.lat,
      lon: candidate.lon,
      accuracy: candidate.accuracy,
      speedKmh: !isCoarse || hasReliableHardwareSpeed ? verdict.computedSpeedKmh : null,
      headingDeg: isCoarse ? null : verdict.headingDeg,
      timestamp: candidate.timestamp,
      distanceDeltaKm: isCoarse ? 0 : verdict.distanceDeltaKm,
      gapDetected: verdict.gapDetected,
      gapDurationMs: verdict.gapDurationMs,
      isCoarse,
      isSimulated: false
    };

    this.lastValidFix = validFix;
    this.onStatus?.({
      state: 'active',
      message: isCoarse
        ? `Localização aprox. (±${Math.round(c.accuracy)} m)`
        : `GPS ativo (±${Math.round(c.accuracy)} m)`
    });
    this.onFix?.(validFix);
  }

  _handleGeoError(err) {
    let msg = 'Erro desconhecido ao obter localização.';
    if (err.code === 1) {
      this.permissionState = 'denied';
      msg = 'Permissão de localização negada. Ative o GPS nas configurações do navegador.';
    } else if (err.code === 2) {
      msg = 'Localização indisponível no momento (sinal GPS fraco ou desligado).';
    } else if (err.code === 3) {
      msg = 'Tempo limite esgotado ao buscar o sinal GPS.';
    }
    this.onStatus?.({ state: 'error', permission: this.permissionState, message: msg });
    this.onError?.(msg);
  }
}

/**
 * Strictly opt-in Simulation Mode (OFF by default).
 * Steps along the actual OSRM polyline so all trip/fuel/station flows can be tested without traveling.
 */
export class SimulationController {
  constructor({ onSimulatedFix }) {
    this.onSimulatedFix = onSimulatedFix;
    this.active = false;
    this.timer = null;
    this.currentKm = 0;
    this.speedKmh = 72;
    this.routeBundle = null;
    this.lastPosition = null;
  }

  start(routeBundle, startKm = 0, speedKmh = 72) {
    if (!routeBundle?.available || !routeBundle.combinedCoords?.length) return false;
    this.stop();
    this.routeBundle = routeBundle;
    this.currentKm = startKm;
    this.speedKmh = speedKmh;
    this.active = true;

    const emitStep = () => {
      if (!this.active || !this.routeBundle?.available) return;
      const total = this.routeBundle.totalDistanceKm;
      const pt = getPointAtDistanceKm(
        this.routeBundle.combinedCoords,
        this.routeBundle.cumDistances,
        this.currentKm
      );
      if (!pt) return;

      const deltaKm = this.lastPosition
        ? haversineKm(this.lastPosition.lat, this.lastPosition.lon, pt.lat, pt.lon)
        : 0;
      const headingDeg = this.lastPosition
        ? calculateBearingDeg(this.lastPosition.lat, this.lastPosition.lon, pt.lat, pt.lon)
        : 0;

      this.lastPosition = pt;
      this.onSimulatedFix?.({
        lat: pt.lat,
        lon: pt.lon,
        accuracy: 8,
        speedKmh: this.speedKmh,
        headingDeg,
        timestamp: Date.now(),
        distanceDeltaKm: deltaKm,
        gapDetected: false,
        isSimulated: true
      });

      // Advance ~1.5 km per second of real-time simulation (accelerated test playback)
      this.currentKm = Math.min(total, this.currentKm + 1.5);
      if (this.currentKm >= total) {
        this.stop();
      }
    };

    emitStep();
    this.timer = setInterval(emitStep, 1000);
    return true;
  }

  jumpToKm(km) {
    if (!this.routeBundle?.available) return;
    this.currentKm = Math.max(0, Math.min(this.routeBundle.totalDistanceKm, km));
    const pt = getPointAtDistanceKm(
      this.routeBundle.combinedCoords,
      this.routeBundle.cumDistances,
      this.currentKm
    );
    if (pt) {
      const deltaKm = this.lastPosition
        ? haversineKm(this.lastPosition.lat, this.lastPosition.lon, pt.lat, pt.lon)
        : 0;
      this.lastPosition = pt;
      this.onSimulatedFix?.({
        lat: pt.lat,
        lon: pt.lon,
        accuracy: 8,
        speedKmh: this.speedKmh,
        headingDeg: 0,
        timestamp: Date.now(),
        distanceDeltaKm: deltaKm,
        gapDetected: false,
        isSimulated: true
      });
    }
  }

  stop() {
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
