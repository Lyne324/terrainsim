// Geographic helpers for manual initial layouts (reference
// preset, M5 stage (2)). Coordinates follow AGENTS.md: unit
// vector x = cos(lat)cos(lon), y = cos(lat)sin(lon),
// z = sin(lat); z is north.

/** Unit vector for a latitude/longitude in degrees. */
export function latLonToUnitVector(
  latDeg: number,
  lonDeg: number,
): [number, number, number] {
  if (
    !Number.isFinite(latDeg) ||
    latDeg < -90 ||
    latDeg > 90 ||
    !Number.isFinite(lonDeg)
  ) {
    throw new RangeError('Invalid latitude/longitude');
  }
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  return [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat),
  ];
}
