// JSON Schema (draft 2020-12) for the project file
// (spec 9.2, M7 stage A), for external tools and editors.
// The app itself validates with validate.ts, which also
// clamps/defaults and preserves unknown fields; this
// schema deliberately allows additional properties
// everywhere for the same reason (spec 9.7b).

import { CURRENT_SCHEMA_VERSION } from './validate.ts';

const numberIn = (min: number, max: number) => ({
  type: 'number',
  minimum: min,
  maximum: max,
});
const integerIn = (min: number, max: number) => ({
  type: 'integer',
  minimum: min,
  maximum: max,
});

const processSettings = {
  type: 'object',
  additionalProperties: true,
  properties: {
    motionAlpha: numberIn(0, 1),
    motionRelaxationTauMyr: numberIn(0.1, 100),
    seaLevelMode: { enum: ['fixed', 'keepLandFraction'] },
    eventCollisionLockEnabled: { type: 'boolean' },
    eventSlabBreakoffEnabled: { type: 'boolean' },
    eventSmallPlateMergeEnabled: { type: 'boolean' },
    eventSubductionInitiationEnabled: { type: 'boolean' },
    eventContinentalRiftEnabled: { type: 'boolean' },
    volcanoEnabled: { type: 'boolean' },
    erosionEnabled: { type: 'boolean' },
    erosionCoefficientK: numberIn(0, 2000),
    hotspotCount: integerIn(0, 20),
    hotspotSeed: integerIn(0, 4294967295),
  },
};

const initialLayer = (params: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: true,
  properties: {
    mode: { enum: ['auto', 'manual'] },
    params: {
      type: 'object',
      additionalProperties: true,
      properties: params,
    },
    locks: { type: 'object', additionalProperties: true },
  },
});

