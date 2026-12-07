import {
  APPLE_MAPS_MAX_WAYPOINTS,
  APPLE_OFFLINE_SUPPORT_URL,
  NAV_PROVIDER_LABELS,
  NAV_PROVIDERS
} from './navigation.js';
import {
  APPLE_MAPS_DOWNLOAD_REGIONS,
  CHECKLIST_LABELS
} from './offline.js';
import {
  escapeHtml,
  formatCurrency,
  formatDuration,
  formatKm,
  formatLiters
} from './utils.js';

export function renderRoutesHubHtml({ presets, activeProvider, hasValidLocation }) {
  const providers = [
    { id: NAV_PROVIDERS.APPLE_MAPS, label: 'Apple Maps (Padrão)' },
    { id: NAV_PROVIDERS.GOOGLE_MAPS, label: 'Google Maps' },
    { id: NAV_PROVIDERS.INTERNAL_MAP, label: 'Mapa Interno FZ15' }
  ];

  return `
    <div class="surface-card" id="routes-gps-hub">
      <div class="section-header">
        <div>
          <h2 class="section-title">Rotas e GPS</h2>
          <p class="section-subtitle">Escolha seu aplicativo preferido sem perder o estado da viagem</p>
        </div>
        <span class="badge badge-blue">${escapeHtml(NAV_PROVIDER_LABELS[activeProvider] || 'Apple Maps')}</span>
      </div>

      <div class="provider-switch" style="margin-bottom:12px;">
        ${providers
          .map(
            (p) => `
          <button
            class="provider-option js-select-provider ${activeProvider === p.id ? 'active' : ''}"
            data-provider="${p.id}"
            type="button"
          >${p.label}</button>`
          )
          .join('')}
      </div>

      <div class="banner banner-blue" style="margin-bottom:12px;">
        <i data-lucide="info"></i>
        <span>
          <strong>Compatibilidade Apple Maps (iPhone):</strong> os links usam coordenadas verificadas das rodovias (especialmente acesso BR-420 em Laje e ponte de Mutuípe, limite de até ${APPLE_MAPS_MAX_WAYPOINTS} paradas). O Apple Maps usa roteamento próprio e pode divergir da geometria interna; em versões antigas do iOS sem múltiplos waypoints, use os cards individuais <strong>Trecho 01</strong>, <strong>Trecho 02</strong> e <strong>Etapa 02</strong>.
        </span>
      </div>

      <div class="preset-list">
        ${presets
          .map((p) => {
            const distText = p.distanceKm != null ? formatKm(p.distanceKm) : 'Aguardando OSRM';
            const durText = p.durationMin != null ? formatDuration(p.durationMin) : '--';
            const fuelText =
              p.fuelLiters != null
                ? `${formatLiters(p.fuelLiters, 1)} (${formatCurrency(p.fuelCost)})`
                : '--';
            const stationNames = p.stationsAlongSegment
              .filter((s) => s.priority)
              .map((s) => s.name);
            const stationsCount = p.stationsAlongSegment.length;

            return `
            <div class="preset-route-card" data-preset-id="${escapeHtml(p.id)}">
              <div class="preset-route-head">
                <div>
                  <strong style="font-size:0.95rem;">${escapeHtml(p.title)}</strong>
                  <div style="font-size:0.78rem;color:var(--text-secondary);margin-top:2px;">
                    ${escapeHtml(p.subtitle)}
                  </div>
                </div>
                <span class="badge badge-neutral">${escapeHtml(p.highwayBadge)}</span>
              </div>

              <div style="font-size:0.76rem;color:var(--text-secondary);">
                <strong>Origem:</strong> ${escapeHtml(p.originName)} •
                <strong>Destino:</strong> ${escapeHtml(p.destinationName)}<br>
                <strong>Intermediárias:</strong> ${escapeHtml(
                  p.intermediateNames.length ? p.intermediateNames.join(', ') : 'Percurso direto'
                )}
              </div>

              <div class="preset-metrics-row">
                <div class="preset-metric">
                  <div class="preset-metric-lbl">Distância real</div>
                  <div class="preset-metric-val">${distText}</div>
                </div>
                <div class="preset-metric">
                  <div class="preset-metric-lbl">Tempo estimado</div>
                  <div class="preset-metric-val">${durText}</div>
                </div>
                <div class="preset-metric">
                  <div class="preset-metric-lbl">Consumo est.</div>
                  <div class="preset-metric-val">${fuelText}</div>
                </div>
              </div>

              <div style="font-size:0.75rem;color:var(--text-secondary);">
                <strong>Postos no percurso (${stationsCount}):</strong>
                ${
                  stationNames.length
                    ? escapeHtml(stationNames.join(', ')) +
                      (stationsCount > stationNames.length
                        ? ` e +${stationsCount - stationNames.length} no OSM`
                        : '')
                    : stationsCount > 0
                      ? `${stationsCount} postos mapeados no OSM`
                      : 'Nenhum posto carregado ainda'
                }
              </div>

              ${
                p.appleTrimmed
                  ? `<div style="font-size:0.72rem;color:var(--accent-amber);">
                       Lista resumida para respeitar o limite de waypoints do app externo, preservando Laje e Mutuípe.
                     </div>`
                  : ''
              }

              <div class="preset-actions-grid">
                <button class="btn btn-sm btn-primary js-preset-apple" data-id="${escapeHtml(p.id)}" type="button">
                  Abrir no Apple Maps
                </button>
                <button class="btn btn-sm btn-secondary js-preset-google" data-id="${escapeHtml(p.id)}" type="button">
                  Abrir no Google Maps
                </button>
                <button class="btn btn-sm btn-secondary js-preset-internal" data-id="${escapeHtml(p.id)}" type="button">
                  Visualizar rota no sistema
                </button>
                <button class="btn btn-sm btn-secondary js-preset-copy" data-id="${escapeHtml(p.id)}" type="button">
                  Copiar link da rota
                </button>
                <button class="btn btn-sm btn-secondary js-preset-from-here" data-id="${escapeHtml(p.id)}" type="button">
                  ${hasValidLocation ? 'Navegar da minha localização' : 'Navegar daqui (GPS)'}
                </button>
              </div>
            </div>`;
          })
          .join('')}
      </div>
    </div>
  `;
}

