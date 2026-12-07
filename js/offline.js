import { APPLE_OFFLINE_SUPPORT_URL } from './navigation.js';
import { storage } from './storage.js';

export const OFFLINE_PACKAGE_CACHE_KEY = 'offline_full_package_v1';

export const APPLE_MAPS_DOWNLOAD_REGIONS = [
  'Itabuna e Ilhéus (saída pela BR-101)',
  'Ubaitaba, Gandu, Teolândia e Presidente Tancredo Neves (corredor BR-101)',
  'Laje, Mutuípe, Jiquiriçá, Ubaíra, Santa Inês e Cravolândia (BR-420 e BA-120)',
  'Santo Antônio de Jesus até Salvador (BR-101 e BR-324)'
];

export const DEFAULT_OFFLINE_CHECKLIST = {
  installedPwa: false,
  routeStored: false,
  individualRoutesStored: false,
  stationsStored: false,
  fuelSaved: true,
  appleMapsDownloadedManual: false,
  gpsAuthorized: false,
  offlineTestDone: false
};

export const CHECKLIST_LABELS = [
  {
    key: 'installedPwa',
    label: 'Aplicativo instalado na tela inicial',
    autoNote: 'Detectado automaticamente quando aberto em modo standalone ou confirmado manualmente.'
  },
  {
    key: 'routeStored',
    label: 'Rota completa armazenada localmente',
    autoNote: 'Salva no IndexedDB (GeoJSON, distâncias e instruções).'
  },
  {
    key: 'individualRoutesStored',
    label: 'Rotas individuais armazenadas (Trecho 01, Trecho 02, Etapas)',
    autoNote: 'Links e coordenadas estratégicas salvos localmente.'
  },
  {
    key: 'stationsStored',
    label: 'Coordenadas dos postos salvas',
    autoNote: 'Postos prioritários + Overpass em cache local.'
  },
  {
    key: 'fuelSaved',
    label: 'Informações de combustível salvas',
    autoNote: 'Tanque 11,9 L, reserva 3 L, médias 30/35/40 km/L.'
  },
  {
    key: 'appleMapsDownloadedManual',
    label: 'Mapas do Apple Maps baixados manualmente no iPhone',
    manualOnly: true,
    autoNote: 'Confirmação manual obrigatória: o navegador não tem acesso aos mapas internos do Apple Maps.'
  },
  {
    key: 'gpsAuthorized',
    label: 'GPS autorizado',
    autoNote: 'Permissão de localização concedida no navegador/iOS.'
  },
  {
    key: 'offlineTestDone',
    label: 'Teste de navegação offline realizado',
    autoNote: 'Marque após testar a abertura do app em Modo Avião.'
  }
];

export function isStandaloneMode() {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

export function buildOfflineChecklistState({
  savedChecklist,
  routeBundle,
  presets,
  stations,
  gpsPermissionState
}) {
  const base = { ...DEFAULT_OFFLINE_CHECKLIST, ...(savedChecklist || {}) };

  return {
    ...base,
    installedPwa: base.installedPwa || isStandaloneMode(),
    routeStored: Boolean(routeBundle?.available),
    individualRoutesStored: Boolean(presets?.length >= 5 && routeBundle?.available),
    stationsStored: Boolean(stations?.length >= 5),
    fuelSaved: true,
    // NEVER auto-declare Apple Maps offline regions downloaded without explicit user confirmation
    appleMapsDownloadedManual: Boolean(base.appleMapsDownloadedManual),
    gpsAuthorized: base.gpsAuthorized || gpsPermissionState === 'granted',
    offlineTestDone: Boolean(base.offlineTestDone)
  };
}

/**
 * Prepares and persists the complete offline bundle in IndexedDB + Cache API.
 */
export async function prepareAllOfflineData({
  routeBundle,
  waypoints,
  stations,
  presets,
  tripState,
  config
}) {
  const geojson = buildGeoJsonFromRoute(routeBundle, waypoints);
  const pkg = {
    savedAt: new Date().toISOString(),
    geojson,
    waypoints,
    stations: (stations || []).map((s) => ({
      id: s.id,
      name: s.name,
      brand: s.brand,
      city: s.city,
      address: s.address,
      lat: s.lat,
      lon: s.lon,
      openingHours: s.openingHours,
      is24h: s.is24h,
      statusLabel: s.statusLabel,
      priority: s.priority
    })),
    presetLinks: (presets || []).map((p) => ({
      id: p.id,
      title: p.title,
      distanceKm: p.distanceKm,
      durationMin: p.durationMin,
      appleMapsUrl: p.appleMapsUrl,
      googleMapsUrl: p.googleMapsUrl
    })),
    legInstructions: {
      stage1: routeBundle?.stage1?.legs || [],
      stage2: routeBundle?.stage2?.legs || []
    },
    tripState,
    config,
    appleSupportUrl: APPLE_OFFLINE_SUPPORT_URL
  };

  await storage.setCache(OFFLINE_PACKAGE_CACHE_KEY, pkg);
  storage.saveTripState(tripState);
  storage.saveConfig(config);
  storage.saveCustomWaypoints(waypoints);

  // Also ensure local core assets are cached in Cache API even if SW hasn't updated yet
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open('fz15-roadtrip-v2');
      await cache.addAll([
        './',
        './index.html',
        './data/itinerary.json',
        './manifest.json'
      ]);
    } catch {
      // ignore if restricted context
    }
  }

  return pkg;
}

