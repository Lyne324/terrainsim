// Calculation worker entry point (spec 10.4). All simulation
// state lives in the engine inside this worker; the main
// thread receives frames/metadata only, with frame buffers
// transferred.

import { SimulationWorkerEngine } from './engine.ts';
import type { WorkerCommand, WorkerEvent } from './protocol.ts';

interface WorkerScope {
  addEventListener(
    type: 'message',
    listener: (event: { data: WorkerCommand }) => void,
  ): void;
  postMessage(message: WorkerEvent, transfer?: ArrayBuffer[]): void;
}

const scope = self as unknown as WorkerScope;

const engine = new SimulationWorkerEngine((event, transferables) => {
  scope.postMessage(event, transferables);
});

scope.addEventListener('message', (event) => {
  engine.handle(event.data);
});
