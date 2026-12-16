import { useEffect, useRef, useState } from 'react';
import { createSphereGrid } from '../core/grid.ts';
import { createNoise } from '../core/noise.ts';
import { deriveSeed } from '../core/rng.ts';
import {
  PARAMETER_RANGES,
  PLANET_DEFAULTS,
  PREVIEW_NOISE_DEFAULTS,
  RENDER_DEFAULTS,
  SIMULATION_DEFAULTS,
} from '../config/defaults.ts';
import { createGlobe, ELEVATION_COLOR_LEGEND } from '../render/globe.ts';
import type { Globe } from '../render/globe.ts';

interface Configuration {
  subdivision: number;
  seed: number;
  generation: number;
}

const INITIAL_CONFIGURATION: Configuration = {
  subdivision: SIMULATION_DEFAULTS.subdivision,
  seed: 1,
  generation: 0,
};

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<Globe | null>(null);
  const [subdivision, setSubdivision] = useState<number>(
    SIMULATION_DEFAULTS.subdivision,
  );
  const [seedText, setSeedText] = useState('1');
  const [exaggeration, setExaggeration] = useState<number>(
    RENDER_DEFAULTS.elevationExaggeration,
  );
  const [configuration, setConfiguration] = useState(INITIAL_CONFIGURATION);
  const [fps, setFps] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const seed = Number(seedText);
  const seedIsValid =
    seedText.trim().length > 0 &&
    Number.isInteger(seed) &&
    seed >= 0 &&
    seed <= 0xffff_ffff;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    let globe: Globe | null = null;
    try {
      setError(null);
      setFps(null);
      const grid = createSphereGrid(configuration.subdivision);
      const noise = createNoise(
        deriveSeed(configuration.seed, 'preview-elevation'),
      );
      const elevationM = new Float32Array(grid.cellCount);
      for (let cell = 0; cell < grid.cellCount; cell += 1) {
        const offset = cell * 3;
        elevationM[cell] =
          noise.fbm(
            grid.positions[offset]!,
            grid.positions[offset + 1]!,
            grid.positions[offset + 2]!,
            PREVIEW_NOISE_DEFAULTS.octaves,
            PREVIEW_NOISE_DEFAULTS.frequency,
            PREVIEW_NOISE_DEFAULTS.gain,
          ) * PREVIEW_NOISE_DEFAULTS.elevationAmplitudeM;
      }

      globe = createGlobe(container, grid, {
        radiusKm: PLANET_DEFAULTS.radiusKm,
        exaggeration,
        onFps: setFps,
      });
      globeRef.current = globe;
      globe.updateElevation(elevationM);
    } catch (caught) {
      globe?.dispose();
      globeRef.current = null;
      setError(caught instanceof Error ? caught.message : String(caught));
    }

    return () => {
      globe?.dispose();
      if (globeRef.current === globe) {
        globeRef.current = null;
      }
    };
  }, [configuration]);

  useEffect(() => {
    globeRef.current?.setExaggeration(exaggeration);
  }, [exaggeration]);

  const handleGenerate = (): void => {
    if (!seedIsValid) return;
    setConfiguration((current) => ({
      subdivision,
      seed,
      generation: current.generation + 1,
    }));
  };

  return (
    <main className="globe-app">
      <div className="globe-canvas" ref={containerRef} />
      <header className="control-panel">
        <div className="title-block">
          <span className="eyebrow">TECTOSIM · M1</span>
          <h1>球面グリッド</h1>
        </div>
        <label>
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
        <label className="seed-control">
          <span>シード</span>
          <input
            type="number"
            min="0"
            max="4294967295"
            step="1"
            value={seedText}
            aria-invalid={!seedIsValid}
            onChange={(event) => setSeedText(event.target.value)}
          />
        </label>
        <label className="exaggeration-control">
          <span>標高の誇張率</span>
          <input
            type="range"
            min={PARAMETER_RANGES.elevationExaggeration.min}
            max={PARAMETER_RANGES.elevationExaggeration.max}
            value={exaggeration}
            onChange={(event) => setExaggeration(Number(event.target.value))}
          />
          <output>{exaggeration}×</output>
        </label>
        <button type="button" disabled={!seedIsValid} onClick={handleGenerate}>
          再生成
        </button>
        <div className="fps-readout" role="status" aria-live="polite">
          {fps === null ? '--' : fps} FPS
        </div>
      </header>
      <aside className="legend" aria-label="標高の凡例">
        <strong>標高</strong>
        {ELEVATION_COLOR_LEGEND.map((entry) => (
          <span className="legend-entry" key={entry.label}>
            <i style={{ backgroundColor: entry.color }} />
            {entry.label}
          </span>
        ))}
      </aside>
      {error !== null && (
        <div className="error-message" role="alert">
          3Dビューを初期化できませんでした: {error}
        </div>
      )}
    </main>
  );
}
