import { API_ENDPOINTS } from './config.js';
import { splitRouteByProgress } from './routing.js';
import { escapeHtml, formatKm } from './utils.js';

export class TripMapController {
  constructor(containerId, { onStationSelect, onTileIssue }) {
    this.containerId = containerId;
    this.onStationSelect = onStationSelect;
    this.onTileIssue = onTileIssue;

    this.map = null;
    this.autoFollow = true;
    this.showStations = true;
    this.showFood = true;
    this.showLodging = true;
    this.tileErrorCount = 0;

    this.layers = {
      altRoute: null,
      remainingRoute: null,
      completedRoute: null,
      gpsBreadcrumb: null,
      waypoints: null,
      stations: null,
      food: null,
      lodging: null,
      stops: null,
      user: null
    };
  }

  init() {
    if (this.map || typeof L === 'undefined') return false;

    this.map = L.map(this.containerId, {
      zoomControl: false,
      attributionControl: true
    }).setView([-13.55, -39.35], 8);

    // Offline-safe coordinate grid layer rendered locally so geometry/markers remain legible offline
    const OfflineGridLayer = L.GridLayer.extend({
      createTile(coords) {
        const tile = document.createElement('canvas');
        const size = this.getTileSize();
        tile.width = size.x;
        tile.height = size.y;
        const ctx = tile.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#0D131C';
          ctx.fillRect(0, 0, size.x, size.y);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
          ctx.lineWidth = 1;
          ctx.strokeRect(0, 0, size.x, size.y);
          ctx.fillStyle = 'rgba(148, 163, 184, 0.28)';
          ctx.font = '10px Inter, sans-serif';
          ctx.fillText(`z${coords.z}`, 6, 14);
        }
        return tile;
      }
    });
    new OfflineGridLayer({ zIndex: 1 }).addTo(this.map);

    const tileLayer = L.tileLayer(API_ENDPOINTS.OSM_TILE_URL, {
      maxZoom: 18,
      zIndex: 2,
      attribution: API_ENDPOINTS.OSM_ATTRIBUTION
    });

    tileLayer.on('tileerror', () => {
      this.tileErrorCount += 1;
      if (this.tileErrorCount === 3) {
        this.onTileIssue?.(
          'Mapa-base OpenStreetMap indisponível (sem internet ou limite temporário). Os dados locais da rota permanecem ativos.'
        );
      }
    });

    tileLayer.on('tileload', () => {
      if (this.tileErrorCount > 0) {
        this.tileErrorCount = 0;
        this.onTileIssue?.(null);
      }
    });

    tileLayer.addTo(this.map);

    this.layers.altRoute = L.layerGroup().addTo(this.map);
    this.layers.remainingRoute = L.layerGroup().addTo(this.map);
    this.layers.completedRoute = L.layerGroup().addTo(this.map);
    this.layers.gpsBreadcrumb = L.layerGroup().addTo(this.map);
    this.layers.waypoints = L.layerGroup().addTo(this.map);
    this.layers.stops = L.layerGroup().addTo(this.map);
    this.layers.food = L.layerGroup().addTo(this.map);
    this.layers.lodging = L.layerGroup().addTo(this.map);
    this.layers.stations = L.layerGroup().addTo(this.map);
    this.layers.user = L.layerGroup().addTo(this.map);

    this.map.on('dragstart', () => {
      this.autoFollow = false;
    });

    this.map.on('popupopen', (e) => {
      if (e.popup) {
        e.popup.options.autoPanPaddingTopLeft = L.point(16, 86);
        e.popup.options.autoPanPaddingBottomRight = L.point(64, 150);
      }
    });

