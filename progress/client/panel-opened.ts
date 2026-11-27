// The panel reports here once it has recorded that it was opened, so the
// "Progress" pill goes away at once rather than on the next poll.
// The marker file is the only lasting record. Host is part of the key so one
// host's panel does not clear another host's pill.
const listeners = new Set<(hostId: string, agentId: string) => void>();

export function notePanelOpened(hostId: string, agentId: string) {
  for (const listener of listeners) listener(hostId, agentId);
}

export function onPanelOpened(listener: (hostId: string, agentId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