export function buildGeoJsonFromRoute(routeBundle, waypoints = []) {
  const features = [];

  if (routeBundle?.stage1?.coords?.length) {
    features.push({
      type: 'Feature',
      properties: {
        id: 'stage-1',
        name: 'Etapa 1 — Itabuna até Cravolândia (BR-101 / BR-420 / BA-120)',
        distanceKm: routeBundle.stage1.distanceKm,
        durationMin: routeBundle.stage1.durationMin
      },
      geometry: {
        type: 'LineString',
        coordinates: routeBundle.stage1.coords.map(([lat, lon]) => [lon, lat])
      }
    });
  }

  if (routeBundle?.stage2?.coords?.length) {
    features.push({
      type: 'Feature',
      properties: {
        id: 'stage-2',
        name: 'Etapa 2 — Cravolândia até Salvador (BA-120 / BR-420 / BR-101)',
        distanceKm: routeBundle.stage2.distanceKm,
        durationMin: routeBundle.stage2.durationMin
      },
      geometry: {
        type: 'LineString',
        coordinates: routeBundle.stage2.coords.map(([lat, lon]) => [lon, lat])
      }
    });
  }

  waypoints.forEach((w) => {
    features.push({
      type: 'Feature',
      properties: {
        id: w.id,
        name: w.name,
        stage: w.stage,
        highway: w.highway,
        mandatory: Boolean(w.mandatory)
      },
      geometry: {
        type: 'Point',
        coordinates: [w.lon, w.lat]
      }
    });
  });

  return {
    type: 'FeatureCollection',
    features
  };
}

export function buildPlannedRouteGpx(routeBundle, waypoints = []) {
  const allCoords = routeBundle?.combinedCoords || [];
  const trkpts = allCoords
    .map(([lat, lon]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`)
    .join('\n');

  const wpts = waypoints
    .map(
      (w) =>
        `  <wpt lat="${w.lat.toFixed(6)}" lon="${w.lon.toFixed(6)}"><name>${escapeXml(
          w.name
        )}</name></wpt>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="FZ15 Road Trip" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>FZ15 Road Trip — Rota Planejada Itabuna → Cravolândia → Salvador</name>
  </metadata>
${wpts}
  <trk>
    <name>Rota Obrigatória BR-101 e BR-420 (via Laje e Mutuípe)</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;
}

export function buildStationsContingencyText(stations = []) {
  const lines = [
    'FZ15 ROAD TRIP — LISTA DE POSTOS DE COMBUSTÍVEL (CONTINGÊNCIA)',
    'Observação: horários não cadastrados aparecem como "Horário não confirmado".',
    '========================================================================',
    ''
  ];
  stations.forEach((st, idx) => {
    lines.push(
      `${idx + 1}. ${st.name}${st.priority ? ' [PRIORITÁRIO]' : ''}`,
      `   Bandeira: ${st.brand} | Cidade: ${st.city}`,
      `   Endereço: ${st.address}`,
      `   Coordenadas: ${st.lat.toFixed(6)}, ${st.lon.toFixed(6)}`,
      `   Funcionamento: ${st.statusLabel}`,
      `   Apple Maps: https://maps.apple.com/directions?destination=${st.lat.toFixed(6)},${st.lon.toFixed(6)}&mode=driving`,
      ''
    );
  });
  return lines.join('\n');
}

export function buildAppleMapsLinksText(presets = []) {
  const lines = [
    'FZ15 ROAD TRIP — LINKS OFICIAIS APPLE MAPS (UNIFIED MAPS URLS)',
    'Observação: versões antigas do iOS podem não aceitar múltiplos waypoints; use Trecho 01 / Trecho 02 / Etapa 02 como alternativa individual.',
    '========================================================================',
    ''
  ];
  presets.forEach((p) => {
    lines.push(
      `[${p.title}] ${p.subtitle}`,
      `Rodovias: ${p.highwayBadge}`,
      `Apple Maps: ${p.appleMapsUrl}`,
      `Google Maps: ${p.googleMapsUrl}`,
      ''
    );
  });
  return lines.join('\n');
}

export function buildStagesSummaryText(presets = [], waypoints = []) {
  const lines = [
    'FZ15 ROAD TRIP — RESUMO DAS ETAPAS E RODOVIAS OBRIGATÓRIAS',
    'Motocicleta: Yamaha Fazer FZ15 2026 | Tanque: 11,9 L (3,0 L reserva)',
    'Regra crítica: seguir pela BR-101 até o acesso pavimentado à BR-420 em Laje, passando pela ponte asfaltada de Mutuípe.',
    '========================================================================',
    ''
  ];
  presets.forEach((p) => {
    const dist = p.distanceKm != null ? `${p.distanceKm.toFixed(1)} km` : 'Não calculada';
    const dur = p.durationMin != null ? `${Math.round(p.durationMin)} min` : '--';
    lines.push(`• ${p.title}: ${p.subtitle}`);
    lines.push(`  Rodovias: ${p.highwayBadge} | Distância: ${dist} | Tempo est.: ${dur}`);
  });
  lines.push('', 'WAYPOINTS OBRIGATÓRIOS:');
  waypoints.forEach((w) => {
    lines.push(
      `- Etapa ${w.stage}: ${w.name} (${w.lat.toFixed(6)}, ${w.lon.toFixed(6)}) [${w.highway}]`
    );
  });
  return lines.join('\n');
}

function escapeXml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
