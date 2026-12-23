import { RECORDING_MODES } from './disc-capacity.mjs';

const modeStorageKey = 'platinum-md-next.recording-mode';
const groupStorageKey = 'platinum-md-next.use-group';

export function readRecordingMode() {
  try {
    const value = globalThis.localStorage.getItem(modeStorageKey);
    return RECORDING_MODES.includes(value) ? value : 'SP';
  } catch { return 'SP'; }
}

export function saveRecordingMode(value) {
  if (!RECORDING_MODES.includes(value)) return false;
  try { globalThis.localStorage.setItem(modeStorageKey, value); return true; }
  catch { return false; }
}

export function readUseGroup() {
  try {
    return globalThis.localStorage.getItem(groupStorageKey) === 'on';
  } catch { return false; }
}

export function saveUseGroup(enabled) {
  try { globalThis.localStorage.setItem(groupStorageKey, enabled ? 'on' : 'off'); return true; }
  catch { return false; }
}
