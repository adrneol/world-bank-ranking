import path from 'node:path';
import config from '../config.js';
import { createConfiguredTursoHandle, createSynchronizationLocalHandle, initDatabase, pingDatabase } from '../db/index.js';
import { createRefreshSynchronization, closeRefreshSynchronization, recoverAbandonedRefreshLock } from '../wb/ingest.js';

// Probe/init a non-serving target independently. Closing a timed-out peer
// client never closes the serving handle or its currently published dataset.
async function boundedProbe(handle, initialize = false) {
  let timer;
  try {
    await Promise.race([
      (async () => { if (initialize) await initDatabase(handle); await pingDatabase(handle); })(),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Synchronization target probe timed out.')), 10000); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Open at most one reusable non-serving client per configured provider. */
export function createRefreshTargets(shared) {
  const handles = new Map();
  const opening = new Map();
  const identities = new WeakMap();
  const configured = ['sqlite', ...(config.tursoDatabaseUrl ? ['turso'] : [])];
  const production = shared.isProduction;
  const declaredDisk = path.isAbsolute(config.sqlitePersistentDirectory);
  const excludedLocal = production && shared.provider === 'turso' && !declaredDisk;
  const state = createRefreshSynchronization({
    identify: handle => identities.get(handle) ?? shared.provider,
    configured: excludedLocal ? configured.filter(id => id !== 'sqlite') : configured,
    async open(id) {
      if (opening.has(id)) return opening.get(id);
      const work = (async () => {
        let handle = handles.get(id);
        if (!handle) {
          handle = id === 'turso' ? createConfiguredTursoHandle() : await createSynchronizationLocalHandle();
          try { await boundedProbe(handle, id === 'turso'); }
          catch (error) { handle.close(); throw error; }
          handles.set(id, handle);
        } else {
          try { await boundedProbe(handle); }
          catch (error) { handles.delete(id); handle.close(); throw error; }
        }
        await recoverAbandonedRefreshLock(handle, { local: id === 'sqlite' });
        return { db: handle, close() {} };
      })();
      opening.set(id, work);
      try { return await work; } finally { opening.delete(id); }
    },
  });
  state.remember = (handle, id) => { if (handle) identities.set(handle, id); };
  state.activeHandle = () => shared.current;
  state.remember(shared.current, shared.provider);
  if (excludedLocal) state.targets.sqlite = { state: 'unavailable', reason: 'SQLITE_PERSISTENCE_UNVERIFIED' };
  if (!config.tursoDatabaseUrl) state.targets.turso = { state: 'unconfigured' };
  state.close = async () => {
    await closeRefreshSynchronization(state);
    for (const handle of handles.values()) { try { handle.close(); } catch {} }
    handles.clear();
  };
  return state;
}
