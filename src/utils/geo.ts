import type { LatLng } from '../types.js';

const EARTH_RADIUS_METERS = 6_371_000;
const DEFAULT_RIDER_SPEED_MPS = 7.0; // ~25.2 km/h urban delivery average
const PICKUP_HANDOFF_BUFFER_SECONDS = 120; // 2 min at restaurant

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in meters.
 */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Spatial grid cell key (~1.1 km resolution at equator: 0.01 deg).
 */
export function gridCellKey(lat: number, lng: number, cellDeg = 0.01): string {
  const latIdx = Math.floor(lat / cellDeg);
  const lngIdx = Math.floor(lng / cellDeg);
  return `${latIdx}:${lngIdx}`;
}

export function getNeighborCellKeys(lat: number, lng: number, radiusMeters: number, cellDeg = 0.01): string[] {
  const metersPerDegLat = 111_320;
  const metersPerDegLng = Math.max(10_000, 111_320 * Math.cos(toRadians(lat)));
  const dLatCells = Math.ceil(radiusMeters / (cellDeg * metersPerDegLat)) + 1;
  const dLngCells = Math.ceil(radiusMeters / (cellDeg * metersPerDegLng)) + 1;

  const baseLat = Math.floor(lat / cellDeg);
  const baseLng = Math.floor(lng / cellDeg);
  const keys: string[] = [];

  for (let dy = -dLatCells; dy <= dLatCells; dy++) {
    for (let dx = -dLngCells; dx <= dLngCells; dx++) {
      keys.push(`${baseLat + dy}:${baseLng + dx}`);
    }
  }
  return keys;
}

/**
 * Estimates remaining ETA in seconds based on order stage and rider telemetry.
 */
export function estimateEtaSeconds(params: {
  status: string;
  pickup: LatLng;
  delivery: LatLng;
  riderLocation?: LatLng | null;
  riderSpeedMps?: number | null;
  surgeMultiplier?: number;
  batchedExtraStopMeters?: number;
}): number | null {
  const {
    status,
    pickup,
    delivery,
    riderLocation,
    riderSpeedMps,
    surgeMultiplier = 1.0,
    batchedExtraStopMeters = 0,
  } = params;

  if (status === 'DELIVERED') return 0;
  if (status === 'CANCELLED') return null;

  const rawSpeed =
    riderSpeedMps && riderSpeedMps >= 2.5 && riderSpeedMps <= 20
      ? riderSpeedMps
      : DEFAULT_RIDER_SPEED_MPS;
  // Slight slowdown factor during high surge/traffic
  const effectiveSpeed = rawSpeed / Math.min(1.35, Math.max(1.0, 1 + (surgeMultiplier - 1) * 0.2));

  if (status === 'PICKED_UP') {
    const origin = riderLocation || pickup;
    const dist = haversineMeters(origin, delivery) + batchedExtraStopMeters;
    return Math.max(30, Math.round(dist / effectiveSpeed));
  }

  if (status === 'READY' && riderLocation) {
    const toPickup = haversineMeters(riderLocation, pickup);
    const toDropoff = haversineMeters(pickup, delivery) + batchedExtraStopMeters;
    return Math.max(
      60,
      Math.round(toPickup / effectiveSpeed + PICKUP_HANDOFF_BUFFER_SECONDS + toDropoff / effectiveSpeed)
    );
  }

  // PLACED, ACCEPTED, or READY without assigned rider yet
  const prepBuffer = status === 'READY' ? PICKUP_HANDOFF_BUFFER_SECONDS + 180 : 600;
  const routeDist = haversineMeters(pickup, delivery);
  return Math.round(prepBuffer + routeDist / effectiveSpeed);
}

/**
 * Evaluates whether a new order (pickup2 -> dropoff2) fits cleanly on a rider's
 * existing active order (pickup1 -> dropoff1) route within detour thresholds.
 */
export function isRouteBatchCompatible(
  existingPickup: LatLng,
  existingDelivery: LatLng,
  newPickup: LatLng,
  newDelivery: LatLng
): { compatible: boolean; detourMeters: number } {
  const pickupSeparation = haversineMeters(existingPickup, newPickup);
  if (pickupSeparation > 1500) {
    return { compatible: false, detourMeters: Infinity };
  }

  const directExisting = haversineMeters(existingPickup, existingDelivery);
  const combinedRoute =
    pickupSeparation +
    haversineMeters(newPickup, existingDelivery) +
    haversineMeters(existingDelivery, newDelivery);
  const standaloneNew = haversineMeters(newPickup, newDelivery);
  const detourMeters = combinedRoute - Math.max(directExisting, standaloneNew);

  return {
    compatible: detourMeters <= 3000,
    detourMeters,
  };
}

export function jitterNear(origin: LatLng, maxRadiusMeters = 800): LatLng {
  const angle = Math.random() * 2 * Math.PI;
  const dist = Math.random() * maxRadiusMeters;
  const dLat = (dist * Math.cos(angle)) / 111_320;
  const dLng = (dist * Math.sin(angle)) / (111_320 * Math.cos(toRadians(origin.lat)));
  return {
    lat: Number((origin.lat + dLat).toFixed(6)),
    lng: Number((origin.lng + dLng).toFixed(6)),
  };
}
