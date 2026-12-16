export type JsonRecord = Record<string, unknown>;

export interface ProjectMeta extends JsonRecord {
  name?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface InitialLayer extends JsonRecord {
  mode: 'auto' | 'manual';
  params?: JsonRecord;
  locks?: JsonRecord;
}

export interface InitialState extends JsonRecord {
  crust?: InitialLayer;
  plates?: InitialLayer;
  motion?: InitialLayer;
  hotspots?: unknown[];
}

export interface PlanetConfig extends JsonRecord {
  radiusKm: number;
  axialTiltDeg?: number;
  rotationPeriodHours?: number;
  seaLevelM: number;
  densitiesKgM3?: {
    continentalCrust: number;
    oceanicCrust: number;
    mantle: number;
    seawater: number;
    [key: string]: unknown;
  };
  crustThicknessKm?: {
    continental: number;
    oceanic: number;
    continentalMin: number;
    continentalMax: number;
    [key: string]: unknown;
  };
}

export interface GridConfig extends JsonRecord {
  subdivision: number;
}

export interface SimulationConfig extends JsonRecord {
  dtMyr: number;
  durationMyr: number;
  alpha?: number;
  tau?: number;
}

export interface EditLogEntry extends JsonRecord {
  timeMyr: number;
  type: string;
  content: unknown;
}

export interface LayerData extends JsonRecord {
  type: 'int16' | 'uint8' | 'uint16' | 'float32';
  length: number;
  encoding: string;
  data: string;
}

export interface ProjectFile extends JsonRecord {
  format: 'tectosim';
  schemaVersion: number;
  appVersion?: string;
  meta: ProjectMeta;
  seed: number;
  planet: PlanetConfig;
  grid: GridConfig;
  initial: InitialState;
  simulation: SimulationConfig;
  climate?: JsonRecord;
  playback?: JsonRecord;
  editLog: EditLogEntry[];
  layers?: Record<string, LayerData>;
  view?: JsonRecord;
}
