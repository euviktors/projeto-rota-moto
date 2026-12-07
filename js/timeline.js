import { TRIP_STATUS } from './config.js';
import {
  addMinutesToTimeString,
  escapeHtml,
  estimateMinutesAtSpeed,
  formatClock,
  formatDuration,
  formatKm,
  parsePlannedDateTime
} from './utils.js';

/**
 * Builds vertical timeline entries combining waypoints, route metrics, planned stops,
 * and recorded arrival/refuel data.
 */
export function buildTimelineItems({
  waypoints,
  routeBundle,
  tripState,
  config,
  plannerOptions = {},
  liveSpeedInfo = null,
  nowDate = null
}) {
  const metrics = routeBundle?.waypointMetrics || {};
  const departureDate = config.plannedDate || '2026-12-18';
  const departureTime = tripState.actualDepartureTime || config.departureTime || '19:30';
  const baseDeparture = tripState.startedAt
    ? new Date(tripState.startedAt)
    : parsePlannedDateTime(departureDate, departureTime);

  const extraStopsMap = plannerOptions.extraStopsMinutes || {};
  const cruiseSpeed = Math.max(10, Number(config?.cruiseSpeedKmh) || 80);
  const useLivePace =
    tripState.status === TRIP_STATUS.IN_PROGRESS &&
    Boolean(liveSpeedInfo?.isUsingRealSpeed) &&
    Number.isFinite(liveSpeedInfo?.effectiveSpeedKmh);
  const liveAnchorDate = nowDate || new Date();
  const currentProgressKm = Math.max(0, Number(tripState.routeProgressKm) || 0);

  let accumulatedStopMinutes = 0;
  let futureStopMinutes = 0;
  let foundNext = false;

  return waypoints
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((wp) => {
      const m = metrics[wp.id] || {};
      const cumDistKm = m.cumDistanceKm ?? null;
      const cumRideMin =
        cumDistKm != null ? estimateMinutesAtSpeed(cumDistKm, cruiseSpeed) : m.cumDurationMin ?? 0;
      const plannedStopMin =
        extraStopsMap[wp.id] != null ? Number(extraStopsMap[wp.id]) : wp.defaultStopMinutes || 0;

      const arrival = tripState.waypointArrivals?.[wp.id];
      let etaDate;
      if (arrival?.confirmed && arrival.arrivedAt) {
        etaDate = new Date(arrival.arrivedAt);
      } else if (useLivePace && cumDistKm != null && cumDistKm > currentProgressKm) {
        const remKmToWp = Math.max(0, cumDistKm - currentProgressKm);
        const remMinToWp = estimateMinutesAtSpeed(remKmToWp, liveSpeedInfo.effectiveSpeedKmh);
        etaDate = new Date(liveAnchorDate.getTime() + (remMinToWp + futureStopMinutes) * 60000);
        futureStopMinutes += plannedStopMin;
      } else {
        etaDate = baseDeparture
          ? new Date(baseDeparture.getTime() + (cumRideMin + accumulatedStopMinutes) * 60000)
          : addMinutesToTimeString(departureDate, departureTime, cumRideMin + accumulatedStopMinutes);
      }

      accumulatedStopMinutes += plannedStopMin;

      const matchingStops = (tripState.stops || []).filter((s) => s.waypointId === wp.id);
      const recordedStopMin = matchingStops.reduce((acc, s) => acc + (s.durationMin || 0), 0);

      let status = 'pending';
      let statusLabel = 'Pendente';

      if (arrival?.confirmed) {
        status = 'done';
        statusLabel = 'Concluído';
      } else if (
        tripState.status === TRIP_STATUS.IN_PROGRESS &&
        !foundNext &&
        wp.stage === tripState.activeStage
      ) {
        status = 'next';
        statusLabel = 'Próximo destino';
        foundNext = true;
      } else if (
        tripState.status === TRIP_STATUS.PAUSED &&
        tripState.activeStop?.waypointId === wp.id
      ) {
        status = 'active';
        statusLabel = 'Em andamento (parada)';
        foundNext = true;
      } else if (!foundNext && wp.stage === tripState.activeStage && tripState.status !== TRIP_STATUS.NOT_STARTED) {
        status = 'next';
        statusLabel = 'Próximo destino';
        foundNext = true;
      }

      return {
        ...wp,
        cumDistanceKm: cumDistKm,
        legDistanceKm: m.legDistanceKm ?? null,
        roads: m.roads || [],
        etaDate,
        arrivedAt: arrival?.arrivedAt || null,
        plannedStopMin,
        recordedStopMin,
        matchingStops,
        status,
        statusLabel
      };
    });
}

