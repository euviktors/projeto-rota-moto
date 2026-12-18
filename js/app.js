import {
  DEFAULT_CONFIG,
  STOP_REASONS,
  TRIP_STATUS,
  TRIP_STATUS_LABELS
} from './config.js';
import {
  calculateFuelStatus,
  compareConsumptionScenarios,
  FUEL_ALERT,
  summarizeRefuels
} from './fuel.js';
import { GeolocationManager, SimulationController } from './geolocation.js';
import { renderOfflinePrepHtml, renderRoutesHubHtml } from './hub-ui.js';
import {
  deriveShareStatus,
  LIVE_SHARE_NAME_KEY,
  LiveShareManager,
  motoSvg,
  SHARE_STATUS,
  SHARE_STATUS_COPY
} from './live-share.js';
import { TripMapController } from './map.js';
import {
  buildDynamicNavigationUrls,
  buildRoutePresets,
  generateAppleMapsURL,
  generateGoogleMapsURL,
  getPreferredExternalUrl,
  NAV_PROVIDERS,
  toCoordParam
} from './navigation.js';
import {
  buildAppleMapsLinksText,
  buildGeoJsonFromRoute,
  buildOfflineChecklistState,
  buildPlannedRouteGpx,
  buildStagesSummaryText,
  buildStationsContingencyText,
  OFFLINE_PACKAGE_CACHE_KEY,
  prepareAllOfflineData
} from './offline.js';
import {
  buildGpxXml,
  buildShareSummaryText,
  downloadTextFile,
  renderReportCardHtml
} from './reports.js';
import {
  enrichStationsWithNearbyServices,
  fetchPlacesInArea
} from './places.js';
import {
  estimateRemainingKmFromPosition,
  loadFullRoute
} from './routing.js';
import {
  enrichStationsWithRoute,
  evaluateAndFilterStations,
  fetchRoadDistanceToStation,
  loadStationsAlongRoute,
  mergeStations
} from './stations.js';
import { storage } from './storage.js';
import { buildTimelineItems, renderTimelineHtml } from './timeline.js';
import { computeLiveTravelSpeed, createInitialTripState, TripManager } from './trip.js';
import {
  escapeHtml,
  estimateMinutesAtSpeed,
  formatClock,
  formatCurrency,
  formatDateTime,
  formatDuration,
  formatElapsedSeconds,
  formatKm,
  formatLiters,
  haversineKm,
  parsePlannedDateTime
} from './utils.js';

const appState = {
  activeTab: 'dashboard',
  routeSubTab: 'timeline',
  guideDismissed: localStorage.getItem('fz15_guide_dismissed') === '1',
  config: storage.loadConfig(),
  baseItinerary: null,
  waypoints: [],
  priorityStations: [],
  routeBundle: null,
  stations: [],
  foodPlaces: [],
  lodgingPlaces: [],
  areaPoisLoading: false,
  stationFilter: 'all',
  stationsMessage: '',
  planner: storage.loadPlanner() || {
    extraStopsMinutes: {},
    overnightInCravolandia: false,
    preferredStationIds: []
  },
  trackPoints: [],
  nearbyPromptWp: null,
  tileIssueMessage: null,
  gpsStatus: { state: 'idle', message: 'Ativar localização' },
  gpsPermissionState: 'prompt',
  offlineChecklist: storage.loadOfflineChecklist() || {},
  offlinePackageSavedAt: null,
  simEnabled: false,
  latestReport: null,
  history: []
};

let tripManager = null;
let mapController = null;
let geoManager = null;
let simController = null;
let timerInterval = null;
let liveShare = null;

/* ---------------- Toast & Modal Helpers ---------------- */

function showToast(message, variant = 'blue', durationMs = 4000) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast ${variant}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}

function openModal(title, htmlContent, onBind) {
  const backdrop = document.getElementById('modal-backdrop');
  const titleEl = document.getElementById('modal-title');
  const bodyEl = document.getElementById('modal-body');
  if (!backdrop || !titleEl || !bodyEl) return;

  titleEl.textContent = title;
  bodyEl.innerHTML = htmlContent;
  backdrop.classList.remove('hidden');
  refreshIcons();
  onBind?.(bodyEl);
}

function closeModal() {
  document.getElementById('modal-backdrop')?.classList.add('hidden');
}

function refreshIcons() {
  if (typeof window.lucide !== 'undefined') {
    window.lucide.createIcons();
  }
}

/* ---------------- Theme & Network Status ---------------- */

function applyTheme(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', mode);
  appState.config.theme = mode;
  storage.saveConfig(appState.config);
}

function updateConnectivityBadge() {
  const badge = document.getElementById('connectivity-badge');
  const textEl = document.getElementById('connectivity-text');
  if (!badge || !textEl) return;

  const online = navigator.onLine;
  const gpsState = appState.gpsStatus?.state;
  const hasGpsFix = Boolean(tripManager?.getState()?.lastFix) || gpsState === 'active';
  const gpsUnavailable =
    gpsState === 'error' ||
    appState.gpsPermissionState === 'denied' ||
    appState.gpsPermissionState === 'unsupported';

  const isCompact = window.innerWidth < 640;
  badge.className = 'badge ';
  if (gpsUnavailable && !online) {
    badge.className += 'badge-red';
    badge.title = 'Sem internet e localização indisponível';
    textEl.textContent = isCompact ? 'Sem GPS' : 'Localização indisponível';
  } else if (!online && hasGpsFix) {
    badge.className += 'badge-amber';
    badge.title = 'Sem internet — GPS disponível';
    textEl.textContent = isCompact ? 'Offline • GPS' : 'Sem internet — GPS disponível';
  } else if (!online) {
    badge.className += 'badge-amber';
    badge.title = 'Sem internet — aguardando GPS';
    textEl.textContent = isCompact ? 'Offline' : 'Sem internet — aguardando GPS';
  } else if (gpsUnavailable) {
    badge.className += 'badge-red';
    badge.title = 'Localização indisponível';
    textEl.textContent = isCompact ? 'Sem GPS' : 'Localização indisponível';
  } else {
    badge.className += 'badge-green';
    badge.title = 'Online';
    textEl.textContent = 'Online';
  }
}

/* ---------------- Telemetry Snapshot ---------------- */

function getComputedSnapshot() {
  const trip = tripManager.getState();
  const cfg = appState.config;
  const totalPlannedKm = appState.routeBundle?.available ? appState.routeBundle.totalDistanceKm : null;
  const totalPlannedMin = appState.routeBundle?.available ? appState.routeBundle.totalDurationMin : null;

  const distanceBreakdown = tripManager.getDistanceBreakdown();
  const effectiveCoveredKm =
    trip.status === TRIP_STATUS.NOT_STARTED ? 0 : distanceBreakdown.effectiveDistanceKm;

  const remainingKm = totalPlannedKm != null ? Math.max(0, totalPlannedKm - effectiveCoveredKm) : null;
  const progressPct =
    totalPlannedKm != null && totalPlannedKm > 0
      ? Math.min(100, Math.max(0, (effectiveCoveredKm / totalPlannedKm) * 100))
      : 0;

  const userLat = trip.lastFix?.lat ?? appState.waypoints[0]?.lat ?? null;
  const userLon = trip.lastFix?.lon ?? appState.waypoints[0]?.lon ?? null;

  const tempFuel = calculateFuelStatus({
    tankCapacityLiters: cfg.tankCapacityLiters,
    reserveLiters: cfg.reserveLiters,
    consumptionAvgKmL: trip.consumptionAvgKmL || cfg.consumptionAvgKmL,
    consumptionConservativeKmL: cfg.consumptionConservativeKmL,
    recordedFuelLiters: trip.recordedFuelLiters,
    distanceSinceLastRefuelKm: trip.distanceSinceLastRefuelKm
  });

  const filteredStations = evaluateAndFilterStations({
    stations: appState.stations,
    userLat,
    userLon,
    currentRouteKm: trip.routeProgressKm || 0,
    safeRangeKm: tempFuel.safeRangeKm,
    maxDetourKm: cfg.maxStationDetourKm,
    recommendedMinKm: cfg.recommendedRefuelMinKm,
    recommendedMaxKm: cfg.recommendedRefuelMaxKm,
    distanceSinceLastRefuelKm: trip.distanceSinceLastRefuelKm,
    preferredStationIds: appState.planner.preferredStationIds || [],
    filter: appState.stationFilter
  });

  const filteredById = new Map(filteredStations.map((s) => [s.id, s]));
  const mapStations = (appState.stations || []).map((s) => {
    const existing = filteredById.get(s.id);
    if (existing) return existing;
    return {
      ...s,
      distanceFromUserKm:
        userLat != null && userLon != null ? haversineKm(userLat, userLon, s.lat, s.lon) : null,
      aheadKm: s.routeKm != null ? s.routeKm - (trip.routeProgressKm || 0) : null,
      preferred: (appState.planner.preferredStationIds || []).includes(s.id),
      recommended: false
    };
  });

  const aheadStations = evaluateAndFilterStations({
    stations: appState.stations,
    userLat,
    userLon,
    currentRouteKm: trip.routeProgressKm || 0,
    safeRangeKm: tempFuel.safeRangeKm,
    maxDetourKm: cfg.maxStationDetourKm,
    recommendedMinKm: cfg.recommendedRefuelMinKm,
    recommendedMaxKm: cfg.recommendedRefuelMaxKm,
    distanceSinceLastRefuelKm: trip.distanceSinceLastRefuelKm,
    preferredStationIds: appState.planner.preferredStationIds || [],
    filter: 'ahead'
  });

  const targetStation =
    appState.stations.find((s) => s.id === trip.targetStationId) || aheadStations[0] || null;
  const distToNextStation =
    targetStation?.aheadKm != null
      ? Math.max(0, targetStation.aheadKm)
      : targetStation?.distanceFromUserKm ?? null;

  const fuel = calculateFuelStatus({
    tankCapacityLiters: cfg.tankCapacityLiters,
    reserveLiters: cfg.reserveLiters,
    consumptionAvgKmL: trip.consumptionAvgKmL || cfg.consumptionAvgKmL,
    consumptionConservativeKmL: cfg.consumptionConservativeKmL,
    recordedFuelLiters: trip.recordedFuelLiters,
    distanceSinceLastRefuelKm: trip.distanceSinceLastRefuelKm,
    distanceToNextStationKm: distToNextStation
  });

  const speedInfo = computeLiveTravelSpeed({
    tripState: trip,
    config: cfg,
    effectiveDistanceKm: effectiveCoveredKm
  });

  const timelineItems = buildTimelineItems({
    waypoints: appState.waypoints,
    routeBundle: appState.routeBundle,
    tripState: trip,
    config: cfg,
    plannerOptions: appState.planner,
    liveSpeedInfo: speedInfo
  });

  const nextWp =
    timelineItems.find((i) => i.status === 'next' || i.status === 'active') ||
    timelineItems.find((i) => i.stage === trip.activeStage && i.status !== 'done') ||
    timelineItems[timelineItems.length - 1];

  const remainingRideMinutes = estimateMinutesAtSpeed(remainingKm, speedInfo.effectiveSpeedKmh);

  const baseNow =
    trip.status === TRIP_STATUS.NOT_STARTED
      ? parsePlannedDateTime(cfg.plannedDate, cfg.departureTime) || new Date()
      : new Date();
  const etaArrival =
    remainingRideMinutes != null
      ? new Date(baseNow.getTime() + remainingRideMinutes * 60000)
      : null;

  const routePresets = buildRoutePresets({
    waypoints: appState.waypoints,
    routeBundle: appState.routeBundle,
    stations: appState.stations,
    config: cfg,
    currentLocation: trip.lastFix
  });

  const dynamicNav = buildDynamicNavigationUrls({
    tripState: trip,
    waypoints: appState.waypoints,
    currentLocation: trip.lastFix,
    targetStation
  });

  const offlineChecklist = buildOfflineChecklistState({
    savedChecklist: appState.offlineChecklist,
    routeBundle: appState.routeBundle,
    presets: routePresets,
    stations: appState.stations,
    gpsPermissionState: appState.gpsPermissionState
  });

  return {
    trip,
    cfg,
    totalPlannedKm,
    totalPlannedMin,
    distanceBreakdown,
    effectiveCoveredKm,
    remainingKm,
    progressPct,
    fuel,
    filteredStations,
    mapStations,
    aheadStations,
    targetStation,
    distToNextStation,
    timelineItems,
    nextWp,
    speedInfo,
    remainingRideMinutes,
    etaArrival,
    routePresets,
    dynamicNav,
    offlineChecklist
  };
}

/* ---------------- Renderers ---------------- */

function renderHeaderStatus() {
  const trip = tripManager.getState();
  const badge = document.getElementById('trip-status-badge');
  if (badge) {
    const isCompact = window.innerWidth < 640;
    const fullLabel = TRIP_STATUS_LABELS[trip.status] || 'Não iniciada';
    badge.textContent =
      isCompact && trip.status === TRIP_STATUS.IN_PROGRESS ? 'Em viagem' : fullLabel;
    badge.className = 'badge ';
    if (trip.status === TRIP_STATUS.IN_PROGRESS) badge.className += 'badge-green';
    else if (trip.status === TRIP_STATUS.PAUSED) badge.className += 'badge-amber';
    else if (trip.status === TRIP_STATUS.COMPLETED) badge.className += 'badge-blue';
    else badge.className += 'badge-neutral';
  }

  const simBadge = document.getElementById('sim-badge');
  if (simBadge) {
    simBadge.classList.toggle('hidden', !appState.simEnabled);
  }
}

