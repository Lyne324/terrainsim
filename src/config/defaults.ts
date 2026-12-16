export const PLANET_DEFAULTS = {
  radiusKm: 6371,
  axialTiltDeg: 23.4,
  rotationPeriodHours: 24,
  seaLevelM: 0,
  densitiesKgM3: {
    continentalCrust: 2800,
    oceanicCrust: 3000,
    mantle: 3300,
    seawater: 1030,
  },
  crustThicknessKm: {
    continental: 35,
    oceanic: 7,
    continentalMin: 20,
    continentalMax: 70,
  },
} as const;

export const SIMULATION_DEFAULTS = {
  dtMyr: 1,
  durationMyr: 500,
  subdivision: 7,
} as const;

export const RENDER_DEFAULTS = {
  elevationExaggeration: 30,
  maxPixelRatio: 1.5,
} as const;

export const PREVIEW_NOISE_DEFAULTS = {
  octaves: 5,
  frequency: 2,
  gain: 0.5,
  elevationAmplitudeM: 6000,
} as const;

export const PARAMETER_RANGES = {
  radiusKm: { min: 1000, max: 20000 },
  axialTiltDeg: { min: 0, max: 90 },
  dtMyr: { min: 0.5, max: 5 },
  durationMyr: { min: 10, max: 2000 },
  subdivision: { min: 6, max: 8 },
  elevationExaggeration: { min: 1, max: 100 },
} as const;

export const DEFAULTS = {
  planet: PLANET_DEFAULTS,
  simulation: SIMULATION_DEFAULTS,
  render: RENDER_DEFAULTS,
  previewNoise: PREVIEW_NOISE_DEFAULTS,
  ranges: PARAMETER_RANGES,
} as const;