export function renderTimelineHtml(items, tripState) {
  const stage1Items = items.filter((i) => i.stage === 1);
  const stage2Items = items.filter((i) => i.stage === 2);

  const renderGroup = (list) =>
    list
      .map((item) => {
        const badgeClass =
          item.status === 'done'
            ? 'badge-green'
            : item.status === 'next' || item.status === 'active'
              ? 'badge-blue'
              : 'badge-neutral';

        const stopText =
          item.recordedStopMin > 0
            ? `Parada registrada: ${formatDuration(item.recordedStopMin)}`
            : item.plannedStopMin > 0
              ? `Parada planejada: ${item.plannedStopMin} min`
              : '';

        const refuelNotes = item.matchingStops
          .filter((s) => s.refuelSummary)
          .map((s) => s.refuelSummary)
          .join(', ');

        const canConfirmBtn =
          tripState.status !== TRIP_STATUS.NOT_STARTED &&
          tripState.status !== TRIP_STATUS.COMPLETED &&
          item.status !== 'done' &&
          item.stage === tripState.activeStage;

        return `
          <div class="timeline-item ${item.status}" data-wp-id="${escapeHtml(item.id)}">
            <div class="timeline-dot"></div>
            <div class="timeline-card">
              <div class="timeline-head">
                <div>
                  <div class="timeline-title">${escapeHtml(item.name)}</div>
                  <div style="font-size:0.74rem;color:var(--text-secondary);">
                    ${escapeHtml(item.highway || '')} ${item.surfaceNote ? `• ${escapeHtml(item.surfaceNote)}` : ''}
                  </div>
                </div>
                <span class="badge ${badgeClass}">${escapeHtml(item.statusLabel)}</span>
              </div>
              <div class="timeline-meta">
                <span>Acumulado: <strong>${item.cumDistanceKm != null ? formatKm(item.cumDistanceKm) : '--'}</strong></span>
                <span>Previsto: <strong>${formatClock(item.etaDate)}</strong></span>
                ${item.arrivedAt ? `<span class="text-green">Real: <strong>${formatClock(item.arrivedAt)}</strong></span>` : ''}
                ${stopText ? `<span>${escapeHtml(stopText)}</span>` : ''}
                ${refuelNotes ? `<span class="text-blue">Abastecimento: ${escapeHtml(refuelNotes)}</span>` : ''}
              </div>
              ${
                canConfirmBtn
                  ? `<div style="display:flex;gap:8px;margin-top:4px;">
                       <button class="btn btn-sm btn-secondary js-confirm-wp" data-wp-id="${escapeHtml(item.id)}" type="button">
                         Confirmar chegada
                       </button>
                     </div>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');

  return `
    <div style="display:flex;flex-direction:column;gap:14px;">
      <div class="stage-divider">
        <span>Etapa 1 — Itabuna até Cravolândia (BR-101 + BR-420 via Laje/Mutuípe)</span>
        <span class="badge ${tripState.stage1Completed ? 'badge-green' : 'badge-blue'}">
          ${tripState.stage1Completed ? 'Etapa concluída' : 'Etapa 1'}
        </span>
      </div>
      <div class="timeline-list">${renderGroup(stage1Items)}</div>

      <div class="stage-divider stage-2">
        <span>Etapa 2 — Cravolândia até Salvador (via Mutuípe, Laje e Sto. Antônio de Jesus)</span>
        <span class="badge ${tripState.activeStage === 2 ? 'badge-blue' : 'badge-neutral'}">
          ${tripState.activeStage === 2 ? 'Etapa atual' : 'Etapa 2'}
        </span>
      </div>
      <div class="timeline-list">${renderGroup(stage2Items)}</div>
    </div>
  `;
}