function renderDashboard(snap) {
  const el = document.getElementById('view-dashboard');
  if (!el) return;
  const {
    trip,
    cfg,
    totalPlannedKm,
    distanceBreakdown,
    effectiveCoveredKm,
    remainingKm,
    progressPct,
    fuel,
    nextWp,
    speedInfo,
    etaArrival,
    remainingRideMinutes,
    targetStation
  } = snap;

  const isNotStarted = trip.status === TRIP_STATUS.NOT_STARTED;
  const isRunning = trip.status === TRIP_STATUS.IN_PROGRESS;
  const isPaused = trip.status === TRIP_STATUS.PAUSED;
  const isCompleted = trip.status === TRIP_STATUS.COMPLETED;

  const fuelAlertClass =
    fuel.alertLevel === FUEL_ALERT.CRITICAL
      ? 'banner-red'
      : fuel.alertLevel === FUEL_ALERT.WARNING
        ? 'banner-amber'
        : 'banner-green';

  const routeWarningsHtml = (appState.routeBundle?.warnings || [])
    .map(
      (w) => `
      <div class="banner banner-amber">
        <i data-lucide="alert-triangle"></i>
        <span>${escapeHtml(w)}</span>
      </div>`
    )
    .join('');

  const gapBannerHtml =
    trip.gpsGaps?.length > 0
      ? `<div class="banner banner-amber">
           <i data-lucide="alert-circle"></i>
           <span style="flex:1;">Lacuna no GPS detectada. Você pode corrigir a distância usando o hodômetro da moto.</span>
           <button id="btn-dash-fix-odo-banner" class="btn btn-sm btn-secondary" type="button">Corrigir</button>
         </div>`
      : '';

  const proximityBannerHtml = appState.nearbyPromptWp
    ? `<div class="banner banner-blue">
         <i data-lucide="map-pin"></i>
         <div style="flex:1;">
           <strong>Você chegou em ${escapeHtml(appState.nearbyPromptWp.shortName)}?</strong><br>
           <span>Toque para registrar a passagem no roteiro.</span>
         </div>
         <button class="btn btn-sm btn-primary js-confirm-nearby" data-wp-id="${escapeHtml(appState.nearbyPromptWp.id)}" type="button">
           Confirmar
         </button>
       </div>`
    : '';

  const onboardingHtml =
    isNotStarted && !appState.guideDismissed
      ? `<div class="guide-card">
           <div class="section-header" style="margin-bottom:2px;">
             <strong style="font-size:0.88rem;">Como usar em 3 passos simples</strong>
             <div style="display:flex;gap:4px;">
               <button id="btn-open-tutorial-card" class="btn btn-sm btn-secondary" type="button" style="min-height:28px;padding:2px 10px;">Ver tutorial</button>
               <button id="btn-dismiss-guide" class="btn btn-sm btn-ghost" type="button" style="min-height:28px;padding:2px 8px;">Entendi</button>
             </div>
           </div>
           <div class="guide-steps">
             <div class="guide-step"><span class="guide-num">1</span><span>Antes de sair, toque em <strong>Modo offline</strong> abaixo para salvar rota e postos no celular.</span></div>
             <div class="guide-step"><span class="guide-num">2</span><span>Quando pegar a moto em Itabuna, toque em <strong>INICIAR VIAGEM</strong> e informe tanque e hodômetro.</span></div>
             <div class="guide-step"><span class="guide-num">3</span><span>Para guiar pelo iPhone sem sair da BR-101/BR-420 (Laje e Mutuípe), use <strong>Abrir Apple Maps</strong>.</span></div>
           </div>
         </div>`
      : '';

  let primaryActionsHtml = '';
  if (isNotStarted) {
    primaryActionsHtml = `
      <button id="btn-dash-start" class="btn btn-lg btn-primary" type="button" style="width:100%;">
        <i data-lucide="play"></i>
        INICIAR VIAGEM
      </button>
    `;
  } else if (isRunning) {
    primaryActionsHtml = `
      <div class="action-stack">
        <button id="btn-dash-apple-gps" class="btn btn-lg btn-primary" type="button" style="width:100%;">
          <i data-lucide="navigation"></i>
          ABRIR GPS NO IPHONE (APPLE MAPS)
        </button>
        ${
          trip.detouringToStation
            ? `<button id="btn-dash-resume-original" class="btn btn-success" type="button">
                 <i data-lucide="corner-up-left"></i>
                 RETOMAR ROTA ORIGINAL
               </button>`
            : ''
        }
        <div class="action-row">
          <button id="btn-dash-stop" class="btn btn-warning" type="button">
            <i data-lucide="pause"></i>
            Confirmar Parada
          </button>
          <button id="btn-dash-refuel" class="btn btn-secondary" type="button">
            <i data-lucide="fuel"></i>
            Abastecer
          </button>
        </div>
        ${
          trip.activeStage === 1 && !trip.stage1Completed
            ? `<button id="btn-dash-complete-stage" class="btn btn-success" type="button">
                 <i data-lucide="flag"></i>
                 Concluir Etapa 1 (Cravolândia)
               </button>`
            : `<button id="btn-dash-complete-trip" class="btn btn-success" type="button">
                 <i data-lucide="check-circle-2"></i>
                 Concluir Viagem (Salvador)
               </button>`
        }
      </div>
    `;
  } else if (isPaused) {
    primaryActionsHtml = `
      <div class="action-stack">
        <div class="banner banner-amber">
          <i data-lucide="pause-circle"></i>
          <div>
            <strong>Viagem pausada: ${escapeHtml(trip.activeStop?.reasonLabel || 'Parada')}</strong><br>
            <span>Desde ${formatClock(trip.activeStop?.startedAt)} • Deslocamento pausado</span>
          </div>
        </div>
        <div class="action-row">
          <button id="btn-dash-resume" class="btn btn-primary" type="button">
            <i data-lucide="play"></i>
            Retomar Viagem
          </button>
          <button id="btn-dash-refuel" class="btn btn-secondary" type="button">
            <i data-lucide="fuel"></i>
            Abastecer
          </button>
        </div>
        <button id="btn-dash-apple-gps" class="btn btn-secondary" type="button">
          <i data-lucide="navigation"></i>
          ABRIR GPS NO IPHONE
        </button>
        ${
          trip.detouringToStation
            ? `<button id="btn-dash-resume-original" class="btn btn-success" type="button">RETOMAR ROTA ORIGINAL</button>`
            : ''
        }
        ${
          trip.activeStage === 1 && !trip.stage1Completed
            ? `<button id="btn-dash-complete-stage" class="btn btn-success" type="button">Concluir Etapa 1 (Cravolândia)</button>`
            : `<button id="btn-dash-complete-trip" class="btn btn-danger" type="button">Concluir Viagem</button>`
        }
      </div>
    `;
  } else if (isCompleted) {
    primaryActionsHtml = `
      <div class="action-row">
        <button id="btn-dash-view-report" class="btn btn-primary" type="button">
          <i data-lucide="file-text"></i>
          Ver Relatório Final
        </button>
        <button id="btn-dash-reset" class="btn btn-secondary" type="button">
          <i data-lucide="rotate-ccw"></i>
          Novo Planejamento
        </button>
      </div>
    `;
  }

  el.innerHTML = `
    <div class="view-container">
      ${onboardingHtml}
      ${proximityBannerHtml}
      ${gapBannerHtml}
      ${routeWarningsHtml}

      <div class="hero-trip-card">
        <div class="hero-top">
          <div>
            <h1 class="hero-greeting">${isNotStarted ? 'Itabuna → Cravolândia → Salvador' : `Etapa ${trip.activeStage}: rumo a ${trip.activeStage === 1 ? 'Cravolândia' : 'Salvador'}`}</h1>
            <p class="hero-meta">
              ${escapeHtml(cfg.motorcycle)} • ${escapeHtml(cfg.plannedDate)} • Rota segura BR-101 / BR-420
            </p>
          </div>
          <span class="badge ${trip.activeStage === 1 ? 'badge-blue' : 'badge-green'}">
            Etapa ${trip.activeStage}/2
          </span>
        </div>

        <div>
          <div style="display:flex;justify-content:space-between;font-size:0.78rem;margin-bottom:6px;">
            <span class="text-muted">Progresso da viagem</span>
            <strong class="tabular-nums">${progressPct.toFixed(1)}%</strong>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${progressPct >= 99 ? 'green' : ''}" style="width:${progressPct.toFixed(1)}%"></div>
          </div>
        </div>

        <div class="metrics-grid">
          <div class="metric-tile">
            <span class="metric-label">Distância restante</span>
            <span class="metric-value">${remainingKm != null ? formatKm(remainingKm) : 'Calculando...'}</span>
            <span class="metric-sub">${totalPlannedKm != null ? 'Total ' + formatKm(totalPlannedKm) : 'Consultando OSRM'}</span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Já percorrida</span>
            <span class="metric-value">${formatKm(effectiveCoveredKm)}</span>
            <span class="metric-sub">
              ${isNotStarted ? 'Aguardando saída' : `GPS ${formatKm(distanceBreakdown.gpsRecordedKm)} • Rota ${formatKm(distanceBreakdown.routeEstimatedKm)}${distanceBreakdown.manualDistanceKm != null ? ` • Manual ${formatKm(distanceBreakdown.manualDistanceKm)}` : ''}`}
            </span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Chegada prevista</span>
            <span class="metric-value">${formatClock(etaArrival)}</span>
            <span class="metric-sub">${
              speedInfo?.isUsingRealSpeed
                ? `${formatDuration(remainingRideMinutes)} • ${escapeHtml(speedInfo.label)}${speedInfo.currentSpeedKmh != null ? ` (atual ${Math.round(speedInfo.currentSpeedKmh)} km/h)` : ''}`
                : `${formatDuration(remainingRideMinutes)} a ${Math.round(cfg.cruiseSpeedKmh || 80)} km/h`
            }</span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Autonomia</span>
            <span class="metric-value">${Math.round(fuel.rangeKm)} km</span>
            <span class="metric-sub">Segura: ${Math.round(fuel.safeRangeKm)} km</span>
          </div>
        </div>

        ${
          isRunning || isPaused
            ? `<div style="display:flex;justify-content:flex-end;">
                 <button id="btn-dash-correct-odo" class="btn btn-sm btn-ghost" type="button">
                   <i data-lucide="gauge" width="14" height="14"></i>
                   Corrigir hodômetro
                 </button>
               </div>`
            : ''
        }

        ${primaryActionsHtml}
      </div>

      <!-- 4 Ações Rápidas -->
      <div class="quick-actions-grid" aria-label="Ações rápidas">
        <button id="qa-apple-maps" class="quick-action-btn primary" type="button">
          <div class="quick-action-icon"><i data-lucide="navigation" width="18" height="18"></i></div>
          <div>
            <div class="quick-action-title">Abrir Apple Maps</div>
            <div class="quick-action-sub">Navegação no iPhone</div>
          </div>
        </button>
        <button id="qa-ready-routes" class="quick-action-btn" type="button">
          <div class="quick-action-icon"><i data-lucide="compass" width="18" height="18"></i></div>
          <div>
            <div class="quick-action-title">Rotas prontas</div>
            <div class="quick-action-sub">Trechos 1, 2 e Etapas</div>
          </div>
        </button>
        <button id="qa-stations" class="quick-action-btn" type="button">
          <div class="quick-action-icon"><i data-lucide="fuel" width="18" height="18"></i></div>
          <div>
            <div class="quick-action-title">Postos de gasolina</div>
            <div class="quick-action-sub">Na BR-101 e BR-420</div>
          </div>
        </button>
        <button id="qa-offline-prep" class="quick-action-btn" type="button">
          <div class="quick-action-icon"><i data-lucide="download-cloud" width="18" height="18"></i></div>
          <div>
            <div class="quick-action-title">Modo offline</div>
            <div class="quick-action-sub">Salvar dados + checklist</div>
          </div>
        </button>
      </div>

      <div class="dashboard-columns">
        <div class="surface-card">
          <div class="section-header">
            <div>
              <h2 class="section-title">Combustível</h2>
              <p class="section-subtitle">${formatLiters(fuel.fuelRemainingLiters)} (${fuel.tankPercent.toFixed(0)}%) • ${fuel.consumptionAvgKmL} km/L</p>
            </div>
            <button id="btn-dash-go-fuel" class="btn btn-sm btn-secondary" type="button">Postos</button>
          </div>
          <div class="banner ${fuelAlertClass}">
            <i data-lucide="fuel"></i>
            <span>${escapeHtml(fuel.alertMessage)}</span>
          </div>
        </div>

        <div class="surface-card">
          <div class="section-header">
            <div>
              <h2 class="section-title">Próxima Parada</h2>
              <p class="section-subtitle">${escapeHtml(nextWp?.shortName || 'Itabuna')} • ${escapeHtml(nextWp?.highway || '')}</p>
            </div>
            <button id="btn-dash-go-map" class="btn btn-sm btn-secondary" type="button">Ver Mapa</button>
          </div>
          <div style="font-size:0.84rem;color:var(--text-secondary);">
            <div><strong>Posto à frente:</strong> ${escapeHtml(targetStation?.name || 'Consultar na aba Combustível')}</div>
            ${targetStation?.aheadKm != null ? `<div style="margin-top:3px;">Distância na rota: <strong>${formatKm(targetStation.aheadKm)}</strong></div>` : ''}
          </div>
        </div>
      </div>

      <p style="font-size:0.74rem;color:var(--text-muted);text-align:center;padding:4px 8px;">
        Segurança: nunca interaja com o celular enquanto estiver pilotando.
      </p>
    </div>
  `;

  document.getElementById('btn-open-tutorial-card')?.addEventListener('click', () => openHelpModal(0));

  document.getElementById('btn-dismiss-guide')?.addEventListener('click', () => {
    appState.guideDismissed = true;
    localStorage.setItem('fz15_guide_dismissed', '1');
    renderDashboard(getComputedSnapshot());
    refreshIcons();
  });

  document.getElementById('qa-apple-maps')?.addEventListener('click', () => openAppleMapsDynamic());
  document.getElementById('qa-ready-routes')?.addEventListener('click', () => {
    appState.routeSubTab = 'presets';
    switchTab('route');
  });
  document.getElementById('qa-stations')?.addEventListener('click', () => switchTab('fuel'));
  document.getElementById('qa-offline-prep')?.addEventListener('click', openOfflinePrepModal);

  document.getElementById('btn-dash-start')?.addEventListener('click', openStartTripModal);
  document.getElementById('btn-dash-apple-gps')?.addEventListener('click', () => openAppleMapsDynamic());
  document.getElementById('btn-dash-resume-original')?.addEventListener('click', handleResumeOriginalRoute);
  document.getElementById('btn-dash-stop')?.addEventListener('click', openStopModal);
  document.getElementById('btn-dash-resume')?.addEventListener('click', handleResumeTrip);
  document.getElementById('btn-dash-refuel')?.addEventListener('click', () => openRefuelModal());
  document.getElementById('btn-dash-complete-stage')?.addEventListener('click', handleCompleteStage1);
  document.getElementById('btn-dash-complete-trip')?.addEventListener('click', handleCompleteTrip);
  document.getElementById('btn-dash-view-report')?.addEventListener('click', () => switchTab('history'));
  document.getElementById('btn-dash-reset')?.addEventListener('click', handleResetTrip);
  document.getElementById('btn-dash-go-fuel')?.addEventListener('click', () => switchTab('fuel'));
  document.getElementById('btn-dash-go-map')?.addEventListener('click', () => switchTab('map'));
  document.getElementById('btn-dash-correct-odo')?.addEventListener('click', openOdometerCorrectionModal);
  document.getElementById('btn-dash-fix-odo-banner')?.addEventListener('click', openOdometerCorrectionModal);

  el.querySelector('.js-confirm-nearby')?.addEventListener('click', (e) => {
    const wpId = e.currentTarget.dataset.wpId;
    if (tripManager.confirmWaypointArrival(wpId)) {
      appState.nearbyPromptWp = null;
      persistAndRender();
      showToast('Chegada confirmada no roteiro!', 'green');
    }
  });
}

function renderMapSheet(snap) {
  const { trip, remainingKm, etaArrival, fuel, nextWp, targetStation, speedInfo } = snap;
  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  setText('sheet-next-dest', `Próximo: ${nextWp?.shortName || 'Salvador'}`);
  setText(
    'sheet-stage-label',
    `Etapa ${trip.activeStage} • ${trip.activeStage === 1 ? 'Itabuna → Cravolândia' : 'Cravolândia → Salvador'}`
  );
  setText('sheet-rem-km', formatKm(remainingKm, 0));
  setText('sheet-eta', formatClock(etaArrival));
  const liveSpeed = speedInfo?.currentSpeedKmh;
  setText('sheet-speed', liveSpeed != null ? `${Math.round(liveSpeed)} km/h` : '-- km/h');

  const speedoEl = document.getElementById('waze-speedometer');
  const speedoValEl = document.getElementById('speedo-val');
  const speedoArcEl = document.getElementById('speedo-arc');
  const speedoRefEl = document.getElementById('speedo-ref-badge');
  const speedoModeEl = document.getElementById('speedo-mode-pill');
  if (speedoEl && speedoValEl && speedoArcEl && speedoRefEl && speedoModeEl) {
    const refKmh = Math.round(speedInfo?.referenceSpeedKmh || 80);
    speedoRefEl.textContent = String(refKmh);
    const hasSpeed = liveSpeed != null && Number.isFinite(liveSpeed);
    speedoValEl.textContent = hasSpeed ? String(Math.round(liveSpeed)) : '--';
    const arcMax = 163.36;
    const ratio = hasSpeed ? Math.min(1, Math.max(0, liveSpeed / 140)) : 0;
    speedoArcEl.setAttribute('stroke-dasharray', `${(ratio * arcMax).toFixed(1)} 170`);

    speedoEl.classList.toggle('speedo-live', Boolean(speedInfo?.isUsingRealSpeed));
    speedoEl.classList.toggle('speedo-warn', hasSpeed && liveSpeed > refKmh && liveSpeed <= refKmh + 8);
    speedoEl.classList.toggle('speedo-over', hasSpeed && liveSpeed > refKmh + 8);
    speedoModeEl.textContent = speedInfo?.isUsingRealSpeed
      ? `Calc. ${Math.round(speedInfo.effectiveSpeedKmh)}`
      : trip.status === TRIP_STATUS.IN_PROGRESS
        ? 'Aguard. GPS'
        : `Ref. ${refKmh}`;
  }
  requestAnimationFrame(positionSpeedometer);
  setText('sheet-range', `${Math.round(fuel.rangeKm)} km`);
  setText(
    'sheet-next-station',
    targetStation
      ? `${targetStation.name} (${targetStation.aheadKm != null ? formatKm(targetStation.aheadKm, 1) : '--'})`
      : 'Nenhum posto à frente'
  );

  const quickBtn = document.getElementById('btn-sheet-quick-action');
  const stopBtn = document.getElementById('btn-sheet-stop');
  const appleGpsBtn = document.getElementById('btn-sheet-apple-gps');
  const resumeOriginalBtn = document.getElementById('btn-sheet-resume-original');
  const finishBtn = document.getElementById('btn-sheet-finish');
  const isActiveOrPaused =
    trip.status === TRIP_STATUS.IN_PROGRESS || trip.status === TRIP_STATUS.PAUSED;

  appleGpsBtn?.classList.toggle('hidden', !isActiveOrPaused);
  resumeOriginalBtn?.classList.toggle('hidden', !(isActiveOrPaused && trip.detouringToStation));
  finishBtn?.classList.toggle('hidden', !isActiveOrPaused);

  if (quickBtn && stopBtn) {
    if (trip.status === TRIP_STATUS.NOT_STARTED) {
      quickBtn.textContent = 'Iniciar';
      quickBtn.className = 'btn btn-sm btn-primary';
      stopBtn.classList.add('hidden');
    } else if (trip.status === TRIP_STATUS.IN_PROGRESS) {
      quickBtn.textContent = 'Confirmar parada';
      quickBtn.className = 'btn btn-sm btn-warning';
      stopBtn.classList.remove('hidden');
      stopBtn.textContent = trip.activeStage === 1 ? 'Concluir Etapa 1' : 'Finalizar';
    } else if (trip.status === TRIP_STATUS.PAUSED) {
      quickBtn.textContent = 'Retomar viagem';
      quickBtn.className = 'btn btn-sm btn-success';
      stopBtn.classList.add('hidden');
    } else {
      quickBtn.textContent = 'Relatório';
      quickBtn.className = 'btn btn-sm btn-secondary';
      stopBtn.classList.add('hidden');
    }
  }

  const gpsText = document.getElementById('map-gps-text');
  if (gpsText) {
    gpsText.textContent = appState.simEnabled
      ? 'SIMULAÇÃO ATIVA (não é GPS real)'
      : appState.gpsStatus.message;
  }

  const surfText = document.getElementById('map-surface-text');
  if (surfText) {
    if (appState.tileIssueMessage) {
      surfText.textContent = 'Mapa offline / cache local';
    } else if (!appState.routeBundle?.available) {
      surfText.textContent = 'Rota OSRM indisponível';
    } else {
      surfText.textContent = 'BR-101 / BR-420 via Laje e Mutuípe';
    }
  }

  if (mapController?.map) {
    mapController.renderRoute(appState.routeBundle, trip.routeProgressKm || 0, trip.activeStage);
    mapController.renderWaypoints(appState.waypoints, trip.waypointArrivals);
    mapController.renderStops(trip.stops);
    mapController.renderStations(snap.mapStations, trip.targetStationId);
    mapController.renderPlaces(appState.foodPlaces, appState.lodgingPlaces);
    if (trip.lastFix) {
      mapController.updateUserPosition(
        trip.lastFix,
        appState.trackPoints.map((p) => [p.lat, p.lon])
      );
    }
  }

  const foodBtn = document.getElementById('btn-map-food');
  if (foodBtn && mapController) {
    foodBtn.classList.toggle('active', Boolean(mapController.showFood));
    const span = foodBtn.querySelector('span');
    if (span) {
      span.textContent = appState.foodPlaces.length ? `Comer (${appState.foodPlaces.length})` : 'Comer';
    }
  }
  const lodgingBtn = document.getElementById('btn-map-lodging');
  if (lodgingBtn && mapController) {
    lodgingBtn.classList.toggle('active', Boolean(mapController.showLodging));
    const span = lodgingBtn.querySelector('span');
    if (span) {
      span.textContent = appState.lodgingPlaces.length
        ? `Dormir (${appState.lodgingPlaces.length})`
        : 'Dormir';
    }
  }
  const searchAreaBtn = document.getElementById('btn-map-search-area');
  if (searchAreaBtn) {
    searchAreaBtn.disabled = Boolean(appState.areaPoisLoading);
    const span = searchAreaBtn.querySelector('span');
    if (span) {
      span.textContent = appState.areaPoisLoading ? 'Buscando...' : 'Buscar área';
    }
  }
}

