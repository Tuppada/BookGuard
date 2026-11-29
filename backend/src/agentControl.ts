let stopped = false;
const activeRuns = new Set<string>();

export function isAgentStopped(): boolean {
  return stopped;
}

export function beginAgentRun(runId: string): boolean {
  if (stopped) return false;
  activeRuns.add(runId);
  return true;
}

export function finishAgentRun(runId: string): void {
  activeRuns.delete(runId);
}

export function stopAgent(): { stopped: boolean; cancelledRuns: number } {
  stopped = true;
  const cancelledRuns = activeRuns.size;
  activeRuns.clear();
  return { stopped, cancelledRuns };
}

export function resumeAgent(): { stopped: boolean; cancelledRuns: number } {
  stopped = false;
  return { stopped, cancelledRuns: 0 };
}

export function agentControlStatus() {
  return { stopped, activeRuns: activeRuns.size };
}
