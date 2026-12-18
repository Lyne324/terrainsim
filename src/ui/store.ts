import { create } from 'zustand';

interface SimulationState {
  isRunning: boolean;
  setRunning: (isRunning: boolean) => void;
}

export const useSimulationStore = create<SimulationState>((set) => ({
  isRunning: false,
  setRunning: (isRunning) => set({ isRunning }),
}));
