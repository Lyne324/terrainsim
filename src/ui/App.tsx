import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  omegaToPole,
  poleToOmega,
  surfaceSpeedCmYr,
  type InitialGenerationConfig,
  type ManualInitialSpec,
  type ManualPlateMotion,
  type ManualPlateSeed,
} from '../core/init/index.ts';
import { createSphereGrid } from '../core/grid.ts';
import type { SphereGrid } from '../core/grid.ts';
import {
  EDIT_DEFAULTS,
  EXPORT_DEFAULTS,
  IO_DEFAULTS,
  PARAMETER_RANGES,
  PLAYBACK_DEFAULTS,
  PLANET_DEFAULTS,
  PRESET_DEFAULTS,
  type PresetId,
  RENDER_DEFAULTS,
  SIMULATION_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../config/defaults.ts';
import type { LayerData, ProjectFile } from '../config/types.ts';
import {
  validateGenerationSettings,
  type ValidationIssue,
} from '../config/validate.ts';
import {
  FrameStore,
  createDisplayBuffers,
  decodeFrame,
  type DisplayBuffers,
  type PlaybackFrame,
} from '../playback/frame.ts';
import { advancePlayback, clampPlaybackSpeed } from '../playback/clock.ts';
import type { HistorySnapshot } from '../playback/history.ts';
import {
  deleteHistory,
  listHistories,
  loadHistory,
  saveHistory,
  type HistorySummary,
} from '../io/history.ts';
import type {
  ComputeStatus,
  CrustEditPayload,
  EditLogEntry,
  WorkerEdit,
  ExportSnapshot,
  ManualCrustLayer,
  SimEventRecord,
  SimulationProcessSettings,
  WorkerCommand,
  WorkerEvent,
} from '../worker/protocol.ts';
import {
  buildProject,
  encodeLayer,
  parseProject,
  parseProjectValue,
  serializeProject,
  type ParsedProject,
} from '../io/project.ts';
import {
  DebouncedAutosaver,
  listAutosaves,
  loadAutosave,
  type AutosaveSummary,
} from '../io/autosave.ts';
import { exportHistoryFile, importHistoryFile } from '../io/historyFile.ts';
import {
  decodeImageFile,
  decodeRaw,
  sampleImageToCells,
} from '../io/importImage.ts';
import {
  ExportCancelledError,
  exportCellsCsv,
  exportCellsJson,
  exportColorImage,
  exportGlb,
  exportHeightmapPng16,
  exportHeightmapRaw,
  exportObj,
  exportPlateInfoJson,
  type ExportControl,
} from '../io/export.ts';
import {
  downloadBytes,
  downloadText,
  fileSystemAccessAvailable,
  pickSaveFile,
  writeToHandle,
  type SaveFileHandleLike,
} from '../io/download.ts';
import PlaybackBar, { EVENT_LABELS } from './PlaybackBar.tsx';
import { shouldProceed } from './confirmLoss.ts';
import {
  createGlobe,
  ELEVATION_COLOR_LEGEND,
  type Globe,
} from '../render/globe.ts';
import {
  createMap2D,
  type DisplayLayer,
  type Map2D,
  type MapOverlays,
  type MapProjection,
} from '../render/map2d.ts';

// Process settings are owned by the worker once a run is
// initialised; the UI keeps the values for the next generation
// and sends edits for subsequently computed steps.
type ProcessSettings = SimulationProcessSettings;

interface GenerationRequest {
  generation: number;
  subdivision: number;
  seed: number;
  config: InitialGenerationConfig;
  process: ProcessSettings;
  durationMyr: number;
  frameMemoryBudgetBytes: number;
  checkpointMemoryBudgetBytes: number;
  /** Edit log to replay (project load, spec 9.2). */
  editLog: EditLogEntry[];
  dtMyr: number;
  radiusKm: number;
  seaLevelM: number;
  crustMode: 'auto' | 'manual';
  manualCrustLayer?: ManualCrustLayer;
  manualInitial?: ManualInitialSpec;
}

interface WorldState {
  grid: SphereGrid;
  // Preallocated buffers decoded from retained frames; the
  // main thread holds no calculation state (spec 7.4).
  display: DisplayBuffers;
  frameStore: FrameStore;
  seed: number;
  subdivision: number;
  durationMyr: number;
  totalSteps: number;
  dtMyr: number;
  frameIntervalSteps: number;
  plateCapacity: number;
}

type SettingsTab = 'crust' | 'plates' | 'motion';
type ViewMode = '3d' | '2d';

type PanelTab = 'generate' | 'edit' | 'plate' | 'compute' | 'display' | 'file';

const PANEL_TABS: readonly { id: PanelTab; label: string }[] = [
  { id: 'generate', label: '生成' },
  { id: 'edit', label: '編集' },
  { id: 'plate', label: 'プレート' },
  { id: 'compute', label: '計算' },
  { id: 'display', label: '表示' },
  { id: 'file', label: 'ファイル' },
];

const PANEL_TITLES: Record<PanelTab, string> = {
  generate: '初期状態を生成',
  edit: '地形を編集',
  plate: 'プレート',
  compute: '計算',
  display: '表示',
  file: 'ファイル',
};

type PaintTool =
  | 'select'
  | 'elevation'
  | 'crustType'
  | 'eraser'
  | 'fill'
  | 'smooth'
  | 'plateId'
  | 'crustLock'
  | 'seedPoint'
  | 'polePoint';

const PAINT_TOOL_LABELS: Record<PaintTool, string> = {
  select: '選択',
  elevation: '標高ブラシ',
  crustType: '地殻タイプブラシ',
  eraser: '消しゴム',
  fill: '塗りつぶし',
  smooth: '平滑化',
  plateId: 'プレートID塗り',
  crustLock: '地殻ロック塗り',
  seedPoint: 'シード点',
  polePoint: '回転軸',
};

/** Panel that holds a tool's settings (for the painting badge). */
function editPanelTabForTool(tool: PaintTool): PanelTab {
  return tool === 'plateId' ||
    tool === 'crustLock' ||
    tool === 'seedPoint' ||
    tool === 'polePoint'
    ? 'plate'
    : 'edit';
}

// UI layout state (open/closed panels, selected tab) is a
// per-browser preference, not project data: it lives in
// localStorage so the project file schema and goldens are
// unaffected. There was no existing UI-settings store.
const UI_LAYOUT_STORAGE_KEY = 'tectosim.ui-layout.v1';

interface UiLayoutState {
  panelTab: PanelTab | null;
  lastPanelTab: PanelTab;
  bottomExpanded: boolean;
  bottomHidden: boolean;
  allHidden: boolean;
}

const DEFAULT_UI_LAYOUT: UiLayoutState = {
  panelTab: 'generate',
  lastPanelTab: 'generate',
  bottomExpanded: false,
  bottomHidden: false,
  allHidden: false,
};

function loadUiLayout(): UiLayoutState {
  try {
    const raw = window.localStorage.getItem(UI_LAYOUT_STORAGE_KEY);
    if (raw === null) return DEFAULT_UI_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<UiLayoutState>;
    const isTab = (value: unknown): value is PanelTab =>
      PANEL_TABS.some((tab) => tab.id === value);
    return {
      panelTab:
        parsed.panelTab === null || isTab(parsed.panelTab)
          ? parsed.panelTab
          : DEFAULT_UI_LAYOUT.panelTab,
      lastPanelTab: isTab(parsed.lastPanelTab)
        ? parsed.lastPanelTab
        : DEFAULT_UI_LAYOUT.lastPanelTab,
      bottomExpanded: parsed.bottomExpanded === true,
      bottomHidden: parsed.bottomHidden === true,
      allHidden: parsed.allHidden === true,
    };
  } catch {
    return DEFAULT_UI_LAYOUT;
  }
}

const INITIAL_OVERLAYS: MapOverlays = {
  boundaries: true,
  velocity: true,
  forces: false,
  graticule: false,
  hotspots: true,
};

const LAYER_LABELS: Record<DisplayLayer, string> = {
  elevation: '標高',
  plateId: 'プレートID',
  crustType: '地殻タイプ',
  thickness: '地殻厚さ',
  age: '海洋地殻の年齢',
  boundaryType: '境界タイプ',
  volcanic: '火山体',
  sediment: '堆積物',
};

const PROJECTION_LABELS: Record<MapProjection, string> = {
  equirectangular: '正距円筒',
  robinson: 'ロビンソン',
  mollweide: 'モルワイデ',
  orthographic: '正射図法',
};

const TAB_LABELS: Record<SettingsTab, string> = {
  crust: '地殻',
  plates: 'プレート形状',
  motion: 'プレート運動',
};

const INITIAL_CONFIG = DEFAULT_INITIAL_GENERATION_CONFIG;

interface RequestOptions {
  planet?: InitialGenerationConfig['planet'];
  checkpointMemoryBudgetBytes?: number;
  editLog?: EditLogEntry[];
  dtMyr?: number;
  radiusKm?: number;
  seaLevelM?: number;
  crustMode?: 'auto' | 'manual';
  manualCrustLayer?: ManualCrustLayer;
  manualInitial?: ManualInitialSpec;
}

function makeRequest(
  generation: number,
  subdivision: number,
  seed: number,
  crust: InitialGenerationConfig['initial']['crust'],
  plates: InitialGenerationConfig['initial']['plates'],
  motion: InitialGenerationConfig['initial']['motion'],
  process: ProcessSettings,
  durationMyr: number,
  frameMemoryBudgetBytes: number,
  options: RequestOptions = {},
): GenerationRequest {
  return {
    generation,
    subdivision,
    seed,
    config: {
      planet: options.planet ?? INITIAL_CONFIG.planet,
      initial: { crust, plates, motion },
    },
    process,
    durationMyr,
    frameMemoryBudgetBytes,
    checkpointMemoryBudgetBytes:
      options.checkpointMemoryBudgetBytes ??
      PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
    editLog: options.editLog ?? [],
    dtMyr: options.dtMyr ?? SIMULATION_DEFAULTS.dtMyr,
    radiusKm: options.radiusKm ?? PLANET_DEFAULTS.radiusKm,
    seaLevelM: options.seaLevelM ?? PLANET_DEFAULTS.seaLevelM,
    crustMode: options.crustMode ?? 'auto',
    manualCrustLayer: options.manualCrustLayer,
    manualInitial: options.manualInitial,
  };
}

type ExportFormat =
  | 'png16'
  | 'png16-reimport'
  | 'raw-int16'
  | 'raw-float32'
  | 'color-png'
  | 'color-jpeg'
  | 'glb'
  | 'obj'
  | 'cells-csv'
  | 'cells-json'
  | 'plate-json';

const EXPORT_FORMAT_LABELS: Record<ExportFormat, string> = {
  png16: '標高画像 16bit PNG',
  'png16-reimport': '標高画像 16bit PNG（再取り込み用・平滑化前、試行）',
  'raw-int16': '標高RAW Int16',
  'raw-float32': '標高RAW Float32',
  'color-png': 'カラー画像 PNG',
  'color-jpeg': 'カラー画像 JPEG',
  glb: '球面メッシュ GLB',
  obj: '球面メッシュ OBJ',
  'cells-csv': 'セルデータ CSV',
  'cells-json': 'セルデータ JSON',
  'plate-json': 'プレート情報 JSON',
};

function defaultProcessSettings(): ProcessSettings {
  return {
    motionAlpha: SIMULATION_PROCESS_DEFAULTS.motionAlpha,
    motionRelaxationTauMyr: SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
    seaLevelMode: SIMULATION_PROCESS_DEFAULTS.seaLevelMode,
    eventCollisionLockEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventCollisionLockEnabled,
    eventSlabBreakoffEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSlabBreakoffEnabled,
    eventSmallPlateMergeEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSmallPlateMergeEnabled,
    eventSubductionInitiationEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSubductionInitiationEnabled,
    eventContinentalRiftEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventContinentalRiftEnabled,
    volcanoEnabled: SIMULATION_PROCESS_DEFAULTS.volcanoEnabled,
    erosionEnabled: SIMULATION_PROCESS_DEFAULTS.erosionEnabled,
    erosionCoefficientK: SIMULATION_PROCESS_DEFAULTS.erosionCoefficientK,
    hotspotCount: SIMULATION_PROCESS_DEFAULTS.hotspotCount,
    hotspotSeed: 1,
  };
}

// Layers a retained frame can show (spec 7.2). Thickness, age,
// volcanic body and sediment are not retained per frame.
const FRAME_LAYERS: readonly DisplayLayer[] = [
  'elevation',
  'plateId',
  'crustType',
  'boundaryType',
];

interface SliderProps {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  unit?: string;
  formatValue?: (value: number) => string;
  onChange: (value: number) => void;
}

function Slider({
  label,
  min,
  max,
  step,
  value,
  unit,
  formatValue,
  onChange,
}: SliderProps) {
  return (
    <label className="slider-field">
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <output>
        {formatValue ? formatValue(value) : `${value}${unit ?? ''}`}
      </output>
    </label>
  );
}

function getLegend(layer: DisplayLayer) {
  if (layer === 'elevation') return ELEVATION_COLOR_LEGEND;
  if (layer === 'plateId') {
    return [
      { label: 'プレートごとに異なる色', color: '#5488b4' },
      { label: '境界', color: '#f5604d' },
    ];
  }
  if (layer === 'crustType') {
    return [
      { label: '海洋地殻', color: '#2f7ab1' },
      { label: '大陸地殻', color: '#d59d53' },
    ];
  }
  if (layer === 'thickness') {
    return [
      { label: '薄い 7 km', color: '#286ed7' },
      { label: '厚い 70 km', color: '#f5c13c' },
    ];
  }
  if (layer === 'age') {
    return [
      { label: '若い 0 Myr', color: '#26b4dc' },
      { label: '古い 100 Myr', color: '#ee433d' },
    ];
  }
  if (layer === 'volcanic') {
    return [
      { label: 'なし 0 km', color: '#242834' },
      { label: '火山体 5 km', color: '#ff783c' },
    ];
  }
  if (layer === 'sediment') {
    return [
      { label: 'なし 0 km', color: '#18465a' },
      { label: '堆積物 2 km以上', color: '#f0dc6e' },
    ];
  }
  return [
    { label: 'プレート内部', color: '#242939' },
    { label: '収束', color: '#f54d3b' },
    { label: '発散', color: '#408cf2' },
    { label: 'すれ違い', color: '#4cd973' },
  ];
}

export default function App() {
  const globeContainerRef = useRef<HTMLDivElement>(null);
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<Globe | null>(null);
  const mapRef = useRef<Map2D | null>(null);
  const gridCacheRef = useRef(new Map<number, SphereGrid>());
  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const frameBudgetRef = useRef<number>(
    PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
  );
  const worldRef = useRef<WorldState | null>(null);
  const viewModeRef = useRef<ViewMode>('3d');
  const positionRef = useRef(0);
  const playingRef = useRef(false);
  const directionRef = useRef<1 | -1>(1);
  const speedRef = useRef(1);
  const loopRef = useRef(false);
  const computedFrameTimeRef = useRef(0);
  const computeStatusRef = useRef<ComputeStatus | 'initialising'>(
    'initialising',
  );
  const lastDisplayedRef = useRef<{ step: number; alpha: number } | null>(null);
  // Stage C history state: edit/event logs and history
  // metadata. The main thread retains no checkpoint copies
  // (M6-C finishing memory cap): the worker exports a
  // thinned series on demand for branch/save, and inactive
  // branches live in IndexedDB with only summaries in
  // memory, so retained history memory is the active frames
  // plus the worker checkpoint series for any branch count.
  const checkpointBytesRef = useRef(0);
  const pendingExportRef = useRef<{
    resolve: (checkpoints: { step: number; buffer: ArrayBuffer }[]) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const editLogRef = useRef<EditLogEntry[]>([]);
  const eventsRef = useRef<SimEventRecord[]>([]);
  const historyMetaRef = useRef<{
    id: string;
    name: string;
    initialConfig: InitialGenerationConfig;
    initialProcess: SimulationProcessSettings;
    frameBudgetBytes: number;
    checkpointBudgetBytes: number;
    dtMyr: number;
    radiusKm: number;
    seaLevelM: number;
    crustMode: 'auto' | 'manual';
    manualCrustLayer?: ManualCrustLayer;
    manualInitial?: ManualInitialSpec;
  } | null>(null);
  // Whether initial layers must be regenerated from the
  // step-0 frame on save. False after a project load (the
  // file's layers are preserved verbatim until the initial
  // state actually changes), true for a fresh generation.
  const layersDirtyRef = useRef(true);
  const strokeRef = useRef<{
    id: string;
    step: number;
    lastCenter: [number, number, number];
    /** Past-step stamps buffered for one batch recompute. */
    buffered: WorkerEdit[] | null;
  } | null>(null);
  const strokeCounterRef = useRef(0);
  const importFileRef = useRef<HTMLInputElement>(null);
  const pendingLoadRef = useRef<HistorySnapshot | null>(null);
  // M7 stage A: project file / autosave / export state.
  const preservedProjectRef = useRef<ProjectFile | null>(null);
  const pendingProjectEditLogRef = useRef<EditLogEntry[] | null>(null);
  const pendingPositionRef = useRef<number | null>(null);
  const saveHandleRef = useRef<SaveFileHandleLike | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const layersCacheRef = useRef<{
    frame: PlaybackFrame;
    layers: Record<string, LayerData>;
  } | null>(null);
  const pendingExportStateRef = useRef<{
    resolve: (snapshot: ExportSnapshot) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const exportSignalRef = useRef<{ cancelled: boolean }>({ cancelled: false });
  const autosaverRef = useRef<DebouncedAutosaver | null>(null);
  const autosaveStartedRef = useRef(false);
  const branchCounterRef = useRef(1);
  // Recomputed frame at an unsaved step (worker seek),
  // displayed until playback moves away from that step.
  const transientFrameRef = useRef<PlaybackFrame | null>(null);
  const completedStepsRef = useRef(0);
  const [tab, setTab] = useState<SettingsTab>('crust');
  const [viewMode, setViewMode] = useState<ViewMode>('3d');
  const [subdivision, setSubdivision] = useState<number>(
    SIMULATION_DEFAULTS.subdivision,
  );
  const [seedText, setSeedText] = useState('1');
  const [landFraction, setLandFraction] = useState(
    INITIAL_CONFIG.initial.crust.landFraction,
  );
  const [continentCount, setContinentCount] = useState(
    INITIAL_CONFIG.initial.crust.continentCount,
  );
  const [continentVariation, setContinentVariation] = useState(
    INITIAL_CONFIG.initial.crust.sizeVariation,
  );
  const [coastRoughness, setCoastRoughness] = useState(
    INITIAL_CONFIG.initial.crust.coastRoughness,
  );
  const [plateCountMin, setPlateCountMin] = useState(
    INITIAL_CONFIG.initial.plates.plateCountMin,
  );
  const [plateCountMax, setPlateCountMax] = useState(
    INITIAL_CONFIG.initial.plates.plateCountMax,
  );
  const [plateVariation, setPlateVariation] = useState(
    INITIAL_CONFIG.initial.plates.sizeVariation,
  );
  const [plateMinFraction, setPlateMinFraction] = useState(
    INITIAL_CONFIG.initial.plates.minFraction,
  );
  const [plateMaxFraction, setPlateMaxFraction] = useState(
    INITIAL_CONFIG.initial.plates.maxFraction,
  );
  const [continentIntegrity, setContinentIntegrity] = useState(
    INITIAL_CONFIG.initial.plates.continentIntegrity,
  );
  const [minSpeedCmYr, setMinSpeedCmYr] = useState(
    INITIAL_CONFIG.initial.motion.minSpeedCmYr,
  );
  const [maxSpeedCmYr, setMaxSpeedCmYr] = useState(
    INITIAL_CONFIG.initial.motion.maxSpeedCmYr,
  );
  const [exaggeration, setExaggeration] = useState<number>(
    RENDER_DEFAULTS.elevationExaggeration,
  );
  const [layer, setLayer] = useState<DisplayLayer>('elevation');
  const [projection, setProjection] =
    useState<MapProjection>('equirectangular');
  const [overlays, setOverlays] = useState(INITIAL_OVERLAYS);
  const [centerLatitude, setCenterLatitude] = useState(0);
  const [centerLongitude, setCenterLongitude] = useState(0);
  const [selectedCell, setSelectedCell] = useState<number | null>(null);
  const [world, setWorld] = useState<WorldState | null>(null);
  const [durationMyr, setDurationMyr] = useState<number>(
    SIMULATION_DEFAULTS.durationMyr,
  );
  const [frameBudgetMb, setFrameBudgetMb] = useState<number>(
    PLAYBACK_DEFAULTS.frameMemoryBudgetBytes /
      PLAYBACK_DEFAULTS.bytesPerMegabyte,
  );
  const [request, setRequest] = useState<GenerationRequest>(() =>
    makeRequest(
      0,
      SIMULATION_DEFAULTS.subdivision,
      1,
      INITIAL_CONFIG.initial.crust,
      INITIAL_CONFIG.initial.plates,
      INITIAL_CONFIG.initial.motion,
      defaultProcessSettings(),
      SIMULATION_DEFAULTS.durationMyr,
      PLAYBACK_DEFAULTS.frameMemoryBudgetBytes,
    ),
  );
  const [motionAlpha, setMotionAlpha] = useState<number>(
    SIMULATION_PROCESS_DEFAULTS.motionAlpha,
  );
  const [motionTau, setMotionTau] = useState<number>(
    SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
  );
  const [seaLevelMode, setSeaLevelMode] = useState<
    'fixed' | 'keepLandFraction'
  >(SIMULATION_PROCESS_DEFAULTS.seaLevelMode);
  const [eventToggles, setEventToggles] = useState<{
    eventCollisionLockEnabled: boolean;
    eventSlabBreakoffEnabled: boolean;
    eventSmallPlateMergeEnabled: boolean;
    eventSubductionInitiationEnabled: boolean;
    eventContinentalRiftEnabled: boolean;
  }>({
    eventCollisionLockEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventCollisionLockEnabled,
    eventSlabBreakoffEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSlabBreakoffEnabled,
    eventSmallPlateMergeEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSmallPlateMergeEnabled,
    eventSubductionInitiationEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventSubductionInitiationEnabled,
    eventContinentalRiftEnabled:
      SIMULATION_PROCESS_DEFAULTS.eventContinentalRiftEnabled,
  });
  const [volcanoEnabled, setVolcanoEnabled] = useState<boolean>(
    SIMULATION_PROCESS_DEFAULTS.volcanoEnabled,
  );
  const [erosionEnabled, setErosionEnabled] = useState<boolean>(
    SIMULATION_PROCESS_DEFAULTS.erosionEnabled,
  );
  const [erosionCoefficientK, setErosionCoefficientK] = useState<number>(
    SIMULATION_PROCESS_DEFAULTS.erosionCoefficientK,
  );
  const [hotspotCount, setHotspotCount] = useState<number>(
    SIMULATION_PROCESS_DEFAULTS.hotspotCount,
  );
  const [hotspotSeed, setHotspotSeed] = useState(1);
  const [fps, setFps] = useState<number | null>(null);
  const [playbackPositionMyr, setPlaybackPositionMyr] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [direction, setDirection] = useState<1 | -1>(1);
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(false);
  const [waitingForCompute, setWaitingForCompute] = useState(false);
  const [computeStatus, setComputeStatus] = useState<
    ComputeStatus | 'initialising'
  >('initialising');
  const [completedSteps, setCompletedSteps] = useState(0);
  const [computedTimeMyr, setComputedTimeMyr] = useState(0);
  const [frameIntervalSteps, setFrameIntervalSteps] = useState(1);
  const [frameBytes, setFrameBytes] = useState(0);
  const [checkpointIntervalSteps, setCheckpointIntervalSteps] =
    useState<number>(PLAYBACK_DEFAULTS.checkpointIntervalSteps);
  const [checkpointCount, setCheckpointCount] = useState(0);
  const [checkpointBytes, setCheckpointBytes] = useState(0);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<SimEventRecord[]>([]);
  const [editLogCount, setEditLogCount] = useState(0);
  const [seekProgress, setSeekProgress] = useState<{
    recomputedSteps: number;
    totalSteps: number;
  } | null>(null);
  const [branches, setBranches] = useState<HistorySummary[]>([]);
  const [activeHistoryName, setActiveHistoryName] = useState('履歴1');
  const [savedHistories, setSavedHistories] = useState<HistorySummary[]>([]);
  const [storageMessage, setStorageMessage] = useState<string | null>(null);
  const [omegaPlateId, setOmegaPlateId] = useState(0);
  const [omegaFactor, setOmegaFactor] = useState(0.5);
  const [projectName, setProjectName] = useState<string>(
    IO_DEFAULTS.defaultProjectName,
  );
  const [ioMessage, setIoMessage] = useState<string | null>(null);
  const [ioWarnings, setIoWarnings] = useState<ValidationIssue[]>([]);
  const [autosaves, setAutosaves] = useState<AutosaveSummary[]>([]);
  const [lastAutosaveAt, setLastAutosaveAt] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('png16');
  const [exportLayer, setExportLayer] = useState<DisplayLayer>('elevation');
  const [exportProjection, setExportProjection] =
    useState<MapProjection>('equirectangular');
  const [exportWidth, setExportWidth] = useState<number>(
    EXPORT_DEFAULTS.heightmapWidth,
  );
  const [exportHeight, setExportHeight] = useState<number>(
    EXPORT_DEFAULTS.heightmapHeight,
  );
  const [exportElevationMin, setExportElevationMin] = useState<number>(
    EXPORT_DEFAULTS.elevationMinM,
  );
  const [exportElevationMax, setExportElevationMax] = useState<number>(
    EXPORT_DEFAULTS.elevationMaxM,
  );
  const [exportProgress, setExportProgress] = useState<{
    fraction: number;
    message: string;
  } | null>(null);
  // M7 stage B: hand-drawing / undo-redo / image import.
  const [paintTool, setPaintTool] = useState<PaintTool>('select');
  const [brushContent, setBrushContent] = useState<'elevation' | 'crustType'>(
    'elevation',
  );
  const [uiLayout, setUiLayout] = useState<UiLayoutState>(loadUiLayout);
  const { panelTab, bottomExpanded, bottomHidden, allHidden } = uiLayout;
  const setPanelTab = (next: PanelTab | null): void =>
    setUiLayout((current) => ({
      ...current,
      panelTab: next,
      lastPanelTab: next ?? current.lastPanelTab,
    }));
  const openPanelTab = (next: PanelTab): void => setPanelTab(next);
  const setBottomExpanded = (
    next: boolean | ((value: boolean) => boolean),
  ): void =>
    setUiLayout((current) => ({
      ...current,
      bottomExpanded:
        typeof next === 'function' ? next(current.bottomExpanded) : next,
    }));
  const setBottomHidden = (next: boolean): void =>
    setUiLayout((current) => ({ ...current, bottomHidden: next }));
  const setAllHidden = (next: boolean): void =>
    setUiLayout((current) => ({ ...current, allHidden: next }));
  useEffect(() => {
    try {
      window.localStorage.setItem(
        UI_LAYOUT_STORAGE_KEY,
        JSON.stringify(uiLayout),
      );
    } catch {
      // Storage unavailable (private mode etc.): layout
      // simply is not restored next time.
    }
  }, [uiLayout]);
  // M7 stage C2: presets, manual plate shape/motion, locks.
  const [presetId, setPresetId] = useState<PresetId>('earth');
  const [manualSeeds, setManualSeeds] = useState<ManualPlateSeed[]>([]);
  const [selectedSeed, setSelectedSeed] = useState(0);
  const [plateIdTarget, setPlateIdTarget] = useState(0);
  const [idDraftVersion, setIdDraftVersion] = useState(0);
  const idDraftRef = useRef<Uint16Array | null>(null);
  const [shapeLockedIds, setShapeLockedIds] = useState<number[]>([]);
  const [velocityLockedIds, setVelocityLockedIds] = useState<number[]>([]);
  const [manualMotion, setManualMotion] = useState<ManualPlateMotion[]>([]);
  const [motionPlateId, setMotionPlateId] = useState(0);
  const [poleLatDeg, setPoleLatDeg] = useState(0);
  const [poleLonDeg, setPoleLonDeg] = useState(0);
  const [poleClockwise, setPoleClockwise] = useState(false);
  const [speedMode, setSpeedMode] = useState<'max' | 'centroid'>('max');
  const [speedValueCmYr, setSpeedValueCmYr] = useState(5);
  const [crustLockVersion, setCrustLockVersion] = useState(0);
  const crustLockDraftRef = useRef<{
    mask: Uint8Array;
    elevationM: Int16Array;
  } | null>(null);
  const keyboardActionRef = useRef<{
    playPause: () => void;
    frameStep: (direction: 1 | -1) => void;
    speedStep: (direction: 1 | -1) => void;
    setViewMode: (mode: ViewMode) => void;
  } | null>(null);
  const manualToolActionRef = useRef<
    | ((
        center: [number, number, number],
        phase: 'start' | 'move' | 'end',
      ) => void)
    | null
  >(null);
  const [fillAttribute, setFillAttribute] = useState<'elevation' | 'crustType'>(
    'crustType',
  );
  const [recomputeProgress, setRecomputeProgress] = useState<{
    reason: 'edit' | 'undo' | 'redo';
    recomputedSteps: number;
    totalSteps: number;
  } | null>(null);
  const [brushRadiusKm, setBrushRadiusKm] = useState<number>(
    EDIT_DEFAULTS.brushRadiusKm,
  );
  const [brushStrength, setBrushStrength] = useState<number>(
    EDIT_DEFAULTS.brushStrength,
  );
  const [brushElevationM, setBrushElevationM] = useState<number>(
    EDIT_DEFAULTS.brushElevationM,
  );
  const [brushCrustType, setBrushCrustType] = useState<number>(1);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [importMode, setImportMode] = useState<'elevation' | 'landSeaMask'>(
    'elevation',
  );
  const [importMinM, setImportMinM] = useState<number>(
    EDIT_DEFAULTS.importElevationMinM,
  );
  const [importMaxM, setImportMaxM] = useState<number>(
    EDIT_DEFAULTS.importElevationMaxM,
  );
  const [importThreshold, setImportThreshold] = useState<number>(
    EDIT_DEFAULTS.importMaskThreshold,
  );
  const [importInvert, setImportInvert] = useState(false);
  const [importRawWidth, setImportRawWidth] = useState(4096);
  const [importRawHeight, setImportRawHeight] = useState(2048);
  const [importRawFormat, setImportRawFormat] = useState<'int16' | 'float32'>(
    'int16',
  );
  const paintSettingsRef = useRef({
    tool: paintTool,
    fillAttribute,
    radiusKm: brushRadiusKm,
    strength: brushStrength,
    elevationM: brushElevationM,
    crustType: brushCrustType,
  });
  paintSettingsRef.current = {
    tool: paintTool,
    fillAttribute,
    radiusKm: brushRadiusKm,
    strength: brushStrength,
    elevationM: brushElevationM,
    crustType: brushCrustType,
  };

  // ---- M7 stage C2 helpers ----
  const syncManualUi = (
    initialConfig: InitialGenerationConfig,
    manualInitial: ManualInitialSpec | undefined,
  ): void => {
    setManualSeeds(
      (initialConfig.initial.plates.manualSeeds ?? []).map((seed) => ({
        ...seed,
      })),
    );
    setManualMotion(
      (initialConfig.initial.motion.manualMotion ?? []).map((entry) => ({
        ...entry,
        omega: [...entry.omega] as [number, number, number],
      })),
    );
    setShapeLockedIds([...(manualInitial?.shapeLockedPlateIds ?? [])]);
    setVelocityLockedIds([...(manualInitial?.velocityLockedPlateIds ?? [])]);
    idDraftRef.current = manualInitial?.plateId?.slice() ?? null;
    setIdDraftVersion((version) => version + 1);
    crustLockDraftRef.current =
      manualInitial?.crustLockMask !== undefined &&
      manualInitial.crustLockElevationM !== undefined
        ? {
            mask: manualInitial.crustLockMask.slice(),
            elevationM: manualInitial.crustLockElevationM.slice(),
          }
        : null;
    setCrustLockVersion((version) => version + 1);
  };

  /**
   * Current velocity-lock state: the initial specification
   * with mid-run velocityLock edit-log toggles applied in
   * order. Used after project load / history restore, where
   * manualInitial alone describes step 0, not the tip.
   */
  const deriveVelocityLockedIds = (
    manualInitial: ManualInitialSpec | undefined,
    editLog: readonly EditLogEntry[],
  ): number[] => {
    const locked = new Set(manualInitial?.velocityLockedPlateIds ?? []);
    for (const entry of editLog) {
      if (entry.edit.kind !== 'velocityLock') continue;
      if (entry.edit.locked) locked.add(entry.edit.plateId);
      else locked.delete(entry.edit.plateId);
    }
    return [...locked].sort((a, b) => a - b);
  };

  const step0Frame = (): PlaybackFrame | null => {
    const frame = worldRef.current?.frameStore.first ?? null;
    return frame !== null && frame.step === 0 ? frame : null;
  };

  const step0PlateIds = (): Uint16Array | null => {
    const frame = step0Frame();
    if (frame === null) return null;
    const ids = new Uint16Array(frame.elevationM.length);
    for (let cell = 0; cell < ids.length; cell += 1) {
      ids[cell] = frame.plateIds[frame.plateIndex[cell]!]!;
    }
    return ids;
  };

  interface PlateRow {
    id: number;
    areaFraction: number;
    continentFraction: number;
    poleLatDeg: number;
    poleLonDeg: number;
    maxSpeedCmYr: number;
    centroidSpeedCmYr: number;
    centroid: [number, number, number];
  }

  const plateRows = (): PlateRow[] => {
    const currentWorld = worldRef.current;
    const frame = step0Frame();
    if (currentWorld === null || frame === null) return [];
    const grid = currentWorld.grid;
    const radiusKm =
      historyMetaRef.current?.radiusKm ?? PLANET_DEFAULTS.radiusKm;
    const byId = new Map<
      number,
      { area: number; continent: number; centroid: [number, number, number] }
    >();
    let totalArea = 0;
    for (let cell = 0; cell < grid.cellCount; cell += 1) {
      const id = frame.plateIds[frame.plateIndex[cell]!]!;
      const area = grid.areas[cell]!;
      totalArea += area;
      let entry = byId.get(id);
      if (entry === undefined) {
        entry = { area: 0, continent: 0, centroid: [0, 0, 0] };
        byId.set(id, entry);
      }
      entry.area += area;
      if ((frame.packedTypes[cell]! & 1) === 1) entry.continent += area;
      for (let axis = 0; axis < 3; axis += 1) {
        entry.centroid[axis] =
          entry.centroid[axis]! + grid.positions[cell * 3 + axis]! * area;
      }
    }
    return [...byId.entries()]
      .sort(([a], [b]) => a - b)
      .map(([id, entry]) => {
        const length = Math.hypot(...entry.centroid) || 1;
        const centroid = entry.centroid.map((value) => value / length) as [
          number,
          number,
          number,
        ];
        const omegaIndex = frame.plateIds.indexOf(id);
        const omega =
          omegaIndex >= 0
            ? [
                frame.omega[omegaIndex * 3]!,
                frame.omega[omegaIndex * 3 + 1]!,
                frame.omega[omegaIndex * 3 + 2]!,
              ]
            : [0, 0, 0];
        const pole = omegaToPole(omega, radiusKm);
        return {
          id,
          areaFraction: entry.area / totalArea,
          continentFraction: entry.area > 0 ? entry.continent / entry.area : 0,
          poleLatDeg: pole.latDeg,
          poleLonDeg: pole.lonDeg,
          maxSpeedCmYr: pole.maxSpeedCmYr,
          centroidSpeedCmYr: surfaceSpeedCmYr(omega, centroid, radiusKm),
          centroid,
        };
      });
  };

  const parsedSeed = Number(seedText);
  const seedIsValid =
    seedText.trim().length > 0 &&
    Number.isInteger(parsedSeed) &&
    parsedSeed >= 0 &&
    parsedSeed <= 0xffff_ffff;
  const durationIsValid =
    Number.isFinite(durationMyr) &&
    durationMyr >= PARAMETER_RANGES.durationMyr.min &&
    durationMyr <= PARAMETER_RANGES.durationMyr.max;
  const frameBudgetIsValid =
    Number.isFinite(frameBudgetMb) &&
    frameBudgetMb >= PARAMETER_RANGES.frameMemoryBudgetMb.min &&
    frameBudgetMb <= PARAMETER_RANGES.frameMemoryBudgetMb.max;

  const onSelectCell = useCallback((cell: number) => {
    setSelectedCell(cell);
  }, []);

  const sendCommand = useCallback((command: WorkerCommand): void => {
    workerRef.current?.postMessage(command);
  }, []);

  // Decodes the retained frame at a playback position into the
  // display buffers and updates only the visible renderer.
  // Elevation interpolates toward the next frame; plate, crust,
  // boundary and sea level stay with the base frame (7.2).
  const displayAt = useCallback((positionMyr: number, force = false): void => {
    const currentWorld = worldRef.current;
    if (currentWorld === null) return;
    const transient = transientFrameRef.current;
    if (
      transient !== null &&
      Math.round(positionMyr / currentWorld.dtMyr) === transient.step
    ) {
      const last = lastDisplayedRef.current;
      if (!force && last !== null && last.step === transient.step) return;
      decodeFrame(transient, null, 0, currentWorld.display);
      lastDisplayedRef.current = { step: transient.step, alpha: 0 };
      if (viewModeRef.current === '3d') {
        globeRef.current?.updateState(currentWorld.display);
      } else {
        mapRef.current?.updateState(currentWorld.display);
      }
      return;
    }
    const store = currentWorld.frameStore;
    const index = store.indexAtOrBefore(positionMyr);
    if (index < 0) return;
    const frame = store.frameAt(index)!;
    const nextFrame = store.frameAt(index + 1);
    const alpha =
      nextFrame !== null && nextFrame.timeMyr > frame.timeMyr
        ? Math.min(
            1,
            Math.max(
              0,
              (positionMyr - frame.timeMyr) /
                (nextFrame.timeMyr - frame.timeMyr),
            ),
          )
        : 0;
    const last = lastDisplayedRef.current;
    if (
      !force &&
      last !== null &&
      last.step === frame.step &&
      Math.abs(last.alpha - alpha) < 1e-4
    ) {
      return;
    }
    const sameBaseFrame = last !== null && last.step === frame.step;
    decodeFrame(frame, nextFrame, alpha, currentWorld.display);
    lastDisplayedRef.current = { step: frame.step, alpha };
    if (viewModeRef.current === '3d') {
      if (sameBaseFrame && !force) {
        // Only interpolated elevation changed; arrows and
        // boundary colours belong to the base frame.
        globeRef.current?.updateElevation(currentWorld.display.elevationM);
      } else {
        globeRef.current?.updateState(currentWorld.display);
      }
    } else {
      mapRef.current?.updateState(currentWorld.display);
    }
  }, []);

  // ---- M7 stage B: hand-drawing, undo/redo, import ----

  /** Step currently displayed, clamped to computed steps. */
  const displayedStep = (): number => {
    const currentWorld = worldRef.current;
    if (currentWorld === null) return 0;
    return Math.min(
      completedStepsRef.current,
      Math.max(0, Math.round(positionRef.current / currentWorld.dtMyr)),
    );
  };

  const pauseForEdit = (): void => {
    playingRef.current = false;
    setIsPlaying(false);
    if (computeStatusRef.current === 'running') {
      sendCommand({ type: 'pause', requestId: requestIdRef.current });
    }
  };

  const sendPaintStamp = (
    center: [number, number, number],
    strokeId: string,
    step: number,
  ): void => {
    const settings = paintSettingsRef.current;
    if (
      settings.tool === 'select' ||
      settings.tool === 'plateId' ||
      settings.tool === 'crustLock' ||
      settings.tool === 'seedPoint' ||
      settings.tool === 'polePoint'
    ) {
      return;
    }
    const crust: CrustEditPayload =
      settings.tool === 'eraser' || settings.tool === 'smooth'
        ? {
            type: settings.tool,
            center,
            radiusKm: settings.radiusKm,
            strength: settings.strength,
          }
        : settings.tool === 'fill'
          ? {
              type: 'fill' as const,
              attribute: settings.fillAttribute,
              center,
              strength: settings.strength,
              elevationM:
                settings.fillAttribute === 'elevation'
                  ? settings.elevationM
                  : undefined,
              crustType:
                settings.fillAttribute === 'crustType'
                  ? settings.crustType
                  : undefined,
            }
          : {
              type: 'brush' as const,
              attribute: settings.tool,
              center,
              radiusKm: settings.radiusKm,
              strength: settings.strength,
              elevationM:
                settings.tool === 'elevation' ? settings.elevationM : undefined,
              crustType:
                settings.tool === 'crustType' ? settings.crustType : undefined,
            };
    const edit: WorkerEdit = { kind: 'crust', strokeId, crust };
    const stroke = strokeRef.current;
    if (stroke !== null && stroke.buffered !== null) {
      // Past-step stroke (M7-C2 item 4): stamps accumulate
      // and are sent as one editBatch at stroke end, so the
      // whole stroke triggers exactly one recompute.
      stroke.buffered.push(edit);
      return;
    }
    sendCommand({
      type: 'edit',
      requestId: requestIdRef.current,
      step,
      edit,
    });
  };

  const finishStroke = (): void => {
    const stroke = strokeRef.current;
    strokeRef.current = null;
    if (
      stroke !== null &&
      stroke.buffered !== null &&
      stroke.buffered.length > 0
    ) {
      sendCommand({
        type: 'editBatch',
        requestId: requestIdRef.current,
        step: stroke.step,
        edits: stroke.buffered,
      });
    }
  };

  const handlePaintPoint = useCallback(
    (
      center: [number, number, number],
      phase: 'hover' | 'start' | 'move' | 'end',
    ): void => {
      const currentWorld = worldRef.current;
      if (currentWorld === null || phase === 'hover') return;
      const settings = paintSettingsRef.current;
      if (settings.tool === 'select') return;
      if (
        settings.tool === 'plateId' ||
        settings.tool === 'crustLock' ||
        settings.tool === 'seedPoint' ||
        settings.tool === 'polePoint'
      ) {
        manualToolActionRef.current?.(center, phase);
        return;
      }
      if (phase === 'start') {
        pauseForEdit();
        const step = displayedStep();
        strokeCounterRef.current += 1;
        const id = `stroke-${Date.now()}-${strokeCounterRef.current}`;
        strokeRef.current = {
          id,
          step,
          lastCenter: center,
          buffered: step < completedStepsRef.current ? [] : null,
        };
        sendPaintStamp(center, id, step);
        return;
      }
      const stroke = strokeRef.current;
      if (stroke === null) return;
      if (settings.tool === 'fill') {
        // Fill is a click tool: one region per click.
        if (phase === 'end') finishStroke();
        return;
      }
      const dot =
        center[0] * stroke.lastCenter[0] +
        center[1] * stroke.lastCenter[1] +
        center[2] * stroke.lastCenter[2];
      const planetRadiusKm =
        historyMetaRef.current?.radiusKm ?? PLANET_DEFAULTS.radiusKm;
      const movedKm =
        Math.acos(Math.min(1, Math.max(-1, dot))) * planetRadiusKm;
      if (movedKm < settings.radiusKm * 0.3) {
        if (phase === 'end') finishStroke();
        return;
      }
      stroke.lastCenter = center;
      sendPaintStamp(center, stroke.id, stroke.step);
      if (phase === 'end') finishStroke();
    },
    // displayedStep/pauseForEdit/sendPaintStamp read refs and
    // stable setters only.
    [sendCommand],
  );

  const handleUndo = (): void => {
    pauseForEdit();
    sendCommand({ type: 'undoEdit', requestId: requestIdRef.current });
  };
  const handleRedo = (): void => {
    pauseForEdit();
    sendCommand({ type: 'redoEdit', requestId: requestIdRef.current });
  };
  const handleCancelRecompute = (): void => {
    sendCommand({ type: 'cancelRecompute', requestId: requestIdRef.current });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!(event.ctrlKey || event.metaKey)) {
        // Major-operation shortcuts (spec 8.7/8.8g).
        if (event.key === ' ') {
          event.preventDefault();
          keyboardActionRef.current?.playPause();
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          keyboardActionRef.current?.frameStep(1);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          keyboardActionRef.current?.frameStep(-1);
        } else if (event.key === ']') {
          keyboardActionRef.current?.speedStep(1);
        } else if (event.key === '[') {
          keyboardActionRef.current?.speedStep(-1);
        } else if (event.key === '1') {
          keyboardActionRef.current?.setViewMode('3d');
        } else if (event.key === '2') {
          keyboardActionRef.current?.setViewMode('2d');
        } else if (!event.altKey && event.key.toLowerCase() === 'l') {
          // L: left panel (reopens the last selected tab).
          setUiLayout((current) => ({
            ...current,
            allHidden: false,
            panelTab: current.panelTab === null ? current.lastPanelTab : null,
          }));
        } else if (!event.altKey && event.key.toLowerCase() === 'b') {
          // B: bottom bar (minimal restore controls remain).
          setUiLayout((current) => ({
            ...current,
            bottomHidden: !current.bottomHidden,
          }));
        } else if (!event.altKey && event.key.toLowerCase() === 'h') {
          // H: hide/show all panels.
          setUiLayout((current) => ({
            ...current,
            allHidden: !current.allHidden,
          }));
        }
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        handleUndo();
      } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
        event.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // handleUndo/handleRedo read refs and stable setters.
  }, [sendCommand]);

  const handleImportImage = (file: File): void => {
    const currentWorld = worldRef.current;
    if (currentWorld === null) {
      setIoMessage('先に初期状態を生成してください');
      return;
    }
    pauseForEdit();
    const step = displayedStep();
    setIoMessage(`画像「${file.name}」を取り込んでいます…`);
    void (async () => {
      const isRaw = file.name.toLowerCase().endsWith('.raw');
      const image = isRaw
        ? decodeRaw(
            new Uint8Array(await file.arrayBuffer()),
            Math.max(2, Math.round(importRawWidth)),
            Math.max(1, Math.round(importRawHeight)),
            importRawFormat,
            importMinM,
            importMaxM,
          )
        : await decodeImageFile(file);
      const values = sampleImageToCells(currentWorld.grid, image, {
        mode: importMode,
        elevationMinM: importMinM,
        elevationMaxM: importMaxM,
        maskThreshold: importThreshold,
        invert: importInvert,
      });
      let layerValues: Int16Array | Uint8Array = values;
      if (values instanceof Int16Array) {
        // Stored absolute: add the sea level at the edit
        // step (the retained frame there), so replay does
        // not depend on later sea-level movement.
        const index = currentWorld.frameStore.indexAtOrBefore(
          step * currentWorld.dtMyr,
        );
        const frame =
          index >= 0 ? currentWorld.frameStore.frameAt(index) : null;
        const seaLevelM = frame?.seaLevelM ?? 0;
        layerValues = Int16Array.from(values, (value) =>
          Math.min(32767, Math.max(-32768, value + Math.round(seaLevelM))),
        );
      }
      sendCommand({
        type: 'edit',
        requestId: requestIdRef.current,
        step,
        edit: {
          kind: 'crust',
          crust: {
            type: 'image',
            attribute: importMode,
            layer: encodeLayer(layerValues) as {
              type: 'int16' | 'uint8';
              length: number;
              encoding: 'deflate+base64';
              data: string;
            },
          },
        },
      });
      setIoMessage(
        `画像「${file.name}」（${image.width}×${image.height}）をステップ ${step} に取り込みました。編集ログに記録され、再計算・保存で再現されます。`,
      );
    })().catch((caught: unknown) => {
      setIoMessage(
        `取り込めませんでした: ${caught instanceof Error ? caught.message : String(caught)}`,
      );
    });
  };

  const handleWorkerEvent = useCallback(
    (event: WorkerEvent): void => {
      if (event.requestId !== requestIdRef.current) return;
      try {
        if (event.type === 'ready') {
          const { metadata, frame } = event;
          let grid = gridCacheRef.current.get(metadata.subdivision);
          if (grid === undefined) {
            grid = createSphereGrid(metadata.subdivision);
            gridCacheRef.current.set(metadata.subdivision, grid);
          }
          const frameStore = new FrameStore(frameBudgetRef.current);
          frameStore.clear(metadata.frameIntervalSteps);
          frameStore.add(frame);
          const display = createDisplayBuffers(
            metadata.cellCount,
            metadata.plateCapacity,
            metadata.hotspots,
          );
          decodeFrame(frame, null, 0, display);
          const nextWorld: WorldState = {
            grid,
            display,
            frameStore,
            seed: metadata.seed,
            subdivision: metadata.subdivision,
            durationMyr: metadata.durationMyr,
            totalSteps: metadata.totalSteps,
            dtMyr: metadata.dtMyr,
            frameIntervalSteps: metadata.frameIntervalSteps,
            plateCapacity: metadata.plateCapacity,
          };
          worldRef.current = nextWorld;
          transientFrameRef.current = null;
          checkpointBytesRef.current = 0;
          if (pendingLoadRef.current === null) {
            // Project load: the recorded edit log is the
            // history being reproduced, not a fresh run.
            editLogRef.current = pendingProjectEditLogRef.current ?? [];
            pendingProjectEditLogRef.current = null;
            eventsRef.current = [];
            setEvents([]);
            setEditLogCount(editLogRef.current.length);
            setCanUndo(editLogRef.current.at(-1)?.edit.kind === 'crust');
            setCanRedo(false);
          }
          completedStepsRef.current = frame.step;
          positionRef.current = frame.timeMyr;
          computedFrameTimeRef.current = frame.timeMyr;
          lastDisplayedRef.current = { step: frame.step, alpha: 0 };
          setWorld(nextWorld);
          setPlaybackPositionMyr(frame.timeMyr);
          setComputedTimeMyr(frame.timeMyr);
          setFrameIntervalSteps(metadata.frameIntervalSteps);
          setCheckpointIntervalSteps(metadata.checkpointIntervalSteps);
          setCheckpointCount(0);
          setCheckpointBytes(0);
          setFrameBytes(frameStore.byteLength);
          setSelectedCell((current) =>
            current !== null && current < grid.cellCount ? current : null,
          );
          setIsGenerating(false);
          if (pendingLoadRef.current !== null) {
            const snapshot = pendingLoadRef.current;
            pendingLoadRef.current = null;
            applySnapshotRef.current(snapshot);
          }
        } else if (event.type === 'frameReady') {
          const currentWorld = worldRef.current;
          if (currentWorld === null) return;
          const result = currentWorld.frameStore.add(event.frame);
          computedFrameTimeRef.current = Math.max(
            computedFrameTimeRef.current,
            event.frame.timeMyr,
          );
          setComputedTimeMyr(computedFrameTimeRef.current);
          setCompletedSteps((current) => Math.max(current, event.frame.step));
          setFrameBytes(currentWorld.frameStore.byteLength);
          if (result.thinned) {
            setFrameIntervalSteps(result.suggestedIntervalSteps);
            sendCommand({
              type: 'edit',
              requestId: requestIdRef.current,
              edit: {
                kind: 'frameInterval',
                intervalSteps: result.suggestedIntervalSteps,
              },
            });
          }
        } else if (event.type === 'seekFrame') {
          setSeekProgress(null);
          transientFrameRef.current = event.frame;
          positionRef.current = event.frame.timeMyr;
          setPlaybackPositionMyr(event.frame.timeMyr);
          setWaitingForCompute(false);
          displayAt(event.frame.timeMyr, true);
        } else if (event.type === 'seekProgress') {
          setSeekProgress({
            recomputedSteps: event.recomputedSteps,
            totalSteps: event.totalRecomputeSteps,
          });
        } else if (event.type === 'seekCancelled') {
          setSeekProgress(null);
        } else if (event.type === 'recomputeProgress') {
          setRecomputeProgress({
            reason: event.reason,
            recomputedSteps: event.recomputedSteps,
            totalSteps: event.totalRecomputeSteps,
          });
        } else if (event.type === 'recomputeCancelled') {
          setRecomputeProgress(null);
          strokeRef.current = null;
          setIoMessage(
            '再計算をキャンセルしました（編集ログと状態は操作前に戻っています）',
          );
        } else if (event.type === 'editApplied') {
          editLogRef.current = [...editLogRef.current, event.entry];
          setEditLogCount(editLogRef.current.length);
          if (event.entry.edit.kind !== 'crust') {
            setCanUndo(false);
            setCanRedo(false);
          }
        } else if (event.type === 'eventLog') {
          eventsRef.current = event.reset
            ? event.events
            : [...eventsRef.current, ...event.events];
          setEvents(eventsRef.current);
        } else if (event.type === 'historyReplaced') {
          const currentWorld = worldRef.current;
          setSeekProgress(null);
          setRecomputeProgress(null);
          completedStepsRef.current = event.completedSteps;
          setCompletedSteps(event.completedSteps);
          computeStatusRef.current =
            event.completedSteps >= event.metadata.totalSteps
              ? 'complete'
              : 'paused';
          setComputeStatus(computeStatusRef.current);
          if (event.editLog !== undefined) {
            editLogRef.current = event.editLog;
          }
          if (event.canUndo !== undefined) setCanUndo(event.canUndo);
          if (event.canRedo !== undefined) setCanRedo(event.canRedo);
          if (
            (event.reason === 'edit' ||
              event.reason === 'undo' ||
              event.reason === 'redo') &&
            event.completedSteps === 0 &&
            historyMetaRef.current?.crustMode !== 'manual'
          ) {
            // Step-0 paint changes the initial snapshot in
            // auto mode; in manual mode layers stay the
            // pre-paint base and the edit log carries paint.
            layersDirtyRef.current = true;
          }
          if (event.reason !== 'load' && currentWorld !== null) {
            // Resume/edit/undo/redo: later frames are
            // invalidated and the edited frame replaces the
            // retained one at this step. For resume, edit-log
            // entries after the step stay as unapplied future
            // and replay on recompute.
            currentWorld.frameStore.truncateAfter(event.completedSteps);
            currentWorld.frameStore.add(event.frame);
            setEditLogCount(editLogRef.current.length);
            computedFrameTimeRef.current = event.frame.timeMyr;
            setComputedTimeMyr(event.frame.timeMyr);
            setFrameBytes(currentWorld.frameStore.byteLength);
            positionRef.current = event.frame.timeMyr;
            setPlaybackPositionMyr(event.frame.timeMyr);
            transientFrameRef.current = null;
            displayAt(event.frame.timeMyr, true);
          }
        } else if (
          event.type === 'checkpointReady' ||
          event.type === 'checkpointInfo'
        ) {
          checkpointBytesRef.current = event.retainedBytes;
          setCheckpointIntervalSteps(event.intervalSteps);
          setCheckpointCount(event.retainedCount);
          setCheckpointBytes(event.retainedBytes);
        } else if (event.type === 'exportProgress') {
          setExportProgress({
            fraction:
              event.totalRecomputeSteps > 0
                ? event.recomputedSteps / event.totalRecomputeSteps / 2
                : 0,
            message: `書き出し用に再計算しています（${event.recomputedSteps}/${event.totalRecomputeSteps} ステップ）`,
          });
        } else if (event.type === 'exportReady') {
          pendingExportStateRef.current?.resolve(event.snapshot);
          pendingExportStateRef.current = null;
        } else if (event.type === 'exportCancelled') {
          pendingExportStateRef.current?.reject(new ExportCancelledError());
          pendingExportStateRef.current = null;
        } else if (event.type === 'checkpointsExported') {
          checkpointBytesRef.current = event.retainedBytes;
          setCheckpointCount(event.retainedCount);
          setCheckpointBytes(event.retainedBytes);
          pendingExportRef.current?.resolve(event.checkpoints);
          pendingExportRef.current = null;
        } else if (event.type === 'progress') {
          computeStatusRef.current = event.status;
          setComputeStatus(event.status);
          completedStepsRef.current = event.completedSteps;
          setCompletedSteps(event.completedSteps);
        } else if (event.type === 'metadata') {
          const currentWorld = worldRef.current;
          if (currentWorld !== null) {
            currentWorld.display.hotspots = event.hotspots;
            currentWorld.frameIntervalSteps = event.frameIntervalSteps;
            setFrameIntervalSteps(event.frameIntervalSteps);
            setCheckpointIntervalSteps(event.checkpointIntervalSteps);
            displayAt(positionRef.current, true);
          }
        } else if (event.type === 'error') {
          pendingExportRef.current?.reject(new Error(event.message));
          pendingExportRef.current = null;
          pendingExportStateRef.current?.reject(new Error(event.message));
          pendingExportStateRef.current = null;
          setSeekProgress(null);
          setRecomputeProgress(null);
          setError(event.message);
          setIsGenerating(false);
          playingRef.current = false;
          setIsPlaying(false);
        }
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
        setIsGenerating(false);
      }
    },
    [displayAt, sendCommand],
  );

  const applySnapshotRef = useRef<(snapshot: HistorySnapshot) => void>(
    () => {},
  );

  const ensureWorker = useCallback((): Worker => {
    if (workerRef.current === null) {
      const worker = new Worker(
        new URL('../worker/simulation.worker.ts', import.meta.url),
        { type: 'module' },
      );
      worker.onmessage = (message: MessageEvent<WorkerEvent>) => {
        handleWorkerEvent(message.data);
      };
      worker.onerror = (workerError) => {
        setError(workerError.message || 'Worker error');
        setIsGenerating(false);
      };
      workerRef.current = worker;
    }
    return workerRef.current;
  }, [handleWorkerEvent]);

  // Initial generation and simulation state live in the worker;
  // this only sends the configuration (spec 7.4/10.4).
  useEffect(() => {
    const requestId = request.generation + 1;
    requestIdRef.current = requestId;
    frameBudgetRef.current = request.frameMemoryBudgetBytes;
    setIsGenerating(true);
    setError(null);
    playingRef.current = false;
    setIsPlaying(false);
    setWaitingForCompute(false);
    computeStatusRef.current = 'initialising';
    setComputeStatus('initialising');
    setCompletedSteps(0);
    setComputedTimeMyr(0);
    computedFrameTimeRef.current = 0;
    positionRef.current = 0;
    setPlaybackPositionMyr(0);
    setFrameBytes(0);
    if (pendingLoadRef.current === null) {
      historyMetaRef.current = {
        id: `history-${request.generation}`,
        name: `履歴${request.generation + 1}`,
        initialConfig: request.config,
        initialProcess: request.process,
        frameBudgetBytes: request.frameMemoryBudgetBytes,
        checkpointBudgetBytes: request.checkpointMemoryBudgetBytes,
        dtMyr: request.dtMyr,
        radiusKm: request.radiusKm,
        seaLevelM: request.seaLevelM,
        crustMode: request.crustMode,
        manualCrustLayer: request.manualCrustLayer,
        manualInitial: request.manualInitial,
      };
    }
    const worker = ensureWorker();
    worker.postMessage({
      type: 'init',
      requestId,
      seed: request.seed,
      subdivision: request.subdivision,
      initialConfig: request.config,
      process: request.process,
      durationMyr: request.durationMyr,
      frameMemoryBudgetBytes: request.frameMemoryBudgetBytes,
      checkpointMemoryBudgetBytes: request.checkpointMemoryBudgetBytes,
      editLog: request.editLog,
      dtMyr: request.dtMyr,
      radiusKm: request.radiusKm,
      seaLevelM: request.seaLevelM,
      manualCrustLayer: request.manualCrustLayer,
      manualInitial: request.manualInitial,
    } satisfies WorkerCommand);
  }, [request, ensureWorker]);

  useEffect(
    () => () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (world === null || globeContainerRef.current === null) {
      return;
    }
    let globe: Globe | null = null;
    try {
      setError(null);
      setFps(null);
      globe = createGlobe(globeContainerRef.current, world.grid, {
        radiusKm:
          historyMetaRef.current?.radiusKm ?? INITIAL_CONFIG.planet.radiusKm,
        exaggeration,
        onFps: setFps,
        onSelectCell,
        onPaintPoint: handlePaintPoint,
      });
      globe.setPaintMode(
        paintSettingsRef.current.tool !== 'select',
        paintSettingsRef.current.radiusKm,
      );
      globe.updateState(world.display);
      globe.setLayer(layer);
      globe.setOverlays(overlays);
      if (selectedCell !== null) globe.setSelectedCell(selectedCell);
      globeRef.current = globe;
    } catch (caught) {
      globe?.dispose();
      setError(caught instanceof Error ? caught.message : String(caught));
      globeRef.current = null;
    }

    return () => {
      globe?.dispose();
      mapRef.current?.dispose();
      if (globeRef.current === globe) globeRef.current = null;
      mapRef.current = null;
    };
  }, [world, handlePaintPoint]);

  useEffect(() => {
    if (
      world === null ||
      viewMode !== '2d' ||
      mapRef.current !== null ||
      mapContainerRef.current === null
    ) {
      return;
    }
    try {
      const map = createMap2D(
        mapContainerRef.current,
        world.grid,
        world.display,
        {
          layer,
          projection,
          overlays,
          onSelectCell,
          onPaintPoint: handlePaintPoint,
          onCenterChange: (latitude, longitude) => {
            setCenterLatitude(latitude);
            setCenterLongitude(longitude);
          },
        },
      );
      map.setPaintMode(
        paintSettingsRef.current.tool !== 'select',
        paintSettingsRef.current.radiusKm,
        historyMetaRef.current?.radiusKm ?? INITIAL_CONFIG.planet.radiusKm,
      );
      map.setCenter(centerLatitude, centerLongitude);
      if (selectedCell !== null) map.setSelectedCell(selectedCell);
      mapRef.current = map;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [world, viewMode, handlePaintPoint]);

  useEffect(() => {
    viewModeRef.current = viewMode;
    globeRef.current?.setVisible(viewMode === '3d');
    displayAt(positionRef.current, true);
  }, [viewMode, displayAt]);
  useEffect(() => {
    globeRef.current?.setExaggeration(exaggeration);
  }, [exaggeration]);
  useEffect(() => {
    globeRef.current?.setLayer(layer);
    mapRef.current?.setLayer(layer);
  }, [layer]);
  useEffect(() => {
    globeRef.current?.setOverlays(overlays);
    mapRef.current?.setOverlays(overlays);
  }, [overlays]);
  useEffect(() => {
    mapRef.current?.setProjection(projection);
  }, [projection]);
  useEffect(() => {
    mapRef.current?.setCenter(centerLatitude, centerLongitude);
  }, [centerLatitude, centerLongitude]);
  useEffect(() => {
    globeRef.current?.setSelectedCell(selectedCell);
    mapRef.current?.setSelectedCell(selectedCell);
  }, [selectedCell]);
  useEffect(() => {
    const enabled = paintTool !== 'select';
    globeRef.current?.setPaintMode(enabled, brushRadiusKm);
    mapRef.current?.setPaintMode(
      enabled,
      brushRadiusKm,
      historyMetaRef.current?.radiusKm ?? INITIAL_CONFIG.planet.radiusKm,
    );
  }, [paintTool, brushRadiusKm, world, viewMode]);

  const seekTo = useCallback(
    (timeMyr: number): void => {
      const clamped = Math.min(
        computedFrameTimeRef.current,
        Math.max(0, timeMyr),
      );
      positionRef.current = clamped;
      setPlaybackPositionMyr(clamped);
      setWaitingForCompute(false);
      displayAt(clamped, true);
    },
    [displayAt],
  );

  const startCompute = useCallback((): void => {
    if (worldRef.current === null) return;
    if (
      computeStatusRef.current === 'running' ||
      computeStatusRef.current === 'complete' ||
      computeStatusRef.current === 'initialising'
    ) {
      return;
    }
    sendCommand({ type: 'run', requestId: requestIdRef.current });
  }, [sendCommand]);

  const handlePlayPause = useCallback((): void => {
    if (worldRef.current === null) return;
    if (playingRef.current) {
      playingRef.current = false;
      setIsPlaying(false);
      setWaitingForCompute(false);
      return;
    }
    if (directionRef.current > 0) {
      // Compute while playing (spec 7.4): playback waits at
      // the computed tip until new frames arrive.
      if (
        computeStatusRef.current === 'complete' &&
        positionRef.current >= computedFrameTimeRef.current
      ) {
        seekTo(0);
      }
      startCompute();
    } else if (positionRef.current <= 0) {
      seekTo(computedFrameTimeRef.current);
    }
    playingRef.current = true;
    setIsPlaying(true);
  }, [seekTo, startCompute]);

  const handleDirectionChange = useCallback((next: 1 | -1): void => {
    directionRef.current = next;
    setDirection(next);
  }, []);

  const handleSpeedChange = useCallback((next: number): void => {
    const clamped = clampPlaybackSpeed(next);
    speedRef.current = clamped;
    setSpeed(clamped);
  }, []);

  const handleLoopChange = useCallback((next: boolean): void => {
    loopRef.current = next;
    setLoop(next);
  }, []);

  // 1-step stepping (spec 7.5): a retained frame is shown
  // directly; an unsaved step is recomputed in the worker
  // from the nearest checkpoint and shown as a transient
  // frame. Stepping past the computed tip is rejected by
  // the worker with an error message.
  const handleStepStep = useCallback(
    (stepDirection: 1 | -1): void => {
      const currentWorld = worldRef.current;
      if (currentWorld === null) return;
      playingRef.current = false;
      setIsPlaying(false);
      const currentStep = Math.round(positionRef.current / currentWorld.dtMyr);
      const targetStep = Math.min(
        currentWorld.totalSteps,
        Math.max(0, currentStep + stepDirection),
      );
      const store = currentWorld.frameStore;
      const index = store.indexAtOrBefore(targetStep * currentWorld.dtMyr);
      const retained = index >= 0 ? store.frameAt(index) : null;
      if (retained !== null && retained.step === targetStep) {
        seekTo(retained.timeMyr);
        return;
      }
      sendCommand({
        type: 'seek',
        requestId: requestIdRef.current,
        timeMyr: targetStep * currentWorld.dtMyr,
      });
    },
    [seekTo, sendCommand],
  );

  const handleFrameStep = useCallback(
    (stepDirection: 1 | -1): void => {
      const currentWorld = worldRef.current;
      if (currentWorld === null) return;
      playingRef.current = false;
      setIsPlaying(false);
      const target = currentWorld.frameStore.adjacentFrameTime(
        positionRef.current,
        stepDirection,
      );
      if (target !== null) {
        seekTo(target);
      } else if (stepDirection > 0) {
        seekTo(computedFrameTimeRef.current);
      } else {
        seekTo(0);
      }
    },
    [seekTo],
  );

  // Playback clock: position advances by real elapsed time;
  // display updates are thinned to about 30 fps so high speeds
  // skip intermediate frames instead of queueing renders
  // (spec 7.5).
  useEffect(() => {
    if (!isPlaying || world === null) return;
    let animationFrame = 0;
    let lastTimestamp: number | null = null;
    let lastDisplayTimestamp = 0;
    let lastPositionStateTimestamp = 0;
    const tick = (timestamp: number): void => {
      if (!playingRef.current) return;
      const elapsedSeconds =
        lastTimestamp === null ? 0 : (timestamp - lastTimestamp) / 1000;
      lastTimestamp = timestamp;
      const result = advancePlayback({
        positionMyr: positionRef.current,
        elapsedSeconds,
        speed: speedRef.current,
        direction: directionRef.current,
        computedTimeMyr: computedFrameTimeRef.current,
        durationMyr: world.durationMyr,
        loop: loopRef.current,
        computeComplete: computeStatusRef.current === 'complete',
      });
      positionRef.current = result.positionMyr;
      setWaitingForCompute(result.waitingForCompute);
      const displayIntervalMs =
        1000 / PLAYBACK_DEFAULTS.maxDisplayUpdatesPerSecond;
      if (
        timestamp - lastDisplayTimestamp >= displayIntervalMs ||
        result.ended
      ) {
        lastDisplayTimestamp = timestamp;
        displayAt(result.positionMyr);
      }
      if (timestamp - lastPositionStateTimestamp >= 100 || result.ended) {
        lastPositionStateTimestamp = timestamp;
        setPlaybackPositionMyr(result.positionMyr);
      }
      if (
        result.ended ||
        (result.waitingForCompute && computeStatusRef.current !== 'running')
      ) {
        playingRef.current = false;
        setIsPlaying(false);
        setPlaybackPositionMyr(result.positionMyr);
        displayAt(result.positionMyr, true);
        return;
      }
      animationFrame = window.requestAnimationFrame(tick);
    };
    animationFrame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(animationFrame);
  }, [isPlaying, world, displayAt]);

  /**
   * Confirmation before an operation that regenerates the
   * initial state and so discards the computed history and
   * edit log (M7 finishing). No dialog when nothing would
   * be lost. Cancelling must leave all state untouched, so
   * callers ask before mutating anything (form values,
   * locks, seed text included).
   */
  const confirmDiscard = (action: string, keptNote?: string): boolean =>
    shouldProceed(
      action,
      {
        completedSteps: completedStepsRef.current,
        editCount: editLogRef.current.length,
        eventCount: eventsRef.current.length,
      },
      (message) => window.confirm(message),
      keptNote,
    );

  const handleGenerate = (): void => {
    if (!seedIsValid || !durationIsValid || !frameBudgetIsValid || isGenerating)
      return;
    if (
      !confirmDiscard(
        '初期状態の生成',
        '分岐・保存した履歴と自動保存は残ります。',
      )
    ) {
      return;
    }
    // A fresh generation is a new project: unknown fields
    // preserved from a loaded file no longer apply.
    preservedProjectRef.current = null;
    saveHandleRef.current = null;
    layersDirtyRef.current = true;
    setIoWarnings([]);
    const nextSeed = parsedSeed;
    setRequest(
      makeRequest(
        request.generation + 1,
        subdivision,
        nextSeed,
        {
          landFraction,
          continentCount,
          sizeVariation: continentVariation,
          coastRoughness,
        },
        {
          plateCountMin,
          plateCountMax,
          sizeVariation: plateVariation,
          minFraction: plateMinFraction,
          maxFraction: plateMaxFraction,
          continentIntegrity,
          manualSeeds: manualSeeds.length > 0 ? manualSeeds : undefined,
        },
        {
          minSpeedCmYr,
          maxSpeedCmYr,
          manualMotion: manualMotion.length > 0 ? manualMotion : undefined,
        },
        {
          motionAlpha,
          motionRelaxationTauMyr: motionTau,
          seaLevelMode,
          ...eventToggles,
          volcanoEnabled,
          erosionEnabled,
          erosionCoefficientK,
          hotspotCount,
          hotspotSeed,
        },
        durationMyr,
        Math.round(frameBudgetMb * PLAYBACK_DEFAULTS.bytesPerMegabyte),
        {
          manualInitial: currentManualSpec({
            plateId: undefined,
            lockedPlateId: undefined,
          }),
        },
      ),
    );
  };

  const handleRerollSeed = (): void => {
    const nextSeed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    setSeedText(String(nextSeed));
  };

  // ---- M7 stage C2: manual specification, locks, presets ----
  // Manual initial edits define step 0, so applying one
  // regenerates the initial state (computation resets).
  const regenerateWith = (options: {
    seed?: number;
    manualInitial?: ManualInitialSpec;
    seeds?: ManualPlateSeed[];
    motionEntries?: ManualPlateMotion[];
    crustMode?: 'auto' | 'manual';
    manualCrustLayer?: ManualCrustLayer;
  }): void => {
    if (!durationIsValid || !frameBudgetIsValid || isGenerating) return;
    layersDirtyRef.current = true;
    setRequest(
      makeRequest(
        request.generation + 1,
        subdivision,
        options.seed ?? (seedIsValid ? parsedSeed : 1),
        {
          landFraction,
          continentCount,
          sizeVariation: continentVariation,
          coastRoughness,
        },
        {
          plateCountMin,
          plateCountMax,
          sizeVariation: plateVariation,
          minFraction: plateMinFraction,
          maxFraction: plateMaxFraction,
          continentIntegrity,
          manualSeeds:
            options.seeds !== undefined && options.seeds.length > 0
              ? options.seeds
              : undefined,
        },
        {
          minSpeedCmYr,
          maxSpeedCmYr,
          manualMotion:
            options.motionEntries !== undefined &&
            options.motionEntries.length > 0
              ? options.motionEntries
              : undefined,
        },
        currentProcessSettings(),
        durationMyr,
        Math.round(frameBudgetMb * PLAYBACK_DEFAULTS.bytesPerMegabyte),
        {
          crustMode: options.crustMode ?? 'auto',
          manualCrustLayer: options.manualCrustLayer,
          manualInitial: options.manualInitial,
        },
      ),
    );
  };

  const currentManualSpec = (
    overrides: Partial<ManualInitialSpec> = {},
  ): ManualInitialSpec => {
    const meta = historyMetaRef.current?.manualInitial;
    return {
      plateId: meta?.plateId,
      lockedPlateId: meta?.lockedPlateId,
      shapeLockedPlateIds: shapeLockedIds,
      velocityLockedPlateIds: velocityLockedIds,
      crustLockMask: crustLockDraftRef.current?.mask ?? meta?.crustLockMask,
      crustLockElevationM:
        crustLockDraftRef.current?.elevationM ?? meta?.crustLockElevationM,
      // Callers of currentManualSpec regenerate the initial
      // state, which applies the crust lock region.
      crustLockApplied:
        crustLockDraftRef.current !== null || meta?.crustLockMask !== undefined
          ? true
          : undefined,
      ...overrides,
    };
  };

  const handleApplyPreset = (): void => {
    const preset = PRESET_DEFAULTS[presetId];
    setLandFraction(preset.crust.landFraction);
    setContinentCount(preset.crust.continentCount);
    setContinentVariation(preset.crust.sizeVariation);
    setCoastRoughness(preset.crust.coastRoughness);
    setPlateCountMin(preset.plates.plateCountMin);
    setPlateCountMax(preset.plates.plateCountMax);
    setPlateVariation(preset.plates.sizeVariation);
    setPlateMinFraction(preset.plates.minFraction);
    setPlateMaxFraction(preset.plates.maxFraction);
    setContinentIntegrity(preset.plates.continentIntegrity);
    setMinSpeedCmYr(preset.motion.minSpeedCmYr);
    setMaxSpeedCmYr(preset.motion.maxSpeedCmYr);
    // A preset only fills the generation form; nothing is
    // lost until 「初期状態を生成」 runs, and that asks for
    // confirmation first when a history would be discarded.
    setIoMessage(
      `プリセット「${preset.label}」を生成フォームへ反映しました（計算済みの履歴はまだ変わりません）。「初期状態を生成」で適用されます。`,
    );
  };

  const handleApplySeeds = (): void => {
    if (!confirmDiscard('シード点の適用')) return;
    regenerateWith({
      seeds: manualSeeds,
      motionEntries: manualMotion,
      manualInitial: currentManualSpec({
        plateId: undefined,
        lockedPlateId: undefined,
      }),
    });
  };

  const handleApplyIdDraft = (): void => {
    if (idDraftRef.current === null) return;
    if (!confirmDiscard('プレートID塗りの適用')) return;
    regenerateWith({
      seeds: manualSeeds,
      motionEntries: manualMotion,
      manualInitial: currentManualSpec({
        plateId: idDraftRef.current.slice(),
        lockedPlateId: undefined,
      }),
    });
  };

  const handleApplyMotion = (): void => {
    const radiusKm =
      historyMetaRef.current?.radiusKm ?? PLANET_DEFAULTS.radiusKm;
    const row = plateRows().find((entry) => entry.id === motionPlateId);
    let maxSpeed = speedValueCmYr;
    if (speedMode === 'centroid' && row !== undefined) {
      const factor = surfaceSpeedCmYr(
        poleToOmega(poleLatDeg, poleLonDeg, 1, poleClockwise, radiusKm),
        row.centroid,
        radiusKm,
      );
      if (factor < 1e-6) {
        setIoMessage(
          '極がプレート重心に近すぎるため重心速度から換算できません',
        );
        return;
      }
      maxSpeed = speedValueCmYr / factor;
    }
    if (!confirmDiscard('運動の手動指定の適用')) return;
    const omega = poleToOmega(
      poleLatDeg,
      poleLonDeg,
      maxSpeed,
      poleClockwise,
      radiusKm,
    );
    const entries = [
      ...manualMotion.filter((entry) => entry.plateId !== motionPlateId),
      {
        plateId: motionPlateId,
        omega,
        velocityLocked: velocityLockedIds.includes(motionPlateId),
      },
    ];
    setManualMotion(entries);
    regenerateWith({
      seeds: manualSeeds,
      motionEntries: entries,
      manualInitial: currentManualSpec(),
    });
  };

  /**
   * Lock toggles no longer regenerate the initial state
   * (M7 finishing): computed history and edits survive.
   * - Shape lock is a specification for the next
   *   regeneration only, so toggling updates the UI state
   *   and the saved manual spec in place.
   * - Velocity lock additionally sends a velocityLock edit
   *   to the worker, applied at the computation tip and
   *   recorded in the edit log, so the plate holds omega0
   *   from the next step and recompute/resume/branch/load
   *   replay the toggle at the same step. The initial lock
   *   specification in historyMeta stays as generated;
   *   the edit log carries the mid-run change, which is
   *   what makes save -> load reproduce the run exactly.
   * - Crust lock apply/clear below likewise only records
   *   or drops the mask (crustLockApplied=false until a
   *   regeneration actually applies it).
   */
  const toggleLock = (kind: 'shape' | 'velocity', plateId: number): void => {
    const toggle = (ids: number[]): number[] =>
      ids.includes(plateId)
        ? ids.filter((id) => id !== plateId)
        : [...ids, plateId].sort((a, b) => a - b);
    const meta = historyMetaRef.current;
    if (kind === 'shape') {
      const nextShape = toggle(shapeLockedIds);
      setShapeLockedIds(nextShape);
      if (meta !== null) {
        // Pin the authoritative ID layer to the actual
        // step-0 shapes when one exists: connectivity
        // correction on reload then stays the identity
        // whatever the lock set, instead of reviving an
        // enclave the original generation had merged.
        const pinShapes =
          meta.manualInitial?.plateId !== undefined ||
          meta.manualInitial?.lockedPlateId !== undefined;
        historyMetaRef.current = {
          ...meta,
          manualInitial: {
            ...meta.manualInitial,
            ...(pinShapes
              ? {
                  plateId: step0PlateIds() ?? meta.manualInitial?.plateId,
                  lockedPlateId: undefined,
                }
              : {}),
            shapeLockedPlateIds: nextShape,
          },
        };
      }
      setIoMessage(
        `プレート ${plateId} の形状ロックを${nextShape.includes(plateId) ? '有効' : '解除'}にしました（再生成せず、計算済みの履歴は保持されます。次回の再生成から効きます）`,
      );
      return;
    }
    const nextVelocity = toggle(velocityLockedIds);
    const locked = nextVelocity.includes(plateId);
    // A non-crust edit supersedes the redo stack in the
    // worker; ask first when redo history would be lost.
    if (
      canRedo &&
      !window.confirm(
        '運動ロックの切替を編集ログに記録すると、やり直し（redo）の履歴が失われます。計算済みの履歴と編集ログは保持されます。よろしいですか？',
      )
    ) {
      return;
    }
    setVelocityLockedIds(nextVelocity);
    setManualMotion(
      manualMotion.map((entry) => ({
        ...entry,
        velocityLocked: nextVelocity.includes(entry.plateId),
      })),
    );
    sendCommand({
      type: 'edit',
      requestId: requestIdRef.current,
      edit: { kind: 'velocityLock', plateId, locked },
    });
    setIoMessage(
      `プレート ${plateId} の運動ロックを${locked ? '有効' : '解除'}にしました（再生成せず、現在のステップから${locked ? '初期の角速度 ω0 を保持' : '力のつり合いに従う運動に戻'}ります。計算済みの履歴は保持されます）`,
    );
  };

  const handleApplyCrustLock = (): void => {
    const draft = crustLockDraftRef.current;
    const meta = historyMetaRef.current;
    if (draft === null || meta === null) return;
    historyMetaRef.current = {
      ...meta,
      manualInitial: {
        ...meta.manualInitial,
        crustLockMask: draft.mask.slice(),
        crustLockElevationM: draft.elevationM.slice(),
        // Recorded for the next regeneration; the current
        // initial state and history are untouched.
        crustLockApplied: false,
      },
    };
    setCrustLockVersion((version) => version + 1);
    setIoMessage(
      '地殻ロックを記録しました（再生成せず、計算済みの履歴は保持されます。次回の再生成で塗った領域の標高が保持されます）',
    );
  };

  const handleClearCrustLock = (): void => {
    const meta = historyMetaRef.current;
    crustLockDraftRef.current = null;
    setCrustLockVersion((version) => version + 1);
    if (meta !== null) {
      historyMetaRef.current = {
        ...meta,
        manualInitial: {
          ...meta.manualInitial,
          crustLockMask: undefined,
          crustLockElevationM: undefined,
          crustLockApplied: undefined,
        },
      };
    }
    setIoMessage(
      '地殻ロックを解除しました（再生成せず、計算済みの履歴は保持されます）',
    );
  };

  /**
   * Regenerate unlocked elements with a new seed (spec
   * 4.7): shape-locked plates keep their exact cells,
   * velocity-locked plates keep omega0, the crust lock
   * region keeps its elevation; everything else — including
   * manual seeds/motion of unlocked plates and a manual
   * crust layer outside the lock — is re-rolled.
   */
  const handleRegenerateUnlocked = (): void => {
    if (
      !confirmDiscard(
        'ロックした要素以外を再生成',
        'ロックした形状・運動・地殻領域と、分岐・保存した履歴・自動保存は残ります。ロックされていない手動指定（シード点・手動運動）は再抽選されます。',
      )
    ) {
      return;
    }
    const nextSeed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    setSeedText(String(nextSeed));
    const lockedShape = step0PlateIds();
    const frame0 = step0Frame();
    const entries = velocityLockedIds.flatMap((plateId) => {
      const existing = manualMotion.find((entry) => entry.plateId === plateId);
      if (existing !== undefined) {
        return [{ ...existing, velocityLocked: true }];
      }
      // Locked after generation without a manual-motion
      // entry: pin omega0 from the step-0 frame (Float32
      // precision) instead of re-rolling it.
      const slot = frame0?.plateIds.indexOf(plateId) ?? -1;
      if (frame0 === null || slot < 0) return [];
      return [
        {
          plateId,
          omega: [
            frame0.omega[slot * 3]!,
            frame0.omega[slot * 3 + 1]!,
            frame0.omega[slot * 3 + 2]!,
          ] as [number, number, number],
          velocityLocked: true,
        },
      ];
    });
    setManualMotion(entries);
    setManualSeeds([]);
    regenerateWith({
      seed: nextSeed,
      seeds: [],
      motionEntries: entries,
      manualInitial: {
        lockedPlateId:
          shapeLockedIds.length > 0 && lockedShape !== null
            ? lockedShape
            : undefined,
        shapeLockedPlateIds: shapeLockedIds,
        velocityLockedPlateIds: velocityLockedIds,
        crustLockMask:
          crustLockDraftRef.current?.mask ??
          historyMetaRef.current?.manualInitial?.crustLockMask,
        crustLockElevationM:
          crustLockDraftRef.current?.elevationM ??
          historyMetaRef.current?.manualInitial?.crustLockElevationM,
        crustLockApplied:
          crustLockDraftRef.current !== null ||
          historyMetaRef.current?.manualInitial?.crustLockMask !== undefined
            ? true
            : undefined,
      },
    });
    setIoMessage(
      `新しいシード ${nextSeed} でロックされていない要素を再生成しました`,
    );
  };

  const updateOverlay = (key: keyof MapOverlays, value: boolean): void => {
    setOverlays((current) => ({ ...current, [key]: value }));
  };

  // Process settings are sent to the worker as edits and
  // apply at the next step boundary to subsequently computed
  // steps; retained frames are history and do not change.
  // They are also carried into the next generation.
  const currentProcessSettings = (
    overrides: Partial<ProcessSettings> = {},
  ): ProcessSettings => ({
    motionAlpha,
    motionRelaxationTauMyr: motionTau,
    seaLevelMode,
    ...eventToggles,
    volcanoEnabled,
    erosionEnabled,
    erosionCoefficientK,
    hotspotCount,
    hotspotSeed,
    ...overrides,
  });
  const sendProcessEdit = (settings: ProcessSettings): void => {
    if (
      worldRef.current === null ||
      computeStatusRef.current === 'initialising'
    ) {
      return;
    }
    sendCommand({
      type: 'edit',
      requestId: requestIdRef.current,
      edit: { kind: 'process', settings },
    });
  };
  const handleVolcanoEnabled = (value: boolean): void => {
    setVolcanoEnabled(value);
    sendProcessEdit(currentProcessSettings({ volcanoEnabled: value }));
  };
  const handleMotionAlpha = (value: number): void => {
    setMotionAlpha(value);
    sendProcessEdit(currentProcessSettings({ motionAlpha: value }));
  };
  const handleMotionTau = (value: number): void => {
    setMotionTau(value);
    sendProcessEdit(currentProcessSettings({ motionRelaxationTauMyr: value }));
  };
  const handleSeaLevelMode = (value: 'fixed' | 'keepLandFraction'): void => {
    setSeaLevelMode(value);
    sendProcessEdit(currentProcessSettings({ seaLevelMode: value }));
  };
  const handleEventToggle = (
    key: keyof typeof eventToggles,
    value: boolean,
  ): void => {
    setEventToggles((current) => ({ ...current, [key]: value }));
    sendProcessEdit(currentProcessSettings({ [key]: value }));
  };
  const handleErosionEnabled = (value: boolean): void => {
    setErosionEnabled(value);
    sendProcessEdit(currentProcessSettings({ erosionEnabled: value }));
  };
  const handleErosionCoefficientK = (value: number): void => {
    setErosionCoefficientK(value);
    sendProcessEdit(currentProcessSettings({ erosionCoefficientK: value }));
  };
  const handleHotspotCount = (value: number): void => {
    setHotspotCount(value);
    sendProcessEdit(currentProcessSettings({ hotspotCount: value }));
  };
  const handleRegenerateHotspots = (): void => {
    const nextSeed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    setHotspotSeed(nextSeed);
    sendProcessEdit(currentProcessSettings({ hotspotSeed: nextSeed }));
  };

  // ---- Stage C: histories, branches, persistence ----

  const applyProcessToUi = (settings: ProcessSettings): void => {
    setMotionAlpha(settings.motionAlpha);
    setMotionTau(settings.motionRelaxationTauMyr);
    setSeaLevelMode(settings.seaLevelMode);
    setEventToggles({
      eventCollisionLockEnabled: settings.eventCollisionLockEnabled,
      eventSlabBreakoffEnabled: settings.eventSlabBreakoffEnabled,
      eventSmallPlateMergeEnabled: settings.eventSmallPlateMergeEnabled,
      eventSubductionInitiationEnabled:
        settings.eventSubductionInitiationEnabled,
      eventContinentalRiftEnabled: settings.eventContinentalRiftEnabled,
    });
    setVolcanoEnabled(settings.volcanoEnabled);
    setErosionEnabled(settings.erosionEnabled);
    setErosionCoefficientK(settings.erosionCoefficientK);
    setHotspotCount(settings.hotspotCount);
    setHotspotSeed(settings.hotspotSeed);
  };

  /** Requests the worker's checkpoint series, thinned so
   * the transient copy plus retained frames/checkpoints
   * stays within the history memory cap. */
  const exportCheckpoints = (): Promise<
    { step: number; buffer: ArrayBuffer }[]
  > => {
    const frameBytes = worldRef.current?.frameStore.byteLength ?? 0;
    const headroom =
      PLAYBACK_DEFAULTS.historyMemoryBudgetBytes -
      frameBytes -
      checkpointBytesRef.current;
    const maxBytes = Math.max(
      0,
      Math.min(PLAYBACK_DEFAULTS.historyCheckpointStorageBudgetBytes, headroom),
    );
    return new Promise((resolve, reject) => {
      pendingExportRef.current = { resolve, reject };
      sendCommand({
        type: 'exportCheckpoints',
        requestId: requestIdRef.current,
        maxBytes,
      });
    });
  };

  const snapshotCurrent = (
    id: string,
    name: string,
    kind: 'branch' | 'saved',
    checkpoints: { step: number; buffer: ArrayBuffer }[],
  ): HistorySnapshot | null => {
    const currentWorld = worldRef.current;
    const meta = historyMetaRef.current;
    if (currentWorld === null || meta === null) return null;
    return {
      id,
      name,
      kind,
      seed: currentWorld.seed,
      subdivision: currentWorld.subdivision,
      initialConfig: structuredClone(meta.initialConfig),
      initialProcess: { ...meta.initialProcess },
      process: currentProcessSettings(),
      durationMyr: currentWorld.durationMyr,
      totalSteps: currentWorld.totalSteps,
      dtMyr: currentWorld.dtMyr,
      frameIntervalSteps: currentWorld.frameIntervalSteps,
      plateCapacity: currentWorld.plateCapacity,
      frameBudgetBytes: meta.frameBudgetBytes,
      checkpointBudgetBytes: meta.checkpointBudgetBytes,
      completedSteps: completedStepsRef.current,
      positionMyr: positionRef.current,
      editLog: structuredClone(editLogRef.current),
      events: structuredClone(eventsRef.current),
      radiusKm: meta.radiusKm,
      seaLevelM: meta.seaLevelM,
      crustMode: meta.crustMode,
      manualCrustLayer: meta.manualCrustLayer
        ? {
            elevationM: meta.manualCrustLayer.elevationM?.slice(),
            crustType: meta.manualCrustLayer.crustType?.slice(),
          }
        : undefined,
      manualInitial: meta.manualInitial,
      frames: currentWorld.frameStore.allFrames(),
      checkpoints,
    };
  };

  /** Exports checkpoints and builds a snapshot of the
   * active history. The snapshot is transient: callers
   * persist it to IndexedDB and release it. */
  const snapshotCurrentAsync = async (
    id: string,
    name: string,
    kind: 'branch' | 'saved',
  ): Promise<HistorySnapshot | null> => {
    const checkpoints = await exportCheckpoints();
    return snapshotCurrent(id, name, kind, checkpoints);
  };

  const branchSummary = (
    snapshot: HistorySnapshot,
    byteLength: number,
  ): HistorySummary => ({
    id: snapshot.id,
    name: snapshot.name,
    kind: 'branch',
    savedAt: Date.now(),
    seed: snapshot.seed,
    subdivision: snapshot.subdivision,
    completedSteps: snapshot.completedSteps,
    totalSteps: snapshot.totalSteps,
    byteLength,
  });

  const applySnapshot = (snapshot: HistorySnapshot): void => {
    let grid = gridCacheRef.current.get(snapshot.subdivision);
    if (grid === undefined) {
      grid = createSphereGrid(snapshot.subdivision);
      gridCacheRef.current.set(snapshot.subdivision, grid);
    }
    const frameStore = new FrameStore(snapshot.frameBudgetBytes);
    frameStore.clear(snapshot.frameIntervalSteps);
    for (const frame of snapshot.frames) frameStore.add(frame);
    const display = createDisplayBuffers(
      grid.cellCount,
      snapshot.plateCapacity,
      {
        count: 0,
        position: new Float64Array(0),
        strength: new Float64Array(0),
      },
    );
    const nextWorld: WorldState = {
      grid,
      display,
      frameStore,
      seed: snapshot.seed,
      subdivision: snapshot.subdivision,
      durationMyr: snapshot.durationMyr,
      totalSteps: snapshot.totalSteps,
      dtMyr: snapshot.dtMyr,
      frameIntervalSteps: snapshot.frameIntervalSteps,
      plateCapacity: snapshot.plateCapacity,
    };
    worldRef.current = nextWorld;
    frameBudgetRef.current = snapshot.frameBudgetBytes;
    historyMetaRef.current = {
      id: snapshot.id,
      name: snapshot.name,
      initialConfig: structuredClone(snapshot.initialConfig),
      initialProcess: { ...snapshot.initialProcess },
      frameBudgetBytes: snapshot.frameBudgetBytes,
      checkpointBudgetBytes: snapshot.checkpointBudgetBytes,
      dtMyr: snapshot.dtMyr,
      radiusKm: snapshot.radiusKm ?? snapshot.initialConfig.planet.radiusKm,
      seaLevelM: snapshot.seaLevelM ?? PLANET_DEFAULTS.seaLevelM,
      crustMode: snapshot.crustMode ?? 'auto',
      manualCrustLayer: snapshot.manualCrustLayer,
      manualInitial: snapshot.manualInitial,
    };
    syncManualUi(snapshot.initialConfig, snapshot.manualInitial);
    setVelocityLockedIds(
      deriveVelocityLockedIds(snapshot.manualInitial, snapshot.editLog),
    );
    layersDirtyRef.current = snapshot.crustMode !== 'manual';
    setCanUndo(snapshot.editLog.at(-1)?.edit.kind === 'crust');
    setCanRedo(false);
    checkpointBytesRef.current = snapshot.checkpoints.reduce(
      (sum, checkpoint) => sum + checkpoint.buffer.byteLength,
      0,
    );
    setCheckpointCount(snapshot.checkpoints.length);
    setCheckpointBytes(checkpointBytesRef.current);
    editLogRef.current = structuredClone(snapshot.editLog);
    eventsRef.current = structuredClone(snapshot.events);
    setEvents(eventsRef.current);
    setEditLogCount(editLogRef.current.length);
    setActiveHistoryName(snapshot.name);
    setProjectName(snapshot.name);
    applyProcessToUi(snapshot.process);
    setSeedText(String(snapshot.seed));
    setSubdivision(snapshot.subdivision);
    setDurationMyr(snapshot.durationMyr);
    completedStepsRef.current = snapshot.completedSteps;
    setCompletedSteps(snapshot.completedSteps);
    computedFrameTimeRef.current = snapshot.completedSteps * snapshot.dtMyr;
    setComputedTimeMyr(computedFrameTimeRef.current);
    positionRef.current = snapshot.positionMyr;
    setPlaybackPositionMyr(snapshot.positionMyr);
    transientFrameRef.current = null;
    lastDisplayedRef.current = null;
    playingRef.current = false;
    setIsPlaying(false);
    setWorld(nextWorld);
    setFrameBytes(frameStore.byteLength);
    setFrameIntervalSteps(snapshot.frameIntervalSteps);
    displayAt(snapshot.positionMyr, true);
    sendCommand({
      type: 'loadHistory',
      requestId: requestIdRef.current,
      checkpoints: snapshot.checkpoints.map((checkpoint) =>
        checkpoint.buffer.slice(0),
      ),
      editLog: structuredClone(snapshot.editLog),
      targetStep: snapshot.completedSteps,
      totalSteps: snapshot.totalSteps,
      frameIntervalSteps: snapshot.frameIntervalSteps,
      process: { ...snapshot.initialProcess },
      initParams: {
        seed: snapshot.seed,
        subdivision: snapshot.subdivision,
        initialConfig: structuredClone(snapshot.initialConfig),
        dtMyr: snapshot.dtMyr,
        radiusKm: snapshot.radiusKm ?? snapshot.initialConfig.planet.radiusKm,
        seaLevelM: snapshot.seaLevelM ?? PLANET_DEFAULTS.seaLevelM,
        manualCrustLayer: snapshot.manualCrustLayer,
        manualInitial: snapshot.manualInitial,
      },
    });
  };
  applySnapshotRef.current = applySnapshot;

  /** Restores a snapshot, re-initialising the worker first
   * when the subdivision differs from the current run. */
  const restoreSnapshot = (snapshot: HistorySnapshot): void => {
    const currentWorld = worldRef.current;
    if (
      currentWorld !== null &&
      currentWorld.subdivision === snapshot.subdivision
    ) {
      applySnapshot(snapshot);
      return;
    }
    pendingLoadRef.current = snapshot;
    setRequest(
      makeRequest(
        request.generation + 1,
        snapshot.subdivision,
        snapshot.seed,
        snapshot.initialConfig.initial.crust,
        snapshot.initialConfig.initial.plates,
        snapshot.initialConfig.initial.motion,
        snapshot.initialProcess,
        snapshot.durationMyr,
        snapshot.frameBudgetBytes,
        {
          planet: snapshot.initialConfig.planet,
          checkpointMemoryBudgetBytes: snapshot.checkpointBudgetBytes,
          dtMyr: snapshot.dtMyr,
          radiusKm: snapshot.radiusKm ?? snapshot.initialConfig.planet.radiusKm,
          seaLevelM: snapshot.seaLevelM,
          crustMode: snapshot.crustMode,
          manualCrustLayer: snapshot.manualCrustLayer,
          manualInitial: snapshot.manualInitial,
        },
      ),
    );
  };

  const handleResumeFromHere = (): void => {
    const currentWorld = worldRef.current;
    if (currentWorld === null) return;
    const step = Math.round(positionRef.current / currentWorld.dtMyr);
    const discardedSteps = completedStepsRef.current - step;
    if (
      discardedSteps > 0 &&
      !window.confirm(
        `${step} ステップより後の履歴 ${discardedSteps} ステップ分（フレーム・チェックポイント・イベント）を破棄して、ここから再開します。編集ログ ${editLogRef.current.length} 件は残り、再計算で再適用されます。よろしいですか？`,
      )
    ) {
      return;
    }
    playingRef.current = false;
    setIsPlaying(false);
    sendCommand({
      type: 'resumeFrom',
      requestId: requestIdRef.current,
      step,
    });
  };

  // Inactive branches are parked in IndexedDB (thinned to
  // the storage budgets); only summaries stay in memory.
  // Persisting first means a quota failure aborts the
  // branch/switch with the running state untouched.
  const handleBranch = (): void => {
    const currentWorld = worldRef.current;
    const meta = historyMetaRef.current;
    if (currentWorld === null || meta === null) return;
    const step = Math.round(positionRef.current / currentWorld.dtMyr);
    sendCommand({ type: 'pause', requestId: requestIdRef.current });
    setStorageMessage('分岐を保存中…');
    void (async () => {
      const keptId = `branch-${Date.now()}-${branchCounterRef.current}`;
      const kept = await snapshotCurrentAsync(keptId, meta.name, 'branch');
      if (kept === null) return;
      const result = await saveHistory(kept);
      branchCounterRef.current += 1;
      const branchName = `分岐${branchCounterRef.current}`;
      setBranches((current) => [
        ...current.filter((branch) => branch.id !== kept.id),
        branchSummary(kept, result.byteLength),
      ]);
      historyMetaRef.current = {
        ...meta,
        id: `branch-${Date.now()}-${branchCounterRef.current}-active`,
        name: branchName,
      };
      setActiveHistoryName(branchName);
      playingRef.current = false;
      setIsPlaying(false);
      // The new branch continues from the current position;
      // the kept history retains the full original timeline
      // in IndexedDB.
      sendCommand({
        type: 'resumeFrom',
        requestId: requestIdRef.current,
        step,
      });
      setStorageMessage(
        `${kept.name} を残し、${branchName} として ${step} ステップから続けます`,
      );
    })().catch((caught: unknown) => {
      setStorageMessage(
        caught instanceof Error ? caught.message : String(caught),
      );
    });
  };

  const handleSwitchBranch = (target: HistorySummary): void => {
    const meta = historyMetaRef.current;
    if (meta === null) return;
    sendCommand({ type: 'pause', requestId: requestIdRef.current });
    setStorageMessage('履歴を切り替え中…');
    void (async () => {
      const currentId = `branch-${Date.now()}-switch`;
      const current = await snapshotCurrentAsync(
        currentId,
        meta.name,
        'branch',
      );
      if (current === null) return;
      const result = await saveHistory(current);
      const snapshot = await loadHistory(target.id);
      // The target becomes active; its parked record is now
      // redundant (switching away re-parks it).
      await deleteHistory(target.id).catch(() => {});
      setBranches((branchesNow) => [
        ...branchesNow.filter((branch) => branch.id !== target.id),
        branchSummary(current, result.byteLength),
      ]);
      restoreSnapshot(snapshot);
      setStorageMessage(`「${target.name}」に切り替えました`);
    })().catch((caught: unknown) => {
      setStorageMessage(
        caught instanceof Error ? caught.message : String(caught),
      );
    });
  };

  const handleDeleteBranch = (summary: HistorySummary): void => {
    if (!window.confirm(`分岐「${summary.name}」を削除しますか？`)) return;
    deleteHistory(summary.id)
      .then(() => {
        setBranches((current) =>
          current.filter((branch) => branch.id !== summary.id),
        );
        setStorageMessage(`分岐「${summary.name}」を削除しました`);
      })
      .catch((caught: unknown) => {
        setStorageMessage(
          caught instanceof Error ? caught.message : String(caught),
        );
      });
  };

  const refreshSavedHistories = useCallback((): void => {
    listHistories()
      .then((summaries) => {
        setSavedHistories(
          summaries.filter((summary) => summary.kind === 'saved'),
        );
        // Parked branches survive reloads; restore the list
        // (excluding the active history if it was parked).
        setBranches(
          summaries.filter(
            (summary) =>
              summary.kind === 'branch' &&
              summary.id !== historyMetaRef.current?.id,
          ),
        );
      })
      .catch((caught: unknown) => {
        setStorageMessage(
          caught instanceof Error ? caught.message : String(caught),
        );
      });
  }, []);

  useEffect(() => {
    refreshSavedHistories();
  }, [refreshSavedHistories]);

  const handleSaveHistory = (): void => {
    const meta = historyMetaRef.current;
    if (meta === null) return;
    setStorageMessage('保存中…');
    void (async () => {
      const snapshot = await snapshotCurrentAsync(meta.id, meta.name, 'saved');
      if (snapshot === null) return;
      const result = await saveHistory(snapshot);
      setStorageMessage(
        `保存しました（${(result.byteLength / PLAYBACK_DEFAULTS.bytesPerMegabyte).toFixed(1)} MB、フレーム${result.storedFrames}件・チェックポイント${result.storedCheckpoints}件${result.thinnedFrames || result.thinnedCheckpoints ? '、容量のため間引きあり' : ''}）`,
      );
      refreshSavedHistories();
    })().catch((caught: unknown) => {
      setStorageMessage(
        caught instanceof Error ? caught.message : String(caught),
      );
    });
  };

  const handleRestoreHistory = (summary: HistorySummary): void => {
    if (
      !confirmDiscard(
        `保存「${summary.name}」の復元`,
        '分岐・他の保存した履歴と自動保存は残ります。',
      )
    ) {
      return;
    }
    loadHistory(summary.id)
      .then((snapshot) => {
        restoreSnapshot(snapshot);
        setStorageMessage(`「${summary.name}」を復元しました`);
      })
      .catch((caught: unknown) => {
        // Corrupt/quota errors land here; running state is
        // untouched because nothing was applied yet.
        setStorageMessage(
          caught instanceof Error ? caught.message : String(caught),
        );
      });
  };

  const handleDeleteHistory = (summary: HistorySummary): void => {
    if (!window.confirm(`保存「${summary.name}」を削除しますか？`)) return;
    deleteHistory(summary.id)
      .then(() => {
        setStorageMessage(`「${summary.name}」を削除しました`);
        refreshSavedHistories();
      })
      .catch((caught: unknown) => {
        setStorageMessage(
          caught instanceof Error ? caught.message : String(caught),
        );
      });
  };

  const handleEventJump = (event: SimEventRecord): void => {
    seekTo(event.timeMyr);
    const [x, y, z] = event.position;
    const latitude = (Math.asin(Math.max(-1, Math.min(1, z))) * 180) / Math.PI;
    const longitude = (Math.atan2(y, x) * 180) / Math.PI;
    if (viewModeRef.current === '3d') {
      globeRef.current?.focusOn(latitude, longitude);
    } else {
      setCenterLatitude(latitude);
      setCenterLongitude(longitude);
      mapRef.current?.setCenter(latitude, longitude);
    }
    setStorageMessage(
      `${EVENT_LABELS[event.type] ?? 'イベント'} ${event.timeMyr.toFixed(0)} Myr（プレート ${event.plateA}・${event.plateB}）`,
    );
  };

  const handlePlateOmegaEdit = (): void => {
    const currentWorld = worldRef.current;
    if (currentWorld === null) return;
    const index = currentWorld.frameStore.indexAtOrBefore(positionRef.current);
    const frame = index >= 0 ? currentWorld.frameStore.frameAt(index) : null;
    if (frame === null) return;
    const slot = frame.plateIds.indexOf(omegaPlateId);
    if (slot < 0 || frame.plateActive[slot] !== 1) {
      setStorageMessage(
        `プレート ${omegaPlateId} は現在のフレームにありません`,
      );
      return;
    }
    sendCommand({
      type: 'edit',
      requestId: requestIdRef.current,
      edit: {
        kind: 'plateOmega',
        plateId: omegaPlateId,
        omega: [
          frame.omega[slot * 3]! * omegaFactor,
          frame.omega[slot * 3 + 1]! * omegaFactor,
          frame.omega[slot * 3 + 2]! * omegaFactor,
        ],
      },
    });
    setStorageMessage(
      `プレート ${omegaPlateId} のωを ${omegaFactor} 倍にしました（編集ログに記録）`,
    );
  };

  // ---- M7 stage A: project files, autosave, exports ----

  const currentView = (): Record<string, unknown> => ({
    mode: viewMode,
    layer,
    projection,
    exaggeration,
    centerLatitudeDeg: centerLatitude,
    centerLongitudeDeg: centerLongitude,
    overlays: { ...overlays },
  });

  /**
   * Initial-state layers from the retained step-0 frame
   * (spec 9.2 layers): the large arrays a future manual
   * edit (stage B/C) starts from. Cached per frame so
   * autosave does not re-deflate on every edit.
   */
  const initialLayers = (): Record<string, LayerData> | undefined => {
    const frame = worldRef.current?.frameStore.first ?? null;
    if (frame === null || frame.step !== 0) return undefined;
    if (layersCacheRef.current?.frame === frame) {
      return layersCacheRef.current.layers;
    }
    const cellCount = frame.elevationM.length;
    const plateId = new Uint16Array(cellCount);
    const crustType = new Uint8Array(cellCount);
    for (let cell = 0; cell < cellCount; cell += 1) {
      plateId[cell] = frame.plateIds[frame.plateIndex[cell]!]!;
      crustType[cell] = frame.packedTypes[cell]! & 1;
    }
    const layers = {
      initialElevationM: encodeLayer(frame.elevationM),
      initialPlateId: encodeLayer(plateId),
      initialCrustType: encodeLayer(crustType),
    };
    layersCacheRef.current = { frame, layers };
    return layers;
  };

  /**
   * The project describing the current run (or, before any
   * generation, the current form settings). When a history
   * is active its initial config/process are authoritative:
   * sliders moved since generation belong to the next run,
   * and later process changes are already in the edit log.
   */
  const buildCurrentProject = (): ProjectFile => {
    const currentWorld = worldRef.current;
    const meta = historyMetaRef.current;
    if (currentWorld !== null && meta !== null) {
      return buildProject({
        name: projectName,
        seed: currentWorld.seed,
        subdivision: currentWorld.subdivision,
        initialConfig: meta.initialConfig,
        initialProcess: meta.initialProcess,
        durationMyr: currentWorld.durationMyr,
        dtMyr: meta.dtMyr,
        radiusKm: meta.radiusKm,
        seaLevelM: meta.seaLevelM,
        frameMemoryBudgetBytes: meta.frameBudgetBytes,
        checkpointMemoryBudgetBytes: meta.checkpointBudgetBytes,
        editLog: editLogRef.current,
        positionMyr: positionRef.current,
        completedSteps: completedStepsRef.current,
        view: currentView(),
        // Preserved layers survive a load -> save round trip
        // verbatim; only a changed initial state regenerates
        // the known snapshot layers (custom layers merge).
        layers: layersDirtyRef.current ? initialLayers() : undefined,
        crustMode: meta.crustMode,
        manualInitial: meta.manualInitial,
        preserveFrom: preservedProjectRef.current,
      });
    }
    return buildProject({
      name: projectName,
      seed: seedIsValid ? parsedSeed : 1,
      subdivision,
      initialConfig: {
        planet: INITIAL_CONFIG.planet,
        initial: {
          crust: {
            landFraction,
            continentCount,
            sizeVariation: continentVariation,
            coastRoughness,
          },
          plates: {
            plateCountMin,
            plateCountMax,
            sizeVariation: plateVariation,
            minFraction: plateMinFraction,
            maxFraction: plateMaxFraction,
            continentIntegrity,
          },
          motion: { minSpeedCmYr, maxSpeedCmYr },
        },
      },
      initialProcess: currentProcessSettings(),
      durationMyr,
      dtMyr: SIMULATION_DEFAULTS.dtMyr,
      radiusKm: PLANET_DEFAULTS.radiusKm,
      seaLevelM: PLANET_DEFAULTS.seaLevelM,
      frameMemoryBudgetBytes: Math.round(
        frameBudgetMb * PLAYBACK_DEFAULTS.bytesPerMegabyte,
      ),
      checkpointMemoryBudgetBytes:
        PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes,
      editLog: [],
      positionMyr: 0,
      completedSteps: 0,
      view: currentView(),
      preserveFrom: preservedProjectRef.current,
    });
  };

  const refreshAutosaves = useCallback((): void => {
    listAutosaves()
      .then(setAutosaves)
      .catch(() => {
        // Autosave listing is best-effort; saving reports
        // its own errors.
      });
  }, []);

  useEffect(() => {
    refreshAutosaves();
  }, [refreshAutosaves]);

  // Autosave (spec 9.3): 2 s debounce after an edit,
  // keeping the most recent 10 versions. The first render
  // is not an edit, so it does not write a version.
  useEffect(() => {
    if (autosaverRef.current === null) {
      autosaverRef.current = new DebouncedAutosaver({
        onSaved: (record) => {
          setLastAutosaveAt(record.savedAt);
          refreshAutosaves();
        },
        onError: (error) => setIoMessage(error.message),
      });
    }
    if (!autosaveStartedRef.current) {
      autosaveStartedRef.current = true;
      return;
    }
    autosaverRef.current.schedule(() => buildCurrentProject());
    // buildCurrentProject reads the states listed below.
  }, [
    projectName,
    seedText,
    subdivision,
    landFraction,
    continentCount,
    continentVariation,
    coastRoughness,
    plateCountMin,
    plateCountMax,
    plateVariation,
    plateMinFraction,
    plateMaxFraction,
    continentIntegrity,
    minSpeedCmYr,
    maxSpeedCmYr,
    durationMyr,
    frameBudgetMb,
    motionAlpha,
    motionTau,
    seaLevelMode,
    eventToggles,
    volcanoEnabled,
    erosionEnabled,
    erosionCoefficientK,
    hotspotCount,
    hotspotSeed,
    editLogCount,
    shapeLockedIds,
    velocityLockedIds,
    crustLockVersion,
    viewMode,
    layer,
    projection,
    exaggeration,
    refreshAutosaves,
  ]);

  const applyParsedProject = (parsed: ParsedProject): void => {
    const { runtime } = parsed;
    preservedProjectRef.current = parsed.project;
    saveHandleRef.current = null;
    setProjectName(runtime.name);
    setIoWarnings(parsed.warnings);
    setSeedText(String(runtime.seed));
    setSubdivision(runtime.subdivision);
    const crust = runtime.initialConfig.initial.crust;
    setLandFraction(crust.landFraction);
    setContinentCount(crust.continentCount);
    setContinentVariation(crust.sizeVariation);
    setCoastRoughness(crust.coastRoughness);
    const plates = runtime.initialConfig.initial.plates;
    setPlateCountMin(plates.plateCountMin);
    setPlateCountMax(plates.plateCountMax);
    setPlateVariation(plates.sizeVariation);
    setPlateMinFraction(plates.minFraction);
    setPlateMaxFraction(plates.maxFraction);
    setContinentIntegrity(plates.continentIntegrity);
    const motion = runtime.initialConfig.initial.motion;
    setMinSpeedCmYr(motion.minSpeedCmYr);
    setMaxSpeedCmYr(motion.maxSpeedCmYr);
    applyProcessToUi(runtime.initialProcess);
    setDurationMyr(runtime.durationMyr);
    setFrameBudgetMb(
      runtime.frameMemoryBudgetBytes / PLAYBACK_DEFAULTS.bytesPerMegabyte,
    );
    const view = runtime.view;
    if (view.mode === '2d' || view.mode === '3d') setViewMode(view.mode);
    if (typeof view.layer === 'string') {
      setLayer(view.layer as DisplayLayer);
    }
    if (typeof view.projection === 'string') {
      setProjection(view.projection as MapProjection);
    }
    if (typeof view.exaggeration === 'number') {
      setExaggeration(view.exaggeration);
    }
    if (typeof view.centerLatitudeDeg === 'number') {
      setCenterLatitude(view.centerLatitudeDeg);
    }
    if (typeof view.centerLongitudeDeg === 'number') {
      setCenterLongitude(view.centerLongitudeDeg);
    }
    if (
      typeof view.overlays === 'object' &&
      view.overlays !== null &&
      !Array.isArray(view.overlays)
    ) {
      setOverlays({
        ...INITIAL_OVERLAYS,
        ...(view.overlays as Partial<MapOverlays>),
      });
    }
    layersDirtyRef.current = false;
    syncManualUi(runtime.initialConfig, runtime.manualInitial);
    setVelocityLockedIds(
      deriveVelocityLockedIds(runtime.manualInitial, runtime.editLog),
    );
    pendingProjectEditLogRef.current = runtime.editLog;
    pendingPositionRef.current =
      runtime.positionMyr > 0 ? runtime.positionMyr : null;
    setRequest(
      makeRequest(
        request.generation + 1,
        runtime.subdivision,
        runtime.seed,
        crust,
        plates,
        motion,
        runtime.initialProcess,
        runtime.durationMyr,
        runtime.frameMemoryBudgetBytes,
        {
          planet: runtime.initialConfig.planet,
          checkpointMemoryBudgetBytes: runtime.checkpointMemoryBudgetBytes,
          editLog: runtime.editLog,
          dtMyr: runtime.dtMyr,
          radiusKm: runtime.radiusKm,
          seaLevelM: runtime.seaLevelM,
          crustMode: runtime.crustMode,
          manualCrustLayer: runtime.manualCrustLayer,
          manualInitial: runtime.manualInitial,
        },
      ),
    );
    setIoMessage(
      `プロジェクト「${runtime.name}」を読み込みました（編集ログ ${runtime.editLog.length} 件）。「計算開始」で同じ実行を再現します。`,
    );
  };

  // Restore the saved playback position once computation
  // has reached it again after a project load.
  useEffect(() => {
    const target = pendingPositionRef.current;
    if (target !== null && computedTimeMyr >= target) {
      pendingPositionRef.current = null;
      seekTo(target);
    }
  }, [computedTimeMyr, seekTo]);

  const handleSaveProjectDownload = (): void => {
    try {
      const project = buildCurrentProject();
      downloadText(
        serializeProject(project),
        `${projectName || IO_DEFAULTS.defaultProjectName}.tectosim.json`,
      );
      setIoMessage('プロジェクトファイルをダウンロードしました');
    } catch (caught) {
      setIoMessage(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const handleSaveProjectOverwrite = (): void => {
    void (async () => {
      const project = buildCurrentProject();
      const blob = new Blob([serializeProject(project)], {
        type: 'application/json',
      });
      let handle = saveHandleRef.current;
      if (handle === null) {
        handle = await pickSaveFile(
          `${projectName || IO_DEFAULTS.defaultProjectName}.tectosim.json`,
          'tectosim project',
          { 'application/json': ['.tectosim.json', '.json'] },
        );
        if (handle === null) {
          setIoMessage(
            '上書き保存先を選べませんでした。ダウンロード保存を使ってください',
          );
          return;
        }
        saveHandleRef.current = handle;
      }
      await writeToHandle(handle, blob);
      setIoMessage(`「${handle.name}」に上書き保存しました`);
    })().catch((caught: unknown) => {
      setIoMessage(caught instanceof Error ? caught.message : String(caught));
    });
  };

  const handleOpenFile = (file: File): void => {
    if (/\.(png|jpe?g|raw)$/i.test(file.name)) {
      handleImportImage(file);
      return;
    }
    void (async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isZip = bytes.length > 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
      if (file.name.endsWith('.tectohist') || isZip) {
        // Fully validated before anything is applied, so a
        // corrupt history file leaves the running state
        // untouched.
        const imported = await importHistoryFile(bytes);
        if (
          !confirmDiscard(
            `履歴ファイル「${file.name}」の読み込み`,
            '分岐・保存した履歴と自動保存は残ります。',
          )
        ) {
          setIoMessage(
            '読み込みをキャンセルしました（現在の履歴はそのままです）',
          );
          return;
        }
        preservedProjectRef.current = imported.project;
        setProjectName(
          typeof imported.project.meta.name === 'string'
            ? imported.project.meta.name
            : imported.snapshot.name,
        );
        setIoWarnings(imported.warnings);
        if (imported.snapshot.manualCrustLayer === undefined) {
          const runtime = parseProjectValue(imported.project).runtime;
          imported.snapshot.crustMode ??= runtime.crustMode;
          imported.snapshot.manualCrustLayer = runtime.manualCrustLayer;
          imported.snapshot.manualInitial ??= runtime.manualInitial;
        }
        restoreSnapshot(imported.snapshot);
        layersDirtyRef.current = false;
        setIoMessage(
          `履歴ファイル「${file.name}」を読み込みました（${imported.snapshot.completedSteps} ステップ計算済み）`,
        );
        return;
      }
      const parsed = parseProject(new TextDecoder().decode(bytes));
      if (
        !confirmDiscard(
          `プロジェクト「${parsed.runtime.name}」の読み込み`,
          '分岐・保存した履歴と自動保存は残ります。',
        )
      ) {
        setIoMessage(
          '読み込みをキャンセルしました（現在の履歴はそのままです）',
        );
        return;
      }
      applyParsedProject(parsed);
    })().catch((caught: unknown) => {
      setIoMessage(
        `読み込めませんでした: ${caught instanceof Error ? caught.message : String(caught)}`,
      );
    });
  };

  const handleRestoreAutosave = (summary: AutosaveSummary): void => {
    loadAutosave(summary.id)
      .then((project) => {
        const parsed = parseProjectValue(project);
        if (
          !confirmDiscard(
            '自動保存の復元',
            '分岐・保存した履歴と他の自動保存は残ります。',
          )
        ) {
          setIoMessage('復元をキャンセルしました（現在の履歴はそのままです）');
          return;
        }
        applyParsedProject(parsed);
      })
      .catch((caught: unknown) => {
        setIoMessage(caught instanceof Error ? caught.message : String(caught));
      });
  };

  const handleExportHistoryFile = (): void => {
    const meta = historyMetaRef.current;
    if (meta === null) return;
    setIoMessage('履歴ファイルを書き出しています…');
    void (async () => {
      const snapshot = await snapshotCurrentAsync(meta.id, meta.name, 'saved');
      if (snapshot === null) return;
      const exported = await exportHistoryFile(
        snapshot,
        buildCurrentProject(),
        (message) => setIoMessage(message),
      );
      downloadBytes(
        exported.bytes,
        `${projectName || IO_DEFAULTS.defaultProjectName}.tectohist`,
        'application/zip',
      );
      setIoMessage(
        `履歴ファイルを書き出しました（${(exported.bytes.byteLength / PLAYBACK_DEFAULTS.bytesPerMegabyte).toFixed(1)} MB、フレーム${exported.storedFrames}件・チェックポイント${exported.storedCheckpoints}件${exported.thinnedFrames || exported.thinnedCheckpoints ? '、容量のため間引きあり' : ''}）`,
      );
    })().catch((caught: unknown) => {
      setIoMessage(caught instanceof Error ? caught.message : String(caught));
    });
  };

  const requestExportState = (step: number): Promise<ExportSnapshot> =>
    new Promise((resolve, reject) => {
      pendingExportStateRef.current = { resolve, reject };
      sendCommand({
        type: 'exportState',
        requestId: requestIdRef.current,
        step,
      });
    });

  const handleExport = (): void => {
    const currentWorld = worldRef.current;
    if (currentWorld === null || exportProgress !== null) return;
    const step = Math.round(positionRef.current / currentWorld.dtMyr);
    if (step > completedStepsRef.current) {
      setIoMessage(
        `ステップ ${step} はまだ計算されていません（計算済み ${completedStepsRef.current}）`,
      );
      return;
    }
    const signal = { cancelled: false };
    exportSignalRef.current = signal;
    const control: ExportControl = {
      signal,
      onProgress: (fraction, message) =>
        setExportProgress({ fraction: 0.5 + fraction / 2, message }),
    };
    setExportProgress({ fraction: 0, message: '書き出しを準備しています' });
    void (async () => {
      const snapshot = await requestExportState(step);
      const grid = currentWorld.grid;
      const baseName = `${projectName || IO_DEFAULTS.defaultProjectName}-step${step}`;
      const raster = {
        width: Math.min(
          PARAMETER_RANGES.exportImageWidth.max,
          Math.max(2, Math.round(exportWidth) || 2),
        ),
        height: Math.min(
          PARAMETER_RANGES.exportImageHeight.max,
          Math.max(2, Math.round(exportHeight) || 2),
        ),
      };
      if (exportFormat === 'png16' || exportFormat === 'png16-reimport') {
        const reimport = exportFormat === 'png16-reimport';
        const { png, metadata } = await exportHeightmapPng16(
          grid,
          snapshot,
          {
            ...raster,
            elevationMinM: exportElevationMin,
            elevationMaxM: exportElevationMax,
            source: reimport ? 'base' : 'elevation',
          },
          control,
        );
        const suffix = reimport ? 'heightmap-reimport' : 'heightmap';
        downloadBytes(png, `${baseName}-${suffix}.png`, 'image/png');
        downloadText(
          `${JSON.stringify(metadata, null, 2)}\n`,
          `${baseName}-${suffix}.json`,
        );
      } else if (
        exportFormat === 'raw-int16' ||
        exportFormat === 'raw-float32'
      ) {
        const { raw, metadata } = await exportHeightmapRaw(
          grid,
          snapshot,
          {
            ...raster,
            dataType: exportFormat === 'raw-int16' ? 'int16' : 'float32',
          },
          control,
        );
        downloadBytes(
          raw,
          `${baseName}-heightmap.raw`,
          'application/octet-stream',
        );
        downloadText(
          `${JSON.stringify(metadata, null, 2)}\n`,
          `${baseName}-heightmap.json`,
        );
      } else if (
        exportFormat === 'color-png' ||
        exportFormat === 'color-jpeg'
      ) {
        const { rgba, png } = await exportColorImage(
          grid,
          snapshot,
          {
            ...raster,
            layer: exportLayer,
            projection: exportProjection,
            centerLatitudeDeg: centerLatitude,
            centerLongitudeDeg: centerLongitude,
          },
          control,
        );
        if (exportFormat === 'color-png') {
          downloadBytes(png, `${baseName}-${exportLayer}.png`, 'image/png');
        } else {
          const canvas = document.createElement('canvas');
          canvas.width = raster.width;
          canvas.height = raster.height;
          const context = canvas.getContext('2d');
          if (context === null) throw new Error('canvasが使えません');
          context.putImageData(
            new ImageData(rgba, raster.width, raster.height),
            0,
            0,
          );
          const blob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, 'image/jpeg', 0.92),
          );
          if (blob === null) throw new Error('JPEGを生成できませんでした');
          downloadBytes(
            new Uint8Array(await blob.arrayBuffer()),
            `${baseName}-${exportLayer}.jpg`,
            'image/jpeg',
          );
        }
      } else if (exportFormat === 'glb') {
        const glb = await exportGlb(grid, snapshot, { exaggeration }, control);
        downloadBytes(glb, `${baseName}.glb`, 'model/gltf-binary');
      } else if (exportFormat === 'obj') {
        const obj = await exportObj(grid, snapshot, { exaggeration }, control);
        downloadText(obj, `${baseName}.obj`, 'text/plain');
      } else if (exportFormat === 'cells-csv') {
        downloadText(
          await exportCellsCsv(grid, snapshot, control),
          `${baseName}-cells.csv`,
          'text/csv',
        );
      } else if (exportFormat === 'cells-json') {
        downloadText(
          await exportCellsJson(grid, snapshot, control),
          `${baseName}-cells.json`,
        );
      } else {
        downloadText(
          await exportPlateInfoJson(
            grid,
            snapshot,
            currentWorld.frameStore.allFrames(),
            eventsRef.current,
            control,
          ),
          `${baseName}-plates.json`,
        );
      }
      setIoMessage(
        `${EXPORT_FORMAT_LABELS[exportFormat]}を書き出しました（ステップ ${step}、${snapshot.timeMyr.toFixed(0)} Myr）`,
      );
    })()
      .catch((caught: unknown) => {
        setIoMessage(
          caught instanceof ExportCancelledError
            ? '書き出しを中止しました'
            : `書き出しに失敗しました: ${caught instanceof Error ? caught.message : String(caught)}`,
        );
      })
      .finally(() => setExportProgress(null));
  };

  const handleCancelExport = (): void => {
    exportSignalRef.current.cancelled = true;
    sendCommand({ type: 'cancelExport', requestId: requestIdRef.current });
  };

  // Debug/verification hook for browser checks.
  useEffect(() => {
    const hook = {
      getState: () => ({
        completedSteps: completedStepsRef.current,
        positionMyr: positionRef.current,
        computeStatus: computeStatusRef.current,
        events: eventsRef.current.length,
        editLog: editLogRef.current.length,
        checkpoints: checkpointCount,
        branches: branches.length,
        activeHistoryName,
        projectName,
        autosaves: autosaves.length,
        exporting: exportProgress !== null,
        ioMessage,
        canUndo,
        canRedo,
        paintTool,
        recomputing: recomputeProgress !== null,
      }),
    };
    (window as unknown as { __tectosim?: typeof hook }).__tectosim = hook;
  }, [
    branches,
    activeHistoryName,
    checkpointCount,
    projectName,
    autosaves,
    exportProgress,
    ioMessage,
    canUndo,
    canRedo,
    paintTool,
    recomputeProgress,
  ]);

  keyboardActionRef.current = {
    playPause: handlePlayPause,
    frameStep: handleFrameStep,
    speedStep: (direction) =>
      handleSpeedChange(speed * (direction > 0 ? 2 : 0.5)),
    setViewMode,
  };

  // Manual initial tools act on step 0 only (spec 4.5):
  // ID painting and crust-lock painting edit drafts that
  // the apply buttons turn into a regenerated initial
  // state; seed/pole clicks fill the forms.
  manualToolActionRef.current = (center, phase) => {
    const currentWorld = worldRef.current;
    if (currentWorld === null) return;
    const latDeg =
      (Math.asin(Math.min(1, Math.max(-1, center[2]))) * 180) / Math.PI;
    const lonDeg = (Math.atan2(center[1], center[0]) * 180) / Math.PI;
    if (paintTool === 'seedPoint') {
      if (phase !== 'start') return;
      if (manualSeeds.length === 0) {
        setManualSeeds([{ latDeg, lonDeg, weight: 1 }]);
        setSelectedSeed(0);
      } else {
        setManualSeeds(
          manualSeeds.map((seed, index) =>
            index === selectedSeed ? { ...seed, latDeg, lonDeg } : seed,
          ),
        );
      }
      return;
    }
    if (paintTool === 'polePoint') {
      if (phase !== 'start') return;
      setPoleLatDeg(Math.round(latDeg * 10) / 10);
      setPoleLonDeg(Math.round(lonDeg * 10) / 10);
      return;
    }
    if (phase === 'end') return;
    const grid = currentWorld.grid;
    const radiusKm =
      historyMetaRef.current?.radiusKm ?? PLANET_DEFAULTS.radiusKm;
    const cosRadius = Math.cos(brushRadiusKm / radiusKm);
    const withinBrush = (cell: number): boolean =>
      grid.positions[cell * 3]! * center[0] +
        grid.positions[cell * 3 + 1]! * center[1] +
        grid.positions[cell * 3 + 2]! * center[2] >=
      cosRadius;
    if (paintTool === 'plateId') {
      if (idDraftRef.current === null) {
        idDraftRef.current = step0PlateIds();
        if (idDraftRef.current === null) return;
      }
      const draft = idDraftRef.current;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (withinBrush(cell)) draft[cell] = plateIdTarget;
      }
      setIdDraftVersion((version) => version + 1);
      return;
    }
    if (paintTool === 'crustLock') {
      const frame = step0Frame();
      if (frame === null) return;
      if (crustLockDraftRef.current === null) {
        crustLockDraftRef.current = {
          mask: new Uint8Array(grid.cellCount),
          elevationM: new Int16Array(grid.cellCount),
        };
      }
      const draft = crustLockDraftRef.current;
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        if (!withinBrush(cell)) continue;
        draft.mask[cell] = 1;
        draft.elevationM[cell] = frame.elevationM[cell]!;
      }
      setCrustLockVersion((version) => version + 1);
    }
  };

  const generationWarnings = validateGenerationSettings({
    crust: {
      landFraction,
      continentCount,
      sizeVariation: continentVariation,
      coastRoughness,
    },
    plates: {
      plateCountMin,
      plateCountMax,
      sizeVariation: plateVariation,
      minFraction: plateMinFraction,
      maxFraction: plateMaxFraction,
      continentIntegrity,
      manualSeeds,
    },
    motion: { minSpeedCmYr, maxSpeedCmYr, manualMotion },
    manualPlateCount:
      idDraftRef.current === null
        ? undefined
        : idDraftRef.current.reduce((max, id) => Math.max(max, id), 0) + 1,
    shapeLockedPlateIds: shapeLockedIds,
    velocityLockedPlateIds: velocityLockedIds,
    crustLockCellCount:
      crustLockDraftRef.current === null
        ? undefined
        : crustLockDraftRef.current.mask.reduce((sum, value) => sum + value, 0),
  });
  const rows = plateRows();
  void idDraftVersion;
  void crustLockVersion;

  const activeCell =
    world !== null && selectedCell !== null
      ? {
          latitude: (world.grid.lat[selectedCell]! * 180) / Math.PI,
          longitude: (world.grid.lon[selectedCell]! * 180) / Math.PI,
          elevation:
            world.display.elevationM[selectedCell]! -
            (world.display.seaLevelM ?? 0),
          seaLevel: world.display.seaLevelM ?? 0,
          plate: world.display.plateId[selectedCell]!,
          crust: world.display.crustType[selectedCell] === 1 ? '大陸' : '海洋',
          boundary: world.display.boundaryType[selectedCell]!,
        }
      : null;

  return (
    <main
      className="globe-app"
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const file = event.dataTransfer.files?.[0];
        if (file) handleOpenFile(file);
      }}
    >
      {dragOver && (
        <div className="drop-overlay" aria-hidden="true">
          プロジェクト／履歴／画像ファイルをドロップして開く・取り込む
        </div>
      )}
      <div
        className={`viewer-surface ${viewMode === '3d' ? 'viewer-active' : 'viewer-hidden'}`}
        ref={globeContainerRef}
        aria-hidden={viewMode !== '3d'}
      />
      <div
        className={`viewer-surface ${viewMode === '2d' ? 'viewer-active' : 'viewer-hidden'}`}
        ref={mapContainerRef}
        aria-hidden={viewMode !== '2d'}
      />
      {!allHidden && (
        <header className="top-bar">
          <div className="top-bar-title">
            <strong>TectoSim</strong>
            <span className="top-bar-status" role="status">
              {projectName}
              {world
                ? ` · seed ${world.seed} · n=${world.grid.n}`
                : ' · 準備中'}
              {` · ${fps === null ? '--' : fps} FPS`}
            </span>
          </div>
          <div className="top-bar-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => fileInputRef.current?.click()}
            >
              開く
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={handleSaveProjectDownload}
            >
              保存
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => openPanelTab('file')}
            >
              書き出し
            </button>
            <div className="view-switch" role="group" aria-label="表示モード">
              <button
                type="button"
                className={viewMode === '3d' ? 'selected' : ''}
                aria-pressed={viewMode === '3d'}
                onClick={() => setViewMode('3d')}
              >
                3D
              </button>
              <button
                type="button"
                className={viewMode === '2d' ? 'selected' : ''}
                aria-pressed={viewMode === '2d'}
                onClick={() => setViewMode('2d')}
              >
                2D
              </button>
            </div>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setAllHidden(true)}
            >
              パネルを隠す H
            </button>
          </div>
        </header>
      )}

      {allHidden && (
        <button
          type="button"
          className="restore-panels-button"
          onClick={() => setAllHidden(false)}
        >
          ≡ パネルを表示 H
        </button>
      )}

      {!allHidden && (
        <nav className="panel-tabs" aria-label="パネル">
          {PANEL_TABS.map(({ id, label }) => (
            <button
              type="button"
              key={id}
              className={panelTab === id ? 'selected' : ''}
              aria-pressed={panelTab === id}
              onClick={() =>
                panelTab === id ? setPanelTab(null) : openPanelTab(id)
              }
            >
              {label}
            </button>
          ))}
        </nav>
      )}

      {!allHidden && panelTab !== null && (
        <aside className="control-panel" aria-label={PANEL_TITLES[panelTab]}>
          <div className="panel-header">
            <h1>{PANEL_TITLES[panelTab]}</h1>
            <button
              type="button"
              className="secondary-button panel-close"
              aria-label="左パネルを閉じる (L)"
              onClick={() => setPanelTab(null)}
            >
              ‹ L
            </button>
          </div>
          <div className="panel-scroll">
            {panelTab === 'generate' && (
              <>
                <section
                  className="generation-section"
                  aria-label="初期状態の自動生成"
                >
                  <div className="section-heading">
                    <h2>初期状態</h2>
                    <span>
                      {isGenerating ? '生成中…' : world ? '生成済み' : '未生成'}
                    </span>
                  </div>
                  <label className="compact-field">
                    <span>細分割 n</span>
                    <select
                      value={subdivision}
                      onChange={(event) =>
                        setSubdivision(Number(event.target.value))
                      }
                    >
                      <option value={6}>6 · 40,962 セル</option>
                      <option value={7}>7 · 163,842 セル</option>
                      <option value={8}>8 · 655,362 セル</option>
                    </select>
                  </label>
                  <label className="compact-field seed-field">
                    <span>シード</span>
                    <div className="seed-input-row">
                      <input
                        type="number"
                        min="0"
                        max="4294967295"
                        step="1"
                        value={seedText}
                        aria-invalid={!seedIsValid}
                        onChange={(event) => setSeedText(event.target.value)}
                      />
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={handleRerollSeed}
                      >
                        再抽選
                      </button>
                    </div>
                  </label>

                  <label className="compact-field preset-field">
                    <span>プリセット</span>
                    <div className="seed-input-row">
                      <select
                        value={presetId}
                        onChange={(event) =>
                          setPresetId(event.target.value as PresetId)
                        }
                      >
                        {(Object.keys(PRESET_DEFAULTS) as PresetId[]).map(
                          (id) => (
                            <option key={id} value={id}>
                              {PRESET_DEFAULTS[id].label}
                            </option>
                          ),
                        )}
                      </select>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={handleApplyPreset}
                      >
                        フォームへ反映
                      </button>
                    </div>
                  </label>

                  <div
                    className="settings-tabs"
                    role="tablist"
                    aria-label="自動生成レイヤー"
                  >
                    {(Object.keys(TAB_LABELS) as SettingsTab[]).map((item) => (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab === item}
                        className={tab === item ? 'selected' : ''}
                        key={item}
                        onClick={() => setTab(item)}
                      >
                        {TAB_LABELS[item]}
                      </button>
                    ))}
                  </div>
                  <div className="mode-indicators">
                    <span className="mode-auto">自動</span>
                    <span className="mode-manual">
                      地殻・プレート形状・運動とも手動指定可
                    </span>
                  </div>

                  <div className="tab-content">
                    {tab === 'crust' && (
                      <>
                        <Slider
                          label="陸地比率"
                          min={PARAMETER_RANGES.landFraction.min}
                          max={PARAMETER_RANGES.landFraction.max}
                          step={0.01}
                          value={landFraction}
                          formatValue={(value) => `${Math.round(value * 100)}%`}
                          onChange={setLandFraction}
                        />
                        <Slider
                          label="大陸の数"
                          min={PARAMETER_RANGES.continentCount.min}
                          max={PARAMETER_RANGES.continentCount.max}
                          step={1}
                          value={continentCount}
                          onChange={setContinentCount}
                        />
                        <Slider
                          label="大陸サイズのばらつき"
                          min={PARAMETER_RANGES.crustVariation.min}
                          max={PARAMETER_RANGES.crustVariation.max}
                          step={0.01}
                          value={continentVariation}
                          onChange={setContinentVariation}
                        />
                        <Slider
                          label="海岸線の粗さ"
                          min={PARAMETER_RANGES.crustVariation.min}
                          max={PARAMETER_RANGES.crustVariation.max}
                          step={0.01}
                          value={coastRoughness}
                          onChange={setCoastRoughness}
                        />
                      </>
                    )}
                    {tab === 'plates' && (
                      <>
                        <Slider
                          label="プレート数の最小"
                          min={PARAMETER_RANGES.plateCount.min}
                          max={Math.min(
                            PARAMETER_RANGES.plateCount.max,
                            plateCountMax,
                          )}
                          step={1}
                          value={plateCountMin}
                          onChange={setPlateCountMin}
                        />
                        <Slider
                          label="プレート数の最大"
                          min={Math.max(
                            PARAMETER_RANGES.plateCount.min,
                            plateCountMin,
                          )}
                          max={PARAMETER_RANGES.plateCount.max}
                          step={1}
                          value={plateCountMax}
                          onChange={setPlateCountMax}
                        />
                        <Slider
                          label="サイズのばらつき σ"
                          min={PARAMETER_RANGES.plateSizeVariation.min}
                          max={PARAMETER_RANGES.plateSizeVariation.max}
                          step={0.05}
                          value={plateVariation}
                          onChange={setPlateVariation}
                        />
                        <Slider
                          label="最小面積比"
                          min={PARAMETER_RANGES.plateMinFraction.min}
                          max={Math.min(
                            PARAMETER_RANGES.plateMinFraction.max,
                            1 / plateCountMax,
                          )}
                          step={0.005}
                          value={plateMinFraction}
                          onChange={setPlateMinFraction}
                        />
                        <Slider
                          label="大陸の一体性"
                          min={PARAMETER_RANGES.continentIntegrity.min}
                          max={PARAMETER_RANGES.continentIntegrity.max}
                          step={0.05}
                          value={continentIntegrity}
                          formatValue={(value) => `${Math.round(value * 100)}%`}
                          onChange={setContinentIntegrity}
                        />
                        <Slider
                          label="最大面積比"
                          min={Math.max(
                            PARAMETER_RANGES.plateMaxFraction.min,
                            1 / plateCountMin,
                          )}
                          max={PARAMETER_RANGES.plateMaxFraction.max}
                          step={0.01}
                          value={plateMaxFraction}
                          onChange={setPlateMaxFraction}
                        />
                      </>
                    )}
                    {tab === 'motion' && (
                      <>
                        <Slider
                          label="最小表面速度"
                          min={PARAMETER_RANGES.plateSpeed.min}
                          max={maxSpeedCmYr}
                          step={0.1}
                          value={minSpeedCmYr}
                          unit=" cm/yr"
                          onChange={setMinSpeedCmYr}
                        />
                        <Slider
                          label="最大表面速度"
                          min={minSpeedCmYr}
                          max={PARAMETER_RANGES.plateSpeed.max}
                          step={0.1}
                          value={maxSpeedCmYr}
                          unit=" cm/yr"
                          onChange={setMaxSpeedCmYr}
                        />
                        <p className="field-note">
                          極は球面上で一様に選び、速度は対数一様で抽選します。
                        </p>
                      </>
                    )}
                  </div>
                  {generationWarnings.length > 0 && (
                    <div className="validation-warnings" role="alert">
                      <strong>実行前検証</strong>
                      <ul>
                        {generationWarnings.map((warning) => (
                          <li key={warning}>{warning}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <button
                    type="button"
                    className="generate-button panel-fixed-action"
                    disabled={
                      !seedIsValid ||
                      !durationIsValid ||
                      !frameBudgetIsValid ||
                      isGenerating
                    }
                    onClick={handleGenerate}
                  >
                    {isGenerating ? '生成中…' : '初期状態を生成'}
                  </button>
                </section>
              </>
            )}
            {panelTab === 'edit' && (
              <>
                <section
                  className="simulation-section"
                  aria-label="プレート手動指定・ロックと再生成"
                >
                  <div className="section-heading">
                    <h2>道具と設定</h2>
                  </div>
                  <div
                    className="tool-buttons"
                    role="group"
                    aria-label="手描き道具"
                  >
                    <button
                      type="button"
                      className={
                        paintTool === 'elevation' || paintTool === 'crustType'
                          ? 'selected'
                          : ''
                      }
                      aria-pressed={
                        paintTool === 'elevation' || paintTool === 'crustType'
                      }
                      onClick={() => setPaintTool(brushContent)}
                    >
                      ブラシ
                    </button>
                    {(
                      [
                        ['eraser', '消しゴム'],
                        ['fill', '塗りつぶし'],
                        ['smooth', '平滑化'],
                        ['select', '選択'],
                      ] as const
                    ).map(([tool, label]) => (
                      <button
                        type="button"
                        key={tool}
                        className={paintTool === tool ? 'selected' : ''}
                        aria-pressed={paintTool === tool}
                        onClick={() => setPaintTool(tool)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {(paintTool === 'elevation' || paintTool === 'crustType') && (
                    <>
                      <h3>塗る内容</h3>
                      <div
                        className="tool-buttons"
                        role="group"
                        aria-label="塗る内容"
                      >
                        <button
                          type="button"
                          className={
                            paintTool === 'elevation' ? 'selected' : ''
                          }
                          aria-pressed={paintTool === 'elevation'}
                          onClick={() => {
                            setBrushContent('elevation');
                            setPaintTool('elevation');
                          }}
                        >
                          標高
                        </button>
                        <button
                          type="button"
                          className={
                            paintTool === 'crustType' ? 'selected' : ''
                          }
                          aria-pressed={paintTool === 'crustType'}
                          onClick={() => {
                            setBrushContent('crustType');
                            setPaintTool('crustType');
                          }}
                        >
                          地殻タイプ
                        </button>
                      </div>
                    </>
                  )}
                  {paintTool !== 'select' &&
                    paintTool !== 'plateId' &&
                    paintTool !== 'crustLock' &&
                    paintTool !== 'seedPoint' &&
                    paintTool !== 'polePoint' && (
                      <>
                        <h3>道具の設定</h3>
                        {paintTool !== 'fill' && (
                          <Slider
                            label="半径"
                            min={PARAMETER_RANGES.brushRadiusKm.min}
                            max={PARAMETER_RANGES.brushRadiusKm.max}
                            step={10}
                            value={brushRadiusKm}
                            unit=" km"
                            onChange={setBrushRadiusKm}
                          />
                        )}
                        <Slider
                          label="強さ"
                          min={PARAMETER_RANGES.brushStrength.min}
                          max={PARAMETER_RANGES.brushStrength.max}
                          step={0.05}
                          value={brushStrength}
                          formatValue={(value) => `${Math.round(value * 100)}%`}
                          onChange={setBrushStrength}
                        />
                        {paintTool === 'fill' && (
                          <label className="compact-field">
                            <span>塗りつぶす属性</span>
                            <select
                              value={fillAttribute}
                              onChange={(event) =>
                                setFillAttribute(
                                  event.target.value as
                                    'elevation' | 'crustType',
                                )
                              }
                            >
                              <option value="crustType">地殻タイプ</option>
                              <option value="elevation">標高</option>
                            </select>
                          </label>
                        )}
                        {(paintTool === 'elevation' ||
                          (paintTool === 'fill' &&
                            fillAttribute === 'elevation')) && (
                          <Slider
                            label="標高"
                            min={PARAMETER_RANGES.brushElevationM.min}
                            max={PARAMETER_RANGES.brushElevationM.max}
                            step={100}
                            value={brushElevationM}
                            unit=" m"
                            onChange={setBrushElevationM}
                          />
                        )}
                        {(paintTool === 'crustType' ||
                          (paintTool === 'fill' &&
                            fillAttribute === 'crustType')) && (
                          <label className="compact-field">
                            <span>塗る地殻</span>
                            <select
                              value={brushCrustType}
                              onChange={(event) =>
                                setBrushCrustType(Number(event.target.value))
                              }
                            >
                              <option value={1}>大陸地殻</option>
                              <option value={0}>海洋地殻</option>
                            </select>
                          </label>
                        )}
                      </>
                    )}
                  {(paintTool === 'plateId' ||
                    paintTool === 'crustLock' ||
                    paintTool === 'seedPoint' ||
                    paintTool === 'polePoint') && (
                    <p className="field-note">
                      現在の道具はプレート用です。設定はプレートタブにあります。
                    </p>
                  )}
                  <h3>履歴</h3>
                  <div className="history-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!canUndo}
                      onClick={handleUndo}
                    >
                      ↩ 取り消し
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!canRedo}
                      onClick={handleRedo}
                    >
                      ↪ やり直し
                    </button>
                  </div>
                  {recomputeProgress !== null && (
                    <div className="export-progress" role="status">
                      <progress
                        value={
                          recomputeProgress.totalSteps > 0
                            ? recomputeProgress.recomputedSteps /
                              recomputeProgress.totalSteps
                            : 0
                        }
                        max={1}
                      />
                      <span>
                        {recomputeProgress.reason === 'undo'
                          ? '取り消し'
                          : recomputeProgress.reason === 'redo'
                            ? 'やり直し'
                            : '途中編集'}
                        の再計算中 {recomputeProgress.recomputedSteps}/
                        {recomputeProgress.totalSteps} ステップ
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={handleCancelRecompute}
                      >
                        キャンセル（操作前に戻す）
                      </button>
                    </div>
                  )}
                  <p className="field-note">
                    表示中のステップに塗ります。塗った内容はサンプル（地殻）に
                    反映され、プレートと一緒に動き、編集ログに記録されます。
                    消しゴムは海洋（未塗装）に戻し、塗りつぶしはクリック点と
                    連結した同じ地殻タイプの領域を塗り、平滑化は標高を近傍
                    平均へ寄せます。途中のステップを編集すると、それ以降の
                    フレームとチェックポイントは無効になります。陸地目標は
                    塗った後の陸地割合に合わせ直します。取り消し・やり直し・
                    途中編集の再計算は進捗表示つきで、キャンセルすると
                    編集ログも状態も操作前に戻ります。
                  </p>
                  <details className="import-details">
                    <summary>画像の取り込み</summary>
                    <label className="compact-field">
                      <span>画像の取り込み方</span>
                      <select
                        value={importMode}
                        onChange={(event) =>
                          setImportMode(
                            event.target.value as 'elevation' | 'landSeaMask',
                          )
                        }
                      >
                        <option value="elevation">標高（線形変換）</option>
                        <option value="landSeaMask">
                          陸海マスク（しきい値）
                        </option>
                      </select>
                    </label>
                    {importMode === 'elevation' ? (
                      <>
                        <label className="compact-field">
                          <span>最小標高 m</span>
                          <input
                            type="number"
                            step={100}
                            value={importMinM}
                            onChange={(event) =>
                              setImportMinM(Number(event.target.value))
                            }
                          />
                        </label>
                        <label className="compact-field">
                          <span>最大標高 m</span>
                          <input
                            type="number"
                            step={100}
                            value={importMaxM}
                            onChange={(event) =>
                              setImportMaxM(Number(event.target.value))
                            }
                          />
                        </label>
                      </>
                    ) : (
                      <Slider
                        label="陸海しきい値"
                        min={0}
                        max={1}
                        step={0.01}
                        value={importThreshold}
                        onChange={setImportThreshold}
                      />
                    )}
                    <label>
                      <input
                        type="checkbox"
                        checked={importInvert}
                        onChange={(event) =>
                          setImportInvert(event.target.checked)
                        }
                      />
                      明暗を反転
                    </label>
                    <label className="compact-field">
                      <span>RAW幅</span>
                      <input
                        type="number"
                        min={2}
                        step={1}
                        value={importRawWidth}
                        onChange={(event) =>
                          setImportRawWidth(Number(event.target.value))
                        }
                      />
                    </label>
                    <label className="compact-field">
                      <span>RAW高さ</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={importRawHeight}
                        onChange={(event) =>
                          setImportRawHeight(Number(event.target.value))
                        }
                      />
                    </label>
                    <label className="compact-field">
                      <span>RAW形式</span>
                      <select
                        value={importRawFormat}
                        onChange={(event) =>
                          setImportRawFormat(
                            event.target.value as 'int16' | 'float32',
                          )
                        }
                      >
                        <option value="int16">Int16</option>
                        <option value="float32">Float32</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={world === null}
                      onClick={() => importFileRef.current?.click()}
                    >
                      画像を取り込む（PNG/JPEG/RAW、正距円筒2:1）
                    </button>
                    <p className="field-note">
                      表示中のステップに取り込みます。16bit PNGは精度を保って
                      読みます。JPEGは8bitです。
                    </p>
                  </details>
                </section>
              </>
            )}
            {panelTab === 'plate' && (
              <>
                <section
                  className="simulation-section"
                  aria-label="プレート手動指定とロック"
                >
                  <div className="section-heading">
                    <h2>プレート手動指定・ロック</h2>
                  </div>
                  <p className="field-note">
                    初期状態（ステップ0）への指定です。適用すると初期状態から再生成されます（計算済みの履歴や編集が失われる場合は実行前に確認します）。ID塗りは保存されるIDレイヤーが正で、シード点は作成の補助です。
                  </p>
                  <h3>道具</h3>
                  <div
                    className="tool-buttons"
                    role="group"
                    aria-label="プレート道具"
                  >
                    {(
                      [
                        ['select', '選択'],
                        ['seedPoint', 'シード点'],
                        ['polePoint', '回転軸'],
                        ['plateId', 'ID塗り'],
                        ['crustLock', '地殻ロック塗り'],
                      ] as const
                    ).map(([tool, label]) => (
                      <button
                        type="button"
                        key={tool}
                        className={paintTool === tool ? 'selected' : ''}
                        aria-pressed={paintTool === tool}
                        onClick={() => setPaintTool(tool)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {(paintTool === 'plateId' || paintTool === 'crustLock') && (
                    <Slider
                      label="ブラシ半径"
                      min={PARAMETER_RANGES.brushRadiusKm.min}
                      max={PARAMETER_RANGES.brushRadiusKm.max}
                      step={10}
                      value={brushRadiusKm}
                      unit=" km"
                      onChange={setBrushRadiusKm}
                    />
                  )}
                  <h3>シード点</h3>
                  {manualSeeds.map((seed, index) => (
                    <div className="seed-input-row" key={index}>
                      <button
                        type="button"
                        className={selectedSeed === index ? 'selected' : ''}
                        onClick={() => setSelectedSeed(index)}
                      >
                        {index + 1}
                      </button>
                      <input
                        type="number"
                        aria-label={`シード点${index + 1} 緯度`}
                        value={Math.round(seed.latDeg * 10) / 10}
                        onChange={(event) =>
                          setManualSeeds(
                            manualSeeds.map((entry, i) =>
                              i === index
                                ? {
                                    ...entry,
                                    latDeg: Number(event.target.value),
                                  }
                                : entry,
                            ),
                          )
                        }
                      />
                      <input
                        type="number"
                        aria-label={`シード点${index + 1} 経度`}
                        value={Math.round(seed.lonDeg * 10) / 10}
                        onChange={(event) =>
                          setManualSeeds(
                            manualSeeds.map((entry, i) =>
                              i === index
                                ? {
                                    ...entry,
                                    lonDeg: Number(event.target.value),
                                  }
                                : entry,
                            ),
                          )
                        }
                      />
                      <input
                        type="number"
                        aria-label={`シード点${index + 1} 重み`}
                        step="0.1"
                        min="0.1"
                        value={seed.weight}
                        onChange={(event) =>
                          setManualSeeds(
                            manualSeeds.map((entry, i) =>
                              i === index
                                ? {
                                    ...entry,
                                    weight: Number(event.target.value),
                                  }
                                : entry,
                            ),
                          )
                        }
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setManualSeeds(
                            manualSeeds.filter((_, i) => i !== index),
                          )
                        }
                      >
                        削除
                      </button>
                    </div>
                  ))}
                  <div className="seed-input-row">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        setManualSeeds([
                          ...manualSeeds,
                          { latDeg: 0, lonDeg: 0, weight: 1 },
                        ]);
                        setSelectedSeed(manualSeeds.length);
                      }}
                    >
                      シード点を追加
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={manualSeeds.length < 2}
                      onClick={handleApplySeeds}
                    >
                      シード点で生成
                    </button>
                  </div>
                  <p className="field-note">
                    ツール「シード点」で地図をクリックすると選択中の点が移動します。
                  </p>
                  <h3>ID塗り</h3>
                  <label className="compact-field">
                    <span>塗るプレートID</span>
                    <input
                      type="number"
                      min="0"
                      value={plateIdTarget}
                      onChange={(event) =>
                        setPlateIdTarget(
                          Math.max(0, Math.round(Number(event.target.value))),
                        )
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={idDraftRef.current === null}
                    onClick={handleApplyIdDraft}
                  >
                    ID塗りを適用（連結性補正つき）
                  </button>
                  <h3>プレート一覧（初期状態）</h3>
                  <table className="plate-table">
                    <thead>
                      <tr>
                        <th>ID</th>
                        <th>面積</th>
                        <th>大陸</th>
                        <th>極 lat/lon</th>
                        <th>最大速度</th>
                        <th>重心速度</th>
                        <th>形状🔒</th>
                        <th>運動🔒</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.id}>
                          <td>{row.id}</td>
                          <td>{(row.areaFraction * 100).toFixed(1)}%</td>
                          <td>{(row.continentFraction * 100).toFixed(0)}%</td>
                          <td>
                            {row.poleLatDeg.toFixed(0)}°/
                            {row.poleLonDeg.toFixed(0)}°
                          </td>
                          <td>{row.maxSpeedCmYr.toFixed(1)}</td>
                          <td>{row.centroidSpeedCmYr.toFixed(1)}</td>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`プレート${row.id} 形状ロック`}
                              checked={shapeLockedIds.includes(row.id)}
                              onChange={() => toggleLock('shape', row.id)}
                            />
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`プレート${row.id} 運動ロック`}
                              checked={velocityLockedIds.includes(row.id)}
                              onChange={() => toggleLock('velocity', row.id)}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="field-note">
                    速度は
                    cm/yr。ロック切替は再生成しません（形状ロックは次回の再生成から、運動ロックは現在のステップから効きます）。計算済みの履歴と編集は保持されます。
                  </p>
                  <h3>運動の手動指定</h3>
                  <label className="compact-field">
                    <span>プレート</span>
                    <select
                      value={motionPlateId}
                      onChange={(event) => {
                        const id = Number(event.target.value);
                        setMotionPlateId(id);
                        const row = rows.find((entry) => entry.id === id);
                        if (row !== undefined) {
                          setPoleLatDeg(Math.round(row.poleLatDeg * 10) / 10);
                          setPoleLonDeg(Math.round(row.poleLonDeg * 10) / 10);
                          setPoleClockwise(false);
                          setSpeedValueCmYr(
                            Math.round(
                              (speedMode === 'max'
                                ? row.maxSpeedCmYr
                                : row.centroidSpeedCmYr) * 10,
                            ) / 10,
                          );
                        }
                      }}
                    >
                      {rows.map((row) => (
                        <option key={row.id} value={row.id}>
                          プレート {row.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="seed-input-row">
                    <input
                      type="number"
                      aria-label="極 緯度"
                      value={poleLatDeg}
                      onChange={(event) =>
                        setPoleLatDeg(Number(event.target.value))
                      }
                    />
                    <input
                      type="number"
                      aria-label="極 経度"
                      value={poleLonDeg}
                      onChange={(event) =>
                        setPoleLonDeg(Number(event.target.value))
                      }
                    />
                    <select
                      aria-label="回転方向"
                      value={poleClockwise ? 'cw' : 'ccw'}
                      onChange={(event) =>
                        setPoleClockwise(event.target.value === 'cw')
                      }
                    >
                      <option value="ccw">反時計回り</option>
                      <option value="cw">時計回り</option>
                    </select>
                  </div>
                  <div className="seed-input-row">
                    <select
                      aria-label="速度の指定方法"
                      value={speedMode}
                      onChange={(event) =>
                        setSpeedMode(event.target.value as 'max' | 'centroid')
                      }
                    >
                      <option value="max">最大表面速度</option>
                      <option value="centroid">重心の表面速度</option>
                    </select>
                    <input
                      type="number"
                      aria-label="速度 cm/yr"
                      step="0.1"
                      min="0"
                      value={speedValueCmYr}
                      onChange={(event) =>
                        setSpeedValueCmYr(Number(event.target.value))
                      }
                    />
                    <span>cm/yr</span>
                  </div>
                  <p className="field-note">
                    ツール「回転軸」で地図をクリックすると極が移動します。最大・重心の両速度は一覧表に表示されます。
                  </p>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleApplyMotion}
                  >
                    運動を適用
                  </button>
                  <h3>地殻ロック・再生成</h3>
                  <p className="field-note">
                    ツール「地殻ロック」で塗った領域（
                    {crustLockDraftRef.current === null
                      ? 0
                      : crustLockDraftRef.current.mask.reduce(
                          (sum, value) => sum + value,
                          0,
                        )}
                    セル）はマスクとして保存され、再生成でも標高が保持されます。
                  </p>
                  <div className="seed-input-row">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={handleApplyCrustLock}
                    >
                      地殻ロックを適用
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={handleClearCrustLock}
                    >
                      地殻ロックを解除
                    </button>
                  </div>
                  <button
                    type="button"
                    className="generate-button"
                    onClick={handleRegenerateUnlocked}
                  >
                    ロックした要素以外を再生成
                  </button>
                  <h3>プレートω編集（計算途中）</h3>
                  <label className="compact-field">
                    <span>プレートω編集: プレートID</span>
                    <input
                      type="number"
                      min={0}
                      step={1}
                      value={omegaPlateId}
                      onChange={(event) =>
                        setOmegaPlateId(Number(event.target.value))
                      }
                    />
                  </label>
                  <label className="compact-field">
                    <span>ωの倍率</span>
                    <input
                      type="number"
                      step={0.1}
                      value={omegaFactor}
                      onChange={(event) =>
                        setOmegaFactor(Number(event.target.value))
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={world === null}
                    onClick={handlePlateOmegaEdit}
                  >
                    ωを適用（次ステップから）
                  </button>
                </section>
              </>
            )}
            {panelTab === 'compute' && (
              <>
                <section className="simulation-section" aria-label="計算と再生">
                  <div className="section-heading">
                    <h2>期間・メモリ予算</h2>
                    <span>
                      {completedSteps} ステップ · 計算済み{' '}
                      {computedTimeMyr.toFixed(0)} Myr
                    </span>
                  </div>
                  <label className="compact-field">
                    <span>期間 Myr</span>
                    <input
                      type="number"
                      min={PARAMETER_RANGES.durationMyr.min}
                      max={PARAMETER_RANGES.durationMyr.max}
                      step={10}
                      value={durationMyr}
                      aria-invalid={!durationIsValid}
                      onChange={(event) =>
                        setDurationMyr(Number(event.target.value))
                      }
                    />
                  </label>
                  <label className="compact-field">
                    <span>フレーム予算 MB</span>
                    <input
                      type="number"
                      min={PARAMETER_RANGES.frameMemoryBudgetMb.min}
                      max={PARAMETER_RANGES.frameMemoryBudgetMb.max}
                      step={10}
                      value={frameBudgetMb}
                      aria-invalid={!frameBudgetIsValid}
                      onChange={(event) =>
                        setFrameBudgetMb(Number(event.target.value))
                      }
                    />
                  </label>
                  <p className="field-note">
                    期間と予算は初期状態の生成時に反映されます。計算はWeb
                    Workerで進み、下部の再生バーで計算しながら再生できます。予算を超えそうな場合はフレーム保存間隔が自動で広がります。
                  </p>
                </section>
                <section
                  className="simulation-section"
                  aria-label="力のつり合い・イベント設定"
                >
                  <div className="section-heading">
                    <h2>力のつり合い・イベント</h2>
                  </div>
                  <Slider
                    label="α（力のつり合いへの追随）"
                    min={0}
                    max={1}
                    step={0.05}
                    value={motionAlpha}
                    onChange={handleMotionAlpha}
                  />
                  <Slider
                    label="τ（緩和時間）"
                    min={1}
                    max={50}
                    step={1}
                    value={motionTau}
                    unit=" Myr"
                    onChange={handleMotionTau}
                  />
                  <div className="overlay-options">
                    {(
                      [
                        ['eventCollisionLockEnabled', '衝突による固着'],
                        ['eventSlabBreakoffEnabled', 'スラブ切断'],
                        ['eventSmallPlateMergeEnabled', '小プレートの統合'],
                        ['eventSubductionInitiationEnabled', '沈み込み開始'],
                        ['eventContinentalRiftEnabled', '大陸リフト'],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key}>
                        <input
                          type="checkbox"
                          checked={eventToggles[key]}
                          onChange={(event) =>
                            handleEventToggle(key, event.target.checked)
                          }
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <label>
                    海面モード
                    <select
                      value={seaLevelMode}
                      onChange={(event) =>
                        handleSeaLevelMode(
                          event.target.value as 'fixed' | 'keepLandFraction',
                        )
                      }
                    >
                      <option value="keepLandFraction">
                        陸地割合を維持（自動調整）
                      </option>
                      <option value="fixed">固定（0 m）</option>
                    </select>
                  </label>
                  <p className="field-note">
                    α=0ではωが凍結します。設定はWorkerへ送られ、次に計算されるステップから反映されます（保存済みフレームは変わりません）。次回の初期生成にも引き継がれます。
                  </p>
                </section>
                <section
                  className="simulation-section"
                  aria-label="火山・侵食設定"
                >
                  <div className="section-heading">
                    <h2>火山・侵食</h2>
                  </div>
                  <div className="overlay-options">
                    <label>
                      <input
                        type="checkbox"
                        checked={volcanoEnabled}
                        onChange={(event) =>
                          handleVolcanoEnabled(event.target.checked)
                        }
                      />
                      火山・ホットスポット
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={erosionEnabled}
                        onChange={(event) =>
                          handleErosionEnabled(event.target.checked)
                        }
                      />
                      侵食・堆積
                    </label>
                  </div>
                  <Slider
                    label="ホットスポットの個数"
                    min={PARAMETER_RANGES.hotspotCount.min}
                    max={PARAMETER_RANGES.hotspotCount.max}
                    step={1}
                    value={hotspotCount}
                    onChange={handleHotspotCount}
                  />
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleRegenerateHotspots}
                  >
                    ホットスポットを再生成
                  </button>
                  <Slider
                    label="侵食係数 K"
                    min={PARAMETER_RANGES.erosionCoefficientK.min}
                    max={PARAMETER_RANGES.erosionCoefficientK.max}
                    step={10}
                    value={erosionCoefficientK}
                    onChange={handleErosionCoefficientK}
                  />
                  <p className="field-note">
                    設定はWorkerへ送られ、次に計算されるステップから反映されます（保存済みフレームは変わりません）。次回の初期生成にも引き継がれます。
                  </p>
                </section>
              </>
            )}
            {panelTab === 'display' && (
              <>
                <section className="display-section" aria-label="表示設定">
                  <h2>レイヤーと凡例</h2>
                  <label className="compact-field">
                    <span>基本レイヤー</span>
                    <select
                      value={layer}
                      onChange={(event) =>
                        setLayer(event.target.value as DisplayLayer)
                      }
                    >
                      {FRAME_LAYERS.map((item) => (
                        <option key={item} value={item}>
                          {LAYER_LABELS[item]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="field-note">
                    フレームに保存される標高・プレート・地殻・境界のみ表示します（地殻厚さ・年齢・火山体・堆積物は保存されません）。
                  </p>
                  {viewMode === '2d' && (
                    <>
                      <label className="compact-field">
                        <span>図法</span>
                        <select
                          value={projection}
                          onChange={(event) =>
                            setProjection(event.target.value as MapProjection)
                          }
                        >
                          {(
                            Object.keys(PROJECTION_LABELS) as MapProjection[]
                          ).map((item) => (
                            <option key={item} value={item}>
                              {PROJECTION_LABELS[item]}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="map-center-fields">
                        <label className="compact-field">
                          <span>中心緯度 °</span>
                          <input
                            type="number"
                            min="-90"
                            max="90"
                            value={centerLatitude}
                            onChange={(event) =>
                              setCenterLatitude(
                                Math.max(
                                  -90,
                                  Math.min(90, Number(event.target.value)),
                                ),
                              )
                            }
                          />
                        </label>
                        <label className="compact-field">
                          <span>中心経度 °</span>
                          <input
                            type="number"
                            value={centerLongitude}
                            onChange={(event) =>
                              setCenterLongitude(Number(event.target.value))
                            }
                          />
                        </label>
                      </div>
                      <p className="field-note">
                        地図をドラッグしてパンできます。
                      </p>
                    </>
                  )}
                  {viewMode === '3d' && (
                    <Slider
                      label="標高の誇張率"
                      min={PARAMETER_RANGES.elevationExaggeration.min}
                      max={PARAMETER_RANGES.elevationExaggeration.max}
                      step={1}
                      value={exaggeration}
                      unit="×"
                      onChange={setExaggeration}
                    />
                  )}
                  <div className="overlay-options">
                    <strong>オーバーレイ</strong>
                    <label>
                      <input
                        type="checkbox"
                        checked={overlays.boundaries}
                        onChange={(event) =>
                          updateOverlay('boundaries', event.target.checked)
                        }
                      />
                      プレート境界線
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={overlays.velocity}
                        onChange={(event) =>
                          updateOverlay('velocity', event.target.checked)
                        }
                      />
                      速度矢印
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={overlays.forces}
                        onChange={(event) =>
                          updateOverlay('forces', event.target.checked)
                        }
                      />
                      力の矢印
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={overlays.hotspots}
                        onChange={(event) =>
                          updateOverlay('hotspots', event.target.checked)
                        }
                      />
                      ホットスポット
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={overlays.graticule}
                        onChange={(event) =>
                          updateOverlay('graticule', event.target.checked)
                        }
                      />
                      経緯線
                    </label>
                  </div>
                </section>
              </>
            )}
            {panelTab === 'file' && (
              <>
                <section
                  className="simulation-section"
                  aria-label="履歴・分岐・保存"
                >
                  <div className="section-heading">
                    <h2>履歴・分岐・保存</h2>
                    <span>{activeHistoryName}</span>
                  </div>
                  <p className="field-note">
                    編集ログ {editLogCount} 件 · イベント {events.length} 件。
                    編集（α・海面・イベントON/OFF・ωなど）はステップ番号つきで記録され、再計算で再適用されます。
                  </p>
                  <div className="history-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={world === null}
                      onClick={handleResumeFromHere}
                    >
                      ここから再開
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={world === null}
                      onClick={handleBranch}
                    >
                      分岐して保存
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={world === null}
                      onClick={handleSaveHistory}
                    >
                      IndexedDBに保存
                    </button>
                  </div>
                  {branches.length > 0 && (
                    <ul className="history-list" aria-label="分岐した履歴">
                      {branches.map((branch) => (
                        <li key={branch.id}>
                          <span className="history-name">{branch.name}</span>
                          <span>
                            {branch.completedSteps}/{branch.totalSteps} ステップ
                          </span>
                          <button
                            type="button"
                            className="secondary-button"
                            onClick={() => handleSwitchBranch(branch)}
                          >
                            この履歴に切り替え
                          </button>
                          <button
                            type="button"
                            className="secondary-button"
                            onClick={() => handleDeleteBranch(branch)}
                          >
                            削除
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {savedHistories.length > 0 && (
                    <ul className="history-list" aria-label="保存済み履歴">
                      {savedHistories.map((summary) => (
                        <li key={summary.id}>
                          <span className="history-name">{summary.name}</span>
                          <span>
                            seed {summary.seed} · n={summary.subdivision} ·{' '}
                            {summary.completedSteps}/{summary.totalSteps}{' '}
                            ステップ ·{' '}
                            {(
                              summary.byteLength /
                              PLAYBACK_DEFAULTS.bytesPerMegabyte
                            ).toFixed(1)}{' '}
                            MB
                          </span>
                          <button
                            type="button"
                            className="secondary-button"
                            onClick={() => handleRestoreHistory(summary)}
                          >
                            復元
                          </button>
                          <button
                            type="button"
                            className="secondary-button"
                            onClick={() => handleDeleteHistory(summary)}
                          >
                            削除
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {storageMessage !== null && (
                    <p className="field-note" role="status">
                      {storageMessage}
                    </p>
                  )}
                </section>
                <section
                  className="simulation-section"
                  aria-label="プロジェクトファイル"
                >
                  <div className="section-heading">
                    <h2>プロジェクト</h2>
                  </div>
                  <label className="compact-field">
                    <span>プロジェクト名</span>
                    <input
                      type="text"
                      value={projectName}
                      onChange={(event) => setProjectName(event.target.value)}
                    />
                  </label>
                  <div className="history-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={handleSaveProjectDownload}
                    >
                      プロジェクトを保存
                    </button>
                    {fileSystemAccessAvailable() && (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={handleSaveProjectOverwrite}
                      >
                        上書き保存
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      ファイルを開く
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={world === null}
                      onClick={handleExportHistoryFile}
                    >
                      履歴ファイル .tectohist を書き出し
                    </button>
                  </div>
                  <p className="field-note">
                    .tectosim.json（設定＋編集ログ）または
                    .tectohist（履歴zip）を
                    ドラッグ＆ドロップでも開けます。編集は2秒後に自動保存され、
                    直近10版を保持します。
                    {lastAutosaveAt !== null &&
                      ` 最終自動保存 ${new Date(lastAutosaveAt).toLocaleTimeString()}`}
                  </p>
                  {autosaves.length > 0 && (
                    <ul className="history-list" aria-label="自動保存">
                      {autosaves.slice(0, 3).map((summary) => (
                        <li key={summary.id}>
                          <span className="history-name">{summary.name}</span>
                          <span>
                            {new Date(summary.savedAt).toLocaleString()} · seed{' '}
                            {summary.seed} · n={summary.subdivision}
                          </span>
                          <button
                            type="button"
                            className="secondary-button"
                            onClick={() => handleRestoreAutosave(summary)}
                          >
                            復元
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {ioWarnings.length > 0 && (
                    <ul className="io-warnings" aria-label="読み込み警告">
                      {ioWarnings.map((warning, index) => (
                        <li key={index}>
                          {warning.path}: {warning.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  {ioMessage !== null && (
                    <p className="field-note" role="status">
                      {ioMessage}
                    </p>
                  )}
                </section>

                <section className="simulation-section" aria-label="書き出し">
                  <div className="section-heading">
                    <h2>書き出し</h2>
                    <span>
                      ステップ{' '}
                      {world === null
                        ? '-'
                        : Math.round(playbackPositionMyr / world.dtMyr)}{' '}
                      / 計算済み {completedSteps}
                    </span>
                  </div>
                  <label className="compact-field">
                    <span>形式</span>
                    <select
                      value={exportFormat}
                      onChange={(event) =>
                        setExportFormat(event.target.value as ExportFormat)
                      }
                    >
                      {(
                        Object.keys(EXPORT_FORMAT_LABELS) as ExportFormat[]
                      ).map((format) => (
                        <option key={format} value={format}>
                          {EXPORT_FORMAT_LABELS[format]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(exportFormat === 'color-png' ||
                    exportFormat === 'color-jpeg') && (
                    <>
                      <label className="compact-field">
                        <span>レイヤー</span>
                        <select
                          value={exportLayer}
                          onChange={(event) =>
                            setExportLayer(event.target.value as DisplayLayer)
                          }
                        >
                          {(Object.keys(LAYER_LABELS) as DisplayLayer[]).map(
                            (item) => (
                              <option key={item} value={item}>
                                {LAYER_LABELS[item]}
                              </option>
                            ),
                          )}
                        </select>
                      </label>
                      <label className="compact-field">
                        <span>図法</span>
                        <select
                          value={exportProjection}
                          onChange={(event) =>
                            setExportProjection(
                              event.target.value as MapProjection,
                            )
                          }
                        >
                          {(
                            Object.keys(PROJECTION_LABELS) as MapProjection[]
                          ).map((item) => (
                            <option key={item} value={item}>
                              {PROJECTION_LABELS[item]}
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  )}
                  {(exportFormat === 'png16' ||
                    exportFormat === 'png16-reimport' ||
                    exportFormat === 'raw-int16' ||
                    exportFormat === 'raw-float32' ||
                    exportFormat === 'color-png' ||
                    exportFormat === 'color-jpeg') && (
                    <div className="map-center-fields">
                      <label className="compact-field">
                        <span>幅 px</span>
                        <input
                          type="number"
                          min={64}
                          max={16384}
                          step={64}
                          value={exportWidth}
                          onChange={(event) =>
                            setExportWidth(Number(event.target.value))
                          }
                        />
                      </label>
                      <label className="compact-field">
                        <span>高さ px</span>
                        <input
                          type="number"
                          min={32}
                          max={8192}
                          step={64}
                          value={exportHeight}
                          onChange={(event) =>
                            setExportHeight(Number(event.target.value))
                          }
                        />
                      </label>
                    </div>
                  )}
                  {(exportFormat === 'png16' ||
                    exportFormat === 'png16-reimport') && (
                    <div className="map-center-fields">
                      <label className="compact-field">
                        <span>標高下限 m</span>
                        <input
                          type="number"
                          step={500}
                          value={exportElevationMin}
                          onChange={(event) =>
                            setExportElevationMin(Number(event.target.value))
                          }
                        />
                      </label>
                      <label className="compact-field">
                        <span>標高上限 m</span>
                        <input
                          type="number"
                          step={500}
                          value={exportElevationMax}
                          onChange={(event) =>
                            setExportElevationMax(Number(event.target.value))
                          }
                        />
                      </label>
                    </div>
                  )}
                  <div className="history-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={world === null || exportProgress !== null}
                      onClick={handleExport}
                    >
                      現在の再生位置を書き出し
                    </button>
                    {exportProgress !== null && (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={handleCancelExport}
                      >
                        中止
                      </button>
                    )}
                  </div>
                  {exportProgress !== null && (
                    <div className="export-progress" role="status">
                      <progress value={exportProgress.fraction} max={1} />
                      <span>{exportProgress.message}</span>
                    </div>
                  )}
                  <p className="field-note">
                    フレームにない厚さ・年齢などは、チェックポイントから
                    再計算して書き出します。書き出し中も再生・表示操作ができます。
                  </p>
                </section>
              </>
            )}
          </div>
        </aside>
      )}

      {error !== null && (
        <div className="error-message error-toast" role="alert">
          生成・表示エラー: {error}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".tectosim.json,.json,.tectohist"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) handleOpenFile(file);
        }}
      />
      <input
        ref={importFileRef}
        type="file"
        accept=".png,.jpg,.jpeg,.raw,image/png,image/jpeg"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) handleImportImage(file);
        }}
      />

      {paintTool !== 'select' &&
        (allHidden || panelTab !== editPanelTabForTool(paintTool)) && (
          <div className="painting-badge" role="status">
            <span>手描き中：{PAINT_TOOL_LABELS[paintTool]}</span>
            <button type="button" onClick={() => setPaintTool('select')}>
              × 終了
            </button>
          </div>
        )}

      {!allHidden && !bottomHidden && (
        <PlaybackBar
          disabled={world === null || isGenerating}
          positionMyr={playbackPositionMyr}
          computedTimeMyr={computedTimeMyr}
          durationMyr={world?.durationMyr ?? durationMyr}
          isPlaying={isPlaying}
          direction={direction}
          speed={speed}
          loop={loop}
          waitingForCompute={waitingForCompute}
          computeStatus={computeStatus}
          completedSteps={completedSteps}
          totalSteps={world?.totalSteps ?? 0}
          frameIntervalSteps={frameIntervalSteps}
          frameBytes={frameBytes}
          frameBudgetBytes={frameBudgetRef.current}
          checkpointIntervalSteps={checkpointIntervalSteps}
          checkpointCount={checkpointCount}
          checkpointBytes={checkpointBytes}
          checkpointBudgetBytes={PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes}
          onPlayPause={handlePlayPause}
          onDirectionChange={handleDirectionChange}
          onSpeedChange={handleSpeedChange}
          onLoopChange={handleLoopChange}
          onSeek={seekTo}
          onFrameStep={handleFrameStep}
          onStepStep={handleStepStep}
          onComputeStart={startCompute}
          onComputePause={() =>
            sendCommand({ type: 'pause', requestId: requestIdRef.current })
          }
          onComputeCancel={() =>
            sendCommand({ type: 'cancel', requestId: requestIdRef.current })
          }
          events={events}
          onEventJump={handleEventJump}
          seekProgress={seekProgress}
          onCancelSeek={() =>
            sendCommand({
              type: 'cancelSeek',
              requestId: requestIdRef.current,
            })
          }
          expanded={bottomExpanded}
          onToggleExpanded={() => setBottomExpanded((value) => !value)}
          onHide={() => setBottomHidden(true)}
          recomputeProgress={recomputeProgress}
          onCancelRecompute={handleCancelRecompute}
        />
      )}

      {(allHidden || bottomHidden) && (
        <div className="bottom-minimal" aria-label="再生（最小表示）">
          <button
            type="button"
            className="playback-play minimal-play"
            disabled={world === null || isGenerating}
            aria-label={isPlaying ? '一時停止' : '再生'}
            onClick={handlePlayPause}
          >
            {isPlaying ? '❙❙' : '▶'}
          </button>
          <span className="minimal-time">
            {Math.round(playbackPositionMyr)} Myr
          </span>
          <button
            type="button"
            className="secondary-button"
            aria-label="下部バーを表示 (B)"
            onClick={() => {
              setBottomHidden(false);
              setAllHidden(false);
            }}
          >
            ∧ B
          </button>
        </div>
      )}

      {!allHidden && activeCell !== null && (
        <aside className="cell-info" aria-label="選択セルの情報">
          <button
            type="button"
            className="close-info"
            aria-label="選択解除"
            onClick={() => setSelectedCell(null)}
          >
            ×
          </button>
          <strong>セル {selectedCell}</strong>
          <span>
            {activeCell.latitude.toFixed(1)}°, {activeCell.longitude.toFixed(1)}
            °
          </span>
          <span>標高 {activeCell.elevation.toFixed(0)} m（海面比）</span>
          <span>海面 {activeCell.seaLevel.toFixed(0)} m</span>
          <span>{activeCell.crust}地殻</span>
          <span>
            境界{' '}
            {['内部', '収束', '発散', 'すれ違い'][activeCell.boundary] ??
              activeCell.boundary}
          </span>
          <span>プレート {activeCell.plate}</span>
        </aside>
      )}

      {!allHidden && (
        <aside className="legend" aria-label={`${LAYER_LABELS[layer]}の凡例`}>
          <strong>凡例 · {LAYER_LABELS[layer]}</strong>
          {getLegend(layer).map((entry) => (
            <span className="legend-entry" key={entry.label}>
              <i style={{ backgroundColor: entry.color }} />
              {entry.label}
            </span>
          ))}
        </aside>
      )}
    </main>
  );
}
