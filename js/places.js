import { API_ENDPOINTS, CACHE_TTL_MS } from './config.js';
import { storage } from './storage.js';
import { fetchWithTimeout, haversineKm } from './utils.js';

export const POI_CATEGORY = Object.freeze({
  FOOD: 'food',
  LODGING: 'lodging'
});

const CATEGORY_LABELS = {
  restaurant: 'Restaurante',
  fast_food: 'Lanchonete',
  cafe: 'Café / Lanche',
  food_court: 'Praça de alimentação',
  hotel: 'Hotel',
  motel: 'Motel',
  guest_house: 'Pousada',
  hostel: 'Hostel / Alojamento'
};

function isOperationalElement(tags = {}) {
  if (
    tags['disused:amenity'] ||
    tags['abandoned:amenity'] ||
    tags['disused:tourism'] ||
    tags['abandoned:tourism'] ||
    tags.construction
  ) {
    return false;
  }
  const access = (tags.access || '').toLowerCase();
  if (access === 'private' || access === 'no') return false;
  const opStatus = (tags.operational_status || '').toLowerCase();
  if (opStatus === 'closed' || opStatus === 'non_operational') return false;
  return true;
}

function normalizePlaceElement(el) {
  const tags = el.tags || {};
  if (!isOperationalElement(tags)) return null;

  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;

  const amenity = (tags.amenity || '').toLowerCase();
  const tourism = (tags.tourism || '').toLowerCase();
  const isFood = ['restaurant', 'fast_food', 'cafe', 'food_court'].includes(amenity);
  const isLodging = ['hotel', 'motel', 'guest_house', 'hostel'].includes(tourism);
  if (!isFood && !isLodging) return null;

  const rawType = isFood ? amenity : tourism;
  const hours = tags.opening_hours || null;
  const addrParts = [tags['addr:street'], tags['addr:housenumber'], tags['addr:city']].filter(Boolean);

  return {
    id: `poi-${el.type}-${el.id}`,
    category: isFood ? POI_CATEGORY.FOOD : POI_CATEGORY.LODGING,
    typeLabel: CATEGORY_LABELS[rawType] || (isFood ? 'Alimentação' : 'Hospedagem'),
    name: tags.name || tags.brand || CATEGORY_LABELS[rawType] || 'Local sem nome no OSM',
    city: tags['addr:city'] || '',
    address: addrParts.length ? addrParts.join(', ') : 'Localizado no OpenStreetMap',
    lat,
    lon,
    openingHours: hours,
    is24h: hours === '24/7' ? true : null,
    statusLabel:
      hours === '24/7'
        ? 'Aberto 24h (informado)'
        : hours
          ? `Horário: ${hours}`
          : 'Horário não confirmado',
    phone: tags.phone || tags['contact:phone'] || null,
    source: 'OpenStreetMap / Overpass API'
  };
}

/**
 * Fetches real operational fuel stations, restaurants/cafés, and hotels/pousadas
 * inside any map bounding box (works even with no route/trip active).
 */
export async function fetchPlacesInArea({ centerLat, centerLon, radiusM = 12000 }) {
  if (!Number.isFinite(centerLat) || !Number.isFinite(centerLon)) {
    return { fuel: [], food: [], lodging: [], fromCache: false };
  }

  const cacheKey = `area_pois_${centerLat.toFixed(2)}_${centerLon.toFixed(2)}`;
  const cached = await storage.getCache(cacheKey, CACHE_TTL_MS.STATIONS);
  if (cached && !cached._stale) {
    return { ...cached, fromCache: true };
  }

  const query = `[out:json][timeout:14];
(
  node["amenity"="fuel"](around:${radiusM},${centerLat.toFixed(4)},${centerLon.toFixed(4)});
  way["amenity"="fuel"](around:${radiusM},${centerLat.toFixed(4)},${centerLon.toFixed(4)});
  node["amenity"~"restaurant|fast_food|cafe"](around:${radiusM},${centerLat.toFixed(4)},${centerLon.toFixed(4)});
  way["amenity"~"restaurant|fast_food|cafe"](around:${radiusM},${centerLat.toFixed(4)},${centerLon.toFixed(4)});
  node["tourism"~"hotel|motel|guest_house|hostel"](around:${radiusM},${centerLat.toFixed(4)},${centerLon.toFixed(4)});
  way["tourism"~"hotel|motel|guest_house|hostel"](around:${radiusM},${centerLat.toFixed(4)},${centerLon.toFixed(4)});
);
out center tags;`;

  for (const endpoint of API_ENDPOINTS.OVERPASS_MIRRORS) {
    try {
      const body = new URLSearchParams({ data: query }).toString();
      const res = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body
        },
        7000
      );
      if (!res.ok) continue;
      const json = await res.json();
      const fuel = [];
      const food = [];
      const lodging = [];

      for (const el of json.elements || []) {
        const t = el.tags || {};
        if (!isOperationalElement(t)) continue;
        if (t.amenity === 'fuel') {
          const lat = el.lat ?? el.center?.lat;
          const lon = el.lon ?? el.center?.lon;
          if (typeof lat === 'number' && typeof lon === 'number') {
            fuel.push({
              id: `osm-${el.type}-${el.id}`,
              name: t.name || t.brand || 'Posto de combustível',
              brand: t.brand || t.operator || 'Não confirmada',
              city: t['addr:city'] || '',
              address:
                [t['addr:street'], t['addr:housenumber'], t['addr:city']].filter(Boolean).join(', ') ||
                'Localizado no OpenStreetMap',
              lat,
              lon,
              openingHours: t.opening_hours || null,
              is24h: t.opening_hours === '24/7' ? true : null,
              statusLabel:
                t.opening_hours === '24/7'
                  ? 'Aberto 24h (informado)'
                  : t.opening_hours
                    ? `Horário informado: ${t.opening_hours}`
                    : 'Horário não confirmado',
              hasFood: t.food === 'yes' || t.restaurant === 'yes' ? true : null,
              hasConvenience: t.shop === 'convenience' ? true : null,
              hasLodging: t.hotel === 'yes' || t.lodging === 'yes' ? true : null,
              services: [],
              priority: false,
              coordVerified: true,
              source: 'OpenStreetMap / Overpass API'
            });
          }
        } else {
          const poi = normalizePlaceElement(el);
          if (poi) {
            if (poi.category === POI_CATEGORY.FOOD) food.push(poi);
            else lodging.push(poi);
          }
        }
      }

      const bundle = { fuel, food, lodging };
      await storage.setCache(cacheKey, bundle);
      return { ...bundle, fromCache: false };
    } catch {
      // try next mirror
    }
  }

  // Fallback to Photon OSM if Overpass mirrors are unavailable
  const photonBundle = await fetchPlacesFromPhoton(centerLat, centerLon);
  if (photonBundle.fuel.length || photonBundle.food.length || photonBundle.lodging.length) {
    await storage.setCache(cacheKey, photonBundle);
    return { ...photonBundle, fromCache: false };
  }

  return cached || { fuel: [], food: [], lodging: [], fromCache: true };
}