function positionSpeedometer() {
  const speedoEl = document.getElementById('waze-speedometer');
  const sheetEl = document.getElementById('map-bottom-sheet');
  if (!speedoEl) return;
  if (sheetEl && window.innerWidth < 960) {
    const sheetHeight = sheetEl.offsetHeight || (sheetEl.classList.contains('collapsed') ? 90 : 235);
    speedoEl.style.bottom = `${sheetHeight + 22}px`;
  } else {
    speedoEl.style.bottom = '';
  }
}

function renderRouteAndPlanner(snap) {
  const el = document.getElementById('view-route');
  if (!el) return;
  const { cfg, totalPlannedKm, timelineItems, trip, routePresets } = snap;
  const sub = appState.routeSubTab || 'timeline';

  const segBarHtml = `
    <div class="segmented-control" role="tablist" aria-label="Seções do roteiro">
      <button class="seg-btn js-route-sub ${sub === 'timeline' ? 'active' : ''}" data-sub="timeline" type="button">Timeline</button>
      <button class="seg-btn js-route-sub ${sub === 'presets' ? 'active' : ''}" data-sub="presets" type="button">Rotas & Apple Maps</button>
      <button class="seg-btn js-route-sub ${sub === 'planner' ? 'active' : ''}" data-sub="planner" type="button">Planejar</button>
    </div>
  `;

  let bodyHtml = '';
  if (sub === 'presets') {
    bodyHtml = renderRoutesHubHtml({
      presets: routePresets,
      activeProvider: cfg.navigationProvider || NAV_PROVIDERS.APPLE_MAPS,
      hasValidLocation: Boolean(trip.lastFix)
    });
  } else if (sub === 'planner') {
    const scenarios =
      totalPlannedKm != null
        ? compareConsumptionScenarios({
            totalDistanceKm: totalPlannedKm,
            tankCapacityLiters: cfg.tankCapacityLiters,
            reserveLiters: cfg.reserveLiters,
            fuelPricePerLiter: cfg.fuelPricePerLiter
          })
        : [];
    const nightDeparture = Number((cfg.departureTime || '19:30').split(':')[0]) >= 18;

    bodyHtml = `
      <div class="surface-card">
        <div class="section-header">
          <div>
            <h2 class="section-title">Planejamento Inteligente</h2>
            <p class="section-subtitle">Ajuste horários, paradas e compare cenários de consumo</p>
          </div>
          <button id="btn-recalc-route" class="btn btn-sm btn-secondary" type="button">
            <i data-lucide="refresh-cw" width="15" height="15"></i>
            Recalcular OSRM
          </button>
        </div>

        ${
          nightDeparture
            ? `<div class="banner banner-amber" style="margin-bottom:12px;">
                 <i data-lucide="moon"></i>
                 <span><strong>Viagem noturna prevista (${escapeHtml(cfg.departureTime)}):</strong> programe pausas de descanso a cada ~120–150 km (ex.: Gandu e Laje/Mutuípe).</span>
               </div>`
            : ''
        }

        <div class="banner ${appState.routeBundle?.surface?.status === 'confirmed_paved' ? 'banner-green' : 'banner-amber'}" style="margin-bottom:12px;">
          <i data-lucide="road"></i>
          <span><strong>Pavimentação:</strong> ${escapeHtml(appState.routeBundle?.surface?.message || 'Não confirmada')}</span>
        </div>

        <div class="form-grid two-col" style="margin-bottom:14px;">
          <div class="form-field">
            <label class="form-label" for="plan-departure">Horário previsto de saída</label>
            <input id="plan-departure" class="form-input" type="time" value="${escapeHtml(cfg.departureTime)}">
          </div>
          <div class="form-field">
            <label class="form-label" for="plan-rest">Tempo padrão de descanso (min)</label>
            <input id="plan-rest" class="form-input" type="number" min="0" max="180" value="${cfg.defaultRestMinutes}">
          </div>
          <div class="form-field">
            <label class="form-label" for="plan-avg-kml">Consumo médio (km/L)</label>
            <input id="plan-avg-kml" class="form-input" type="number" min="15" max="60" step="0.5" value="${cfg.consumptionAvgKmL}">
          </div>
          <div class="form-field">
            <label class="form-label" for="plan-fuel-price">Preço gasolina (R$/L)</label>
            <input id="plan-fuel-price" class="form-input" type="number" min="1" max="20" step="0.05" value="${cfg.fuelPricePerLiter}">
          </div>
          <div class="form-field">
            <label class="form-label" for="plan-cruise-speed">Velocidade média (km/h)</label>
            <input id="plan-cruise-speed" class="form-input" type="number" min="20" max="130" step="5" value="${cfg.cruiseSpeedKmh || 80}">
          </div>
        </div>

        <label class="checkbox-row" style="margin-bottom:12px;">
          <input id="plan-overnight" type="checkbox" ${appState.planner.overnightInCravolandia ? 'checked' : ''}>
          <span>Planejar pernoite em Cravolândia (entre Etapa 1 e Etapa 2)</span>
        </label>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
          <button id="btn-save-planner" class="btn btn-sm btn-primary" type="button">Aplicar e recalcular</button>
          <button id="btn-edit-waypoints" class="btn btn-sm btn-secondary" type="button">Editar paradas opcionais</button>
        </div>

        <h3 style="font-size:0.86rem;margin-bottom:8px;">Comparativo 30 / 35 / 40 km/L (${formatKm(totalPlannedKm)})</h3>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Cenário</th>
                <th>Litros est.</th>
                <th>Custo est.</th>
                <th>Tanque cheio</th>
                <th>Antes da reserva</th>
              </tr>
            </thead>
            <tbody>
              ${scenarios
                .map(
                  (s) => `
                <tr>
                  <td><strong>${s.kmPerL} km/L</strong><br><span class="text-muted" style="font-size:0.72rem;">${s.label}</span></td>
                  <td>${formatLiters(s.litersNeeded, 1)}</td>
                  <td>${formatCurrency(s.totalCost)}</td>
                  <td>${Math.round(s.fullTankRangeKm)} km</td>
                  <td>${Math.round(s.usableRangeBeforeReserveKm)} km</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  } else {
    bodyHtml = `
      <div class="surface-card">
        <div class="section-header">
          <div>
            <h2 class="section-title">Timeline Interativa do Percurso</h2>
            <p class="section-subtitle">Toque para confirmar chegadas manuais durante a viagem</p>
          </div>
          <span class="badge badge-blue">${timelineItems.length} pontos</span>
        </div>
        ${renderTimelineHtml(timelineItems, trip)}
      </div>
    `;
  }

  el.innerHTML = `<div class="view-container">${segBarHtml}${bodyHtml}</div>`;

  el.querySelectorAll('.js-route-sub').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.routeSubTab = btn.dataset.sub;
      renderRouteAndPlanner(getComputedSnapshot());
      refreshIcons();
    });
  });

  if (sub === 'presets') {
    bindRoutesHubEvents(el, snap);
  } else if (sub === 'planner') {
    document.getElementById('btn-save-planner')?.addEventListener('click', () => {
      const dep = document.getElementById('plan-departure')?.value || cfg.departureTime;
      const rest = Math.max(0, Number(document.getElementById('plan-rest')?.value) || 0);
      const kml = Math.max(10, Number(document.getElementById('plan-avg-kml')?.value) || 35);
      const price = Math.max(1, Number(document.getElementById('plan-fuel-price')?.value) || 7);
      const cruise = Math.max(20, Number(document.getElementById('plan-cruise-speed')?.value) || 80);
      const overnight = Boolean(document.getElementById('plan-overnight')?.checked);

      appState.config.departureTime = dep;
      appState.config.defaultRestMinutes = rest;
      appState.config.consumptionAvgKmL = kml;
      appState.config.fuelPricePerLiter = price;
      appState.config.cruiseSpeedKmh = cruise;
      storage.saveConfig(appState.config);

      appState.planner.overnightInCravolandia = overnight;
      appState.planner.extraStopsMinutes = {
        ...appState.planner.extraStopsMinutes,
        'wp-s1-gandu': rest,
        'wp-s2-saj': rest,
        'wp-s1-cravolandia': overnight ? 480 : 45
      };
      storage.savePlanner(appState.planner);

      renderAll();
      showToast('Planejamento atualizado!', 'green');
    });

    document.getElementById('btn-recalc-route')?.addEventListener('click', async () => {
      showToast('Recalculando rota real via OSRM...', 'blue');
      await refreshRouteAndStations(true);
      renderAll();
    });

    document.getElementById('btn-edit-waypoints')?.addEventListener('click', openWaypointsEditorModal);
  } else {
    el.querySelectorAll('.js-confirm-wp').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.wpId;
        if (tripManager.confirmWaypointArrival(id)) {
          persistAndRender();
          showToast('Chegada registrada na timeline.', 'green');
        }
      });
    });
  }
}

