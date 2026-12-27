// Playback bar (spec 7.5/8.1): one compact row by default
// (play/pause, 1-step stepping, time slider with event
// markers, time, speed menu, compute button, recompute
// progress); reverse/loop/frame stepping/numeric seek/speed
// slider/memory figures appear when expanded. Playback
// reads retained frames on the main thread; computation
// continues in the worker independently of playback pause.

import { PLAYBACK_DEFAULTS } from '../config/defaults.ts';
import type { ComputeStatus, SimEventRecord } from '../worker/protocol.ts';

/** Discrete-event labels (spec 7.6), indexed by EVENT_*. */
export const EVENT_LABELS = [
  '衝突による固着',
  'スラブ切断',
  '小プレートの統合',
  '沈み込み開始',
  '大陸リフト',
] as const;

export interface PlaybackBarProps {
  disabled: boolean;
  positionMyr: number;
  computedTimeMyr: number;
  durationMyr: number;
  isPlaying: boolean;
  direction: 1 | -1;
  speed: number;
  loop: boolean;
  waitingForCompute: boolean;
  computeStatus: ComputeStatus | 'initialising';
  completedSteps: number;
  totalSteps: number;
  frameIntervalSteps: number;
  frameBytes: number;
  frameBudgetBytes: number;
  checkpointIntervalSteps: number;
  checkpointCount: number;
  checkpointBytes: number;
  checkpointBudgetBytes: number;
  onPlayPause: () => void;
  onDirectionChange: (direction: 1 | -1) => void;
  onSpeedChange: (speed: number) => void;
  onLoopChange: (loop: boolean) => void;
  onSeek: (timeMyr: number) => void;
  onFrameStep: (direction: 1 | -1) => void;
  onStepStep: (direction: 1 | -1) => void;
  onComputeStart: () => void;
  onComputePause: () => void;
  onComputeCancel: () => void;
  /** Discrete events for the timeline markers (spec 7.6). */
  events: SimEventRecord[];
  onEventJump: (event: SimEventRecord) => void;
  /** Recompute progress while a seek is running, else null. */
  seekProgress: { recomputedSteps: number; totalSteps: number } | null;
  onCancelSeek: () => void;
  /** Expanded rows (reverse, loop, numeric seek, memory). */
  expanded: boolean;
  onToggleExpanded: () => void;
  /** Hide the bar, leaving minimal restore controls (key B). */
  onHide: () => void;
  /** Edit/undo/redo recompute progress, shown even in one row. */
  recomputeProgress: {
    reason: 'edit' | 'undo' | 'redo';
    recomputedSteps: number;
    totalSteps: number;
  } | null;
  onCancelRecompute: () => void;
}

const COMPUTE_STATUS_LABELS: Record<PlaybackBarProps['computeStatus'], string> =
  {
    initialising: '初期化中',
    ready: '計算前',
    running: '計算中',
    paused: '計算一時停止中',
    cancelled: '計算キャンセル済み',
    complete: '計算完了',
  };

function formatMegabytes(bytes: number): string {
  return `${(bytes / PLAYBACK_DEFAULTS.bytesPerMegabyte).toFixed(1)} MB`;
}