export function renderOfflinePrepHtml({ checklist, offlinePackageSavedAt, routeAvailable }) {
  const completedCount = CHECKLIST_LABELS.filter((item) => checklist[item.key]).length;

  return `
    <div class="surface-card" id="offline-prep-section">
      <div class="section-header">
        <div>
          <h2 class="section-title">Preparar viagem offline</h2>
          <p class="section-subtitle">Garanta acesso ao roteiro, postos e mapas mesmo sem sinal na BR-101 / BR-420</p>
        </div>
        <span class="badge ${completedCount === CHECKLIST_LABELS.length ? 'badge-green' : 'badge-amber'}">
          ${completedCount}/${CHECKLIST_LABELS.length} prontos
        </span>
      </div>

      <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:14px;">
        <button id="btn-prepare-all-offline" class="btn btn-lg btn-primary" type="button" style="width:100%;">
          <i data-lucide="download-cloud"></i>
          PREPARAR TODOS OS DADOS OFFLINE
        </button>
        ${
          offlinePackageSavedAt
            ? `<div class="banner banner-green">
                 <i data-lucide="check-circle-2"></i>
                 <span>Pacote offline salvo no dispositivo em ${new Date(offlinePackageSavedAt).toLocaleString('pt-BR')} (GeoJSON, instruções, postos e links).</span>
               </div>`
            : `<div class="banner banner-amber">
                 <i data-lucide="alert-triangle"></i>
                 <span>Clique acima com internet para gravar geometria, instruções de percurso, postos e links localmente.</span>
               </div>`
        }
        ${
          !routeAvailable
            ? `<div style="font-size:0.76rem;color:var(--accent-amber);">
                 A geometria rodoviária completa ainda não foi baixada do OSRM. Conecte-se e clique em "Recalcular OSRM" ou "PREPARAR TODOS OS DADOS OFFLINE".
               </div>`
            : ''
        }
      </div>

      <div class="checklist-list" style="margin-bottom:14px;">
        ${CHECKLIST_LABELS.map(
          (item) => `
          <label class="checklist-item ${checklist[item.key] ? 'checked' : ''}">
            <input
              type="checkbox"
              class="js-offline-check"
              data-key="${item.key}"
              ${checklist[item.key] ? 'checked' : ''}
            >
            <div>
              <div style="font-size:0.84rem;font-weight:600;">${escapeHtml(item.label)}</div>
              <div style="font-size:0.72rem;color:var(--text-secondary);">${escapeHtml(item.autoNote)}</div>
            </div>
          </label>`
        ).join('')}
      </div>

      <div class="surface-card" style="background:var(--bg-surface-elevated);margin-bottom:14px;">
        <div class="section-header" style="margin-bottom:8px;">
          <div>
            <h3 style="font-size:0.9rem;font-weight:700;">Mapas offline do Apple Maps (iPhone)</h3>
            <p style="font-size:0.74rem;color:var(--text-secondary);">
              O navegador não tem acesso aos mapas internos do Apple Maps — faça o download manualmente no iPhone e marque o item acima após concluir.
            </p>
          </div>
        </div>
        <ul style="font-size:0.78rem;color:var(--text-secondary);padding-left:18px;margin-bottom:10px;line-height:1.5;">
          ${APPLE_MAPS_DOWNLOAD_REGIONS.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
        </ul>
        <p style="font-size:0.74rem;color:var(--accent-amber);margin-bottom:10px;">
          Importante: selecione áreas com sobreposição entre as regiões (especialmente entre Gandu, Laje/Mutuípe, Cravolândia e Santo Antônio de Jesus) para evitar lacunas sem mapa.
        </p>
        <a
          class="btn btn-sm btn-secondary"
          href="${APPLE_OFFLINE_SUPPORT_URL}"
          target="_blank"
          rel="noopener"
        >
          <i data-lucide="external-link" width="14" height="14"></i>
          Instruções oficiais Apple Maps Offline
        </a>
      </div>

      <div>
        <h3 style="font-size:0.86rem;font-weight:700;margin-bottom:8px;">Exportação e Contingência</h3>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
          <button id="btn-exp-gpx" class="btn btn-sm btn-secondary" type="button">Rota em GPX</button>
          <button id="btn-exp-geojson" class="btn btn-sm btn-secondary" type="button">Rota em GeoJSON</button>
          <button id="btn-exp-pdf" class="btn btn-sm btn-secondary" type="button">Roteiro em PDF</button>
          <button id="btn-exp-stations" class="btn btn-sm btn-secondary" type="button">Postos + Coordenadas</button>
          <button id="btn-exp-apple-links" class="btn btn-sm btn-secondary" type="button">Links Apple Maps</button>
          <button id="btn-exp-summary" class="btn btn-sm btn-secondary" type="button">Resumo das Etapas</button>
        </div>
        <p style="font-size:0.72rem;color:var(--text-secondary);">
          Nota: o Apple Maps não importa diretamente arquivos GPX de rotas rodoviárias; utilize os links do Apple Maps para navegação direta e o GPX/GeoJSON como backup em outros apps.
        </p>
      </div>
    </div>
  `;
}
