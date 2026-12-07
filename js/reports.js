import {
  escapeHtml,
  formatCurrency,
  formatDateTime,
  formatDuration,
  formatElapsedSeconds,
  formatKm,
  formatLiters
} from './utils.js';

export function buildGpxXml(report, trackPoints = [], waypoints = []) {
  const trkpts = trackPoints
    .map(
      (pt) =>
        `      <trkpt lat="${pt.lat.toFixed(6)}" lon="${pt.lon.toFixed(6)}"><time>${new Date(
          pt.timestamp
        ).toISOString()}</time></trkpt>`
    )
    .join('\n');

  const wpts = waypoints
    .map(
      (w) =>
        `  <wpt lat="${w.lat.toFixed(6)}" lon="${w.lon.toFixed(6)}"><name>${escapeHtml(
          w.name
        )}</name></wpt>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="FZ15 Road Trip PWA" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeHtml(report.tripName)}</name>
    <time>${new Date(report.startedAt || Date.now()).toISOString()}</time>
  </metadata>
${wpts}
  <trk>
    <name>${escapeHtml(report.tripName)} — Trajeto Registrado</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;
}

export function buildShareSummaryText(report) {
  return [
    `${report.tripName} (${report.motorcycle})`,
    `Distância planejada: ${formatKm(report.plannedDistanceKm)}`,
    `Distância registrada: ${formatKm(report.recordedDistanceKm)}`,
    `Tempo total: ${formatElapsedSeconds(report.totalSeconds)} (em movimento: ${formatElapsedSeconds(report.movingSeconds)})`,
    `Velocidade média em movimento: ${report.avgMovingSpeedKmh.toFixed(1)} km/h`,
    `Paradas: ${report.stopsCount} | Abastecimentos: ${report.refuelsCount}`,
    `Combustível consumido (est.): ${formatLiters(report.estimatedFuelConsumedLiters)}`,
    `Total gasto com gasolina: ${formatCurrency(report.totalFuelSpent)}`
  ].join('\n');
}

export function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function renderReportCardHtml(report) {
  return `
    <div class="surface-card card" id="final-report-card">
      <div class="section-header">
        <div>
          <h2 class="section-title">Relatório Final — ${escapeHtml(report.tripName)}</h2>
          <p class="section-subtitle">${escapeHtml(report.motorcycle)} • ${formatDateTime(report.startedAt)} até ${formatDateTime(report.endedAt)}</p>
        </div>
        ${report.isSimulationUsed ? '<span class="badge badge-amber">Inclui dados simulados</span>' : '<span class="badge badge-green">Concluída</span>'}
      </div>

      <div class="metrics-grid">
        <div class="metric-tile">
          <span class="metric-label">Distância planejada</span>
          <span class="metric-value">${formatKm(report.plannedDistanceKm)}</span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Distância efetiva</span>
          <span class="metric-value">${formatKm(report.recordedDistanceKm)}</span>
          <span class="metric-sub">
            GPS: ${formatKm(report.gpsRecordedKm ?? report.recordedDistanceKm)} •
            Rota: ${formatKm(report.routeEstimatedKm ?? 0)}
            ${report.manualDistanceKm != null ? ` • Manual: ${formatKm(report.manualDistanceKm)}` : ''}
          </span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Tempo total</span>
          <span class="metric-value">${formatElapsedSeconds(report.totalSeconds)}</span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Tempo em movimento</span>
          <span class="metric-value">${formatElapsedSeconds(report.movingSeconds)}</span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Tempo parado</span>
          <span class="metric-value">${formatElapsedSeconds(report.pausedSeconds)}</span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Vel. média movimento</span>
          <span class="metric-value">${report.avgMovingSpeedKmh.toFixed(1)} km/h</span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Paradas / Abastec.</span>
          <span class="metric-value">${report.stopsCount} / ${report.refuelsCount}</span>
        </div>
        <div class="metric-tile">
          <span class="metric-label">Combustível / Gasto</span>
          <span class="metric-value">${formatLiters(report.estimatedFuelConsumedLiters)}</span>
          <span class="metric-sub">${formatCurrency(report.totalFuelSpent)} (${report.averageConsumptionKmL.toFixed(1)} km/L)</span>
        </div>
      </div>

      ${
        report.stops?.length
          ? `<div style="margin-top:14px;">
              <h3 style="font-size:0.86rem;margin-bottom:6px;">Paradas registradas</h3>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>Motivo</th><th>Início</th><th>Duração</th><th>Obs.</th></tr></thead>
                  <tbody>
                    ${report.stops
                      .map(
                        (s) => `<tr>
                          <td>${escapeHtml(s.reasonLabel)}</td>
                          <td>${formatDateTime(s.startedAt)}</td>
                          <td>${formatDuration(s.durationMin)}</td>
                          <td>${escapeHtml(s.note || '—')}</td>
                        </tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>`
          : ''
      }

      ${
        report.refuels?.length
          ? `<div style="margin-top:14px;">
              <h3 style="font-size:0.86rem;margin-bottom:6px;">Abastecimentos registrados</h3>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>Posto</th><th>Litros</th><th>Total</th><th>Data/Hora</th></tr></thead>
                  <tbody>
                    ${report.refuels
                      .map(
                        (r) => `<tr>
                          <td>${escapeHtml(r.stationName)}</td>
                          <td>${formatLiters(r.litersAdded)}</td>
                          <td>${formatCurrency(r.totalCost)}</td>
                          <td>${formatDateTime(r.timestamp)}</td>
                        </tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>`
          : ''
      }

      <div class="no-print" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:16px;">
        <button class="btn btn-sm btn-primary js-export-pdf" type="button">Exportar PDF</button>
        <button class="btn btn-sm btn-secondary js-export-json" type="button">Exportar JSON</button>
        <button class="btn btn-sm btn-secondary js-export-gpx" type="button">Exportar GPX</button>
        <button class="btn btn-sm btn-secondary js-share-report" type="button">Compartilhar resumo</button>
      </div>
    </div>
  `;
}
