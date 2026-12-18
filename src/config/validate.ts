import { PARAMETER_RANGES } from './defaults.ts';
import { migrateProject } from './migrations/index.ts';
import type { JsonRecord, ProjectFile } from './types.ts';

export const CURRENT_SCHEMA_VERSION = 1;

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationResult {
  project?: ProjectFile;
  warnings: ValidationIssue[];
  errors: ValidationIssue[];
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(
  record: JsonRecord,
  key: string,
  path: string,
  range: { min: number; max: number },
  warnings: ValidationIssue[],
): void {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return;
  }
  const clamped = Math.min(range.max, Math.max(range.min, value));
  if (clamped !== value) {
    record[key] = clamped;
    warnings.push({
      path,
      message: `Value ${value} was clamped to ${clamped}`,
    });
  }
}

export function validateProject(input: unknown): ValidationResult {
  const warnings: ValidationIssue[] = [];
  const errors: ValidationIssue[] = [];
  if (!isRecord(input)) {
    return {
      warnings,
      errors: [{ path: '$', message: 'Project must be a JSON object' }],
    };
  }

  const project = { ...input } as JsonRecord;
  if (project.format !== 'tectosim') {
    errors.push({ path: '$.format', message: 'Expected format "tectosim"' });
  }
  if (
    typeof project.schemaVersion !== 'number' ||
    !Number.isInteger(project.schemaVersion) ||
    project.schemaVersion < 1
  ) {
    errors.push({
      path: '$.schemaVersion',
      message: 'Expected a positive integer schema version',
    });
  }
  if (errors.length > 0) {
    return { warnings, errors };
  }

  const version = project.schemaVersion as number;
  if (version < CURRENT_SCHEMA_VERSION) {
    try {
      Object.assign(
        project,
        migrateProject(
          project as unknown as ProjectFile,
          CURRENT_SCHEMA_VERSION,
        ),
      );
    } catch (error) {
      errors.push({
        path: '$.schemaVersion',
        message: error instanceof Error ? error.message : 'Migration failed',
      });
      return { warnings, errors };
    }
  }

  if (isRecord(project.planet)) {
    const planet = { ...project.planet };
    project.planet = planet;
    clampNumber(
      planet,
      'radiusKm',
      '$.planet.radiusKm',
      PARAMETER_RANGES.radiusKm,
      warnings,
    );
    clampNumber(
      planet,
      'axialTiltDeg',
      '$.planet.axialTiltDeg',
      PARAMETER_RANGES.axialTiltDeg,
      warnings,
    );
  }
  if (isRecord(project.simulation)) {
    const simulation = { ...project.simulation };
    project.simulation = simulation;
    clampNumber(
      simulation,
      'dtMyr',
      '$.simulation.dtMyr',
      PARAMETER_RANGES.dtMyr,
      warnings,
    );
    clampNumber(
      simulation,
      'durationMyr',
      '$.simulation.durationMyr',
      PARAMETER_RANGES.durationMyr,
      warnings,
    );
  }
  if (isRecord(project.grid)) {
    const grid = { ...project.grid };
    project.grid = grid;
    clampNumber(
      grid,
      'subdivision',
      '$.grid.subdivision',
      PARAMETER_RANGES.subdivision,
      warnings,
    );
  }

  return { project: project as unknown as ProjectFile, warnings, errors };
}
