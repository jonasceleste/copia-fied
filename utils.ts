// ── Map Math Utilities for Field Maps ──

const TILE_SIZE = 256;
const EARTH_RADIUS = 6371000;

export interface LatLng {
  lat: number;
  lng: number;
}

export function lngToPixelX(lng: number, zoom: number): number {
  return (lng + 180) / 360 * Math.pow(2, zoom) * TILE_SIZE;
}

export function latToPixelY(lat: number, zoom: number): number {
  const latRad = lat * Math.PI / 180;
  const mercN = Math.log(Math.tan(Math.PI / 4 + latRad / 2));
  return (1 - mercN / Math.PI) / 2 * Math.pow(2, zoom) * TILE_SIZE;
}

export function pixelXToLng(px: number, zoom: number): number {
  return px / (Math.pow(2, zoom) * TILE_SIZE) * 360 - 180;
}

export function pixelYToLat(py: number, zoom: number): number {
  const n = Math.PI - 2 * Math.PI * py / (Math.pow(2, zoom) * TILE_SIZE);
  return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function latLngToPixel(latlng: LatLng, zoom: number): { x: number; y: number } {
  return {
    x: lngToPixelX(latlng.lng, zoom),
    y: latToPixelY(latlng.lat, zoom),
  };
}

export function pixelToLatLng(px: number, py: number, zoom: number): LatLng {
  return {
    lat: pixelYToLat(py, zoom),
    lng: pixelXToLng(px, zoom),
  };
}

export function haversine(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * Math.PI / 180) *
      Math.cos(b.lat * Math.PI / 180) *
      Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

export function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

export function formatCoord(lat: number, lng: number): string {
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

export function getScaleBarMeters(zoom: number, lat: number): { meters: number; label: string } {
  const metersPerPixel = (156543.03392 * Math.cos(lat * Math.PI / 180)) / Math.pow(2, zoom);
  const targetWidth = 80;
  const rawMeters = metersPerPixel * targetWidth;
  const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
  let best = steps[0];
  for (const s of steps) {
    if (s >= rawMeters * 0.6) {
      best = s;
      break;
    }
  }
  const label = best >= 1000 ? `${best / 1000} km` : `${best} m`;
  return { meters: best, label };
}

export const TILE_LAYERS: Record<string, { id: string; name: string; desc: string; url: (z: number, x: number, y: number) => string }> = {
  dark: {
    id: 'dark',
    name: 'Escuro',
    desc: 'CartoDB Dark Matter',
    url: (z, x, y) => `https://a.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}@2x.png`,
  },
  street: {
    id: 'street',
    name: 'Ruas',
    desc: 'OpenStreetMap',
    url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  },
  satellite: {
    id: 'satellite',
    name: 'Satélite',
    desc: 'ESRI World Imagery',
    url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
  },
  topo: {
    id: 'topo',
    name: 'Topográfico',
    desc: 'OpenTopoMap',
    url: (z, x, y) => `https://tile.opentopomap.org/${z}/${x}/${y}.png`,
  },
};