function renderFuelAndStations(snap) {
  const el = document.getElementById('view-fuel');
  if (!el) return;
  const { fuel, trip, cfg, filteredStations, targetStation, distToNextStation } = snap;
  const refuelStats = summarizeRefuels(trip.refuels);

  const filledSegments = Math.round((fuel.tankPercent / 100) * 10);
  const reserveSegments = Math.round((fuel.reserveLiters / fuel.tankCapacityLiters) * 10);
  const segColorClass =
    fuel.alertLevel === FUEL_ALERT.CRITICAL
      ? 'red'
      : fuel.alertLevel === FUEL_ALERT.WARNING
        ? 'amber'
        : '';

  const segmentsHtml = Array.from({ length: 10 }, (_, idx) => {
    const isFilled = idx < filledSegments;
    const isReserve = idx < reserveSegments;
    return `<div class="fuel-seg ${isFilled ? 'filled ' + segColorClass : ''} ${isReserve ? 'reserve' : ''}"></div>`;
  }).join('');

  const alertBannerClass =
    fuel.alertLevel === FUEL_ALERT.CRITICAL
      ? 'banner-red'
      : fuel.alertLevel === FUEL_ALERT.WARNING
        ? 'banner-amber'
        : 'banner-green';

  const filters = [
    { id: 'all', label: 'Todos' },
    { id: 'ahead', label: 'À frente' },
    { id: 'nearby', label: 'Próximos' },
    { id: '24h', label: '24 horas' },
    { id: 'recommended', label: 'Recomendados' }
  ];

  el.innerHTML = `
    <div class="view-container">
      <div class="surface-card">
        <div class="section-header">
          <div>
            <h2 class="section-title">Painel de Combustível — FZ15</h2>
            <p class="section-subtitle">Tanque ${fuel.tankCapacityLiters} L • Reserva ${fuel.reserveLiters} L • Intervalo ideal ${cfg.recommendedRefuelMinKm}–${cfg.recommendedRefuelMaxKm} km</p>
          </div>
          <button id="btn-fuel-log" class="btn btn-sm btn-primary" type="button">
            <i data-lucide="plus" width="15" height="15"></i>
            Registrar abastecimento
          </button>
        </div>

        <div class="fuel-cluster" style="margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <strong style="font-size:1.15rem;" class="tabular-nums">${formatLiters(fuel.fuelRemainingLiters)} <span class="text-muted" style="font-size:0.85rem;">(${fuel.tankPercent.toFixed(0)}%)</span></strong>
            <span class="badge ${fuel.inReserve ? 'badge-red' : 'badge-neutral'}">
              ${fuel.inReserve ? 'Na reserva!' : 'Tanque principal'}
            </span>
          </div>
          <div class="fuel-segments" aria-label="Nível visual do tanque">${segmentsHtml}</div>
          <div class="fuel-scale-labels">
            <span>E (Reserva ${fuel.reserveLiters} L)</span>
            <span>1/2</span>
            <span>F (${fuel.tankCapacityLiters} L)</span>
          </div>
        </div>

        <div class="metrics-grid" style="margin-bottom:12px;">
          <div class="metric-tile">
            <span class="metric-label">Autonomia estimada</span>
            <span class="metric-value">${Math.round(fuel.rangeKm)} km</span>
            <span class="metric-sub">A ${fuel.consumptionAvgKmL} km/L</span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Autonomia segura</span>
            <span class="metric-value">${Math.round(fuel.safeRangeKm)} km</span>
            <span class="metric-sub">Sem reserva, a ${fuel.consumptionConservativeKmL} km/L</span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Consumido desde último</span>
            <span class="metric-value">${formatLiters(fuel.fuelConsumedLiters)}</span>
            <span class="metric-sub">${formatKm(fuel.distanceSinceLastRefuelKm)} rodados</span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Total gasto / Próx. posto</span>
            <span class="metric-value">${formatCurrency(refuelStats.totalSpent)}</span>
            <span class="metric-sub">${distToNextStation != null ? formatKm(distToNextStation) + ' até ' + (targetStation?.name || 'posto') : 'Sem posto selecionado'}</span>
          </div>
        </div>

        <div class="banner ${alertBannerClass}" style="margin-bottom:10px;">
          <i data-lucide="alert-triangle"></i>
          <span>${escapeHtml(fuel.alertMessage)}</span>
        </div>

        <p style="font-size:0.75rem;color:var(--text-secondary);">
          Aviso importante: o aplicativo não está conectado ao sensor de combustível da motocicleta. Todos os valores exibidos são estimativas calculadas a partir dos abastecimentos registrados e da distância percorrida.
        </p>
      </div>

      <div class="surface-card">
        <div class="section-header">
          <div>
            <h2 class="section-title">Postos Inteligentes ao Longo da Rota</h2>
            <p class="section-subtitle">${escapeHtml(appState.stationsMessage || 'Dados OpenStreetMap / Overpass API')}</p>
          </div>
          <button id="btn-refresh-stations" class="btn btn-sm btn-secondary" type="button">Atualizar</button>
        </div>

        ${
          trip.detouringToStation
            ? `<div class="banner banner-blue" style="margin-bottom:12px;">
                 <i data-lucide="navigation"></i>
                 <span style="flex:1;">Desvio ativo para posto de combustível. Após abastecer, retome a rota com os waypoints pendentes.</span>
                 <button id="btn-fuel-resume-original" class="btn btn-sm btn-success" type="button">RETOMAR ROTA ORIGINAL</button>
               </div>`
            : ''
        }

        <div class="chip-row" style="margin-bottom:12px;">
          ${filters
            .map(
              (f) => `<button class="chip js-station-filter ${appState.stationFilter === f.id ? 'active' : ''}" data-filter="${f.id}" type="button">${f.label}</button>`
            )
            .join('')}
        </div>

        <div class="station-list">
          ${
            filteredStations.length === 0
              ? `<p class="text-muted" style="font-size:0.86rem;">Nenhum posto encontrado para este filtro dentro do desvio máximo de ${cfg.maxStationDetourKm} km.</p>`
              : filteredStations
                  .slice(0, 40)
                  .map((st) => {
                    const isPreferred = (appState.planner.preferredStationIds || []).includes(st.id);
                    const isTarget = trip.targetStationId === st.id;
                    return `
                    <div class="station-card ${st.recommended ? 'recommended' : ''}" data-station-id="${escapeHtml(st.id)}">
                      <div class="station-head">
                        <div>
                          <div class="station-name">
                            ${escapeHtml(st.name)}
                            ${st.priority ? '<span class="badge badge-blue" style="margin-left:6px;">Prioritário</span>' : ''}
                            ${st.recommended ? '<span class="badge badge-green" style="margin-left:4px;">Recomendado</span>' : ''}
                            ${isTarget ? '<span class="badge badge-red" style="margin-left:4px;">Próxima parada</span>' : ''}
                          </div>
                          <div class="station-meta">
                            ${escapeHtml(st.brand)} • ${escapeHtml(st.city)} • ${escapeHtml(st.address)}
                          </div>
                        </div>
                      </div>
                      <div style="display:flex;flex-wrap:wrap;gap:10px;font-size:0.76rem;color:var(--text-secondary);">
                        <span>${escapeHtml(st.statusLabel)}</span>
                        ${st.distanceFromUserKm != null ? `<span>Distância aprox.: <strong>${formatKm(st.distanceFromUserKm)}</strong></span>` : ''}
                        ${st.aheadKm != null ? `<span>Na rota: <strong>${st.aheadKm >= 0 ? formatKm(st.aheadKm) + ' à frente' : formatKm(Math.abs(st.aheadKm)) + ' atrás'}</strong></span>` : ''}
                        ${st.detourKm != null ? `<span>Desvio ida/volta: <strong>${formatKm(st.detourKm)}</strong></span>` : ''}
                        <span class="js-road-dist-${escapeHtml(st.id)}"></span>
                      </div>
                      ${
                        Array.isArray(st.services) && st.services.length
                          ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">${st.services
                              .map((srv) => `<span class="badge badge-blue">${escapeHtml(srv)}</span>`)
                              .join('')}</div>`
                          : ''
                      }
                      ${
                        st.nearbyFoodNames?.length
                          ? `<div style="font-size:0.74rem;color:var(--text-secondary);">🍽️ Alimentação próxima: ${escapeHtml(st.nearbyFoodNames.join(', '))}</div>`
                          : ''
                      }
                      ${
                        st.nearbyLodgingNames?.length
                          ? `<div style="font-size:0.74rem;color:var(--text-secondary);">🛏️ Pousada/hotel próximo: ${escapeHtml(st.nearbyLodgingNames.join(', '))}</div>`
                          : ''
                      }
                      ${st.note ? `<div style="font-size:0.74rem;color:var(--text-muted);">${escapeHtml(st.note)}</div>` : ''}
                      <div class="station-actions">
                        <button class="btn btn-sm btn-primary js-set-target-station" data-id="${escapeHtml(st.id)}" type="button">
                          Definir próxima parada
                        </button>
                        <button class="btn btn-sm btn-secondary js-calc-road-station" data-id="${escapeHtml(st.id)}" type="button">
                          Distância rodoviária
                        </button>
                        <button class="btn btn-sm btn-secondary js-toggle-pref-station" data-id="${escapeHtml(st.id)}" type="button">
                          ${isPreferred ? 'Remover preferido' : 'Preferencial'}
                        </button>
                        <button class="btn btn-sm btn-secondary js-nav-station-apple" data-id="${escapeHtml(st.id)}" type="button">
                          Apple Maps
                        </button>
                        <a class="btn btn-sm btn-ghost" href="https://www.google.com/maps/dir/?api=1&destination=${st.lat},${st.lon}&travelmode=driving" target="_blank" rel="noopener">
                          Google Maps
                        </a>
                      </div>
                    </div>`;
                  })
                  .join('')
          }
        </div>
      </div>
    </div>
  `;

  document.getElementById('btn-fuel-log')?.addEventListener('click', () => openRefuelModal());
  document.getElementById('btn-fuel-resume-original')?.addEventListener('click', handleResumeOriginalRoute);
  document.getElementById('btn-refresh-stations')?.addEventListener('click', async () => {
    showToast('Consultando Overpass API...', 'blue');
    await refreshStations(true);
    renderAll();
  });

  el.querySelectorAll('.js-nav-station-apple').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const st = appState.stations.find((s) => s.id === id);
      if (!st) return;
      tripManager.setTargetStation(id, true);
      persistAndRender();
      const loc = await getBestCurrentLocation();
      const url = generateAppleMapsURL(loc ? toCoordParam(loc) : null, toCoordParam(st), []);
      window.open(url, '_blank', 'noopener');
      showToast(`Abrindo rota até ${st.name}. Use "RETOMAR ROTA ORIGINAL" após abastecer.`, 'blue');
    });
  });

  el.querySelectorAll('.js-station-filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.stationFilter = btn.dataset.filter;
      renderFuelAndStations(getComputedSnapshot());
    });
  });

  el.querySelectorAll('.js-set-target-station').forEach((btn) => {
    btn.addEventListener('click', () => {
      tripManager.setTargetStation(btn.dataset.id);
      persistAndRender();
      showToast('Posto definido como próxima parada.', 'green');
    });
  });

  el.querySelectorAll('.js-toggle-pref-station').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.id;
      const list = new Set(appState.planner.preferredStationIds || []);
      if (list.has(id)) list.delete(id);
      else list.add(id);
      appState.planner.preferredStationIds = Array.from(list);
      storage.savePlanner(appState.planner);
      renderFuelAndStations(getComputedSnapshot());
    });
  });

  el.querySelectorAll('.js-calc-road-station').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const st = appState.stations.find((s) => s.id === id);
      if (!st) return;
      const fromLat = trip.lastFix?.lat ?? appState.waypoints[0]?.lat;
      const fromLon = trip.lastFix?.lon ?? appState.waypoints[0]?.lon;
      if (fromLat == null) return;
      btn.textContent = 'Calculando...';
      const road = await fetchRoadDistanceToStation(fromLat, fromLon, st);
      const slot = el.querySelector(`.js-road-dist-${CSS.escape(id)}`);
      if (road && slot) {
        slot.innerHTML = `Rodovia: <strong>${formatKm(road.roadDistanceKm)} (${formatDuration(road.roadDurationMin)})</strong>`;
        btn.textContent = 'Atualizado';
      } else {
        btn.textContent = 'Indisponível offline';
      }
    });
  });
}

function renderHistoryView(snap) {
  const el = document.getElementById('view-history');
  if (!el) return;
  const trip = snap.trip;
  const activeReport =
    trip.status === TRIP_STATUS.COMPLETED
      ? appState.latestReport || tripManager.generateFinalReport(appState.routeBundle)
      : null;

  el.innerHTML = `
    <div class="view-container">
      ${
        activeReport
          ? renderReportCardHtml(activeReport)
          : `<div class="surface-card">
               <h2 class="section-title">Relatório da Viagem Atual</h2>
               <p class="section-subtitle" style="margin-top:4px;">
                 O relatório final completo (com exportação PDF, JSON e GPX) será gerado automaticamente ao concluir a viagem em Salvador.
               </p>
               <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
                 <button id="btn-hist-preview-gpx" class="btn btn-sm btn-secondary" type="button">Exportar GPX parcial</button>
                 <button id="btn-hist-reset-trip" class="btn btn-sm btn-ghost" type="button">Reiniciar planejamento</button>
               </div>
             </div>`
      }

      <div class="surface-card">
        <div class="section-header">
          <div>
            <h2 class="section-title">Modo Offline e Exportação</h2>
            <p class="section-subtitle">Salve os dados no aparelho ou baixe arquivos de backup antes de sair</p>
          </div>
          <button id="btn-hist-open-offline" class="btn btn-sm btn-primary" type="button">Preparar offline</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          <button id="btn-hist-exp-gpx" class="btn btn-sm btn-secondary" type="button">Rota GPX</button>
          <button id="btn-hist-exp-geojson" class="btn btn-sm btn-secondary" type="button">Rota GeoJSON</button>
          <button id="btn-hist-exp-links" class="btn btn-sm btn-secondary" type="button">Links Apple Maps</button>
          <button id="btn-hist-exp-stations" class="btn btn-sm btn-secondary" type="button">Postos + Coords</button>
        </div>
      </div>

      <div class="surface-card">
        <div class="section-header">
          <div>
            <h2 class="section-title">Histórico de Viagens Concluídas</h2>
            <p class="section-subtitle">Registros armazenados localmente no dispositivo</p>
          </div>
          ${
            activeReport
              ? `<button id="btn-hist-reset-trip" class="btn btn-sm btn-secondary" type="button">Reiniciar planejamento</button>`
              : ''
          }
        </div>
        ${
          appState.history.length === 0
            ? `<p class="text-muted" style="font-size:0.86rem;">Nenhuma viagem concluída salva no histórico ainda.</p>`
            : `<div class="station-list">
                ${appState.history
                  .map(
                    (h) => `
                  <div class="station-card">
                    <div class="station-head">
                      <div>
                        <div class="station-name">${escapeHtml(h.tripName)}</div>
                        <div class="station-meta">${formatDateTime(h.startedAt)} → ${formatDateTime(h.endedAt)}</div>
                      </div>
                      <span class="badge badge-green">${formatKm(h.recordedDistanceKm)}</span>
                    </div>
                    <div style="font-size:0.78rem;color:var(--text-secondary);">
                      Tempo total: ${formatElapsedSeconds(h.totalSeconds)} • Paradas: ${h.stopsCount} • Gasto: ${formatCurrency(h.totalFuelSpent)}
                    </div>
                  </div>`
                  )
                  .join('')}
              </div>`
        }
      </div>
    </div>
  `;

  if (activeReport) {
    el.querySelector('.js-export-pdf')?.addEventListener('click', () => window.print());
    el.querySelector('.js-export-json')?.addEventListener('click', () => {
      downloadTextFile(
        `fz15-road-trip-${activeReport.id}.json`,
        JSON.stringify(activeReport, null, 2),
        'application/json'
      );
    });
    el.querySelector('.js-export-gpx')?.addEventListener('click', () => {
      const gpx = buildGpxXml(activeReport, appState.trackPoints, appState.waypoints);
      downloadTextFile(`fz15-road-trip-${activeReport.id}.gpx`, gpx, 'application/gpx+xml');
    });
    el.querySelector('.js-share-report')?.addEventListener('click', async () => {
      const text = buildShareSummaryText(activeReport);
      if (navigator.share) {
        try {
          await navigator.share({ title: activeReport.tripName, text });
          return;
        } catch {
          // fallback to clipboard
        }
      }
      try {
        await navigator.clipboard.writeText(text);
        showToast('Resumo copiado para a área de transferência!', 'green');
      } catch {
        showToast('Resumo pronto no relatório.', 'blue');
      }
    });
  }

  document.getElementById('btn-hist-preview-gpx')?.addEventListener('click', () => {
    const partial = tripManager.generateFinalReport(appState.routeBundle);
    const gpx = buildGpxXml(partial, appState.trackPoints, appState.waypoints);
    downloadTextFile(`fz15-parcial-${partial.id}.gpx`, gpx, 'application/gpx+xml');
  });

  document.getElementById('btn-hist-reset-trip')?.addEventListener('click', handleResetTrip);
  document.getElementById('btn-hist-open-offline')?.addEventListener('click', openOfflinePrepModal);
  document.getElementById('btn-hist-exp-gpx')?.addEventListener('click', () => {
    downloadTextFile('fz15-rota-completa.gpx', buildPlannedRouteGpx(appState.routeBundle, appState.waypoints), 'application/gpx+xml');
  });
  document.getElementById('btn-hist-exp-geojson')?.addEventListener('click', () => {
    downloadTextFile('fz15-rota-completa.geojson', JSON.stringify(buildGeoJsonFromRoute(appState.routeBundle, appState.waypoints), null, 2), 'application/geo+json');
  });
  document.getElementById('btn-hist-exp-links')?.addEventListener('click', () => {
    downloadTextFile('fz15-links-apple-maps.txt', buildAppleMapsLinksText(snap.routePresets), 'text/plain;charset=utf-8');
  });
  document.getElementById('btn-hist-exp-stations')?.addEventListener('click', () => {
    downloadTextFile('fz15-postos-coordenadas.txt', buildStationsContingencyText(appState.stations), 'text/plain;charset=utf-8');
  });
}

function renderAll() {
  const snap = getComputedSnapshot();
  updateConnectivityBadge();
  renderHeaderStatus();
  renderDashboard(snap);
  renderMapSheet(snap);
  if (appState.activeTab === 'route') renderRouteAndPlanner(snap);
  if (appState.activeTab === 'fuel') renderFuelAndStations(snap);
  if (appState.activeTab === 'history') renderHistoryView(snap);
  renderLiveShareButton();
  refreshIcons();
  pumpLiveShare(snap);
}

function persistAndRender() {
  storage.saveTripState(tripManager.getState());
  renderAll();
}

/* ---------------- Live route sharing ---------------- */

const LIVE_QUICK_STATUSES = [
  { reasonId: 'refuel', icon: 'fuel', label: 'Abastecendo' },
  { reasonId: 'food', icon: 'utensils', label: 'Parei pra comer' },
  { reasonId: 'rest', icon: 'coffee', label: 'Descansando' },
  { reasonId: 'bathroom', icon: 'pause-circle', label: 'Parada rápida' }
];

/** Sends position/status to followers when due (throttling lives in LiveShareManager). */
function pumpLiveShare(snap, { force = false } = {}) {
  if (!liveShare?.isActive() || !snap) return;
  // Never broadcast simulated positions to family and friends.
  if (appState.simEnabled) return;
  const trip = snap.trip;
  if (
    liveShare.getManualStop() &&
    (trip.status === TRIP_STATUS.IN_PROGRESS || trip.status === TRIP_STATUS.PAUSED)
  ) {
    liveShare.setManualStop(null);
  }
  liveShare.pump(
    {
      trip,
      trackPoints: appState.trackPoints,
      stations: appState.stations,
      foodPlaces: appState.foodPlaces,
      waypoints: appState.waypoints,
      coveredKm: trip.status === TRIP_STATUS.NOT_STARTED ? null : snap.effectiveCoveredKm,
      remainingKm: snap.remainingKm,
      // Before departure the ETA/next city are only plans: don't show them as live data.
      nextName:
        trip.status === TRIP_STATUS.IN_PROGRESS || trip.status === TRIP_STATUS.PAUSED
          ? snap.nextWp?.name || snap.nextWp?.shortName || null
          : null,
      eta:
        trip.status === TRIP_STATUS.IN_PROGRESS || trip.status === TRIP_STATUS.PAUSED
          ? snap.etaArrival
          : null
    },
    { force }
  );
}

/** While sharing, keep the GPS on even before "Iniciar viagem" so followers see where you are. */
function ensureLiveShareTracking() {
  if (!liveShare?.isActive() || appState.simEnabled) return;
  geoManager?.start();
  if (appState.config.wakeLockEnabled) geoManager?.requestWakeLock();
}

function renderLiveShareButton() {
  const btn = document.getElementById('btn-open-share');
  if (!btn || !liveShare) return;
  const info = liveShare.getStatusInfo();
  btn.classList.toggle('is-live', info.active);
  btn.classList.toggle('has-error', info.active && Boolean(info.lastError));
  btn.title = info.active ? 'Compartilhando rota ao vivo' : 'Compartilhar rota ao vivo';
}

function liveShareStatusHtml() {
  const info = liveShare.getStatusInfo();
  if (appState.simEnabled) {
    return `<i data-lucide="alert-triangle" class="text-amber" width="15" height="15"></i>
      <span>Envio pausado: o Modo de Simulação está ativo (posições simuladas não são compartilhadas).</span>`;
  }
  if (info.lastError) {
    return `<i data-lucide="wifi-off" class="text-amber" width="15" height="15"></i>
      <span><strong>Sem internet agora.</strong> Sua posição e suas paradas continuam sendo registradas e são enviadas assim que o sinal voltar (tentando a cada minuto). Quem acompanha vê sua última posição com o aviso “sem sinal”.${
        info.lastSentAt ? ` Último envio às ${formatClock(new Date(info.lastSentAt))}.` : ''
      }</span>`;
  }
  if (!info.lastSentAt) {
    return `<i data-lucide="loader" width="15" height="15"></i>
      <span>Enviando a primeira posição…</span>`;
  }
  return `<i data-lucide="check-circle" class="text-green" width="15" height="15"></i>
    <span>Última atualização enviada às <strong>${formatClock(new Date(info.lastSentAt))}</strong>${
      info.lastCity ? ` em <strong>${escapeHtml(info.lastCity)}</strong>` : ''
    } • ${info.sentCount} envio${info.sentCount === 1 ? '' : 's'}</span>`;
}

function refreshLiveShareModalStatus() {
  const el = document.getElementById('live-share-status');
  if (el && liveShare?.isActive()) {
    el.innerHTML = liveShareStatusHtml();
    refreshIcons();
  }
}

function setLiveQuickStatus(reasonId) {
  const trip = tripManager.getState();
  const current = deriveShareStatus(trip, liveShare.getManualStop()).status;
  if (current === reasonId) {
    // Already showing this status: just re-send it.
    pumpLiveShare(getComputedSnapshot(), { force: true });
    showToast('Status reenviado para quem acompanha.', 'blue', 2500);
    return;
  }
  try {
    if (reasonId === 'moving') {
      if (trip.status === TRIP_STATUS.PAUSED) tripManager.resumeTrip();
      liveShare.setManualStop(null);
    } else if (trip.status === TRIP_STATUS.IN_PROGRESS || trip.status === TRIP_STATUS.PAUSED) {
      if (trip.status === TRIP_STATUS.PAUSED) tripManager.resumeTrip();
      tripManager.confirmStop({
        reasonId,
        lat: trip.lastFix?.lat ?? null,
        lon: trip.lastFix?.lon ?? null
      });
    } else {
      // Trip not started / finished: status exists only for followers.
      liveShare.setManualStop(reasonId);
    }
  } catch (err) {
    showToast(err.message, 'red');
    return;
  }
  persistAndRender();
  pumpLiveShare(getComputedSnapshot(), { force: true });
  const label = reasonId === 'moving' ? 'De volta à estrada' : SHARE_STATUS_COPY[deriveShareStatus(tripManager.getState(), liveShare.getManualStop()).status]?.title;
  showToast(`Quem acompanha vai ver: “${label}”.`, 'green');
  openLiveShareModal();
}

function openLiveShareModal() {
  if (!liveShare) return;

  if (!liveShare.isActive()) {
    const savedName = localStorage.getItem(LIVE_SHARE_NAME_KEY) || '';
    openModal(
      'Compartilhar rota ao vivo',
      `
      <form id="form-live-share" class="form-grid">
        <div class="banner banner-blue">
          <i data-lucide="radio"></i>
          <span>Gere um link para família e amigos acompanharem <strong>em tempo real</strong>: o mapa em tela cheia com onde você está, a cidade, o caminho feito e as paradas (abastecendo, comendo…).</span>
        </div>
        <div class="form-field">
          <label class="form-label" for="live-share-name">Seu nome (aparece para quem acompanha)</label>
          <input id="live-share-name" class="form-input" type="text" maxlength="40" placeholder="Ex.: Viktor" value="${escapeHtml(savedName)}">
        </div>
        <button class="btn btn-lg btn-primary" type="submit">
          <i data-lucide="link" width="17" height="17"></i>
          Gerar link e começar
        </button>
        <div class="banner banner-amber">
          <i data-lucide="smartphone"></i>
          <span>Para a posição atualizar, mantenha o FZ15 Trip <strong>aberto na tela</strong>. Se você fechar o app ou trocar para outro (Apple Maps, WhatsApp…), o celular pausa o GPS e quem acompanha vê <strong>"app fechado"</strong> com sua última posição. Ao abrir de novo, volta a atualizar sozinho. Sem sinal, o envio volta quando a internet voltar.</span>
        </div>
        <p class="text-muted" style="font-size:0.74rem;margin:0;">
          Privacidade: os dados são criptografados no seu celular antes de sair. Os servidores públicos de entrega (HiveMQ e EMQX) só veem o conteúdo cifrado, e só quem tem o link consegue ler. Ao parar de compartilhar, o link deixa de mostrar sua posição.
        </p>
      </form>
      `,
      (body) => {
        body.querySelector('#form-live-share')?.addEventListener('submit', (e) => {
          e.preventDefault();
          const name = body.querySelector('#live-share-name').value.trim();
          localStorage.setItem(LIVE_SHARE_NAME_KEY, name);
          liveShare.start({ riderName: name });
          ensureLiveShareTracking();
          renderAll();
          showToast('Compartilhamento ao vivo ativado! Envie o link para quem vai acompanhar.', 'green');
          openLiveShareModal();
        });
      }
    );
    return;
  }

  const url = liveShare.getShareUrl(window.location.href);
  const session = liveShare.getSession();
  const trip = tripManager.getState();
  const current = deriveShareStatus(trip, liveShare.getManualStop()).status;
  const shareText = `${session.riderName ? `${session.riderName} está` : 'Estou'} compartilhando a viagem de moto ao vivo. Acompanhe por aqui:`;

  openModal(
    'Rota ao vivo',
    `
    <div class="form-grid">
      <div id="live-share-status" class="live-share-status">${liveShareStatusHtml()}</div>

      <div class="form-field">
        <label class="form-label" for="live-share-url">Link para quem vai acompanhar</label>
        <div class="live-share-link-row">
          <input id="live-share-url" class="form-input" type="text" readonly value="${escapeHtml(url)}">
          <button id="btn-live-copy" class="btn btn-secondary" type="button" title="Copiar link">
            <i data-lucide="copy" width="16" height="16"></i>
          </button>
        </div>
      </div>
      <div class="action-row" style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <a id="btn-live-whatsapp" class="btn btn-success" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`${shareText} ${url}`)}">
          <i data-lucide="message-circle" width="16" height="16"></i> WhatsApp
        </a>
        <button id="btn-live-native" class="btn btn-secondary" type="button">
          <i data-lucide="share-2" width="16" height="16"></i> Enviar…
        </button>
      </div>

      <div class="section-header" style="margin-top:6px;">
        <div>
          <div class="section-title" style="font-size:0.95rem;">Avisar quem acompanha</div>
          <div class="section-subtitle">Aparece na hora na tela de quem tem o link.</div>
        </div>
      </div>
      <div class="live-status-grid">
        ${LIVE_QUICK_STATUSES.map(
          (s) => `
          <button class="live-status-btn ${current === s.reasonId ? 'active' : ''}" type="button" data-live-status="${s.reasonId}">
            <i data-lucide="${s.icon}" width="18" height="18"></i>
            <span>${escapeHtml(s.label)}</span>
          </button>`
        ).join('')}
        <button class="live-status-btn live-status-btn--wide ${current === SHARE_STATUS.MOVING ? 'active' : ''}" type="button" data-live-status="moving">
          <span class="live-moto-icon">${motoSvg()}</span>
          <span>De volta à estrada</span>
        </button>
      </div>
      <p class="text-muted" style="font-size:0.74rem;margin:0;">
        Também é enviado automaticamente quando você usa <strong>Parada</strong> no app (motivo Abastecimento, Alimentação…) ou registra um abastecimento.
      </p>

      <button id="btn-live-send-now" class="btn btn-secondary" type="button">
        <i data-lucide="send" width="16" height="16"></i> Enviar minha posição agora
      </button>
      <button id="btn-live-stop" class="btn btn-danger" type="button">
        <i data-lucide="square" width="16" height="16"></i> Parar de compartilhar
      </button>
    </div>
    `,
    (body) => {
      body.querySelector('#btn-live-copy')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(url);
          showToast('Link copiado!', 'green', 2500);
        } catch {
          const input = body.querySelector('#live-share-url');
          input.select();
          document.execCommand?.('copy');
          showToast('Link selecionado. Copie e envie para quem vai acompanhar.', 'blue');
        }
      });
      const nativeBtn = body.querySelector('#btn-live-native');
      if (!navigator.share) nativeBtn.classList.add('hidden');
      nativeBtn?.addEventListener('click', () => {
        navigator.share({ title: 'Viagem de moto ao vivo', text: shareText, url }).catch(() => {});
      });
      body.querySelectorAll('[data-live-status]').forEach((btn) => {
        btn.addEventListener('click', () => setLiveQuickStatus(btn.dataset.liveStatus));
      });
      body.querySelector('#btn-live-send-now')?.addEventListener('click', async () => {
        if (appState.simEnabled) {
          showToast('Desative o Modo de Simulação para enviar sua posição real.', 'amber');
          return;
        }
        await geoManager?.getCurrentPositionOnce(6000);
        liveShare.clearBackoff();
        pumpLiveShare(getComputedSnapshot(), { force: true });
        showToast('Enviando sua posição…', 'blue', 2000);
      });
      body.querySelector('#btn-live-stop')?.addEventListener('click', async () => {
        if (!window.confirm('Parar de compartilhar? O link atual deixa de funcionar para quem acompanha.')) return;
        await liveShare.stop();
        const st = tripManager.getState().status;
        if (st !== TRIP_STATUS.IN_PROGRESS && st !== TRIP_STATUS.PAUSED) geoManager?.stop();
        closeModal();
        renderAll();
        showToast('Compartilhamento encerrado.', 'blue');
      });
    }
  );
}

/* ---------------- Modals & Actions ---------------- */

function openStartTripModal() {
  const cfg = appState.config;
  const nowTime = new Date().toTimeString().slice(0, 5);
  openModal(
    'Iniciar Viagem — Dados de Partida',
    `
    <form id="form-start-trip" class="form-grid">
      <div class="banner banner-blue">
        <i data-lucide="map-pin"></i>
        <span>Ao confirmar, o aplicativo solicitará autorização de GPS para acompanhar o trajeto em tempo real.</span>
      </div>
      <div class="form-field">
        <label class="form-label" for="start-time">Horário real de saída</label>
        <input id="start-time" class="form-input" type="time" required value="${nowTime}">
      </div>
      <div class="form-field">
        <label class="form-label" for="start-odo">Quilometragem atual do painel (km)</label>
        <input id="start-odo" class="form-input" type="number" min="0" step="0.1" placeholder="Informe o hodômetro da moto" required>
      </div>
      <div class="form-field">
        <label class="form-label" for="start-fuel">Combustível inicial no tanque (litros, máx. ${cfg.tankCapacityLiters} L)</label>
        <input id="start-fuel" class="form-input" type="number" min="0.5" max="${cfg.tankCapacityLiters}" step="0.1" required value="${cfg.tankCapacityLiters}">
      </div>
      <div class="form-field">
        <label class="form-label" for="start-price">Preço da gasolina (R$/L)</label>
        <input id="start-price" class="form-input" type="number" min="1" max="20" step="0.01" required value="${cfg.fuelPricePerLiter.toFixed(2)}">
      </div>
      <div class="form-field">
        <label class="form-label" for="start-kml">Consumo estimado inicial (km/L)</label>
        <input id="start-kml" class="form-input" type="number" min="15" max="60" step="0.5" required value="${cfg.consumptionAvgKmL}">
      </div>
      <button class="btn btn-lg btn-primary" type="submit">Confirmar e Iniciar GPS</button>
    </form>
    `,
    (body) => {
      body.querySelector('#form-start-trip')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          tripManager.startTrip({
            actualDepartureTime: body.querySelector('#start-time').value,
            startOdometerKm: body.querySelector('#start-odo').value,
            initialFuelLiters: body.querySelector('#start-fuel').value,
            fuelPricePerLiter: body.querySelector('#start-price').value,
            estimatedConsumptionKmL: body.querySelector('#start-kml').value
          });
          closeModal();
          startTrackingServices();
          if (!appState.simEnabled) {
            geoManager?.getCurrentPositionOnce(5000);
          }
          persistAndRender();
          showToast('Viagem iniciada! Acompanhamento ativado.', 'green');
        } catch (err) {
          showToast(err.message, 'red');
        }
      });
    }
  );
}

function openStopModal() {
  const trip = tripManager.getState();
  const pendingWps = appState.waypoints.filter(
    (w) => w.stage === trip.activeStage && !trip.waypointArrivals?.[w.id]?.confirmed
  );

  openModal(
    'Confirmar Parada',
    `
    <form id="form-stop" class="form-grid">
      <div class="form-field">
        <label class="form-label" for="stop-reason">Motivo da parada</label>
        <select id="stop-reason" class="form-select">
          ${STOP_REASONS.map((r) => `<option value="${r.id}">${escapeHtml(r.label)}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label class="form-label" for="stop-wp">Vincular a cidade/ponto do roteiro (opcional)</label>
        <select id="stop-wp" class="form-select">
          <option value="">Localização atual / trecho rodoviário</option>
          ${pendingWps.map((w) => `<option value="${w.id}">${escapeHtml(w.name)}</option>`).join('')}
        </select>
      </div>
      <div class="form-field">
        <label class="form-label" for="stop-note">Observação (opcional)</label>
        <input id="stop-note" class="form-input" type="text" placeholder="Ex.: Posto na BR-101, café rápido...">
      </div>
      <button class="btn btn-lg btn-warning" type="submit">Confirmar Parada e Pausar Deslocamento</button>
    </form>
    `,
    (body) => {
      body.querySelector('#form-stop')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const reasonId = body.querySelector('#stop-reason').value;
        const wpId = body.querySelector('#stop-wp').value || null;
        const note = body.querySelector('#stop-note').value;
        try {
          tripManager.confirmStop({
            reasonId,
            note,
            lat: trip.lastFix?.lat ?? null,
            lon: trip.lastFix?.lon ?? null,
            waypointId: wpId
          });
          closeModal();
          persistAndRender();
          showToast('Parada registrada. Tempo em movimento pausado.', 'amber');
        } catch (err) {
          showToast(err.message, 'red');
        }
      });
    }
  );
}