export const PROJECT_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://tectosim.invalid/project-file.schema.json',
  title: 'tectosim project file',
  description:
    'Settings and edit log that reproduce a terrainsim run (spec 9.2). Unknown fields are preserved by the app.',
  type: 'object',
  additionalProperties: true,
  required: [
    'format',
    'schemaVersion',
    'meta',
    'seed',
    'planet',
    'grid',
    'initial',
    'simulation',
    'editLog',
  ],
  properties: {
    format: { const: 'tectosim' },
    schemaVersion: {
      type: 'integer',
      minimum: 1,
      maximum: CURRENT_SCHEMA_VERSION,
      description:
        'Older versions are migrated on load; newer versions are rejected.',
    },
    appVersion: { type: 'string' },
    meta: {
      type: 'object',
      additionalProperties: true,
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        createdAt: { type: 'string' },
        updatedAt: { type: 'string' },
      },
    },
    seed: integerIn(0, 4294967295),
    planet: {
      type: 'object',
      additionalProperties: true,
      properties: {
        radiusKm: numberIn(1000, 20000),
        seaLevelM: numberIn(-2000, 2000),
        axialTiltDeg: numberIn(0, 90),
        rotationPeriodHours: numberIn(1, 1000),
        densitiesKgM3: {
          type: 'object',
          additionalProperties: true,
          properties: {
            continentalCrust: numberIn(100, 20000),
            oceanicCrust: numberIn(100, 20000),
            mantle: numberIn(100, 20000),
            seawater: numberIn(100, 20000),
          },
        },
        crustThicknessKm: {
          type: 'object',
          additionalProperties: true,
          properties: {
            continental: numberIn(1, 200),
            oceanic: numberIn(1, 200),
            continentalMin: numberIn(1, 200),
            continentalMax: numberIn(1, 200),
          },
        },
      },
    },
    grid: {
      type: 'object',
      additionalProperties: true,
      properties: { subdivision: integerIn(6, 8) },
    },
    initial: {
      type: 'object',
      additionalProperties: true,
      properties: {
        crust: initialLayer({
          landFraction: numberIn(0.05, 0.7),
          continentCount: integerIn(1, 12),
          sizeVariation: numberIn(0, 1),
          coastRoughness: numberIn(0, 1),
          manualCenters: { type: 'array' },
        }),
        plates: initialLayer({
          plateCountMin: integerIn(6, 20),
          plateCountMax: integerIn(6, 20),
          sizeVariation: numberIn(0, 1.5),
          minFraction: numberIn(0.005, 0.05),
          maxFraction: numberIn(0.05, 0.5),
          continentIntegrity: numberIn(0, 1),
          manualSeeds: { type: 'array' },
        }),
        motion: initialLayer({
          minSpeedCmYr: numberIn(1, 10),
          maxSpeedCmYr: numberIn(1, 10),
          // M7-C2 manual motion entries {plateId, omega,
          // velocityLocked}; locks ride in initial.*.locks
          // and ID/lock layers in layers (uint16/uint8/int16).
          manualMotion: { type: 'array' },
        }),
        hotspots: { type: 'array' },
      },
    },
    simulation: {
      type: 'object',
      additionalProperties: true,
      properties: {
        dtMyr: numberIn(0.5, 5),
        durationMyr: numberIn(10, 2000),
        alpha: numberIn(0, 1),
        tau: numberIn(0.1, 100),
        process: processSettings,
      },
    },
    climate: {
      type: 'object',
      additionalProperties: true,
      properties: {
        type: { type: 'string' },
        uniformPrecipitation: numberIn(0, 10),
        uniformTemperatureC: numberIn(-100, 100),
      },
    },
    playback: {
      type: 'object',
      additionalProperties: true,
      properties: {
        frameIntervalSteps: integerIn(1, 1024),
        checkpointIntervalSteps: integerIn(1, 1000),
        frameMemoryBudgetBytes: integerIn(1000000, 4000000000),
        checkpointMemoryBudgetBytes: integerIn(1000000, 4000000000),
        historyMemoryBudgetBytes: integerIn(1000000, 4000000000),
        positionMyr: { type: 'number', minimum: 0 },
        completedSteps: { type: 'integer', minimum: 0 },
      },
    },
    editLog: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        required: ['step', 'edit'],
        properties: {
          step: { type: 'integer', minimum: 0 },
          edit: {
            type: 'object',
            additionalProperties: true,
            required: ['kind'],
            properties: {
              kind: { enum: ['process', 'frameInterval', 'plateOmega', 'velocityLock', 'crust'] },
              settings: processSettings,
              intervalSteps: integerIn(1, 1024),
              plateId: { type: 'integer', minimum: 0 },
              omega: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
              },
              strokeId: { type: 'string' },
              crust: {
                type: 'object',
                additionalProperties: true,
                required: ['type'],
                properties: {
                  type: { enum: ['brush', 'image', 'eraser', 'fill', 'smooth'] },
                  attribute: {
                    enum: ['elevation', 'crustType', 'landSeaMask'],
                  },
                  center: {
                    type: 'array',
                    items: { type: 'number' },
                    minItems: 3,
                    maxItems: 3,
                  },
                  radiusKm: numberIn(10, 3000),
                  strength: numberIn(0, 1),
                  elevationM: numberIn(-11000, 9000),
                  crustType: { enum: [0, 1] },
                  layer: {
                    type: 'object',
                    additionalProperties: true,
                    required: ['type', 'length', 'encoding', 'data'],
                    properties: {
                      type: { enum: ['int16', 'uint8'] },
                      length: { type: 'integer', minimum: 0 },
                      encoding: { const: 'deflate+base64' },
                      data: { type: 'string', contentEncoding: 'base64' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    layers: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        additionalProperties: true,
        required: ['type', 'length', 'encoding', 'data'],
        properties: {
          type: { enum: ['int16', 'uint8', 'uint16', 'float32'] },
          length: { type: 'integer', minimum: 0 },
          encoding: { const: 'deflate+base64' },
          data: { type: 'string', contentEncoding: 'base64' },
        },
      },
    },
    view: {
      type: 'object',
      additionalProperties: true,
      properties: {
        mode: { enum: ['3d', '2d'] },
        layer: { type: 'string' },
        projection: {
          enum: ['equirectangular', 'robinson', 'mollweide', 'orthographic'],
        },
        exaggeration: numberIn(1, 100),
        centerLatitudeDeg: numberIn(-90, 90),
        centerLongitudeDeg: numberIn(-180, 180),
        overlays: { type: 'object', additionalProperties: true },
      },
    },
  },
} as const;
