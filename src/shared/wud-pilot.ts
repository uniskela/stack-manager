export const WUD_PILOT_MAX_PAIRS = 20;

export interface WudPilotChoice {
  stackId: string;
  stackName: string;
  watcher: string;
  project: string;
  repositoryName: string;
  branch: string;
  composePath: string;
}

export interface WudPilotVerification {
  reference: string;
  pairIds: string[];
}

export interface WudPilotPreview {
  id: string;
  expiresAt: string;
  choices: Array<WudPilotChoice & { pairId: string; commit: string }>;
  omitted: number;
}

export type WudPilotStatus = 'pending' | 'applied' | 'stopped' | 'expired' | 'changed' | 'rolled_back';

export interface WudPilotView {
  id: string;
  status: WudPilotStatus;
  expiresAt: string;
  choices: Array<WudPilotChoice & { confirmRevision: string | null }>;
  removed: number;
  preserved: number;
}
