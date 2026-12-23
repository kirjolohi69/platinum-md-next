'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('parseCapacitySeconds and formatDuration handle SP, LP2, LP4 and CD lengths', async () => {
  const { parseCapacitySeconds, formatDuration } = await import('../../ui/disc-capacity.mjs');
  assert.equal(parseCapacitySeconds('01:20:00.00'), 4800);
  assert.equal(parseCapacitySeconds('00:00:00.00'), 0);
  assert.equal(parseCapacitySeconds('00:45:12'), 2712);
  assert.equal(parseCapacitySeconds('invalid'), 0);
  assert.equal(parseCapacitySeconds(null), 0);

  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(54 * 60 + 18), '54:18');
  assert.equal(formatDuration(3600), '1:00:00');
  assert.equal(formatDuration(4767), '1:19:27');
  assert.equal(formatDuration(4800 * 4), '5:20:00');
  assert.equal(formatDuration(-5), '0:00');
  assert.equal(formatDuration(NaN), '0:00');
});

test('discFormats detects single and mixed track formats in canonical order', async () => {
  const { discFormats } = await import('../../ui/disc-capacity.mjs');
  assert.deepEqual(discFormats([]), []);
  assert.deepEqual(discFormats([{ bitrate: 'LP4' }, { bitrate: 'LP4' }]), ['LP4']);
  assert.deepEqual(discFormats([{ bitrate: 'LP4' }, { bitrate: 'SP' }, { bitrate: 'LP2' }]), ['SP', 'LP2', 'LP4']);
  assert.deepEqual(discFormats([{ bitrate: 'LP2' }, { bitrate: 'SP' }]), ['SP', 'LP2']);
  assert.deepEqual(discFormats([{ bitrate: 'MONO' }, { bitrate: 'SP' }]), ['SP', 'MONO']);
});

test('freeSpaceByMode scales available SP capacity to SP, LP2 and LP4', async () => {
  const { freeSpaceByMode, formatDuration } = await import('../../ui/disc-capacity.mjs');
  const free = freeSpaceByMode({ availableTime: '01:20:00.00' });
  assert.equal(formatDuration(free.SP), '1:20:00');
  assert.equal(formatDuration(free.LP2), '2:40:00');
  assert.equal(formatDuration(free.LP4), '5:20:00');
});

test('queueFit matches service capacity rules, suggests longer modes, and enforces 255-track cap', async () => {
  const { queueFit } = await import('../../ui/disc-capacity.mjs');
  const halfUsed = {
    totalTime: '01:20:00.00',
    recordedTime: '00:40:00.00',
    availableTime: '00:40:00.00',
    tracks: Array.from({ length: 10 }, (_, no) => ({ no, bitrate: 'SP' }))
  };
  // 12 tracks × 5 minutes = 60 minutes of audio:
  // SP needs 3600 + 24 = 3624s (> 2400s free), LP2 needs 1824s (fits), LP4 needs 924s (fits).
  const album = Array.from({ length: 12 }, () => ({ duration: 300 }));

  const sp = queueFit(halfUsed, album, 'SP');
  assert.equal(sp.fits, false);
  assert.equal(sp.fitsCapacity, false);
  assert.equal(sp.tooManyTracks, false);
  assert.deepEqual(sp.suggestedModes, ['LP2', 'LP4']);
  assert.equal(Math.round(sp.overflowModeSeconds), 1224);
  assert.equal(Math.round(sp.usedPercent), 50);
  assert.equal(Math.round(sp.queuedPercent), 50);

  const lp2 = queueFit(halfUsed, album, 'LP2');
  assert.equal(lp2.fits, true);
  assert.deepEqual(lp2.suggestedModes, []);
  assert.equal(Math.round(lp2.remainingModeSeconds), (2400 - 1824) * 2);

  // Too large even for LP4: 4 hours of audio on 40m SP free (2h40m LP4 max).
  const huge = [{ duration: 4 * 3600 }];
  const lp4 = queueFit(halfUsed, huge, 'LP4');
  assert.equal(lp4.fits, false);
  assert.deepEqual(lp4.suggestedModes, []);

  // 255-track cap.
  const nearlyMax = {
    totalTime: '01:20:00.00',
    recordedTime: '00:20:00.00',
    availableTime: '01:00:00.00',
    tracks: Array.from({ length: 254 }, (_, no) => ({ no, bitrate: 'LP4' }))
  };
  const tooMany = queueFit(nearlyMax, [{ duration: 10 }, { duration: 10 }], 'LP4');
  assert.equal(tooMany.fits, false);
  assert.equal(tooMany.tooManyTracks, true);
  assert.deepEqual(tooMany.suggestedModes, []);
});

test('recordingProgress advances monotonically across stages and tracks', async () => {
  const { recordingProgress } = await import('../../ui/disc-capacity.mjs');
  assert.equal(recordingProgress(0, 0), 0);
  const stages = ['cd-read', 'encode', 'check-disc', 'transfer', 'verify'];
  const values = stages.map(s => recordingProgress(0, 4, s, 'LP2'));
  for (let i = 1; i < values.length; i++) {
    assert.ok(values[i] > values[i - 1], `expected ${values[i]} > ${values[i - 1]}`);
  }
  assert.ok(recordingProgress(2, 4, 'cd-read', 'LP2') > values.at(-1));
  assert.equal(recordingProgress(4, 4, 'verify', 'LP2'), 100);
});

test('recording mode and group-on-record preferences persist and recover cleanly', async t => {
  const { readRecordingMode, saveRecordingMode, readUseGroup, saveUseGroup } = await import('../../ui/recording-settings.mjs');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const values = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)
  } });

  assert.equal(readRecordingMode(), 'SP');
  assert.equal(readUseGroup(), false);
  for (const mode of ['SP', 'LP2', 'LP4']) {
    assert.equal(saveRecordingMode(mode), true);
    assert.equal(readRecordingMode(), mode);
  }
  assert.equal(saveRecordingMode('HI-SP'), false);
  values.set('platinum-md-next.recording-mode', 'invalid');
  assert.equal(readRecordingMode(), 'SP');

  assert.equal(saveUseGroup(true), true);
  assert.equal(readUseGroup(), true);
  assert.equal(saveUseGroup(false), true);
  assert.equal(readUseGroup(), false);

  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('Storage unavailable'); } });
  assert.equal(readRecordingMode(), 'SP');
  assert.equal(saveRecordingMode('LP4'), false);
  assert.equal(readUseGroup(), false);
  assert.equal(saveUseGroup(true), false);
});
