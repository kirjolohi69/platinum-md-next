export const RECORDING_MODES = ['SP', 'LP2', 'LP4'];
export const MODE_FACTORS = Object.freeze({ SP: 1, LP2: 2, LP4: 4 });
const FORMAT_ORDER = ['SP', 'LP2', 'LP4', 'MONO'];

export function parseCapacitySeconds(value) {
  if (typeof value !== 'string') return 0;
  const match = value.trim().match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d{2}))?$/);
  if (!match) return 0;
  const [, h, m, s, frames] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + (frames ? Number(frames) / 75 : 0);
}

export function formatDuration(seconds) {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function discFormats(tracks = []) {
  const seen = new Set();
  for (const track of tracks || []) {
    const raw = typeof track?.bitrate === 'string' ? track.bitrate.trim().toUpperCase() : '';
    if (raw) seen.add(raw);
  }
  return [...seen].sort((a, b) => {
    const ia = FORMAT_ORDER.indexOf(a), ib = FORMAT_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

export function freeSpaceByMode(disc) {
  const availableSpSeconds = parseCapacitySeconds(disc?.availableTime);
  return {
    SP: availableSpSeconds * MODE_FACTORS.SP,
    LP2: availableSpSeconds * MODE_FACTORS.LP2,
    LP4: availableSpSeconds * MODE_FACTORS.LP4
  };
}

function neededSpForMode(tracks, mode) {
  const factor = MODE_FACTORS[mode] || 1;
  // Matches app/service.cjs: reserve two SP seconds per track for allocation units.
  return (tracks || []).reduce((sum, track) => sum + Math.max(0, Number(track?.duration) || 0) / factor + 2, 0);
}

export function queueFit(disc, tracks = [], mode = 'SP') {
  const factor = MODE_FACTORS[mode] || 1;
  const list = tracks || [];
  const totalSpSeconds = parseCapacitySeconds(disc?.totalTime);
  const recordedSpSeconds = parseCapacitySeconds(disc?.recordedTime);
  const availableSpSeconds = parseCapacitySeconds(disc?.availableTime);
  const neededSpSeconds = neededSpForMode(list, mode);
  const totalTracks = (disc?.tracks?.length || 0) + list.length;
  const tooManyTracks = totalTracks > 255;
  const fitsCapacity = neededSpSeconds <= availableSpSeconds;
  const fits = fitsCapacity && !tooManyTracks;
  const remainingSpSeconds = Math.max(0, availableSpSeconds - neededSpSeconds);
  const overflowSpSeconds = Math.max(0, neededSpSeconds - availableSpSeconds);
  const usedBase = totalSpSeconds > 0 ? totalSpSeconds : Math.max(recordedSpSeconds + availableSpSeconds, 1);
  const usedPercent = Math.min(100, Math.max(0, (recordedSpSeconds / usedBase) * 100));
  const queuedPercent = list.length ? Math.min(100 - usedPercent, Math.max(0, (neededSpSeconds / usedBase) * 100)) : 0;

  const suggestedModes = [];
  if (!fitsCapacity && !tooManyTracks && list.length) {
    for (const candidate of RECORDING_MODES) {
      if (MODE_FACTORS[candidate] > factor && neededSpForMode(list, candidate) <= availableSpSeconds) {
        suggestedModes.push(candidate);
      }
    }
  }

  return {
    mode,
    fits,
    fitsCapacity,
    tooManyTracks,
    totalTracks,
    totalSpSeconds,
    recordedSpSeconds,
    availableSpSeconds,
    availableModeSeconds: availableSpSeconds * factor,
    neededSpSeconds,
    neededModeSeconds: neededSpSeconds * factor,
    remainingSpSeconds,
    remainingModeSeconds: remainingSpSeconds * factor,
    overflowSpSeconds,
    overflowModeSeconds: overflowSpSeconds * factor,
    usedPercent,
    queuedPercent,
    suggestedModes
  };
}

export function recordingProgress(done, total, stageName = '', mode = 'SP') {
  const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
  if (!safeTotal) return 0;
  const safeDone = Math.min(safeTotal, Math.max(0, Math.floor(Number(done) || 0)));
  if (safeDone >= safeTotal) return 100;
  const stageWeights = mode === 'SP'
    ? { 'cd-read': 0.25, convert: 0.25, 'check-disc': 0.45, transfer: 0.7, verify: 0.92 }
    : { 'cd-read': 0.2, convert: 0.2, encode: 0.45, 'check-disc': 0.6, transfer: 0.8, verify: 0.94 };
  const inFlight = stageWeights[stageName] || 0.08;
  return Math.min(99, Math.max(1, Math.round(((safeDone + inFlight) / safeTotal) * 100)));
}