function handleResumeTrip() {
  try {
    tripManager.resumeTrip();
    persistAndRender();
    showToast('Viagem retomada! Previsão atualizada.', 'green');
  } catch (err) {
    showToast(err.message, 'red');
  }
}

function openRefuelModal(prefillStationName = '') {
  const trip = tripManager.getState();
  const cfg = appState.config;
  const nowLocal = new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);

  openModal(
    'Registrar Abastecimento',
    `
    <form id="form-refuel" class="form-grid">
      <div class="form-field">
        <label class="form-label" for="refuel-station">Nome do posto</label>
        <input id="refuel-station" class="form-input" type="text" required placeholder="Ex.: Posto Novo Flecha" value="${escapeHtml(prefillStationName)}">
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="refuel-liters">Litros abastecidos</label>
          <input id="refuel-liters" class="form-input" type="number" min="0.1" max="${cfg.tankCapacityLiters}" step="0.01" placeholder="Ex.: 6,50" required>
        </div>
        <div class="form-field">
          <label class="form-label" for="refuel-price">Valor por litro (R$)</label>
          <input id="refuel-price" class="form-input" type="number" min="1" max="20" step="0.01" required value="${(trip.fuelPricePerLiter || cfg.fuelPricePerLiter).toFixed(2)}">
        </div>
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="refuel-total">Valor total (R$)</label>
          <input id="refuel-total" class="form-input" type="number" min="0" step="0.01" placeholder="Calculado ou informe o cupom">
        </div>
        <div class="form-field">
          <label class="form-label" for="refuel-odo">Quilometragem atual (km)</label>
          <input id="refuel-odo" class="form-input" type="number" min="0" step="0.1" value="${trip.currentOdometerKm != null ? trip.currentOdometerKm.toFixed(1) : ''}">
        </div>
      </div>
      <div class="form-field">
        <label class="form-label" for="refuel-time">Data e horário</label>
        <input id="refuel-time" class="form-input" type="datetime-local" value="${nowLocal}">
      </div>
      <label class="checkbox-row">
        <input id="refuel-full" type="checkbox" checked>
        <span>Completei o tanque (${cfg.tankCapacityLiters} L)</span>
      </label>
      <button class="btn btn-lg btn-primary" type="submit">Salvar Abastecimento</button>
    </form>
    `,
    (body) => {
      const litersInput = body.querySelector('#refuel-liters');
      const priceInput = body.querySelector('#refuel-price');
      const totalInput = body.querySelector('#refuel-total');
      const syncTotal = () => {
        const l = Number(litersInput.value) || 0;
        const p = Number(priceInput.value) || 0;
        totalInput.value = (l * p).toFixed(2);
      };
      litersInput.addEventListener('input', syncTotal);
      priceInput.addEventListener('input', syncTotal);

      body.querySelector('#form-refuel')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const rec = tripManager.registerRefuel({
          stationName: body.querySelector('#refuel-station').value,
          litersAdded: litersInput.value,
          pricePerLiter: priceInput.value,
          totalCost: totalInput.value,
          odometerKm: body.querySelector('#refuel-odo').value,
          fullTank: body.querySelector('#refuel-full').checked,
          timestamp: new Date(body.querySelector('#refuel-time').value || Date.now()).toISOString()
        });
        closeModal();
        persistAndRender();
        showToast(
          `Abastecimento salvo (${formatLiters(rec.litersAdded)} • ${formatCurrency(rec.totalCost)}).`,
          'green'
        );
      });
    }
  );
}

