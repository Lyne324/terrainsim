import type { ProjectFile } from '../types.ts';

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
