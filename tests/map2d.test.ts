import { describe, expect, it } from 'vitest';
import {
  elevationColorRgb,
  forwardProjection,
  inverseProjection,
  type MapProjection,
} from '../src/render/map2d.ts';

const PROJECTIONS: readonly MapProjection[] = [
  'equirectangular',
  'robinson',
  'mollweide',
  'orthographic',
];

function angularDistance(
  firstLatitude: number,
  firstLongitude: number,
  secondLatitude: number,
  secondLongitude: number,
): number {
  const firstX = Math.cos(firstLatitude) * Math.cos(firstLongitude);
  const firstY = Math.cos(firstLatitude) * Math.sin(firstLongitude);
  const firstZ = Math.sin(firstLatitude);
  const secondX = Math.cos(secondLatitude) * Math.cos(secondLongitude);
  const secondY = Math.cos(secondLatitude) * Math.sin(secondLongitude);
  const secondZ = Math.sin(secondLatitude);
  return Math.acos(
    Math.max(
      -1,
      Math.min(1, firstX * secondX + firstY * secondY + firstZ * secondZ),
    ),
  );
}

describe('2D map projection transforms', () => {
  it('round-trips visible points around a shifted map center', () => {
    const centerLatitude = (17 * Math.PI) / 180;
    const centerLongitude = (-42 * Math.PI) / 180;
    const positions = [
      [0, 0],
      [25, 70],
      [-62, -120],
      [73, 179],
      [-84, 31],
    ] as const;
    for (const projection of PROJECTIONS) {
      for (const [latitudeDeg, longitudeDeg] of positions) {
        const latitude = (latitudeDeg * Math.PI) / 180;
        const longitude = (longitudeDeg * Math.PI) / 180;
        const projected = forwardProjection(
          projection,
          latitude,
          longitude,
          centerLatitude,
          centerLongitude,
        );
        if (projected === null) continue;
        const roundTrip = inverseProjection(
          projection,
          projected[0],
          projected[1],
          centerLatitude,
          centerLongitude,
        );
        expect(roundTrip).not.toBeNull();
        expect(
          angularDistance(latitude, longitude, roundTrip![0], roundTrip![1]),
        ).toBeLessThan(0.01);
      }
    }
  });

  it('handles the date line and both poles without invalid coordinates', () => {
    for (const projection of PROJECTIONS) {
      const north = forwardProjection(projection, Math.PI / 2, Math.PI);
      const south = forwardProjection(projection, -Math.PI / 2, -Math.PI);
      expect(north).not.toBeNull();
      expect(south).not.toBeNull();
      const northRoundTrip = inverseProjection(
        projection,
        north![0],
        north![1],
      );
      const southRoundTrip = inverseProjection(
        projection,
        south![0],
        south![1],
      );
      expect(northRoundTrip).not.toBeNull();
      expect(southRoundTrip).not.toBeNull();
      expect(Math.abs(northRoundTrip![0])).toBeCloseTo(Math.PI / 2, 2);
      expect(Math.abs(southRoundTrip![0])).toBeCloseTo(Math.PI / 2, 2);
    }
  });
});

describe('elevation colour (2D map)', () => {
  it('matches the legend: green lowland, brown highland, white peaks', () => {
    // Regression: the old 2D formula interpolated land toward
    // (248, 15, 252), so high continents turned magenta at step 300
    // while the legend promised brown/white.
    const lowland = elevationColorRgb(555);
    expect(lowland[1]).toBeGreaterThan(lowland[0]);
    expect(lowland[1]).toBeGreaterThan(lowland[2]);
    const highland = elevationColorRgb(2800);
    expect(highland[0]).toBeGreaterThan(highland[1]);
    expect(highland[1]).toBeGreaterThan(highland[2]);
    const mountains = elevationColorRgb(3000);
    // Not magenta: green stays substantial and blue stays below red.
    expect(mountains[1]).toBeGreaterThan(80);
    expect(mountains[2]).toBeLessThan(mountains[0]);
    const peaks = elevationColorRgb(6000);
    expect(peaks[0]).toBeGreaterThan(240);
    expect(peaks[1]).toBeGreaterThan(240);
    expect(peaks[2]).toBeGreaterThan(240);
    const deepOcean = elevationColorRgb(-6000);
    expect(deepOcean[2]).toBeGreaterThan(deepOcean[0]);
    expect(deepOcean[2]).toBeLessThan(100);
  });
});
