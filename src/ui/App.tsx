import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_INITIAL_GENERATION_CONFIG,
  generateInitialState,
  type GeneratedInitialState,
  type InitialGenerationConfig,
} from '../core/init/index.ts';
import { createSphereGrid } from '../core/grid.ts';
import type { SphereGrid } from '../core/grid.ts';
import {
  computeForces,
  createSimState,
  initializeHotspots,
  stepSimulation,
  type SimState,
} from '../core/sim.ts';
import {
  PARAMETER_RANGES,
  RENDER_DEFAULTS,
  SIMULATION_DEFAULTS,
  SIMULATION_PROCESS_DEFAULTS,
} from '../config/defaults.ts';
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

interface ProcessSettings {
  // M5: force-balance motion and discrete events. Initial
  // values come from SIMULATION_PROCESS_DEFAULTS.
  motionAlpha: number;
  motionRelaxationTauMyr: number;
  seaLevelMode: 'fixed' | 'keepLandFraction';
  eventCollisionLockEnabled: boolean;
  eventSlabBreakoffEnabled: boolean;
  eventSmallPlateMergeEnabled: boolean;
  eventSubductionInitiationEnabled: boolean;
  eventContinentalRiftEnabled: boolean;
  volcanoEnabled: boolean;
  erosionEnabled: boolean;
  erosionCoefficientK: number;
  hotspotCount: number;
  // Seed for hotspot placement; regenerating hotspots changes
  // this without touching the world seed.
  hotspotSeed: number;
}

interface GenerationRequest {
  generation: number;
  subdivision: number;
  seed: number;
  config: InitialGenerationConfig;
  process: ProcessSettings;
}

interface WorldState {
  grid: SphereGrid;
  initial: GeneratedInitialState;
  sim: SimState;
  // Adapter sharing the simulation's field arrays, so the existing
  // renderers re-read current values on updateState.
  display: GeneratedInitialState;
  seed: number;
}

type SettingsTab = 'crust' | 'plates' | 'motion';
type ViewMode = '3d' | '2d';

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

