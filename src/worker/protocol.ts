export type WorkerCommand =
  | { type: 'init'; seed: number; subdivision: number }
  | { type: 'run'; steps: number }
  | { type: 'pause' }
  | { type: 'seek'; timeMyr: number }
  | { type: 'loadCheckpoint'; checkpoint: ArrayBuffer }
  | { type: 'edit'; edit: unknown };

export type WorkerEvent =
  | { type: 'progress'; completedSteps: number; totalSteps: number }
  | { type: 'frameReady'; frame: ArrayBuffer }
  | { type: 'checkpointReady'; checkpoint: ArrayBuffer }
  | { type: 'error'; message: string };
