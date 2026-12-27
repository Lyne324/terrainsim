// Project-file schema migrations (spec 9.2, M7 stage A).
// Each migration advances schemaVersion by exactly one and
// preserves unknown fields verbatim; validate.ts runs the
// chain up to CURRENT_SCHEMA_VERSION before checking
// values, so a version 1 file (the spec 9.2 sketch) opens
// as a current file (spec 9.7c).

import type { JsonRecord, ProjectFile } from '../types.ts';

export type Migration = (project: ProjectFile) => ProjectFile;

const migrations = new Map<number, Migration>();

export function registerMigration(
  fromVersion: number,
  migration: Migration,
): void {
  if (!Number.isInteger(fromVersion) || fromVersion < 1) {
    throw new RangeError('Migration version must be a positive integer');
  }
  if (migrations.has(fromVersion)) {
    throw new Error(
      `Migration from schema version ${fromVersion} is already registered`,
    );
  }
  migrations.set(fromVersion, migration);
}

export function migrateProject(
  project: ProjectFile,
  targetVersion: number,
): ProjectFile {
  if (
    !Number.isInteger(targetVersion) ||
    targetVersion < project.schemaVersion
  ) {
    throw new RangeError(
      'Target schema version must not precede the project version',
    );
  }

  let migrated = project;
  while (migrated.schemaVersion < targetVersion) {
    const previousVersion = migrated.schemaVersion;
    const migration = migrations.get(migrated.schemaVersion);
    if (migration === undefined) {
      throw new Error(
        `No migration registered for schema version ${migrated.schemaVersion}`,
      );
    }
    migrated = migration(migrated);
    if (migrated.schemaVersion !== previousVersion + 1) {
      throw new Error(
        'Migration must advance the schema version by exactly one',
      );
    }
  }
  return migrated;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function layerParams(project: JsonRecord, layer: string): JsonRecord | null {
  const initial = project.initial;
  if (!isRecord(initial)) return null;
  const entry = initial[layer];
  if (!isRecord(entry)) return null;
  if (!isRecord(entry.params)) entry.params = {};
  return entry.params as JsonRecord;
}

/**
 * Version 1 -> 2. Version 1 is the spec 9.2 example shape:
 * crust params {landFraction, continents}, plates params
 * {countRange: [min, max], sigma}, motion params
 * {speedRangeCmYr: [min, max]}, and editLog entries
 * {timeMyr, type, content}. Version 2 names initial params
 * exactly as the runtime generation config does and stores
 * edit-log entries as {step, edit} (the worker's form), so
 * reproduction needs no name translation at load time.
 * Consumed version 1 keys are removed; everything else,
 * known or unknown, is carried over unchanged. Missing
 * blocks (climate, playback, simulation.process, ...) are
 * filled with defaults by validation, not here.
 */
function migrateV1ToV2(project: ProjectFile): ProjectFile {
  const next = structuredClone(project) as unknown as JsonRecord;

  const crust = layerParams(next, 'crust');
  if (crust !== null && crust.continentCount === undefined) {
    if (crust.continents !== undefined) {
      crust.continentCount = crust.continents;
    }
    delete crust.continents;
  }

  const plates = layerParams(next, 'plates');
  if (plates !== null) {
    if (
      Array.isArray(plates.countRange) &&
      plates.plateCountMin === undefined &&
      plates.plateCountMax === undefined
    ) {
      plates.plateCountMin = plates.countRange[0];
      plates.plateCountMax = plates.countRange[1];
      delete plates.countRange;
    }
    if (plates.sizeVariation === undefined && plates.sigma !== undefined) {
      plates.sizeVariation = plates.sigma;
      delete plates.sigma;
    }
  }

  const motion = layerParams(next, 'motion');
  if (
    motion !== null &&
    Array.isArray(motion.speedRangeCmYr) &&
    motion.minSpeedCmYr === undefined &&
    motion.maxSpeedCmYr === undefined
  ) {
    motion.minSpeedCmYr = motion.speedRangeCmYr[0];
    motion.maxSpeedCmYr = motion.speedRangeCmYr[1];
    delete motion.speedRangeCmYr;
  }

  const simulation = isRecord(next.simulation) ? next.simulation : null;
  const dtMyr =
    simulation !== null &&
    typeof simulation.dtMyr === 'number' &&
    simulation.dtMyr > 0
      ? simulation.dtMyr
      : 1;
  if (Array.isArray(next.editLog)) {
    next.editLog = next.editLog.map((entry: unknown) => {
      if (!isRecord(entry) || entry.step !== undefined) return entry;
      const { timeMyr, type, content, ...rest } = entry;
      const step =
        typeof timeMyr === 'number' && Number.isFinite(timeMyr)
          ? Math.max(0, Math.round(timeMyr / dtMyr))
          : 0;
      let edit: JsonRecord;
      if (isRecord(content) && typeof content.kind === 'string') {
        edit = content;
      } else if (isRecord(content)) {
        edit = {
          kind: typeof type === 'string' ? type : 'process',
          ...content,
        };
      } else {
        edit = { kind: typeof type === 'string' ? type : 'process' };
      }
      return { ...rest, step, edit };
    });
  }

  next.schemaVersion = 2;
  return next as unknown as ProjectFile;
}

registerMigration(1, migrateV1ToV2);
