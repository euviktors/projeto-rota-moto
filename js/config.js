export const APP_VERSION = '1.0.0';

export const DEFAULT_CONFIG = {
  tripName: 'FZ15 Road Trip',
  motorcycle: 'Yamaha Fazer FZ15 2026',
  plannedDate: '2026-12-18',
  arrivalInItabuna: '14:00',
  departureTime: '19:30',
  tankCapacityLiters: 11.9,
  reserveLiters: 3.0,
  consumptionEcoKmL: 40,
  consumptionAvgKmL: 35,
  consumptionConservativeKmL: 30,
  fuelPricePerLiter: 7.0,
  recommendedRefuelMinKm: 150,
  recommendedRefuelMaxKm: 200,
  maxStationDetourKm: 4.0,
  cruiseSpeedKmh: 80,
  defaultRestMinutes: 15,
  restIntervalKm: 130,
  theme: 'dark',
  wakeLockEnabled: true,
  navigationProvider: 'apple_maps'
};

export const TRIP_STATUS = Object.freeze({
  NOT_STARTED: 'not_started',
  IN_PROGRESS: 'in_progress',
  PAUSED: 'paused',
  COMPLETED: 'completed'
});

export const TRIP_STATUS_LABELS = Object.freeze({
  [TRIP_STATUS.NOT_STARTED]: 'Não iniciada',
  [TRIP_STATUS.IN_PROGRESS]: 'Em andamento',
  [TRIP_STATUS.PAUSED]: 'Parada',
  [TRIP_STATUS.COMPLETED]: 'Concluída'
});

export const STOP_REASONS = [
  { id: 'refuel', label: 'Abastecimento' },
  { id: 'food', label: 'Alimentação' },
  { id: 'rest', label: 'Descanso' },
  { id: 'bathroom', label: 'Banheiro' },
  { id: 'cravolandia_arrival', label: 'Chegada em Cravolândia' },
  { id: 'overnight', label: 'Pernoite' },
  { id: 'other', label: 'Outros motivos' }
];

export const API_ENDPOINTS = {
  OSRM_BASE: 'https://router.project-osrm.org/route/v1/driving',
  OVERPASS_MIRRORS: [
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass-api.de/api/interpreter'
  ],
  OSM_TILE_URL: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
  OSM_ATTRIBUTION: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contrib.'
};

export const STORAGE_KEYS = {
  CONFIG: 'fz15_config_v1',
  TRIP_STATE: 'fz15_trip_state_v1',
  WAYPOINTS: 'fz15_waypoints_v1',
  PLANNER: 'fz15_planner_v1',
  OFFLINE_CHECKLIST: 'fz15_offline_checklist_v1'
};

export const GPS_LIMITS = {
  MAX_ACCEPTABLE_ACCURACY_M: 120,
  MAX_DISPLAY_ACCURACY_M: 15000,
  MIN_MOVEMENT_M: 12,
  MAX_SPEED_KMH: 165,
  STALE_MS: 30000,
  GAP_THRESHOLD_MS: 120000,
  PROXIMITY_SUGGEST_KM: 1.5
};

export const CACHE_TTL_MS = {
  ROUTE: 7 * 24 * 60 * 60 * 1000,
  STATIONS: 24 * 60 * 60 * 1000,
  OVERPASS_COOLDOWN: 60 * 1000
};