function handleCompleteStage1() {
  try {
    const summary = tripManager.completeStage1();
    persistAndRender();
    openModal(
      'Etapa 1 Concluída — Chegada em Cravolândia',
      `
      <div class="form-grid">
        <div class="banner banner-green">
          <i data-lucide="flag"></i>
          <span>Chegada em Cravolândia registrada! A Etapa 2 (Cravolândia → Salvador) está liberada.</span>
        </div>
        <div class="metrics-grid" style="grid-template-columns:1fr 1fr;">
          <div class="metric-tile">
            <span class="metric-label">Distância Etapa 1</span>
            <span class="metric-value">${formatKm(summary.distanceRecordedKm)}</span>
          </div>
          <div class="metric-tile">
            <span class="metric-label">Tempo em movimento</span>
            <span class="metric-value">${formatElapsedSeconds(summary.movingSeconds)}</span>
          </div>
        </div>
        <button id="btn-modal-ok-s1" class="btn btn-lg btn-primary" type="button">Seguir para Etapa 2</button>
      </div>
      `,
      (body) => {
        body.querySelector('#btn-modal-ok-s1')?.addEventListener('click', closeModal);
      }
    );
  } catch (err) {
    showToast(err.message, 'red');
  }
}

function handleCompleteTrip() {
  openModal(
    'Concluir Viagem em Salvador',
    `
    <div class="form-grid">
      <p style="font-size:0.9rem;color:var(--text-secondary);">
        Deseja finalizar a viagem agora? O acompanhamento de GPS será encerrado e o relatório final será salvo no histórico.
      </p>
      <div class="action-row">
        <button id="btn-cancel-finish" class="btn btn-secondary" type="button">Cancelar</button>
        <button id="btn-confirm-finish" class="btn btn-success" type="button">Confirmar Conclusão</button>
      </div>
    </div>
    `,
    (body) => {
      body.querySelector('#btn-cancel-finish')?.addEventListener('click', closeModal);
      body.querySelector('#btn-confirm-finish')?.addEventListener('click', async () => {
        try {
          const report = tripManager.completeTrip(appState.routeBundle);
          appState.latestReport = report;
          stopTrackingServices();
          await storage.saveCompletedTrip(report);
          appState.history = await storage.getCompletedTrips();
          closeModal();
          persistAndRender();
          switchTab('history');
          showToast('Viagem concluída e salva no histórico!', 'green');
        } catch (err) {
          showToast(err.message, 'red');
        }
      });
    }
  );
}

async function handleResetTrip() {
  stopTrackingServices();
  tripManager = new TripManager(createInitialTripState(appState.config), appState.config);
  appState.trackPoints = [];
  appState.latestReport = null;
  appState.nearbyPromptWp = null;
  await storage.clearTrackPoints();
  persistAndRender();
  switchTab('dashboard');
  showToast('Planejamento reiniciado.', 'blue');
}