    return true;
  }

  invalidateSize() {
    if (this.map) {
      setTimeout(() => this.map.invalidateSize(), 60);
    }
  }

  renderRoute(routeBundle, currentRouteKm = 0, activeStage = 1) {
    if (!this.map) return;
    this.layers.altRoute.clearLayers();
    this.layers.remainingRoute.clearLayers();
    this.layers.completedRoute.clearLayers();

    if (!routeBundle?.available) return;

    // Show inactive stage as subtle gray reference
    const otherStage = activeStage === 1 ? routeBundle.stage2 : routeBundle.stage1;
    if (otherStage?.coords?.length) {
      L.polyline(otherStage.coords, {
        color: '#64748B',
        weight: 4,
        opacity: 0.55,
        dashArray: '8 8'
      }).addTo(this.layers.altRoute);
    }

    const { completedCoords, remainingCoords } = splitRouteByProgress(routeBundle, currentRouteKm);

    if (remainingCoords.length > 1) {
      L.polyline(remainingCoords, {
        color: '#2979FF',
        weight: 6,
        opacity: 0.92,
        lineJoin: 'round'
      }).addTo(this.layers.remainingRoute);
    }

    if (completedCoords.length > 1) {
      L.polyline(completedCoords, {
        color: '#22C55E',
        weight: 6,
        opacity: 0.95,
        lineJoin: 'round'
      }).addTo(this.layers.completedRoute);
    }
  }

  renderWaypoints(waypoints, waypointArrivals = {}) {
    if (!this.map) return;
    this.layers.waypoints.clearLayers();

    const renderedCoords = new Set();
    waypoints.forEach((wp) => {
      // Avoid duplicate pins on Stage 2 return towns
      const coordKey = `${wp.lat.toFixed(3)},${wp.lon.toFixed(3)}`;
      if (renderedCoords.has(coordKey) && wp.role !== 'final_destination') return;
      renderedCoords.add(coordKey);

      const arrived = Boolean(waypointArrivals[wp.id]?.confirmed);
      let bg = '#334155';
      let size = 12;
      let label = '';

      if (wp.role === 'origin') {
        bg = '#22C55E';
        size = 26;
        label = 'A';
      } else if (wp.role === 'stage_destination') {
        bg = '#F59E0B';
        size = 26;
        label = 'B';
      } else if (wp.role === 'final_destination') {
        bg = '#EF4444';
        size = 26;
        label = 'C';
      } else if (wp.role === 'junction' || wp.role === 'bridge_waypoint') {
        bg = '#2979FF';
        size = 22;
        label = '★';
      } else if (arrived) {
        bg = '#22C55E';
        size = 14;
        label = '';
      }

      const icon = L.divIcon({
        className: '',
        html: `<div class="custom-marker" style="width:${size}px;height:${size}px;background:${bg};font-size:11px;">${label}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
      });

      const marker = L.marker([wp.lat, wp.lon], { icon });
      marker.bindPopup(`
        <div style="min-width:190px;font-family:Inter,sans-serif;">
          <strong>${escapeHtml(wp.name)}</strong><br>
          <span style="font-size:12px;color:#475569;">${escapeHtml(wp.highway || '')}</span><br>
          <span style="font-size:11px;color:#64748B;">${escapeHtml(wp.surfaceNote || '')}</span>
        </div>
      `);
      marker.addTo(this.layers.waypoints);
    });
  }

  renderStops(stops = []) {
    if (!this.map) return;
    this.layers.stops.clearLayers();

    stops.forEach((stop) => {
      if (stop.lat == null || stop.lon == null) return;
      const icon = L.divIcon({
        className: '',
        html: `<div class="custom-marker" style="width:22px;height:22px;background:#F59E0B;font-size:11px;">P</div>`,
        iconSize: [22, 22],
        iconAnchor: [11, 11]
      });
      L.marker([stop.lat, stop.lon], { icon })
        .bindPopup(`<strong>Parada: ${escapeHtml(stop.reasonLabel)}</strong><br>${escapeHtml(stop.note || '')}`)
        .addTo(this.layers.stops);
    });
  }

  renderStations(stations = [], targetStationId = null) {
    if (!this.map) return;
    this.layers.stations.clearLayers();
    if (!this.showStations) return;

    stations.forEach((st) => {
      const isTarget = st.id === targetStationId;
      const bg = isTarget
        ? '#EF4444'
        : st.recommended
          ? '#22C55E'
          : st.priority
            ? '#2979FF'
            : '#475569';
      const size = st.priority || st.recommended || isTarget ? 26 : 20;

      const icon = L.divIcon({
        className: '',
        html: `<div class="custom-marker" style="width:${size}px;height:${size}px;background:${bg};font-size:11px;">⛽</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2]
      });

      const marker = L.marker([st.lat, st.lon], { icon });
      const popupEl = document.createElement('div');
      popupEl.style.cssText = 'min-width:220px;font-family:Inter,sans-serif;font-size:12px;';

      const serviceChips = (st.services || []).length
        ? `<div style="margin:4px 0;display:flex;flex-wrap:wrap;gap:4px;">
             ${st.services
               .map(
                 (svc) =>
                   `<span style="background:#EFF6FF;color:#1D4ED8;padding:2px 6px;border-radius:99px;font-size:10px;font-weight:600;">${escapeHtml(svc)}</span>`
               )
               .join('')}
           </div>`
        : '';

      const nearbyLines = [
        st.nearbyFoodNames?.length
          ? `<div style="font-size:11px;color:#B45309;">🍽️ Próximo/no local: ${escapeHtml(st.nearbyFoodNames.join(', '))}</div>`
          : '',
        st.nearbyLodgingNames?.length
          ? `<div style="font-size:11px;color:#6D28D9;">🛏️ Hospedagem junto: ${escapeHtml(st.nearbyLodgingNames.join(', '))}</div>`
          : ''
      ].join('');

      popupEl.innerHTML = `
        <strong>${escapeHtml(st.name)}</strong><br>
        <span>${escapeHtml(st.brand)}${st.city ? ' • ' + escapeHtml(st.city) : ''}</span><br>
        <span>${escapeHtml(st.statusLabel)}</span><br>
        ${serviceChips}
        ${nearbyLines}
        ${st.distanceFromUserKm != null ? `<span>Distância: ${formatKm(st.distanceFromUserKm)}</span><br>` : ''}
        ${st.detourKm != null ? `<span>Desvio aprox.: ${formatKm(st.detourKm)}</span><br>` : ''}
        <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;">
          <button type="button" class="js-popup-target" style="padding:5px 8px;border-radius:6px;background:#2979FF;color:#fff;border:none;cursor:pointer;font-weight:600;">
            Definir parada
          </button>
          <a href="https://maps.apple.com/directions?destination=${st.lat.toFixed(6)},${st.lon.toFixed(6)}&mode=driving" target="_blank" rel="noopener" style="padding:5px 8px;border-radius:6px;background:#0F172A;color:#fff;text-decoration:none;font-weight:600;">
            Apple Maps
          </a>
          <a href="https://www.google.com/maps/dir/?api=1&destination=${st.lat},${st.lon}&travelmode=driving" target="_blank" rel="noopener" style="padding:5px 8px;border-radius:6px;background:#E2E8F0;color:#0F172A;text-decoration:none;font-weight:600;">
            Google
          </a>
        </div>
      `;

      popupEl.querySelector('.js-popup-target')?.addEventListener('click', () => {
        this.onStationSelect?.(st.id);
        marker.closePopup();
      });

      marker.bindPopup(popupEl, {
        maxWidth: 270,
        autoPanPaddingTopLeft: L.point(16, 62),
        autoPanPaddingBottomRight: L.point(64, 155)
      });
      marker.addTo(this.layers.stations);
    });
  }

  renderPlaces(foodPlaces = [], lodgingPlaces = []) {
    if (!this.map) return;
    this.layers.food.clearLayers();
    this.layers.lodging.clearLayers();

    const addGroup = (list, layerGroup, bg, emoji) => {
      list.slice(0, 80).forEach((pl) => {
        const icon = L.divIcon({
          className: '',
          html: `<div class="custom-marker" style="width:22px;height:22px;background:${bg};font-size:11px;">${emoji}</div>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11]
        });
        const marker = L.marker([pl.lat, pl.lon], { icon });
        marker.bindPopup(`
          <div style="min-width:200px;font-family:Inter,sans-serif;font-size:12px;">
            <strong>${escapeHtml(pl.name)}</strong><br>
            <span style="color:#475569;font-weight:600;">${escapeHtml(pl.typeLabel)}</span>${pl.city ? ` • ${escapeHtml(pl.city)}` : ''}<br>
            <span style="font-size:11px;color:#64748B;">${escapeHtml(pl.address)}</span><br>
            <span style="font-size:11px;">${escapeHtml(pl.statusLabel)}</span>
            <div style="display:flex;gap:6px;margin-top:8px;">
              <a href="https://maps.apple.com/directions?destination=${pl.lat.toFixed(6)},${pl.lon.toFixed(6)}&mode=driving" target="_blank" rel="noopener" style="padding:5px 8px;border-radius:6px;background:#0F172A;color:#fff;text-decoration:none;font-weight:600;">
                Apple Maps
              </a>
              <a href="https://www.google.com/maps/dir/?api=1&destination=${pl.lat},${pl.lon}&travelmode=driving" target="_blank" rel="noopener" style="padding:5px 8px;border-radius:6px;background:#E2E8F0;color:#0F172A;text-decoration:none;font-weight:600;">
                Google
              </a>
            </div>
          </div>
        `, {
          maxWidth: 260,
          autoPanPaddingTopLeft: L.point(16, 62),
          autoPanPaddingBottomRight: L.point(64, 155)
        });
        marker.addTo(layerGroup);
      });
    };

    if (this.showFood) addGroup(foodPlaces, this.layers.food, '#D97706', '🍽️');
    if (this.showLodging) addGroup(lodgingPlaces, this.layers.lodging, '#7C3AED', '🛏️');
  }

  updateUserPosition(fix, trackCoords = []) {
    if (!this.map || !fix) return;

    this.layers.user.clearLayers();
    this.layers.gpsBreadcrumb.clearLayers();

    if (trackCoords.length > 1) {
      L.polyline(trackCoords, {
        color: '#22C55E',
        weight: 4,
        opacity: 0.9
      }).addTo(this.layers.gpsBreadcrumb);
    }

    if (fix.accuracy && fix.accuracy < 5000) {
      L.circle([fix.lat, fix.lon], {
        radius: fix.accuracy,
        color: '#2979FF',
        weight: 1,
        fillColor: '#2979FF',
        fillOpacity: 0.12
      }).addTo(this.layers.user);
    }

    const heading = fix.headingDeg != null ? fix.headingDeg : 0;
    const icon = L.divIcon({
      className: '',
      html: `<div class="user-heading-marker" style="transform:rotate(${heading}deg);" title="Posição atual"></div>`,
      iconSize: [22, 22],
      iconAnchor: [11, 11]
    });

    L.marker([fix.lat, fix.lon], { icon, zIndexOffset: 900 }).addTo(this.layers.user);

    if (this.autoFollow) {
      this.map.setView([fix.lat, fix.lon], Math.max(this.map.getZoom(), 13), {
        animate: true
      });
    }
  }

  centerOnUser(fix) {
    if (!this.map || !fix) return false;
    this.autoFollow = true;
    this.map.setView([fix.lat, fix.lon], 14, { animate: true });
    return true;
  }

  fitRoute(routeBundle, waypoints = []) {
    if (!this.map) return;
    this.autoFollow = false;
    const pts = routeBundle?.available && routeBundle.combinedCoords?.length
      ? routeBundle.combinedCoords
      : waypoints.map((w) => [w.lat, w.lon]);
    if (pts.length > 1) {
      const mobileBottom = window.innerWidth < 960 ? 235 : 36;
      this.map.fitBounds(L.latLngBounds(pts), {
        paddingTopLeft: [24, 52],
        paddingBottomRight: [24, mobileBottom]
      });
    }
  }

  fitWaypoints(segmentWaypoints = []) {
    if (!this.map || !segmentWaypoints.length) return;
    this.autoFollow = false;
    const pts = segmentWaypoints.map((w) => [w.lat, w.lon]);
    if (pts.length > 1) {
      const mobileBottom = window.innerWidth < 960 ? 235 : 44;
      this.map.fitBounds(L.latLngBounds(pts), {
        paddingTopLeft: [28, 56],
        paddingBottomRight: [28, mobileBottom]
      });
    } else if (pts.length === 1) {
      this.map.setView(pts[0], 13, { animate: true });
    }
  }

  toggleFollow() {
    this.autoFollow = !this.autoFollow;
    return this.autoFollow;
  }

  toggleStations() {
    this.showStations = !this.showStations;
    if (!this.showStations) {
      this.layers.stations.clearLayers();
    }
    return this.showStations;
  }

  toggleFood() {
    this.showFood = !this.showFood;
    if (!this.showFood) {
      this.layers.food.clearLayers();
    }
    return this.showFood;
  }

  toggleLodging() {
    this.showLodging = !this.showLodging;
    if (!this.showLodging) {
      this.layers.lodging.clearLayers();
    }
    return this.showLodging;
  }

  getCenter() {
    if (!this.map) return null;
    const c = this.map.getCenter();
    return { lat: c.lat, lon: c.lng };
  }

  zoomIn() {
    this.map?.zoomIn();
  }

  zoomOut() {
    this.map?.zoomOut();
  }
}
