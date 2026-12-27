import { hasResultConflict, isReplay, playerName, readResult } from './score.js';

// A result is eligible only after observing the corresponding play. Browsing
// a score, changing accounts or reconnecting on the result screen cannot
// create a record. A cancelled first read may finish *after* the result.
export function createRecorder({ lookup, save, clock = globalThis, now = Date.now, settleMs = 750 }) {
  let previous, session, screen, timer;
  const pending = new Map();

  function flush() {
    if (previous === 2) return;
    // The timer may expire before the chart loads. While still on this
    // screen keep the candidate revocable until it can actually be saved.
    if (screen?.settled && screen.row) {
      const entry = lookup(screen.key);
      if (entry?.objectCount === screen.row.total) {
        const retract = save({ ...screen.row, key: screen.key }, entry.result);
        // A very late correction can arrive after setup already shows the
        // score. Retain a receipt only for a fresh insertion on this screen.
        screen = typeof retract === 'function' ? { owner: screen.owner, retract } : null;
      }
    }
    for (const [id, row] of pending) {
      const entry = lookup(row.key);
      if (!entry) continue;
      pending.delete(id);
      if (entry.objectCount === row.total) save(row, entry.result);
    }
  }

  function enqueue() {
    const candidate = screen;
    screen = null;
    if (!candidate?.row) return;
    const { row, key } = candidate;
    const id = JSON.stringify([row.owner, row.id]);
    pending.set(id, { ...row, key });
    if (pending.size > 32) pending.delete(pending.keys().next().value);
  }

  function reset() {
    clock.clearTimeout(timer);
    previous = session = screen = null;
    pending.clear();
  }

  function track(frame, { state, mods, key }, enabled, calibrating = false) {
    if (!enabled) {
      if (previous != null || pending.size) reset();
      return;
    }
    const owner = playerName(frame);
    const from = previous;
    previous = state;
    if (from === 7 && state !== 7) {
      clock.clearTimeout(timer);
      enqueue();
      flush();
    }
    if (state === 2) {
      // tosu can send the state before profile and beatmap data are ready.
      // Keep partial identity until complete, but latch explicit conflicts.
      if (from !== 2) session = { calibrating };
      if (!session) return;
      const performer = frame.play?.playerName?.trim?.();
      session.owner ||= owner;
      session.key ||= key;
      if (!mods.recordable || isReplay(frame) || (performer && session.owner && performer !== session.owner)
        || (owner && owner !== session.owner) || (key && key !== session.key)) session = null;
      return;
    }
    if (state === 7 && from === 2 && session?.key && session.owner) {
      screen = { ...session, at: now(), settled: false };
      timer = clock.setTimeout(() => {
        if (!screen) return;
        screen.settled = true;
        flush();
      }, settleMs);
    }
    session = null;
    if (screen && state === 7) {
      // Missing fields can arrive later. An explicit contradiction instead
      // invalidates the whole 2 -> 7 transition, including earlier frames.
      if (hasResultConflict(frame, screen.owner)) {
        clock.clearTimeout(timer);
        screen.retract?.();
        screen = null;
      } else if (!screen.retract) {
        const entry = lookup(screen.key);
        const row = readResult(frame, { now: screen.at, objectCount: entry?.objectCount, calibrating: screen.calibrating });
        if (row && row.checksum + '#' + row.rate === screen.key) {
          screen.row = { ...row, enteredAt: screen.at, calibrationOnly: screen.calibrating };
        }
        if (screen.settled && entry) flush();
      }
    }
    if (from === 2) flush();
  }
  return { track, flush, reset };
}
