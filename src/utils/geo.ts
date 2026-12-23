const EARTH_RADIUS_KM = 6371;

const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance between two points, in kilometres (haversine formula). */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** A random point within `radiusKm` of a centre (uniform over the disc). Used by the eval hook and simulator. */
export function randomPointNear(lat: number, lng: number, radiusKm: number): { lat: number; lng: number } {
  const r = radiusKm * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  const dLat = (r / EARTH_RADIUS_KM) * (180 / Math.PI);
  const dLng = dLat / Math.cos(toRad(lat));
  return { lat: lat + dLat * Math.sin(theta), lng: lng + dLng * Math.cos(theta) };
}
