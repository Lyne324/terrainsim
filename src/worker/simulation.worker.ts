import type { WorkerCommand, WorkerEvent } from './protocol.ts';

interface WorkerScope {
  addEventListener(
    type: 'message',
    listener: (event: { data: WorkerCommand }) => void,
  ): void;
  postMessage(message: WorkerEvent): void;
}

const scope = self as unknown as WorkerScope;

scope.addEventListener('message', (event) => {
  const command = event.data;
  if (command.type === 'run') {
    const response: WorkerEvent = {
      type: 'progress',
      completedSteps: 0,
      totalSteps: command.steps,
    };
    scope.postMessage(response);
  }
});
