export type AgentTraceEntry = {
  id: string;
  at: string;
  level: 'info' | 'decision' | 'tool' | 'warning';
  event: string;
  details: Record<string, unknown>;
};

const traces = new Map<string, AgentTraceEntry[]>();
const MAX_ENTRIES = 200;

export function appendAgentTrace(
  sessionId: string,
  level: AgentTraceEntry['level'],
  event: string,
  details: Record<string, unknown> = {}
) {
  const entries = traces.get(sessionId) ?? [];
  entries.push({
    id: `trace_${Date.now()}_${entries.length}`,
    at: new Date().toISOString(),
    level,
    event,
    details
  });
  traces.set(sessionId, entries.slice(-MAX_ENTRIES));
}

export function getAgentTrace(sessionId: string): AgentTraceEntry[] {
  return [...(traces.get(sessionId) ?? [])];
}

export function clearAgentTrace(sessionId: string) {
  traces.delete(sessionId);
}