export default function PlaybackBar(props: PlaybackBarProps) {
  const {
    disabled,
    positionMyr,
    computedTimeMyr,
    durationMyr,
    isPlaying,
    direction,
    speed,
    loop,
    waitingForCompute,
    computeStatus,
    completedSteps,
    totalSteps,
    frameIntervalSteps,
    frameBytes,
    frameBudgetBytes,
    checkpointIntervalSteps,
    checkpointCount,
    checkpointBytes,
    checkpointBudgetBytes,
    expanded,
  } = props;
  const progress =
    totalSteps > 0 ? Math.min(1, completedSteps / totalSteps) : 0;
  const logMin = Math.log(PLAYBACK_DEFAULTS.speedMin);
  const logMax = Math.log(PLAYBACK_DEFAULTS.speedMax);
  const speedIsPreset = PLAYBACK_DEFAULTS.speedPresets.some(
    (preset) => preset === speed,
  );

  return (
    <section className="playback-bar" aria-label="再生バー">
      <div className="playback-row playback-main-row">
        <button
          type="button"
          className="playback-play"
          disabled={disabled}
          aria-label={isPlaying ? '一時停止' : '再生'}
          onClick={props.onPlayPause}
        >
          {isPlaying ? '❙❙' : '▶'}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => props.onStepStep(-1)}
          aria-label="1ステップ戻る"
        >
          -1
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => props.onStepStep(1)}
          aria-label="1ステップ進む"
        >
          +1
        </button>
        <div className="playback-slider-wrap">
          {props.events.length > 0 && (
            <div
              className="playback-events"
              role="group"
              aria-label="イベントの目印"
            >
              {props.events.map((event, index) => (
                <button
                  type="button"
                  key={`${event.timeMyr}-${event.type}-${index}`}
                  className={`playback-event-marker event-type-${event.type}`}
                  style={{
                    left: `${durationMyr > 0 ? (event.timeMyr / durationMyr) * 100 : 0}%`,
                  }}
                  title={`${EVENT_LABELS[event.type] ?? 'イベント'} ${event.timeMyr.toFixed(0)} Myr`}
                  aria-label={`${EVENT_LABELS[event.type] ?? 'イベント'} ${event.timeMyr.toFixed(0)} Myrへ移動`}
                  disabled={disabled}
                  onClick={() => props.onEventJump(event)}
                />
              ))}
            </div>
          )}
          <input
            className="playback-slider"
            type="range"
            min={0}
            max={Math.max(durationMyr, 0)}
            step={0.1}
            value={Math.min(positionMyr, durationMyr)}
            disabled={disabled}
            aria-label="時刻シーク"
            onChange={(event) => props.onSeek(Number(event.target.value))}
          />
        </div>
        <span className="playback-time" aria-live="off">
          {Math.round(positionMyr)} / {durationMyr.toFixed(0)} Myr
          {waitingForCompute && (
            <span className="playback-waiting">計算待ち</span>
          )}
        </span>
        <select
          className="playback-speed-menu"
          value={speedIsPreset ? String(speed) : 'custom'}
          disabled={disabled}
          aria-label="再生速度"
          onChange={(event) => {
            const value = Number(event.target.value);
            if (Number.isFinite(value)) props.onSpeedChange(value);
          }}
        >
          {!speedIsPreset && (
            <option value="custom">{speed.toFixed(speed < 1 ? 2 : 1)}×</option>
          )}
          {PLAYBACK_DEFAULTS.speedPresets.map((preset) => (
            <option key={preset} value={preset}>
              {preset}×
            </option>
          ))}
        </select>
        {computeStatus !== 'running' && computeStatus !== 'complete' && (
          <button
            type="button"
            disabled={disabled}
            onClick={props.onComputeStart}
          >
            {completedSteps > 0 ? '計算再開' : '計算開始'}
          </button>
        )}
        {computeStatus === 'running' && (
          <>
            <button type="button" onClick={props.onComputePause}>
              計算一時停止
            </button>
            <button type="button" onClick={props.onComputeCancel}>
              キャンセル
            </button>
          </>
        )}
        <button
          type="button"
          className={expanded ? 'selected' : ''}
          aria-expanded={expanded}
          onClick={props.onToggleExpanded}
        >
          詳細
        </button>
        <button
          type="button"
          aria-label="下部バーを隠す (B)"
          onClick={props.onHide}
        >
          ∨ B
        </button>
      </div>

      {(props.seekProgress !== null || props.recomputeProgress !== null) && (
        <div className="playback-row playback-progress-row">
          {props.seekProgress !== null && (
            <span className="playback-seek-progress" role="status">
              再計算中 {props.seekProgress.recomputedSteps}/
              {props.seekProgress.totalSteps} ステップ
              <progress
                value={
                  props.seekProgress.totalSteps > 0
                    ? props.seekProgress.recomputedSteps /
                      props.seekProgress.totalSteps
                    : 1
                }
                max={1}
                aria-label="再計算進捗"
              />
              <button type="button" onClick={props.onCancelSeek}>
                再計算をキャンセル
              </button>
            </span>
          )}
          {props.recomputeProgress !== null && (
            <span className="playback-seek-progress" role="status">
              {props.recomputeProgress.reason === 'undo'
                ? '取り消し'
                : props.recomputeProgress.reason === 'redo'
                  ? 'やり直し'
                  : '途中編集'}
              の再計算中 {props.recomputeProgress.recomputedSteps}/
              {props.recomputeProgress.totalSteps} ステップ
              <progress
                value={
                  props.recomputeProgress.totalSteps > 0
                    ? props.recomputeProgress.recomputedSteps /
                      props.recomputeProgress.totalSteps
                    : 1
                }
                max={1}
                aria-label="編集の再計算進捗"
              />
              <button type="button" onClick={props.onCancelRecompute}>
                キャンセル（操作前に戻す）
              </button>
            </span>
          )}
        </div>
      )}

      {expanded && (
        <>
          <div className="playback-row playback-controls">
            <button
              type="button"
              disabled={disabled}
              onClick={() => props.onSeek(0)}
              aria-label="先頭へ"
            >
              |◀
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => props.onFrameStep(-1)}
              aria-label="1フレーム戻る"
            >
              ◀|
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => props.onFrameStep(1)}
              aria-label="1フレーム進む"
            >
              |▶
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => props.onSeek(computedTimeMyr)}
              aria-label="計算済み先端へ"
            >
              ▶|
            </button>
            <div
              className="playback-direction"
              role="group"
              aria-label="再生方向"
            >
              <button
                type="button"
                className={direction > 0 ? 'selected' : ''}
                disabled={disabled}
                onClick={() => props.onDirectionChange(1)}
              >
                順再生
              </button>
              <button
                type="button"
                className={direction < 0 ? 'selected' : ''}
                disabled={disabled}
                onClick={() => props.onDirectionChange(-1)}
              >
                逆再生
              </button>
            </div>
            <label className="playback-loop">
              <input
                type="checkbox"
                checked={loop}
                disabled={disabled}
                onChange={(event) => props.onLoopChange(event.target.checked)}
              />
              ループ
            </label>
            <form
              className="playback-seek-form"
              onSubmit={(event) => {
                event.preventDefault();
                const input = event.currentTarget.elements.namedItem(
                  'seekMyr',
                ) as HTMLInputElement;
                const value = Number(input.value);
                if (Number.isFinite(value)) props.onSeek(value);
              }}
            >
              <input
                name="seekMyr"
                type="number"
                min={0}
                max={durationMyr}
                step={1}
                defaultValue={Math.round(positionMyr)}
                key={isPlaying ? 'playing' : Math.round(positionMyr)}
                disabled={disabled}
                aria-label="時刻（Myr）"
              />
              <span>Myr</span>
              <button type="submit" disabled={disabled}>
                移動
              </button>
            </form>
            <span className="playback-computed">
              計算済み {computedTimeMyr.toFixed(0)} Myr
            </span>
          </div>

          <div className="playback-row playback-speed">
            <span>速度</span>
            <div
              className="playback-presets"
              role="group"
              aria-label="速度プリセット"
            >
              {PLAYBACK_DEFAULTS.speedPresets.map((preset) => (
                <button
                  type="button"
                  key={preset}
                  className={speed === preset ? 'selected' : ''}
                  disabled={disabled}
                  onClick={() => props.onSpeedChange(preset)}
                >
                  {preset}×
                </button>
              ))}
            </div>
            <input
              type="range"
              min={logMin}
              max={logMax}
              step={0.01}
              value={Math.log(speed)}
              disabled={disabled}
              aria-label="再生速度（対数）"
              onChange={(event) =>
                props.onSpeedChange(Math.exp(Number(event.target.value)))
              }
            />
            <output>{speed.toFixed(speed < 1 ? 2 : 1)}×</output>
          </div>

          <div className="playback-row playback-compute">
            <span className="playback-compute-status">
              {COMPUTE_STATUS_LABELS[computeStatus]} {completedSteps}/
              {totalSteps} ステップ
            </span>
            <progress value={progress} max={1} aria-label="計算進捗" />
            <span className="playback-frame-info">
              フレーム間隔 {frameIntervalSteps} ステップ ·{' '}
              {formatMegabytes(frameBytes)} /{' '}
              {formatMegabytes(frameBudgetBytes)}
              {' · '}チェックポイント {checkpointIntervalSteps} ステップ間隔 ·{' '}
              {checkpointCount} 件 {formatMegabytes(checkpointBytes)} /{' '}
              {formatMegabytes(checkpointBudgetBytes)}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