function openWaypointsEditorModal() {
  const canEdit = tripManager.getState().status === TRIP_STATUS.NOT_STARTED;
  openModal(
    'Editar Waypoints e Paradas Opcionais',
    `
    <div class="form-grid">
      <div class="banner banner-amber">
        <i data-lucide="alert-triangle"></i>
        <span>Os waypoints de <strong>Laje (BR-420)</strong> e <strong>Mutuípe</strong> garantem o acesso asfaltado pela ponte, evitando estradas de barro.</span>
      </div>
      ${
        !canEdit
          ? `<p class="text-amber" style="font-size:0.84rem;">A viagem já foi iniciada; a edição de waypoints é bloqueada após a partida para preservar a rota.</p>`
          : ''
      }
      <div style="max-height:260px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;">
        ${appState.waypoints
          .map(
            (w) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:var(--bg-surface-elevated);border-radius:8px;">
            <div style="font-size:0.82rem;">
              <strong>E${w.stage} • ${escapeHtml(w.name)}</strong><br>
              <span class="text-muted">${w.lat.toFixed(4)}, ${w.lon.toFixed(4)} ${w.mandatory ? '• Obrigatório' : '• Opcional'}</span>
            </div>
            ${
              canEdit && !w.mandatory
                ? `<button class="btn btn-sm btn-ghost js-del-wp" data-id="${escapeHtml(w.id)}" type="button">Remover</button>`
                : ''
            }
          </div>`
          )
          .join('')}
      </div>
      ${
        canEdit
          ? `
        <form id="form-add-wp" class="form-grid" style="border-top:1px solid var(--border-subtle);padding-top:12px;">
          <strong style="font-size:0.86rem;">Adicionar parada opcional</strong>
          <input id="new-wp-name" class="form-input" type="text" required placeholder="Nome da parada (ex.: Café em Gandu)">
          <div class="form-grid two-col">
            <input id="new-wp-lat" class="form-input" type="number" step="0.0001" required placeholder="Latitude (ex.: -13.7448)">
            <input id="new-wp-lon" class="form-input" type="number" step="0.0001" required placeholder="Longitude (ex.: -39.4844)">
          </div>
          <select id="new-wp-stage" class="form-select">
            <option value="1">Etapa 1 (Itabuna → Cravolândia)</option>
            <option value="2">Etapa 2 (Cravolândia → Salvador)</option>
          </select>
          <div class="action-row">
            <button class="btn btn-primary" type="submit">Adicionar e Recalcular</button>
            <button id="btn-reset-wps" class="btn btn-secondary" type="button">Restaurar Padrão</button>
          </div>
        </form>`
          : ''
      }
    </div>
    `,
    (body) => {
      body.querySelectorAll('.js-del-wp').forEach((btn) => {
        btn.addEventListener('click', async () => {
          appState.waypoints = appState.waypoints.filter((w) => w.id !== btn.dataset.id);
          storage.saveCustomWaypoints(appState.waypoints);
          closeModal();
          await refreshRouteAndStations(true);
          renderAll();
        });
      });

      body.querySelector('#btn-reset-wps')?.addEventListener('click', async () => {
        appState.waypoints = [...appState.baseItinerary.waypoints];
        storage.saveCustomWaypoints(null);
        closeModal();
        await refreshRouteAndStations(true);
        renderAll();
        showToast('Waypoints obrigatórios restaurados.', 'green');
      });

      body.querySelector('#form-add-wp')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = body.querySelector('#new-wp-name').value.trim();
        const lat = Number(body.querySelector('#new-wp-lat').value);
        const lon = Number(body.querySelector('#new-wp-lon').value);
        const stage = Number(body.querySelector('#new-wp-stage').value);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

        const stageWps = appState.waypoints.filter((w) => w.stage === stage);
        const insertOrder = stageWps.length ? stageWps[stageWps.length - 1].order - 0.1 : 10;

        appState.waypoints.push({
          id: `wp-opt-${Date.now()}`,
          stage,
          order: insertOrder,
          name,
          shortName: name,
          role: 'optional_stop',
          mandatory: false,
          lat,
          lon,
          highway: 'Parada opcional',
          surfaceNote: 'Parada personalizada pelo usuário',
          defaultStopMinutes: 15
        });
        appState.waypoints.sort((a, b) => a.order - b.order);
        appState.waypoints.forEach((w, i) => {
          w.order = i + 1;
        });
        storage.saveCustomWaypoints(appState.waypoints);
        closeModal();
        await refreshRouteAndStations(true);
        renderAll();
        showToast('Parada adicionada e rota recalculada.', 'green');
      });
    }
  );
}

function openSettingsModal() {
  const cfg = appState.config;
  openModal(
    'Configurações da Moto, Combustível e Simulação',
    `
    <form id="form-settings" class="form-grid">
      <div class="form-field">
        <label class="form-label" for="cfg-moto">Motocicleta</label>
        <input id="cfg-moto" class="form-input" type="text" required value="${escapeHtml(cfg.motorcycle)}">
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="cfg-date">Data prevista</label>
          <input id="cfg-date" class="form-input" type="date" value="${escapeHtml(cfg.plannedDate)}">
        </div>
        <div class="form-field">
          <label class="form-label" for="cfg-dep">Horário de partida</label>
          <input id="cfg-dep" class="form-input" type="time" value="${escapeHtml(cfg.departureTime)}">
        </div>
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="cfg-tank">Capacidade do tanque (L)</label>
          <input id="cfg-tank" class="form-input" type="number" step="0.1" value="${cfg.tankCapacityLiters}">
        </div>
        <div class="form-field">
          <label class="form-label" for="cfg-res">Reserva considerada (L)</label>
          <input id="cfg-res" class="form-input" type="number" step="0.1" value="${cfg.reserveLiters}">
        </div>
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="cfg-eco">Consumo econômico (km/L)</label>
          <input id="cfg-eco" class="form-input" type="number" step="0.5" value="${cfg.consumptionEcoKmL}">
        </div>
        <div class="form-field">
          <label class="form-label" for="cfg-avg">Consumo médio (km/L)</label>
          <input id="cfg-avg" class="form-input" type="number" step="0.5" value="${cfg.consumptionAvgKmL}">
        </div>
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="cfg-cons">Consumo conservador (km/L)</label>
          <input id="cfg-cons" class="form-input" type="number" step="0.5" value="${cfg.consumptionConservativeKmL}">
        </div>
        <div class="form-field">
          <label class="form-label" for="cfg-price">Preço da gasolina (R$/L)</label>
          <input id="cfg-price" class="form-input" type="number" step="0.01" value="${cfg.fuelPricePerLiter}">
        </div>
      </div>
      <div class="form-grid two-col">
        <div class="form-field">
          <label class="form-label" for="cfg-detour">Desvio máx. para postos (km)</label>
          <input id="cfg-detour" class="form-input" type="number" step="0.5" min="0.5" max="20" value="${cfg.maxStationDetourKm}">
        </div>
        <div class="form-field">
          <label class="form-label" for="cfg-refuel-max">Intervalo máx. abastec. (km)</label>
          <input id="cfg-refuel-max" class="form-input" type="number" step="10" value="${cfg.recommendedRefuelMaxKm}">
        </div>
      </div>
      <div class="form-field">
        <label class="form-label" for="cfg-cruise-speed">Velocidade média considerada (km/h)</label>
        <input id="cfg-cruise-speed" class="form-input" type="number" min="20" max="130" step="5" value="${cfg.cruiseSpeedKmh || 80}">
      </div>

      <label class="checkbox-row">
        <input id="cfg-wakelock" type="checkbox" ${cfg.wakeLockEnabled ? 'checked' : ''}>
        <span>Manter tela ativa durante a navegação (Screen Wake Lock, quando suportado)</span>
      </label>

      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="btn-cfg-toggle-theme" class="btn btn-sm btn-secondary" type="button">
          Tema: ${cfg.theme === 'light' ? 'Claro (mudar para escuro)' : 'Escuro (mudar para claro)'}
        </button>
      </div>

      <div style="border-top:1px solid var(--border-subtle);padding-top:12px;">
        <div class="banner banner-amber" style="margin-bottom:10px;">
          <i data-lucide="flask-conical"></i>
          <span><strong>Modo de Simulação (apenas testes):</strong> desativado por padrão. Gera deslocamento artificial sobre a geometria da rota para testar alertas e etapas sem viajar.</span>
        </div>
        <label class="checkbox-row">
          <input id="cfg-sim-enabled" type="checkbox" ${appState.simEnabled ? 'checked' : ''}>
          <span>Ativar Modo de Simulação</span>
        </label>
        <div id="sim-controls-box" class="${appState.simEnabled ? '' : 'hidden'}" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
          <button id="btn-sim-jump-laje" class="btn btn-sm btn-secondary" type="button">Simular em Laje (km 233)</button>
          <button id="btn-sim-jump-crav" class="btn btn-sm btn-secondary" type="button">Simular Cravolândia (km 306)</button>
          <button id="btn-sim-jump-saj" class="btn btn-sm btn-secondary" type="button">Simular SAJ (km 421)</button>
        </div>
      </div>

      <div class="banner banner-blue">
        <i data-lucide="lock"></i>
        <span><strong>Privacidade:</strong> seu histórico de GPS fica salvo apenas localmente neste dispositivo. Consultas de mapas, rotas e postos enviam apenas coordenadas necessárias ao OpenStreetMap, OSRM e Overpass API.</span>
      </div>

      <div class="action-row">
        <button class="btn btn-primary" type="submit">Salvar Configurações</button>
        <button id="btn-clear-all-data" class="btn btn-danger" type="button">Excluir todos os dados</button>
      </div>
    </form>
    `,
    (body) => {
      const simCheck = body.querySelector('#cfg-sim-enabled');
      const simBox = body.querySelector('#sim-controls-box');
      simCheck?.addEventListener('change', () => {
        simBox?.classList.toggle('hidden', !simCheck.checked);
      });

      body.querySelector('#btn-sim-jump-laje')?.addEventListener('click', () => {
        simController?.jumpToKm(233);
        showToast('Simulação movida para Laje (BR-420).', 'amber');
      });
      body.querySelector('#btn-sim-jump-crav')?.addEventListener('click', () => {
        simController?.jumpToKm(306);
        showToast('Simulação movida para Cravolândia.', 'amber');
      });
      body.querySelector('#btn-sim-jump-saj')?.addEventListener('click', () => {
        simController?.jumpToKm(421);
        showToast('Simulação movida para Santo Antônio de Jesus.', 'amber');
      });

      body.querySelector('#btn-cfg-toggle-theme')?.addEventListener('click', (e) => {
        const next = appState.config.theme === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        e.currentTarget.textContent =
          next === 'light' ? 'Tema: Claro (mudar para escuro)' : 'Tema: Escuro (mudar para claro)';
      });

      body.querySelector('#btn-clear-all-data')?.addEventListener('click', async () => {
        await storage.clearAllData();
        appState.config = { ...DEFAULT_CONFIG };
        appState.history = [];
        await handleResetTrip();
        closeModal();
        showToast('Todos os dados locais foram excluídos.', 'green');
      });

      body.querySelector('#form-settings')?.addEventListener('submit', (e) => {
        e.preventDefault();
        appState.config = {
          ...appState.config,
          motorcycle: body.querySelector('#cfg-moto').value.trim(),
          plannedDate: body.querySelector('#cfg-date').value,
          departureTime: body.querySelector('#cfg-dep').value,
          tankCapacityLiters: Number(body.querySelector('#cfg-tank').value) || 11.9,
          reserveLiters: Number(body.querySelector('#cfg-res').value) || 3.0,
          consumptionEcoKmL: Number(body.querySelector('#cfg-eco').value) || 40,
          consumptionAvgKmL: Number(body.querySelector('#cfg-avg').value) || 35,
          consumptionConservativeKmL: Number(body.querySelector('#cfg-cons').value) || 30,
          fuelPricePerLiter: Number(body.querySelector('#cfg-price').value) || 7.0,
          maxStationDetourKm: Number(body.querySelector('#cfg-detour').value) || 4.0,
          recommendedRefuelMaxKm: Number(body.querySelector('#cfg-refuel-max').value) || 200,
          cruiseSpeedKmh: Number(body.querySelector('#cfg-cruise-speed').value) || 80,
          wakeLockEnabled: body.querySelector('#cfg-wakelock').checked
        };
        storage.saveConfig(appState.config);
        tripManager.updateConfig(appState.config);

        const wantSim = body.querySelector('#cfg-sim-enabled').checked;
        if (wantSim && !appState.simEnabled) {
          enableSimulationMode();
        } else if (!wantSim && appState.simEnabled) {
          disableSimulationMode();
        }

        closeModal();
        renderAll();
        showToast('Configurações salvas.', 'green');
      });
    }
  );
}

/* ---------------- Tracking & Simulation ---------------- */

async function handleIncomingFix(fix) {
  const activeStage = tripManager.getState().activeStage || 1;
  const proj = estimateRemainingKmFromPosition(fix.lat, fix.lon, appState.routeBundle, activeStage);
  const { nearbyWaypoint } = tripManager.applyLocationFix(fix, proj, appState.waypoints);

  if (tripManager.getState().status === TRIP_STATUS.IN_PROGRESS) {
    const pt = {
      lat: fix.lat,
      lon: fix.lon,
      timestamp: fix.timestamp,
      isSimulated: Boolean(fix.isSimulated)
    };
    appState.trackPoints.push(pt);
    storage.appendTrackPoint(pt);
  }

  if (nearbyWaypoint && appState.nearbyPromptWp?.id !== nearbyWaypoint.id) {
    appState.nearbyPromptWp = nearbyWaypoint;
    showToast(`Você está próximo de ${nearbyWaypoint.shortName}. Confirme a chegada quando seguro.`, 'blue');
  }

  storage.saveTripState(tripManager.getState());
  renderAll();

  if (!fix.isSimulated && !poiSearchedCells.has(toPoiCellKey(fix.lat, fix.lon))) {
    loadPoisNear(fix.lat, fix.lon, false);
  }
}

function startTrackingServices() {
  if (appState.simEnabled) {
    simController?.start(
      appState.routeBundle,
      tripManager.getState().routeProgressKm || 0,
      appState.config.cruiseSpeedKmh || 80
    );
  } else {
    geoManager?.start();
    if (appState.config.wakeLockEnabled) {
      geoManager?.requestWakeLock();
    }
  }
}

function stopTrackingServices() {
  geoManager?.stop();
  simController?.stop();
}

function enableSimulationMode() {
  appState.simEnabled = true;
  geoManager?.stop();
  if (tripManager.getState().status === TRIP_STATUS.IN_PROGRESS) {
    simController?.start(
      appState.routeBundle,
      tripManager.getState().routeProgressKm || 0,
      appState.config.cruiseSpeedKmh || 80
    );
  }
  showToast('Modo de Simulação ativado (apenas dados simulados).', 'amber');
}

function disableSimulationMode() {
  appState.simEnabled = false;
  simController?.stop();
  if (tripManager.getState().status === TRIP_STATUS.IN_PROGRESS) {
    geoManager?.start();
  }
  showToast('Modo de Simulação desativado.', 'blue');
}

/* ---------------- Tab Navigation ---------------- */

function switchTab(tabName) {
  appState.activeTab = tabName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  const map = {
    dashboard: 'view-dashboard',
    map: 'view-map',
    route: 'view-route',
    fuel: 'view-fuel',
    history: 'view-history'
  };

  document.querySelectorAll('.tab-view').forEach((view) => {
    view.classList.toggle('active', view.id === map[tabName]);
  });

  renderAll();
  if (tabName === 'map') {
    mapController?.invalidateSize();
    const currentFix = tripManager.getState().lastFix;
    if (currentFix) {
      loadPoisNear(currentFix.lat, currentFix.lon, false);
    } else if (!appState.simEnabled) {
      geoManager?.getCurrentPositionOnce(7000).then((fix) => {
        if (fix) {
          loadPoisNear(fix.lat, fix.lon, false);
          if (mapController?.autoFollow) {
            mapController.centerOnUser(fix);
          }
        }
      });
    }
    const mapCenter = mapController?.getCenter();
    if (mapCenter && !currentFix) {
      loadPoisNear(mapCenter.lat, mapCenter.lon, false);
    }
    if (!appState.routeBundle?.available) return;
    if (currentFix && mapController.autoFollow) {
      mapController.centerOnUser(currentFix);
    } else {
      mapController.fitRoute(appState.routeBundle, appState.waypoints);
    }
  }
}

/* ---------------- Data Loading & Boot ---------------- */

const poiSearchedCells = new Set();
const poiInFlightCells = new Set();

function toPoiCellKey(lat, lon) {
  return `${Number(lat).toFixed(2)}:${Number(lon).toFixed(2)}`;
}

function mergePlaceLists(existing = [], incoming = []) {
  const byId = new Map();
  for (const item of existing) {
    if (item?.id) byId.set(item.id, item);
  }
  for (const item of incoming) {
    if (item?.id) byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

async function loadPoisNear(lat, lon, force = false, { radiusM = 12000, silent = true } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  const cellKey = toPoiCellKey(lat, lon);
  if (poiInFlightCells.has(cellKey)) return;
  if (!force && poiSearchedCells.has(cellKey)) return;
  poiInFlightCells.add(cellKey);

  appState.areaPoisLoading = true;
  if (appState.activeTab === 'map') {
    renderMapSheet(getComputedSnapshot());
  }

  try {
    const res = await fetchPlacesInArea({ centerLat: lat, centerLon: lon, radiusM });
    const total = (res.fuel?.length || 0) + (res.food?.length || 0) + (res.lodging?.length || 0);
    if (total > 0) {
      poiSearchedCells.add(cellKey);
    }

    appState.foodPlaces = mergePlaceLists(appState.foodPlaces, res.food || []);
    appState.lodgingPlaces = mergePlaceLists(appState.lodgingPlaces, res.lodging || []);

    const mergedFuel = mergeStations(appState.stations, res.fuel || []);
    const routedFuel = enrichStationsWithRoute(mergedFuel, appState.routeBundle);
    appState.stations = enrichStationsWithNearbyServices(
      routedFuel,
      appState.foodPlaces,
      appState.lodgingPlaces
    );
    if (appState.stations.length > (appState.priorityStations?.length || 0)) {
      appState.stationsMessage = `${appState.stations.length} postos operacionais reais carregados no mapa (rota e região).`;
    }

    if (!silent) {
      showToast(
        total > 0
          ? `Área atualizada: ${res.fuel?.length || 0} postos, ${res.food?.length || 0} alimentação e ${res.lodging?.length || 0} hospedagem.`
          : 'Nenhum novo local encontrado neste raio; tente aproximar outra cidade.',
        total > 0 ? 'green' : 'blue'
      );
    }
  } finally {
    poiInFlightCells.delete(cellKey);
    appState.areaPoisLoading = poiInFlightCells.size > 0;
    renderAll();
  }
}

let corridorPoisStarted = false;
async function ensureCorridorPoisLoaded() {
  if (corridorPoisStarted) return;
  corridorPoisStarted = true;
  await new Promise((r) => setTimeout(r, 900));
  // Key highway corridor stops: Laje/Mutuípe, Gandu, Sto. Antônio de Jesus
  const anchors = [
    [-13.185, -39.423],
    [-13.744, -39.486],
    [-12.971, -39.261]
  ];
  for (const [lat, lon] of anchors) {
    await loadPoisNear(lat, lon, false, { radiusM: 9000, silent: true });
    await new Promise((r) => setTimeout(r, 450));
  }
}

async function refreshStations(forceRefresh = false) {
  const res = await loadStationsAlongRoute(
    appState.priorityStations,
    appState.routeBundle,
    forceRefresh
  );
  const merged = mergeStations(res.stations, appState.stations.filter((s) => !s.priority));
  appState.stations = enrichStationsWithNearbyServices(
    enrichStationsWithRoute(merged, appState.routeBundle),
    appState.foodPlaces,
    appState.lodgingPlaces
  );
  if (appState.stations.length > (appState.priorityStations?.length || 0)) {
    appState.stationsMessage = `${appState.stations.length} postos operacionais reais carregados no mapa (rota e região).`;
  } else {
    appState.stationsMessage = res.message;
  }
}

async function refreshRouteAndStations(forceRefresh = false) {
  appState.routeBundle = await loadFullRoute(appState.waypoints, forceRefresh);
  appState.stations = enrichStationsWithNearbyServices(
    enrichStationsWithRoute(
      appState.stations.length ? appState.stations : appState.priorityStations,
      appState.routeBundle
    ),
    appState.foodPlaces,
    appState.lodgingPlaces
  );
  renderAll();
  refreshStations(false).then(() => ensureCorridorPoisLoaded());
}

async function getBestCurrentLocation() {
  const trip = tripManager.getState();
  if (!appState.simEnabled && geoManager) {
    const fresh = await geoManager.getCurrentPositionOnce(2200);
    if (fresh) return fresh;
  }
  return trip.lastFix || null;
}

async function openAppleMapsDynamic({ forceOriginalRoute = false, providerOverride = null } = {}) {
  const trip = tripManager.getState();
  storage.saveTripState(trip);

  const loc = await getBestCurrentLocation();
  const snap = getComputedSnapshot();
  const nav = buildDynamicNavigationUrls({
    tripState: trip,
    waypoints: appState.waypoints,
    currentLocation: loc,
    targetStation: snap.targetStation
  });

  const provider =
    providerOverride ||
    (appState.config.navigationProvider === NAV_PROVIDERS.GOOGLE_MAPS
      ? NAV_PROVIDERS.GOOGLE_MAPS
      : NAV_PROVIDERS.APPLE_MAPS);

  let targetUrl = getPreferredExternalUrl(provider, nav.resumeAppleMapsUrl, nav.resumeGoogleMapsUrl);
  if (!forceOriginalRoute && trip.detouringToStation && nav.stationAppleMapsUrl) {
    targetUrl = getPreferredExternalUrl(provider, nav.stationAppleMapsUrl, nav.stationGoogleMapsUrl);
  }

  window.open(targetUrl, '_blank', 'noopener');
  showToast(
    `Abrindo ${provider === NAV_PROVIDERS.GOOGLE_MAPS ? 'Google Maps' : 'Apple Maps'} (Etapa ${nav.activeStage}, ${nav.pendingMandatoryCount} pontos obrigatórios pendentes).`,
    'blue'
  );
}

async function handleResumeOriginalRoute() {
  tripManager.clearStationDetour();
  persistAndRender();
  await openAppleMapsDynamic({ forceOriginalRoute: true });
}

function openOdometerCorrectionModal() {
  const trip = tripManager.getState();
  const breakdown = tripManager.getDistanceBreakdown();
  const currentPanelVal =
    trip.currentOdometerKm != null
      ? trip.currentOdometerKm.toFixed(1)
      : ((trip.startOdometerKm || 0) + breakdown.effectiveDistanceKm).toFixed(1);

  openModal(
    'Corrigir Quilometragem pelo Hodômetro',
    `
    <form id="form-fix-odo" class="form-grid">
      <div class="banner banner-blue">
        <i data-lucide="info"></i>
        <span>
          <strong>Distâncias separadas:</strong><br>
          GPS registrado: <strong>${formatKm(breakdown.gpsRecordedKm)}</strong><br>
          Estimado na rota: <strong>${formatKm(breakdown.routeEstimatedKm)}</strong><br>
          ${breakdown.manualDistanceKm != null ? `Manual informado: <strong>${formatKm(breakdown.manualDistanceKm)}</strong>` : 'Nenhum ajuste manual ainda.'}
        </span>
      </div>
      <div class="form-field">
        <label class="form-label" for="odo-panel-input">Quilometragem atual do painel da moto (km)</label>
        <input id="odo-panel-input" class="form-input" type="number" step="0.1" min="${trip.startOdometerKm || 0}" required value="${currentPanelVal}">
        <span style="font-size:0.74rem;color:var(--text-secondary);">Hodômetro inicial registrado: ${formatKm(trip.startOdometerKm || 0)}</span>
      </div>
      <button class="btn btn-lg btn-primary" type="submit">Aplicar Correção Manual</button>
    </form>
    `,
    (body) => {
      body.querySelector('#form-fix-odo')?.addEventListener('submit', (e) => {
        e.preventDefault();
        try {
          const val = body.querySelector('#odo-panel-input').value;
          tripManager.correctOdometer(val);
          closeModal();
          persistAndRender();
          showToast('Quilometragem corrigida manualmente sem alterar pontos GPS.', 'green');
        } catch (err) {
          showToast(err.message, 'red');
        }
      });
    }
  );
}

function openRoutesHubModal() {
  const snap = getComputedSnapshot();
  const html = renderRoutesHubHtml({
    presets: snap.routePresets,
    activeProvider: snap.cfg.navigationProvider || NAV_PROVIDERS.APPLE_MAPS,
    hasValidLocation: Boolean(snap.trip.lastFix)
  });

  openModal('Central Rotas e GPS', html, (body) => {
    bindRoutesHubEvents(body, snap, true);
  });
}

function bindRoutesHubEvents(container, snap, isModal = false) {
  container.querySelectorAll('.js-select-provider').forEach((btn) => {
    btn.addEventListener('click', () => {
      const provider = btn.dataset.provider;
      appState.config.navigationProvider = provider;
      storage.saveConfig(appState.config);
      if (isModal) {
        closeModal();
        if (provider === NAV_PROVIDERS.INTERNAL_MAP) {
          switchTab('map');
        } else {
          openRoutesHubModal();
        }
      } else {
        renderAll();
        if (provider === NAV_PROVIDERS.INTERNAL_MAP) {
          switchTab('map');
        }
      }
      showToast('Provedor de navegação atualizado (estado da viagem preservado).', 'green');
    });
  });

  const getPreset = (id) => snap.routePresets.find((p) => p.id === id);

  container.querySelectorAll('.js-preset-apple').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = getPreset(btn.dataset.id);
      if (!p) return;
      window.open(p.appleMapsUrl, '_blank', 'noopener');
    });
  });

  container.querySelectorAll('.js-preset-google').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = getPreset(btn.dataset.id);
      if (!p) return;
      window.open(p.googleMapsUrl, '_blank', 'noopener');
    });
  });

  container.querySelectorAll('.js-preset-internal').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = getPreset(btn.dataset.id);
      if (!p) return;
      if (isModal) closeModal();
      switchTab('map');
      setTimeout(() => {
        mapController?.fitWaypoints(p.segmentWaypoints);
      }, 120);
    });
  });

  container.querySelectorAll('.js-preset-copy').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = getPreset(btn.dataset.id);
      if (!p) return;
      const link = getPreferredExternalUrl(
        appState.config.navigationProvider,
        p.appleMapsUrl,
        p.googleMapsUrl
      );
      try {
        await navigator.clipboard.writeText(link);
        showToast(`Link de "${p.title}" copiado!`, 'green');
      } catch {
        showToast(link, 'blue', 6000);
      }
    });
  });

  container.querySelectorAll('.js-preset-from-here').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = getPreset(btn.dataset.id);
      if (!p) return;
      const loc = await getBestCurrentLocation();
      const destWp = p.segmentWaypoints[p.segmentWaypoints.length - 1];
      const mids = p.segmentWaypoints.slice(1, -1).map(toCoordParam);
      const source = loc ? toCoordParam(loc) : null;
      const appleUrl = generateAppleMapsURL(source, toCoordParam(destWp), mids);
      const googleUrl = generateGoogleMapsURL(source, toCoordParam(destWp), mids);
      const targetUrl = getPreferredExternalUrl(
        appState.config.navigationProvider,
        appleUrl,
        googleUrl
      );
      window.open(targetUrl, '_blank', 'noopener');
    });
  });
}

function openOfflinePrepModal() {
  const snap = getComputedSnapshot();
  const html = renderOfflinePrepHtml({
    checklist: snap.offlineChecklist,
    offlinePackageSavedAt: appState.offlinePackageSavedAt,
    routeAvailable: Boolean(appState.routeBundle?.available)
  });

  openModal('Preparar Viagem Offline', html, (body) => {
    bindOfflinePrepEvents(body, snap, true);
  });
}

function openHelpModal(startStep = 0) {
  const steps = [
    {
      tag: 'Passo 1 de 4 • Antes de sair',
      icon: 'download-cloud',
      title: 'Salve tudo no celular para não ficar sem sinal',
      points: [
        'Na tela <strong>Início</strong>, toque no botão <strong>Modo offline</strong>.',
        'Clique em <strong>PREPARAR TODOS OS DADOS OFFLINE</strong> para salvar o roteiro, os postos e os links no aparelho.',
        'Se for usar o <strong>iPhone</strong>, toque em <strong>Instruções Apple Maps Offline</strong> e baixe as regiões da Bahia dentro do app Mapas.'
      ],
      quickLabel: 'Abrir Modo Offline agora',
      quickAction: () => {
        closeModal();
        openOfflinePrepModal();
      }
    },
    {
      tag: 'Passo 2 de 4 • Ao pegar a moto',
      icon: 'play',
      title: 'Inicie a viagem quando o carreto chegar em Itabuna',
      points: [
        'Toque no botão azul grande <strong>INICIAR VIAGEM</strong> na tela <strong>Início</strong>.',
        'Informe a <strong>hora real da saída</strong>, a <strong>quilometragem do painel</strong> da FZ15 e quantos <strong>litros</strong> estão no tanque.',
        'O aplicativo passa a calcular sua <strong>autonomia</strong>, <strong>distância restante</strong> e <strong>previsão de chegada</strong>.'
      ],
      quickLabel: null
    },
    {
      tag: 'Passo 3 de 4 • Rota sem estrada de barro',
      icon: 'navigation',
      title: 'Use o Apple Maps passando por Laje e Ponte de Mutuípe',
      points: [
        'O roteiro força a saída pela <strong>BR-101</strong> até o entroncamento asfaltado da <strong>BR-420 em Laje</strong>, seguindo pela <strong>ponte de Mutuípe</strong> até Cravolândia.',
        'Durante a viagem, toque em <strong>ABRIR GPS NO IPHONE (APPLE MAPS)</strong> para navegar apenas pelos pontos que ainda faltam.',
        'Se o iPhone não abrir a rota inteira de uma vez, vá em <strong>Roteiro → Rotas & Apple Maps</strong> e abra <strong>Trecho 01</strong> (Itabuna → Laje) e depois <strong>Trecho 02</strong> (Laje → Cravolândia).'
      ],
      quickLabel: 'Ver Rotas Prontas',
      quickAction: () => {
        closeModal();
        appState.routeSubTab = 'presets';
        switchTab('route');
      }
    },
    {
      tag: 'Passo 4 de 4 • Postos, Paradas e Chegada',
      icon: 'fuel',
      title: 'Controle gasolina, paradas e as duas etapas',
      points: [
        'Na aba <strong>Combustível</strong>, veja os postos à frente na rodovia. Toque em <strong>Apple Maps</strong> para ir até o posto e depois em <strong>RETOMAR ROTA ORIGINAL</strong>.',
        'Quando parar para comer, descansar ou abastecer, toque em <strong>Confirmar Parada</strong> ou <strong>Abastecer</strong> para atualizar o tanque.',
        'Ao chegar em Cravolândia, toque em <strong>Concluir Etapa 1</strong>. Ao chegar em Salvador, toque em <strong>Concluir Viagem</strong> para gerar o relatório.'
      ],
      quickLabel: null
    }
  ];

  const numericStep = Number.isInteger(startStep) ? startStep : 0;
  let current = Math.max(0, Math.min(steps.length - 1, numericStep));

  const renderStep = () => {
    const s = steps[current];
    const isLast = current === steps.length - 1;
    const isSeen = localStorage.getItem('fz15_tutorial_seen') === '1';

    openModal(
      'Tutorial Rápido — Como Usar',
      `
      <div class="tutorial-box">
        <div class="tutorial-hero">
          <div class="tutorial-icon-ring">
            <i data-lucide="${s.icon}" width="26" height="26"></i>
          </div>
          <span class="tutorial-step-tag">${s.tag}</span>
          <h3 class="tutorial-heading">${s.title}</h3>
          <div class="tutorial-list">
            ${s.points
              .map(
                (pt, i) => `
              <div class="tutorial-point">
                <span class="guide-num">${i + 1}</span>
                <div>${pt}</div>
              </div>`
              )
              .join('')}
          </div>
          ${
            s.quickLabel
              ? `<button id="btn-tut-quick" class="btn btn-sm btn-secondary" type="button">${s.quickLabel}</button>`
              : ''
          }
        </div>

        <div class="tutorial-dots" aria-label="Progresso do tutorial">
          ${steps
            .map(
              (_, idx) => `<span class="tutorial-dot ${idx === current ? 'active' : ''}"></span>`
            )
            .join('')}
        </div>

        <label class="checkbox-row" style="font-size:0.8rem;color:var(--text-secondary);">
          <input id="tut-dont-show" type="checkbox" ${isSeen ? 'checked' : ''}>
          <span>Não mostrar este tutorial automaticamente ao abrir</span>
        </label>

        <div class="tutorial-footer">
          <button id="btn-tut-prev" class="btn btn-secondary" type="button" ${current === 0 ? 'disabled' : ''}>
            Anterior
          </button>
          <button id="btn-tut-next" class="btn btn-primary" type="button" style="flex:1;">
            ${isLast ? 'Começar a usar' : 'Próximo'}
          </button>
        </div>
      </div>
      `,
      (body) => {
        const persistDontShow = () => {
          const checked = body.querySelector('#tut-dont-show')?.checked;
          if (checked) localStorage.setItem('fz15_tutorial_seen', '1');
          else localStorage.removeItem('fz15_tutorial_seen');
        };

        body.querySelector('#tut-dont-show')?.addEventListener('change', persistDontShow);
        body.querySelector('#btn-tut-quick')?.addEventListener('click', () => {
          localStorage.setItem('fz15_tutorial_seen', '1');
          s.quickAction?.();
        });
        body.querySelector('#btn-tut-prev')?.addEventListener('click', () => {
          if (current > 0) {
            current -= 1;
            renderStep();
          }
        });
        body.querySelector('#btn-tut-next')?.addEventListener('click', () => {
          if (!isLast) {
            current += 1;
            renderStep();
          } else {
            localStorage.setItem('fz15_tutorial_seen', '1');
            closeModal();
          }
        });
      }
    );
  };

  renderStep();
}

function bindOfflinePrepEvents(container, snap, isModal = false) {
  container.querySelector('#btn-prepare-all-offline')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Preparando pacote offline...';
    try {
      if (navigator.onLine && !appState.routeBundle?.available) {
        await refreshRouteAndStations(false);
      }
      const latestSnap = getComputedSnapshot();
      const pkg = await prepareAllOfflineData({
        routeBundle: appState.routeBundle,
        waypoints: appState.waypoints,
        stations: appState.stations,
        presets: latestSnap.routePresets,
        tripState: tripManager.getState(),
        config: appState.config
      });
      appState.offlinePackageSavedAt = pkg.savedAt;
      renderAll();
      if (isModal) openOfflinePrepModal();
      showToast('Pacote offline completo salvo no dispositivo!', 'green');
    } catch (err) {
      showToast(`Erro ao preparar pacote offline: ${err.message}`, 'red');
    } finally {
      btn.disabled = false;
    }
  });

  container.querySelectorAll('.js-offline-check').forEach((checkbox) => {
    checkbox.addEventListener('change', () => {
      const key = checkbox.dataset.key;
      appState.offlineChecklist = {
        ...appState.offlineChecklist,
        [key]: checkbox.checked
      };
      storage.saveOfflineChecklist(appState.offlineChecklist);
      renderAll();
      if (isModal) openOfflinePrepModal();
    });
  });

  container.querySelector('#btn-exp-gpx')?.addEventListener('click', () => {
    const gpx = buildPlannedRouteGpx(appState.routeBundle, appState.waypoints);
    downloadTextFile('fz15-rota-completa.gpx', gpx, 'application/gpx+xml');
  });
  container.querySelector('#btn-exp-geojson')?.addEventListener('click', () => {
    const gj = buildGeoJsonFromRoute(appState.routeBundle, appState.waypoints);
    downloadTextFile('fz15-rota-completa.geojson', JSON.stringify(gj, null, 2), 'application/geo+json');
  });
  container.querySelector('#btn-exp-pdf')?.addEventListener('click', () => window.print());
  container.querySelector('#btn-exp-stations')?.addEventListener('click', () => {
    const txt = buildStationsContingencyText(appState.stations);
    downloadTextFile('fz15-postos-coordenadas.txt', txt, 'text/plain;charset=utf-8');
  });
  container.querySelector('#btn-exp-apple-links')?.addEventListener('click', () => {
    const txt = buildAppleMapsLinksText(snap.routePresets);
    downloadTextFile('fz15-links-apple-maps.txt', txt, 'text/plain;charset=utf-8');
  });
  container.querySelector('#btn-exp-summary')?.addEventListener('click', () => {
    const txt = buildStagesSummaryText(snap.routePresets, appState.waypoints);
    downloadTextFile('fz15-resumo-etapas-rodovias.txt', txt, 'text/plain;charset=utf-8');
  });
}

function bindStaticEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btn-modal-close')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  document.getElementById('btn-open-help')?.addEventListener('click', () => openHelpModal(0));
  document.getElementById('btn-open-settings')?.addEventListener('click', openSettingsModal);
  document.getElementById('btn-open-share')?.addEventListener('click', openLiveShareModal);
  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    applyTheme(appState.config.theme === 'dark' ? 'light' : 'dark');
  });

  // Map controls
  document.getElementById('sheet-handle')?.addEventListener('click', () => {
    document.getElementById('map-bottom-sheet')?.classList.toggle('collapsed');
    requestAnimationFrame(positionSpeedometer);
  });
  window.addEventListener('resize', positionSpeedometer);

  const requestAndCenterUser = async () => {
    const existing = tripManager.getState().lastFix;
    if (existing && mapController?.centerOnUser(existing)) {
      if (!appState.simEnabled) {
        geoManager?.getCurrentPositionOnce(6000);
      }
      return;
    }
    showToast('Buscando sua localização atual...', 'blue', 2500);
    const fix = await geoManager?.getCurrentPositionOnce(7000);
    if (fix) {
      mapController?.centerOnUser(fix);
      showToast('Localização atualizada!', 'green', 2500);
    } else {
      showToast('Não foi possível obter a localização. Verifique as permissões do navegador.', 'amber');
    }
  };

  document.getElementById('btn-map-center')?.addEventListener('click', requestAndCenterUser);
  document.getElementById('map-gps-pill')?.addEventListener('click', requestAndCenterUser);

  document.getElementById('btn-map-follow')?.addEventListener('click', (e) => {
    const active = mapController?.toggleFollow();
    e.currentTarget.classList.toggle('active', Boolean(active));
  });

  document.getElementById('btn-map-fit')?.addEventListener('click', () => {
    mapController?.fitRoute(appState.routeBundle, appState.waypoints);
  });

  document.getElementById('btn-map-zoom-in')?.addEventListener('click', () => mapController?.zoomIn());
  document.getElementById('btn-map-zoom-out')?.addEventListener('click', () => mapController?.zoomOut());

  document.getElementById('btn-map-stations')?.addEventListener('click', (e) => {
    const visible = mapController?.toggleStations();
    e.currentTarget.classList.toggle('active', Boolean(visible));
    renderMapSheet(getComputedSnapshot());
  });

  document.getElementById('btn-map-food')?.addEventListener('click', (e) => {
    const visible = mapController?.toggleFood();
    e.currentTarget.classList.toggle('active', Boolean(visible));
    renderMapSheet(getComputedSnapshot());
  });

  document.getElementById('btn-map-lodging')?.addEventListener('click', (e) => {
    const visible = mapController?.toggleLodging();
    e.currentTarget.classList.toggle('active', Boolean(visible));
    renderMapSheet(getComputedSnapshot());
  });

  document.getElementById('btn-map-search-area')?.addEventListener('click', () => {
    const center = mapController?.getCenter();
    if (!center) return;
    loadPoisNear(center.lat, center.lon, true, { radiusM: 12000, silent: false });
  });

  document.getElementById('btn-map-routes-hub')?.addEventListener('click', openRoutesHubModal);

  document.getElementById('btn-map-external')?.addEventListener('click', () => {
    openAppleMapsDynamic();
  });

  document.getElementById('btn-sheet-apple-gps')?.addEventListener('click', () => {
    openAppleMapsDynamic({ providerOverride: NAV_PROVIDERS.APPLE_MAPS });
  });

  document.getElementById('btn-sheet-resume-original')?.addEventListener('click', () => {
    handleResumeOriginalRoute();
  });

  document.getElementById('btn-sheet-finish')?.addEventListener('click', () => {
    handleCompleteTrip();
  });

  document.getElementById('btn-sheet-quick-action')?.addEventListener('click', () => {
    const status = tripManager.getState().status;
    if (status === TRIP_STATUS.NOT_STARTED) openStartTripModal();
    else if (status === TRIP_STATUS.IN_PROGRESS) openStopModal();
    else if (status === TRIP_STATUS.PAUSED) handleResumeTrip();
    else switchTab('history');
  });

  document.getElementById('btn-sheet-refuel')?.addEventListener('click', () => openRefuelModal());
  document.getElementById('btn-sheet-stop')?.addEventListener('click', () => {
    const trip = tripManager.getState();
    if (trip.activeStage === 1 && !trip.stage1Completed) handleCompleteStage1();
    else handleCompleteTrip();
  });

  window.addEventListener('online', () => {
    updateConnectivityBadge();
    // Signal is back: send the latest position and anything logged offline right away.
    if (liveShare?.isActive()) {
      liveShare.clearBackoff();
      pumpLiveShare(getComputedSnapshot(), { force: true });
    }
  });
  window.addEventListener('offline', updateConnectivityBadge);
  window.addEventListener('pageshow', () => {
    if (tripManager?.getState()?.status === TRIP_STATUS.IN_PROGRESS && !appState.simEnabled) {
      geoManager?.getCurrentPositionOnce(4000);
    }
    updateConnectivityBadge();
    resumeLiveShare();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resumeLiveShare();
    else pauseLiveShare();
  });
  window.addEventListener('pagehide', pauseLiveShare);
}

/** App closed or sent to the background: the browser stops the GPS, so followers see "app fechado". */
function pauseLiveShare() {
  if (!liveShare?.isActive() || appState.simEnabled) return;
  liveShare.setAway(true);
}

/** Back in the app (e.g. after Apple Maps): reconnect and send the real position right away. */
function resumeLiveShare() {
  if (!liveShare?.isActive() || appState.simEnabled) return;
  if (document.visibilityState === 'hidden') return;
  liveShare.setAway(false);
  ensureLiveShareTracking();
  liveShare.clearBackoff();
  liveShare.getRelay()?.ensureConnected?.();
  pumpLiveShare(getComputedSnapshot(), { force: true });
  geoManager?.getCurrentPositionOnce(5000);
}

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('./service-worker.js');
    } catch {
      // Service worker unavailable (e.g. insecure origin), continue gracefully
    }
  }
}

async function boot() {
  refreshIcons();
  applyTheme(appState.config.theme);
  updateConnectivityBadge();

  try {
    try {
      const res = await fetch('./data/itinerary.json');
      appState.baseItinerary = await res.json();
      const savedWps = storage.loadCustomWaypoints();
      appState.waypoints =
        Array.isArray(savedWps) && savedWps.length >= 2
          ? savedWps
          : [...appState.baseItinerary.waypoints];
      appState.priorityStations = appState.baseItinerary.priorityStations || [];
    } catch (err) {
      showToast('Erro ao carregar roteiro base.', 'red');
      appState.waypoints = [];
    }

    const savedTrip = storage.loadTripState();
    tripManager = new TripManager(savedTrip, appState.config);
    appState.trackPoints = await storage.getAllTrackPoints();
    appState.history = await storage.getCompletedTrips();
    const offlinePkg = await storage.getCache(OFFLINE_PACKAGE_CACHE_KEY);
    appState.offlinePackageSavedAt = offlinePkg?.savedAt || null;

    mapController = new TripMapController('trip-map', {
      onStationSelect: (stationId) => {
        tripManager.setTargetStation(stationId, true);
        persistAndRender();
        showToast('Posto definido como próxima parada. Você pode navegar até ele ou retomar a rota original.', 'green');
      },
      onTileIssue: (msg) => {
        appState.tileIssueMessage = msg;
        renderMapSheet(getComputedSnapshot());
      }
    });
    mapController.init();

    geoManager = new GeolocationManager({
      onFix: handleIncomingFix,
      onStatus: (st) => {
        appState.gpsStatus = { ...appState.gpsStatus, ...st };
        if (st.permission) appState.gpsPermissionState = st.permission;
        const gpsText = document.getElementById('map-gps-text');
        if (gpsText && !appState.simEnabled) {
          gpsText.textContent = appState.gpsStatus.message;
        }
        updateConnectivityBadge();
      },
      onError: (msg) => {
        updateConnectivityBadge();
        showToast(msg, 'amber');
      },
      onResume: async () => {
        if (tripManager?.getState()?.status === TRIP_STATUS.IN_PROGRESS && !appState.simEnabled) {
          await geoManager?.getCurrentPositionOnce(5000);
          renderAll();
        }
      }
    });
    appState.gpsPermissionState = await geoManager.checkPermission();

    liveShare = new LiveShareManager({
      onChange: () => {
        renderLiveShareButton();
        refreshLiveShareModalStatus();
      }
    });

    simController = new SimulationController({
      onSimulatedFix: handleIncomingFix
    });

    bindStaticEvents();
    renderAll();

    // Load route and Overpass stations, then re-render with live geometry
    await refreshRouteAndStations(false);

    // Resume GPS automatically if reloading an active trip, or pull initial location when already granted
    if (tripManager.getState().status === TRIP_STATUS.IN_PROGRESS) {
      startTrackingServices();
    } else if (liveShare.isActive() && !appState.simEnabled) {
      ensureLiveShareTracking();
    } else if (appState.gpsPermissionState === 'granted' && !appState.simEnabled) {
      geoManager?.getCurrentPositionOnce(6000);
    }

    timerInterval = setInterval(() => {
      const st = tripManager.getState().status;
      if (st === TRIP_STATUS.IN_PROGRESS || st === TRIP_STATUS.PAUSED) {
        tripManager.tickTimers();
        storage.saveTripState(tripManager.getState());
        renderAll();
      } else if (liveShare?.isActive()) {
        // Sharing before "Iniciar viagem" (or after finishing): keep the heartbeat going,
        // otherwise followers would see "sem sinal" after a few minutes.
        pumpLiveShare(getComputedSnapshot());
      }
    }, 5000);

    renderAll();
    registerServiceWorker();

    if (
      localStorage.getItem('fz15_tutorial_seen') !== '1' &&
      tripManager.getState().status === TRIP_STATUS.NOT_STARTED
    ) {
      setTimeout(() => openHelpModal(0), 250);
    }
  } catch (err) {
    console.error('Erro na inicialização:', err);
    showToast('Ocorreu um erro ao iniciar alguns recursos do mapa.', 'amber');
  } finally {
    document.getElementById('app-splash')?.classList.add('hidden-splash');
  }
}

boot();