async function fetchPlacesFromPhoton(lat, lon) {
  const queries = [
    { q: 'posto', tag: 'amenity:fuel', kind: 'fuel' },
    { q: 'restaurante', tag: 'amenity:restaurant', kind: 'food' },
    { q: 'pousada hotel', tag: 'tourism:hotel', kind: 'lodging' }
  ];
  const result = { fuel: [], food: [], lodging: [] };
  const seen = new Set();

  for (const item of queries) {
    try {
      const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(
        item.q
      )}&lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&osm_tag=${encodeURIComponent(
        item.tag
      )}&limit=12`;
      const res = await fetchWithTimeout(url, {}, 7000);
      if (!res.ok) continue;
      const json = await res.json();
      for (const f of json.features || []) {
        const p = f.properties || {};
        const coords = f.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const [pLon, pLat] = coords;
        // Keep within ~45km of requested center
        if (haversineKm(lat, lon, pLat, pLon) > 45) continue;
        const oid = `photon-${p.osm_type || 'N'}-${p.osm_id || `${pLat.toFixed(4)}_${pLon.toFixed(4)}`}`;
        if (seen.has(oid)) continue;
        seen.add(oid);

        const addr = [p.street, p.district, p.city].filter(Boolean).join(', ');
        if (item.kind === 'fuel') {
          result.fuel.push({
            id: oid,
            name: p.name || 'Posto de combustível',
            brand: p.brand || 'Não confirmada',
            city: p.city || '',
            address: addr || 'Localizado no OpenStreetMap',
            lat: pLat,
            lon: pLon,
            openingHours: null,
            is24h: null,
            statusLabel: 'Horário não confirmado',
            services: [],
            priority: false,
            coordVerified: true,
            source: 'OpenStreetMap (Photon)'
          });
        } else {
          const isFood = item.kind === 'food';
          result[item.kind].push({
            id: oid,
            category: isFood ? POI_CATEGORY.FOOD : POI_CATEGORY.LODGING,
            typeLabel: isFood
              ? CATEGORY_LABELS[p.osm_value] || 'Restaurante / Lanche'
              : CATEGORY_LABELS[p.osm_value] || 'Hotel / Pousada',
            name: p.name || (isFood ? 'Restaurante' : 'Hotel / Pousada'),
            city: p.city || '',
            address: addr || 'Localizado no OpenStreetMap',
            lat: pLat,
            lon: pLon,
            openingHours: null,
            is24h: null,
            statusLabel: 'Horário não confirmado',
            source: 'OpenStreetMap (Photon)'
          });
        }
      }
      await new Promise((r) => setTimeout(r, 140));
    } catch {
      // ignore query failure
    }
  }
  return result;
}

/**
 * Cross-links fuel stations with real nearby OSM restaurants/cafés (<= 180m)
 * and hotels/pousadas (<= 250m) so roadside plazas show combined amenities accurately.
 */
export function enrichStationsWithNearbyServices(stations = [], foodPlaces = [], lodgingPlaces = []) {
  return stations.map((st) => {
    const nearbyFood = foodPlaces.filter((f) => haversineKm(st.lat, st.lon, f.lat, f.lon) <= 0.18);
    const nearbyLodging = lodgingPlaces.filter(
      (l) => haversineKm(st.lat, st.lon, l.lat, l.lon) <= 0.25
    );

    const services = new Set(Array.isArray(st.services) ? st.services : []);
    if (st.is24h) services.add('24 horas');
    if (st.hasConvenience) services.add('Conveniência');
    if (st.hasFood || nearbyFood.length > 0) services.add('Restaurante / Lanche');
    if (st.hasLodging || nearbyLodging.length > 0) services.add('Pousada / Pernoite');

    return {
      ...st,
      hasFood: Boolean(st.hasFood || nearbyFood.length > 0),
      hasLodging: Boolean(st.hasLodging || nearbyLodging.length > 0),
      nearbyFoodNames: nearbyFood.map((f) => f.name).slice(0, 2),
      nearbyLodgingNames: nearbyLodging.map((l) => l.name).slice(0, 2),
      services: Array.from(services)
    };
  });
}
