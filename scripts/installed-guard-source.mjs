// Installed only as guard-evidence.js in a temporary test extension.
export * from './fixture-readers.js';
import { createGuardService as create, historyEvidence, netPosition } from './fixture-readers.js';
import venue from './fixture-venue.js';

export function createGuardService(options) {
  // The simulated venue publishes complete account and history snapshots on a
  // 100 ms grid even if their contents have not changed. Reads only consume a
  // published snapshot. They cannot renew the timestamps of cached responses.
  let published;
  function publish() {
    const sequence = Math.floor(Date.now() / 100);
    published = { sourceAt: sequence * 100, sequence: String(sequence), verified: true };
  }
  publish();
  setInterval(publish, 100);
  const policy = { route: 'Synthetic ' + venue, calibration: 'installed-fixture/1', ttlMs: 3000 };
  return create({ ...options, freshnessPolicies: { [venue]: policy },
    readHistory: async (...args) => {
      const snapshot = published;
      const history = await historyEvidence(...args);
      if (args[0] !== venue) return history;
      // Phoenix orders state and receipts by the actual slot/index, not time alone.
      const historySource = venue === 'phoenix' && history.historySource
        ? { ...history.historySource, sourceAt: snapshot.sourceAt } : snapshot;
      return { ...history, historySource, ...(history.stateSource && { stateSource: {
        ...history.stateSource, sourceAt: snapshot.sourceAt,
      } }) };
    },
    readPosition: async (...args) => {
      const snapshot = published;
      const position = await netPosition(...args, Date.now);
      return venue === 'bulk' && args[0] === venue && position ? { ...position, stateSource: snapshot } : position;
    },
  });
}