function makeRequest(
  generation: number,
  subdivision: number,
  seed: number,
  crust: InitialGenerationConfig['initial']['crust'],
  plates: InitialGenerationConfig['initial']['plates'],
  motion: InitialGenerationConfig['initial']['motion'],
  process: ProcessSettings,
): GenerationRequest {
  return {
    generation,
    subdivision,
    seed,
    config: {
      planet: INITIAL_CONFIG.planet,
      initial: { crust, plates, motion },
    },
    process,
  };
}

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
  const [request, setRequest] = useState<GenerationRequest>(() =>
    makeRequest(
      0,
      SIMULATION_DEFAULTS.subdivision,
      1,
      INITIAL_CONFIG.initial.crust,
      INITIAL_CONFIG.initial.plates,
      INITIAL_CONFIG.initial.motion,
      {
        motionAlpha: SIMULATION_PROCESS_DEFAULTS.motionAlpha,
        motionRelaxationTauMyr:
          SIMULATION_PROCESS_DEFAULTS.motionRelaxationTauMyr,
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
      },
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
  const [eventToggles, setEventToggles] = useState({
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
  const [simStep, setSimStep] = useState(0);
  const [simTimeMyr, setSimTimeMyr] = useState(0);
  const [isRunning, setIsRunning] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedSeed = Number(seedText);
  const seedIsValid =
    seedText.trim().length > 0 &&
    Number.isInteger(parsedSeed) &&
    parsedSeed >= 0 &&
    parsedSeed <= 0xffff_ffff;

  const onSelectCell = useCallback((cell: number) => {
    setSelectedCell(cell);
  }, []);

  useEffect(() => {
    let active = true;
    try {
      setIsGenerating(true);
      setError(null);
      let grid = gridCacheRef.current.get(request.subdivision);
      if (grid === undefined) {
        grid = createSphereGrid(request.subdivision);
        gridCacheRef.current.set(request.subdivision, grid);
      }
      const initial = generateInitialState(grid, request.config, request.seed);
      const sim = createSimState(
        initial,
        grid,
        {
          motionAlpha: request.process.motionAlpha,
          seaLevelMode: request.process.seaLevelMode,
          motionRelaxationTauMyr: request.process.motionRelaxationTauMyr,
          eventCollisionLockEnabled: request.process.eventCollisionLockEnabled,
          eventSlabBreakoffEnabled: request.process.eventSlabBreakoffEnabled,
          eventSmallPlateMergeEnabled:
            request.process.eventSmallPlateMergeEnabled,
          eventSubductionInitiationEnabled:
            request.process.eventSubductionInitiationEnabled,
          eventContinentalRiftEnabled:
            request.process.eventContinentalRiftEnabled,
          volcanoEnabled: request.process.volcanoEnabled,
          erosionEnabled: request.process.erosionEnabled,
          erosionCoefficientK: request.process.erosionCoefficientK,
          hotspotCount: request.process.hotspotCount,
        },
        request.seed,
      );
      if (request.process.hotspotSeed !== request.seed) {
        initializeHotspots(sim, request.process.hotspotSeed);
      }
      computeForces(sim);
      const display: GeneratedInitialState = {
        crustType: sim.fields.crustType,
        thickness: sim.fields.thickness,
        age: sim.fields.age,
        plateId: sim.fields.plateId,
        plateCount: sim.plates.count,
        seedPositions: initial.seedPositions,
        targetFractions: initial.targetFractions,
        omega0: sim.plates.omega,
        elevationM: sim.fields.elevation,
        boundaryType: sim.fields.boundaryType,
        volcanic: sim.fields.volcanic,
        sediment: sim.fields.sediment,
        hotspots: sim.hotspots,
        plateActive: sim.plates.active,
        plateForceByType: sim.work.plateForceByType,
        seaLevelM: sim.seaLevelM,
      };
      if (active) {
        setIsRunning(false);
        setSimStep(sim.step);
        setSimTimeMyr(sim.timeMyr);
        setWorld({ grid, initial, sim, display, seed: request.seed });
        setSelectedCell((current) =>
          current !== null && current < grid.cellCount ? current : null,
        );
        setIsGenerating(false);
      }
    } catch (caught) {
      if (active) {
        setError(caught instanceof Error ? caught.message : String(caught));
        setIsGenerating(false);
      }
    }
    return () => {
      active = false;
    };
  }, [request]);

  useEffect(() => {
    if (world === null || globeContainerRef.current === null) {
      return;
    }
    let globe: Globe | null = null;
    try {
      setError(null);
      setFps(null);
      globe = createGlobe(globeContainerRef.current, world.grid, {
        radiusKm: INITIAL_CONFIG.planet.radiusKm,
        exaggeration,
        onFps: setFps,
        onSelectCell,
      });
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
  }, [world]);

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
          onCenterChange: (latitude, longitude) => {
            setCenterLatitude(latitude);
            setCenterLongitude(longitude);
          },
        },
      );
      map.setCenter(centerLatitude, centerLongitude);
      if (selectedCell !== null) map.setSelectedCell(selectedCell);
      mapRef.current = map;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [world, viewMode]);

  useEffect(() => {
    globeRef.current?.setVisible(viewMode === '3d');
  }, [viewMode]);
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

  const stepOnce = useCallback((): void => {
    if (world === null) return;
    try {
      stepSimulation(world.sim);
      world.display.plateCount = world.sim.plates.count;
      world.display.seaLevelM = world.sim.seaLevelM;
      globeRef.current?.updateState(world.display);
      mapRef.current?.updateState(world.display);
      setSimStep(world.sim.step);
      setSimTimeMyr(world.sim.timeMyr);
    } catch (caught) {
      setIsRunning(false);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [world]);

  // Provisional continuous execution (playback proper is M6): one
  // step per timer tick on the main thread.
  useEffect(() => {
    if (!isRunning || world === null) {
      return;
    }
    const timer = window.setTimeout(stepOnce, 30);
    return () => window.clearTimeout(timer);
  }, [isRunning, world, simStep, stepOnce]);

  const handleGenerate = (): void => {
    if (!seedIsValid || isGenerating) return;
    setIsRunning(false);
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
        },
        { minSpeedCmYr, maxSpeedCmYr },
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
      ),
    );
  };

  const handleRerollSeed = (): void => {
    const nextSeed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    setSeedText(String(nextSeed));
  };

  const updateOverlay = (key: keyof MapOverlays, value: boolean): void => {
    setOverlays((current) => ({ ...current, [key]: value }));
  };

  // M4 process settings apply to the running simulation
  // immediately and are also carried into the next generation.
  const refreshRenderers = (): void => {
    if (world === null) return;
    globeRef.current?.updateState(world.display);
    mapRef.current?.updateState(world.display);
  };
  const handleVolcanoEnabled = (value: boolean): void => {
    setVolcanoEnabled(value);
    if (world !== null) world.sim.config.volcanoEnabled = value;
  };
  const handleMotionAlpha = (value: number): void => {
    setMotionAlpha(value);
    if (world !== null) world.sim.config.motionAlpha = value;
  };
  const handleMotionTau = (value: number): void => {
    setMotionTau(value);
    if (world !== null) world.sim.config.motionRelaxationTauMyr = value;
  };
  const handleSeaLevelMode = (value: 'fixed' | 'keepLandFraction'): void => {
    setSeaLevelMode(value);
    if (world !== null) {
      world.sim.config.seaLevelMode = value;
      if (value === 'fixed') world.sim.seaLevelM = world.sim.config.seaLevelM;
      world.display.seaLevelM = world.sim.seaLevelM;
      refreshRenderers();
    }
  };
  const handleEventToggle = (
    key: keyof typeof eventToggles,
    value: boolean,
  ): void => {
    setEventToggles((current) => ({ ...current, [key]: value }));
    if (world !== null) world.sim.config[key] = value;
  };
  const handleErosionEnabled = (value: boolean): void => {
    setErosionEnabled(value);
    if (world !== null) world.sim.config.erosionEnabled = value;
  };
  const handleErosionCoefficientK = (value: number): void => {
    setErosionCoefficientK(value);
    if (world !== null) world.sim.config.erosionCoefficientK = value;
  };
  const handleHotspotCount = (value: number): void => {
    setHotspotCount(value);
    if (world !== null) {
      world.sim.config.hotspotCount = value;
      world.sim.config.hotspots = null;
      initializeHotspots(world.sim, hotspotSeed);
      refreshRenderers();
    }
  };
  const handleRegenerateHotspots = (): void => {
    const nextSeed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    setHotspotSeed(nextSeed);
    if (world !== null) {
      world.sim.config.hotspots = null;
      initializeHotspots(world.sim, nextSeed);
      refreshRenderers();
    }
  };

  const activeCell =
    world !== null && selectedCell !== null
      ? {
          latitude: (world.grid.lat[selectedCell]! * 180) / Math.PI,
          longitude: (world.grid.lon[selectedCell]! * 180) / Math.PI,
          elevation:
            world.display.elevationM[selectedCell]! - world.sim.seaLevelM,
          plate: world.display.plateId[selectedCell]!,
          crust: world.display.crustType[selectedCell] === 1 ? '大陸' : '海洋',
          thickness: world.display.thickness[selectedCell]!,
          age: world.display.age[selectedCell]!,
          volcanic: world.display.volcanic?.[selectedCell] ?? 0,
          sediment: world.display.sediment?.[selectedCell] ?? 0,
        }
      : null;

  return (
    <main className="globe-app">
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

      <aside className="control-panel">
        <div className="title-block">
          <span className="eyebrow">TECTOSIM · M5</span>
          <h1>初期生成とプレート運動</h1>
        </div>

        <div className="view-switch" role="group" aria-label="表示モード">
          <button
            type="button"
            className={viewMode === '3d' ? 'selected' : ''}
            onClick={() => setViewMode('3d')}
          >
            3D
          </button>
          <button
            type="button"
            className={viewMode === '2d' ? 'selected' : ''}
            onClick={() => setViewMode('2d')}
          >
            2D
          </button>
        </div>

        <section className="generation-section" aria-label="初期状態の自動生成">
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
              onChange={(event) => setSubdivision(Number(event.target.value))}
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
            <span className="mode-manual" aria-disabled="true">
              手動 · M7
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
                  max={Math.min(PARAMETER_RANGES.plateCount.max, plateCountMax)}
                  step={1}
                  value={plateCountMin}
                  onChange={setPlateCountMin}
                />
                <Slider
                  label="プレート数の最大"
                  min={Math.max(PARAMETER_RANGES.plateCount.min, plateCountMin)}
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

          <button
            type="button"
            className="generate-button"
            disabled={!seedIsValid || isGenerating}
            onClick={handleGenerate}
          >
            {isGenerating ? '生成中…' : '初期状態を生成'}
          </button>
        </section>

        <section className="simulation-section" aria-label="シミュレーション">
          <div className="section-heading">
            <h2>シミュレーション</h2>
            <span>
              {simStep} ステップ · {simTimeMyr.toFixed(0)} Myr
            </span>
          </div>
          <div className="simulation-buttons">
            <button
              type="button"
              className="step-button"
              disabled={world === null || isGenerating || isRunning}
              onClick={stepOnce}
            >
              1ステップ進める
            </button>
            <button
              type="button"
              className="run-button"
              disabled={world === null || isGenerating}
              onClick={() => setIsRunning((current) => !current)}
            >
              {isRunning ? '停止' : '連続実行'}
            </button>
          </div>
          <p className="field-note">再生機能はM6で実装予定です。</p>
        </section>

        <section
          className="simulation-section"
          aria-label="力のつり合い・イベント設定"
        >
          <div className="section-heading">
            <h2>力のつり合い・イベント</h2>
            <span>M5</span>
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
            α=0ではωが凍結します。設定は実行中のシミュレーションに即時反映され、次回の初期生成にも引き継がれます。
          </p>
        </section>

        <section className="simulation-section" aria-label="火山・侵食設定">
          <div className="section-heading">
            <h2>火山・侵食</h2>
            <span>M4</span>
          </div>
          <div className="overlay-options">
            <label>
              <input
                type="checkbox"
                checked={volcanoEnabled}
                onChange={(event) => handleVolcanoEnabled(event.target.checked)}
              />
              火山・ホットスポット
            </label>
            <label>
              <input
                type="checkbox"
                checked={erosionEnabled}
                onChange={(event) => handleErosionEnabled(event.target.checked)}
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
            設定は実行中のシミュレーションに即時反映され、次回の初期生成にも引き継がれます。
          </p>
        </section>

        <section className="display-section" aria-label="表示設定">
          <h2>表示レイヤー</h2>
          <label className="compact-field">
            <span>基本レイヤー</span>
            <select
              value={layer}
              onChange={(event) => setLayer(event.target.value as DisplayLayer)}
            >
              {(Object.keys(LAYER_LABELS) as DisplayLayer[]).map((item) => (
                <option key={item} value={item}>
                  {LAYER_LABELS[item]}
                </option>
              ))}
            </select>
          </label>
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
                  {(Object.keys(PROJECTION_LABELS) as MapProjection[]).map(
                    (item) => (
                      <option key={item} value={item}>
                        {PROJECTION_LABELS[item]}
                      </option>
                    ),
                  )}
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
                        Math.max(-90, Math.min(90, Number(event.target.value))),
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
              <p className="field-note">地図をドラッグしてパンできます。</p>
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

        {error !== null && (
          <div className="error-message" role="alert">
            生成・表示エラー: {error}
          </div>
        )}
      </aside>

      <div className="status-bar" role="status" aria-live="polite">
        <span>
          {world
            ? `seed ${world.seed} · n=${world.grid.n} · ${simStep} ステップ · ${simTimeMyr.toFixed(0)} Myr`
            : '準備中'}
        </span>
        <span>{fps === null ? '--' : fps} FPS</span>
      </div>

      {activeCell !== null && (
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
          <span>標高 {activeCell.elevation.toFixed(0)} m</span>
          <span>
            {activeCell.crust}地殻 · {activeCell.thickness.toFixed(1)} km
          </span>
          <span>年齢 {activeCell.age.toFixed(1)} Myr</span>
          <span>
            火山体 {activeCell.volcanic.toFixed(2)} km · 堆積物{' '}
            {activeCell.sediment.toFixed(2)} km
          </span>
          <span>プレート {activeCell.plate}</span>
        </aside>
      )}

      <aside className="legend" aria-label={`${LAYER_LABELS[layer]}の凡例`}>
        <strong>{LAYER_LABELS[layer]}</strong>
        {getLegend(layer).map((entry) => (
          <span className="legend-entry" key={entry.label}>
            <i style={{ backgroundColor: entry.color }} />
            {entry.label}
          </span>
        ))}
      </aside>
    </main>
  );
}
