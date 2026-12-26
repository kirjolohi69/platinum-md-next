'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { runTool, OperationGate } = require('./runner.cjs');
const { enumerateUsb, requireOneDevice } = require('./usb.cjs');
const { parseDisc, safeTitle, trackNumber, capacitySeconds } = require('./disc.cjs');
const { AudioCd, validateReadSpeed } = require('./audio-cd.cjs');
const { CdMetadata, recorderTitle } = require('./cd-metadata.cjs');
const { helperOutputLogger } = require('./helper-output.cjs');
const groupTitles = require('./groups.cjs');

// Tag values such as "3" or "3/12"; anything else is treated as missing.
function tagNumber(value) {
  const match = typeof value === 'string' && value.trim().match(/^(\d{1,3})(?:\s*\/\s*\d{1,3})?$/);
  return match && Number(match[1]) > 0 ? Number(match[1]) : undefined;
}

class NetMdService {
  constructor(paths, emit = () => {}, dependencies = {}) {
    this.paths = paths;
    this.emit = emit;
    this.run = dependencies.run || runTool;
    this.sleep = dependencies.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.enumerate = dependencies.enumerate || enumerateUsb;
    this.gate = new OperationGate();
    this.disc = null;
    this.mediaState = 'unknown';
    this.deviceKey = null;
    this.files = new Map();
    this.logs = [];
    this.transferTimings = [];
    this.stopRequested = false;
    this.recordingBlockedKey = null;
    this.audioCd = dependencies.audioCd || new AudioCd((...args) => this.tool(...args));
    this.cdMetadata = dependencies.cdMetadata || new CdMetadata({ cachePath: paths.metadataCache,
      contact: paths.metadataContact, log: (...args) => this.log(...args) });
    this.cdScans = new Map();
    this.cdMatches = new Map();
  }

  log(event, details = {}) {
    const entry = { time: new Date().toISOString(), event, ...details };
    this.logs.push(entry);
    if (this.logs.length > 1000) this.logs.shift();
    this.emit('log', entry);
  }

  status(message, extra = {}) { this.emit('status', { message, ...extra }); }

  setMediaState(state) { this.mediaState = state; this.emit('media-state', state); }

  async tool(name, args, timeoutMs = 45000, signal) {
    this.log('helper-start', { helper: name, args, timeoutMs });
    const output = helperOutputLogger(name, (...values) => this.log(...values));
    try {
      const result = await this.run(this.paths.bin(name), args, {
        env: this.paths.env, timeoutMs, signal,
        onOutput: output.onOutput
      });
      output.flush();
      this.log('helper-exit', { helper: name, code: result.exitCode, elapsedMs: result.elapsedMs });
      return result;
    } catch (error) {
      output.flush();
      this.log('helper-error', { helper: name, message: error.message, code: error.code,
        exitCode: error.exitCode, stderr: error.stderr?.slice(-16000) });
      throw error;
    }
  }

  async operation(label, task, invalidateDisc = true, connection = false) {
    return this.gate.run(async () => {
      this.stopRequested = false;
      this.status(label, { busy: true });
      try {
        const result = await task();
        this.status(this.mediaState === 'no-disc' ? 'Insert a MiniDisc, close the lid, then choose Refresh disc.' : 'Ready',
          { busy: false, ...(connection ? { clearConnectionError: true } : {}) });
        return result;
      } catch (error) {
        if (invalidateDisc) {
          this.disc = null; this.emit('disc', null);
          if (error.code !== 'NO_DISC') this.setMediaState('unknown');
        }
        this.status(error.message, { busy: false, error: true, ...(connection ? { errorScope: 'connection' } : {}) });
        throw error;
      }
    });
  }

  requireReadySession(device) {
    if (this.recordingBlockedKey === device.key) {
      throw new Error('The previous recording session failed. Disconnect USB, wait for the recorder to leave PC mode, then reconnect before refreshing or recording again.');
    }
    this.recordingBlockedKey = null;
  }

  // netmdcli exits 3 when it failed before sending anything to the recorder,
  // for example while the recorder is still busy after the previous change.
  // Only then is one more attempt safe; any other failure may have changed
  // the disc and is never repeated.
  async netmd(args, timeoutMs) {
    try { return await this.tool('netmdcli', args, timeoutMs); }
    catch (error) {
      if (error.exitCode !== 3) throw error;
      this.log('helper-retry-nothing-sent', { command: String(args[0]) });
      await this.sleep(2000);
      return this.tool('netmdcli', args, timeoutMs);
    }
  }

  // A late reply can make a change look failed although the recorder made it.
  // Never repeat the command: read the disc and continue only if it is now
  // exactly what was asked for.
  async change(args, accept, timeoutMs) {
    try {
      await this.netmd(args, timeoutMs);
    } catch (error) {
      let after;
      try { after = await this.readDisc(); } catch { throw error; }
      if (!accept(after)) throw error;
      this.log('change-confirmed-after-error', { command: String(args[0]), message: error.message });
      return after;
    }
    return this.readDisc();
  }

  async readDisc(allowNoDisc = false) {
    const device = requireOneDevice(await this.enumerate());
    this.requireReadySession(device);
    this.log('usb-open-request', device);
    const result = await this.netmd(['-v']);
    const after = requireOneDevice(await this.enumerate());
    if (after.key !== device.key) throw new Error('The recorder disconnected during the operation. Reconnect and retry.');
    this.deviceKey = device.key;
    let disc;
    try { disc = parseDisc(result.stdout); }
    catch (error) {
      if (error.code === 'NO_DISC') {
        this.disc = null; this.emit('disc', null);
        this.setMediaState('no-disc');
        this.log('recorder-no-disc', { model: device.model });
        if (allowNoDisc) return null;
      }
      throw error;
    }
    this.disc = disc;
    this.setMediaState('ready');
    this.log('disc-read', { tracks: disc.tracks.length, groupCount: disc.groupCount,
      rawTitleBytes: Buffer.byteLength(disc.rawTitle || ''), groupsEditable: disc.groupsEditable,
      ...(disc.groupsNote ? { groupsNote: disc.groupsNote } : {}) });
    this.emit('disc', disc);
    return disc;
  }

  connect() { return this.operation('Reading your MiniDisc…', () => this.readDisc(true), true, true); }

  scanCd(device) {
    return this.operation('Reading the audio CD…', async () => {
      this.cdScans.delete(device);
      const cd = await this.audioCd.scan(device);
      this.cdScans.set(device, cd);
      return cd;
    }, false);
  }

  async lookupCd(request) {
    const cd = this.cdScans.get(request?.device);
    if (!cd || cd.revision !== request?.revision) throw new Error('Read the CD again before looking up its album.');
    const result = await this.cdMetadata.lookup(cd, request.refresh === true);
    this.cdMatches.set(cd.revision, result.candidates);
    while (this.cdMatches.size > 40) this.cdMatches.delete(this.cdMatches.keys().next().value);
    return result;
  }

  addCd(request) {
    if (!request || !Array.isArray(request.tracks) || !request.tracks.length || request.tracks.length > 99 ||
        request.tracks.some(n => !Number.isInteger(n)) || new Set(request.tracks).size !== request.tracks.length) {
      throw new Error('Choose the CD tracks to add.');
    }
    return this.operation('Adding CD tracks…', async () => {
      const cd = await this.audioCd.scan(request.device);
      if (cd.revision !== request.revision) throw new Error('The audio CD changed. Read it again before choosing tracks.');
      const selected = request.tracks.map(number => cd.tracks.find(t => t.number === number));
      if (selected.some(t => !t || t.unavailable)) throw new Error('One of the selected CD tracks is unavailable.');
      const album = request.releaseId ? this.cdMatches.get(cd.revision)?.find(r => r.id === request.releaseId) : null;
      if (request.releaseId && !album) throw new Error('That album choice is no longer available. Look up the CD again.');
      const files = selected.sort((a, b) => a.number - b.number).map(track => {
        const metadata = album?.tracks.find(t => t.number === track.number);
        const item = { id: randomUUID(), title: recorderTitle(metadata?.title, track.title), filename: `Audio CD · track ${track.number}`,
          artist: metadata?.artist || '', album: album?.album || '', albumArtist: album?.artist || '',
          suggestedDiscTitle: album ? recorderTitle([album.artist, album.album].filter(Boolean).join(' - '), '') : '',
          albumKey: album?.id || '', duration: track.duration, source: 'cd' };
        this.files.set(item.id, { ...item, cd: { device: cd.device, revision: cd.revision, number: track.number } });
        return item;
      });
      return { files, errors: [] };
    }, false);
  }

  async assertUnchanged(revision) {
    if (!this.disc || this.disc.revision !== revision) throw new Error('The disc listing changed. Refresh it before continuing.');
    const key = this.deviceKey;
    const current = await this.readDisc();
    if (current.revision !== revision || key !== this.deviceKey) throw new Error('The disc or recorder changed. Review the refreshed listing before continuing.');
    return current;
  }

  async importFiles(paths) {
    return this.operation('Reading audio files…', async () => {
      const imported = [], errors = [];
      for (const file of paths.slice(0, 255)) {
        try {
          const stat = await fs.stat(file);
          if (!stat.isFile()) continue;
          const result = await this.tool('ffprobe', ['-v', 'error', '-show_entries',
            'format=duration:format_tags=title,artist,album,album_artist,track,disc:stream=codec_type,duration', '-of', 'json', file], 15000);
          const meta = JSON.parse(result.stdout);
          if (!meta.streams?.some(s => s.codec_type === 'audio')) throw new Error('No audio stream.');
          const duration = Number(meta.format?.duration);
          if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not determine the track length.');
          const id = randomUUID();
          const tags = Object.fromEntries(Object.entries(meta.format?.tags || {})
            .filter(([, value]) => typeof value === 'string').map(([key, value]) => [key.toLowerCase(), value]));
          const title = recorderTitle(tags.title || path.parse(file).name, 'Untitled track');
          const album = typeof tags.album === 'string' ? tags.album.slice(0, 512) : '';
          const albumArtist = typeof (tags.album_artist || tags.artist) === 'string' ? (tags.album_artist || tags.artist).slice(0, 512) : '';
          const item = { id, filename: path.basename(file), title, artist: (tags.artist || '').slice(0, 512), album, albumArtist,
            suggestedDiscTitle: album ? recorderTitle([albumArtist, album].filter(Boolean).join(' - '), '') : '',
            albumKey: album ? JSON.stringify([album, albumArtist]) : '',
            duration, size: stat.size, mtimeMs: stat.mtimeMs };
          this.files.set(id, { ...item, path: file });
          imported.push({ ...item, order: [tagNumber(tags.disc) ?? 1, tagNumber(tags.track)] });
        } catch (error) {
          errors.push(`${path.basename(file)}: ${error.message}`);
        }
      }
      // One album with numbered tracks is queued in album order; anything else
      // keeps the order the files were chosen in.
      if (imported.length > 1 && imported[0].albumKey && imported.every(f =>
          f.albumKey === imported[0].albumKey && f.order[1] !== undefined)) {
        imported.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
      }
      return { files: imported.map(({ order, ...item }) => item), errors };
    });
  }

  forgetFiles(ids) {
    if (this.gate.busy) throw new Error('Wait for the current operation to finish.');
    if (!Array.isArray(ids) || ids.length > 255) throw new Error('Invalid file selection.');
    for (const id of ids) this.files.delete(id);
  }

  requireEditableGroups(disc) {
    if (disc.groupCount > 1 && !disc.groupsEditable) {
      throw new Error(`${disc.groupsNote} Moving, deleting and renaming the disc are unavailable on this disc.`);
    }
  }

  // Track commands never touch the disc title, where groups live. Check that
  // the recorder agreed before writing the adjusted group information.
  checkGroupsUntouched(before, after) {
    if (after.rawTitle !== before.rawTitle) {
      this.log('groups-changed-unexpectedly', { before: before.rawTitle, after: after.rawTitle });
      throw new Error('The recorder changed the disc\'s group information by itself, so nothing more was changed. Check the groups on the recorder. The earlier group information is saved in Diagnostics.');
    }
  }

  async writeGroups(current, expected) {
    if (groupTitles.sameGroups(groupTitles.parseRawTitle(current.rawTitle), expected)) return current;
    const raw = groupTitles.composeRawTitle(expected);
    if (Buffer.byteLength(raw) > groupTitles.MAX_RAW_TITLE_BYTES) {
      throw new Error('The disc title and group names together are too long for the recorder. Use a shorter title.');
    }
    // The previous group line stays in Diagnostics so it can be restored by hand.
    this.log('group-title-write', { before: current.rawTitle, after: raw });
    const failed = 'The updated groups could not be saved and verified. Check the groups on the recorder before changing anything else. The earlier group information is saved in Diagnostics.';
    const tracks = disc => JSON.stringify(disc.tracks.map(({ no, ...t }) => t));
    const saved = disc => tracks(disc) === tracks(current) && typeof disc.rawTitle === 'string' &&
      groupTitles.sameGroups(groupTitles.parseRawTitle(disc.rawTitle), expected);
    let after;
    try { after = await this.change(['settitle', raw], saved); } catch { throw new Error(failed); }
    if (!saved(after)) throw new Error(failed);
    return after;
  }

  // Tracks are deleted one at a time, last first, and each deletion is
  // verified by reading the disc back before the next one. On a grouped disc
  // the group information is written once at the end (rewriting it after
  // every track took about half the time); until then the recorder keeps the
  // old line, which it tolerates. If a deletion fails, the groups are brought
  // up to date for the tracks already deleted, but only when the disc reads
  // back exactly as last verified.
  async deleteTracks(current, indices) {
    const start = current;
    const grouped = start.groupCount > 1;
    const expectedTracks = disc => JSON.stringify(disc.tracks.map(({ no, ...t }) => t));
    let verified = start, groups = start.groups, done = 0;
    const finishGroups = async () => {
      if (!grouped || !done) return verified;
      await this.sleep(1000);
      return this.writeGroups(verified, { title: start.groupedTitle, groups });
    };
    if (grouped) {
      let planned = groups;
      for (const index of indices) planned = groupTitles.deleteTrack(planned, index).groups;
      this.log('group-delete-plan', { before: start.rawTitle, after: groupTitles.composeRawTitle({ title: start.groupedTitle, groups: planned }) });
    }
    try {
      for (const index of indices) {
        const expected = verified.tracks.filter((_, i) => i !== index).map(({ no, ...t }) => t);
        const deleted = disc => JSON.stringify(expected) === expectedTracks(disc);
        const after = await this.change(['delete', index, index], deleted, 90000);
        if (!deleted(after)) {
          throw new Error('Deletion could not be verified. No further tracks were deleted. Refresh the disc.');
        }
        if (grouped) this.checkGroupsUntouched(start, after);
        verified = after;
        if (grouped) groups = groupTitles.deleteTrack(groups, index).groups;
        done++;
      }
    } catch (error) {
      if (!grouped || !done) throw error;
      let disc;
      try { disc = await this.readDisc(); } catch { disc = null; }
      if (!disc || disc.rawTitle !== start.rawTitle || expectedTracks(disc) !== expectedTracks(verified)) {
        throw new Error(`${error.message} ${done} track(s) were deleted, but the disc's groups were not updated for them. Refresh the disc and check the groups; the intended group information is saved in Diagnostics.`);
      }
      verified = disc;
      try { await finishGroups(); } catch (groupError) { throw new Error(`${error.message} ${groupError.message}`); }
      throw new Error(`${error.message} The groups were updated for the ${done} track(s) already deleted.`);
    }
    return finishGroups();
  }

  // The disc's current title and groups, when they can be rewritten safely.
  groupLayout(disc) {
    if (typeof disc.groupedTitle !== 'string' || disc.groupingNote) {
      throw new Error(`${disc.groupingNote || 'This disc\'s group information cannot be changed safely.'} Groups cannot be changed on this disc.`);
    }
    return { title: disc.groupedTitle, groups: disc.groups };
  }

  async edit(request, confirm) {
    const { action, revision } = request || {};
    if (!['renameTrack', 'renameDisc', 'deleteTracks', 'eraseDisc', 'moveTrack', 'repairGroups', 'createGroup', 'renameGroup', 'removeGroup', 'play', 'pause', 'stop', 'next', 'previous'].includes(action)) {
      throw new Error('Unknown device action.');
    }
    return this.operation('Updating the recorder…', async () => {
      let current = await this.assertUnchanged(revision);
      if (['play', 'pause', 'stop', 'next', 'previous'].includes(action)) {
        const args = [action];
        if (action === 'play' && request.track !== undefined) args.push(trackNumber(request.track, current.tracks.length));
        await this.tool('netmdcli', args);
        return current;
      }
      if (action === 'renameTrack') {
        const index = trackNumber(request.track, current.tracks.length);
        const title = safeTitle(request.title);
        current = await this.change(['rename', index, title], disc => disc.tracks[index]?.name === title);
        if (current.tracks[index]?.name !== title) throw new Error('The title change could not be verified. Refresh the disc before trying again.');
      } else if (action === 'renameDisc') {
        this.requireEditableGroups(current);
        const title = safeTitle(request.title);
        if (current.groupCount > 1) {
          current = await this.writeGroups(current, { title, groups: current.groups });
        } else {
          current = await this.change(['settitle', title], disc => disc.title === title);
        }
        if (current.title !== title) throw new Error('The disc title change could not be verified.');
      } else if (action === 'moveTrack') {
        this.requireEditableGroups(current);
        const from = trackNumber(request.track, current.tracks.length);
        const to = trackNumber(request.to, current.tracks.length);
        if (from !== to) {
          const grouped = current.groupCount > 1;
          const plan = grouped ? groupTitles.moveTrack(current.groups, current.tracks.length, from, to) : null;
          if (plan?.removed.length && !await confirm(`Remove the group "${plan.removed[0]}"?`,
            'This is the only track in that group. Moving it removes the empty group. The track itself is kept.')) return current;
          const expected = current.tracks.map(({ no, ...track }) => track);
          expected.splice(to, 0, expected.splice(from, 1)[0]);
          const before = current;
          const moved = disc => JSON.stringify(expected) === JSON.stringify(disc.tracks.map(({ no, ...t }) => t));
          current = await this.change(['move', from, to], moved);
          if (!moved(current)) {
            throw new Error('The new track order could not be verified. Refresh the disc before continuing.');
          }
          if (grouped) {
            this.checkGroupsUntouched(before, current);
            await this.sleep(1000);
            current = await this.writeGroups(current, { title: before.groupedTitle, groups: plan.groups });
          }
        }
      } else if (action === 'createGroup') {
        const layout = this.groupLayout(current);
        if (!Array.isArray(request.tracks) || !request.tracks.length || request.tracks.length > 255) throw new Error('Select the tracks to group.');
        const indices = [...new Set(request.tracks.map(i => trackNumber(i, current.tracks.length)))].sort((a, b) => a - b);
        const start = indices[0], end = indices.at(-1);
        if (end - start + 1 !== indices.length) throw new Error('A group holds tracks that follow each other. Select a continuous run of tracks.');
        const name = safeTitle(request.title);
        current = await this.writeGroups(current, { ...layout, groups: groupTitles.addGroup(layout.groups, current.tracks.length, start, end, name) });
      } else if (action === 'renameGroup') {
        const layout = this.groupLayout(current);
        const name = safeTitle(request.title);
        current = await this.writeGroups(current, { ...layout, groups: groupTitles.renameGroup(layout.groups, request.group, name) });
      } else if (action === 'removeGroup') {
        const layout = this.groupLayout(current);
        const groups = groupTitles.removeGroup(layout.groups, request.group);
        if (!await confirm(`Remove the group "${layout.groups[request.group].name}"?`,
          'Only the group is removed. Its tracks stay on the disc, in the same order.')) return current;
        current = await this.writeGroups(current, { ...layout, groups });
      } else if (action === 'repairGroups') {
        const repair = current.groupsRepair;
        if (!repair) throw new Error('This disc\'s groups do not need repairing.');
        const range = g => g.start === null ? 'no tracks' : g.start === g.end ? `track ${g.start + 1}` : `tracks ${g.start + 1}-${g.end + 1}`;
        const changes = repair.changes.map(c => c.after ? `${c.name}: ${range(c.before)} → ${range(c.after)}` : `${c.name}: removed (no tracks left)`).join('\n');
        if (!await confirm('Repair this disc\'s groups?', `Some groups refer to tracks that are no longer on the disc. They will be shortened to end at the last track:\n${changes}`)) return current;
        current = await this.writeGroups(current, { title: current.groupedTitle, groups: repair.groups });
      } else if (action === 'deleteTracks') {
        this.requireEditableGroups(current);
        if (!Array.isArray(request.tracks) || !request.tracks.length || request.tracks.length > 255) throw new Error('Select tracks to delete.');
        const indices = [...new Set(request.tracks.map(i => trackNumber(i, current.tracks.length)))].sort((a, b) => b - a);
        let names = indices.map(i => `${i + 1}. ${current.tracks[i].name}`).join('\n');
        if (current.groupCount > 1) {
          let simulated = current.groups;
          const emptied = [];
          for (const index of indices) {
            const step = groupTitles.deleteTrack(simulated, index);
            simulated = step.groups;
            emptied.push(...step.removed);
          }
          if (emptied.length) names += `\n\nThese groups will also be removed, because no tracks remain in them:\n${emptied.join('\n')}`;
        }
        if (!await confirm(`Permanently delete ${indices.length} track(s)?`, names)) return current;
        current = await this.assertUnchanged(current.revision);
        current = await this.deleteTracks(current, indices);
      } else if (action === 'eraseDisc') {
        if (!current.tracks.length && current.groupCount <= 1 && !(current.rawTitle || '')) {
          throw new Error('This MiniDisc is already blank.');
        }
        const parts = [];
        if (current.tracks.length) parts.push(`${current.tracks.length} ${current.tracks.length === 1 ? 'track' : 'tracks'}`);
        if (current.groupCount > 1) parts.push(`${current.groupCount - 1} ${current.groupCount - 1 === 1 ? 'group' : 'groups'}`);
        if (current.title && current.title !== '<Untitled>') parts.push(`the disc title "${current.title}"`);
        const summary = parts.length ? `This will permanently erase ${parts.join(', ')}` : 'This will permanently erase everything on this MiniDisc';
        if (!await confirm('Erase the entire MiniDisc?', `${summary}, leaving a blank MiniDisc. This cannot be undone.`)) return current;
        current = await this.assertUnchanged(current.revision);
        const erased = disc => disc.tracks.length === 0 && disc.groupCount === 1 && !(disc.rawTitle || '');
        current = await this.change(['erase', 'force'], erased, 90000);
        if (!erased(current)) {
          throw new Error('The disc erase could not be verified. Refresh the disc before continuing.');
        }
      }
      return current;
    });
  }

  async upload(request, confirm) {
    if (!request || !['SP', 'LP2', 'LP4'].includes(request.mode) ||
        !Array.isArray(request.tracks) || !request.tracks.length || request.tracks.length > 255) {
      throw new Error('Select audio files and a recording mode.');
    }
    const cdReadSpeed = validateReadSpeed(request.cdReadSpeed);
    const selected = request.tracks.map(t => {
      if (!t || !this.files.has(t.id)) throw new Error('An audio file is no longer in the queue. Add it again.');
      return { ...this.files.get(t.id), title: safeTitle(t.title) };
    });
    if (new Set(selected.map(t => t.id)).size !== selected.length) throw new Error('A file is selected more than once.');
    const discTitle = request.discTitle ? safeTitle(request.discTitle) : '';
    const groupName = request.groupName ? safeTitle(request.groupName) : '';
    return this.operation('Preparing transfer…', async () => {
      const device = requireOneDevice(await this.enumerate());
      this.requireReadySession(device);
      let disc = await this.assertUnchanged(request.revision);
      const factor = { SP: 1, LP2: 2, LP4: 4 }[request.mode];
      // Reserve two seconds per track for the medium's allocation units.
      const needed = selected.reduce((sum, t) => sum + t.duration / factor + 2, 0);
      if (needed > capacitySeconds(disc.availableTime)) throw new Error('The selected audio will not fit. Remove tracks or choose a longer recording mode.');
      if (selected.length + disc.tracks.length > 255) throw new Error('A MiniDisc can contain at most 255 tracks.');
      if (discTitle && disc.tracks.length) throw new Error('Automatic album naming is only available when the MiniDisc is empty.');
      const firstNew = disc.tracks.length;
      if (groupName) {
        // Check before recording that the group can be added and will fit.
        const layout = this.groupLayout(disc);
        const planned = { title: discTitle || layout.title,
          groups: groupTitles.addGroup(layout.groups, firstNew + selected.length, firstNew, firstNew + selected.length - 1, groupName) };
        if (Buffer.byteLength(groupTitles.composeRawTitle(planned)) > groupTitles.MAX_RAW_TITLE_BYTES) {
          throw new Error('The disc title and group names together would be too long for the recorder. Use a shorter group name.');
        }
      }
      const placement = groupName ? ` into a new group "${groupName}"` : disc.groupCount > 1 ? ' after the last track, outside the disc\'s groups' : '';
      if (!await confirm(`Record ${selected.length} track(s) in ${request.mode}?`,
        `New tracks will be appended${placement}. Keep the recorder connected until the transfer finishes.${discTitle ? `\nMiniDisc title after recording: ${discTitle}` : ''}`)) return { completed: [], cancelled: true };
      disc = await this.assertUnchanged(disc.revision);
      const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'platinum-md-next-'));
      const completed = [];
      // The next track is read and encoded while the current one is sent to
      // the recorder. Only the computer-side preparation overlaps; everything
      // that touches the MiniDisc still happens one step at a time, in order.
      const background = new AbortController();
      const entries = selected.map((track, i) => ({ track, i, timings: [],
        context: { track: i + 1, total: selected.length, title: track.title, mode: request.mode,
          ...(track.source === 'cd' ? { cdReadSpeed } : {}) } }));
      const active = new Map();
      let current = 0;
      const publish = () => {
        const stage = active.get(current);
        if (!stage) return;
        const other = [...active.keys()].find(i => i !== current);
        this.status(`${stage.label} · ${current + 1} of ${selected.length}: ${selected[current].title}`,
          { busy: true, recording: true, stage,
            ...(other === undefined ? {} : { next: { label: active.get(other).label, track: other + 1, title: selected[other].title } }) });
      };
      const stage = async (entry, name, label, task) => {
        const started = performance.now();
        active.set(entry.i, { key: `${entry.i}:${name}`, name, label, timings: [...entry.timings] });
        publish();
        this.log('recording-stage-start', { ...entry.context, stage: name });
        let success = false;
        try {
          const result = await task();
          success = true;
          return result;
        } finally {
          active.delete(entry.i);
          const elapsedMs = Math.round(performance.now() - started);
          entry.measurement.stages.push({ stage: name, elapsedMs, success });
          this.log('recording-stage-finish', { ...entry.context, stage: name, elapsedMs, success });
          if (success) entry.timings.push({ name, label, elapsedMs });
          if (entry.i !== current) publish();
        }
      };
      // Reading (CD or file decoding) runs one track at a time, in order, and
      // at most one track ahead of the one being recorded. Encoding a track
      // can overlap the next read, so the CD drive is rarely idle.
      const read = async entry => {
        const { track, i, context } = entry;
        const { signal } = background;
        const pcm = path.join(temporary, `track-${i}.wav`);
        entry.measurement = { ...context, source: track.source || 'file', durationSeconds: track.duration,
          startedAt: new Date().toISOString(), stages: [] };
        this.transferTimings.push(entry.measurement);
        if (this.transferTimings.length > 255) this.transferTimings.shift();
        if (track.source === 'cd') {
          entry.measurement.cdReadSteps = [];
          await stage(entry, 'cd-read', 'Reading CD', () => this.audioCd.readTrack(track.cd, pcm, cdReadSpeed, detail => {
            entry.measurement.cdReadSteps.push({ ...detail });
            this.log('cd-read-step', { ...context, ...detail });
          }, signal));
        } else {
          const stat = await fs.stat(track.path);
          if (stat.size !== track.size || stat.mtimeMs !== track.mtimeMs) throw new Error('An audio file changed after it was added. Add it again.');
          await stage(entry, 'convert', 'Converting audio', () => this.tool('ffmpeg',
            ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', track.path,
              '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', pcm], 30 * 60 * 1000, signal));
        }
        return pcm;
      };
      const encode = async (entry, pcm) => {
        if (request.mode === 'SP') return pcm;
        const encoded = path.join(temporary, `track-${entry.i}.at3`);
        await stage(entry, 'encode', `Encoding ${request.mode}`, () => this.tool('atracdenc',
          ['-e', 'atrac3', '-i', pcm, '-o', encoded, '--container', 'riff',
            '--bitrate', request.mode === 'LP2' ? '128' : '64'], 30 * 60 * 1000, background.signal));
        await fs.rm(pcm, { force: true });
        return encoded;
      };
      for (const entry of entries) {
        entry.ready = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
        entry.ready.catch(() => {}); // Reported when the queue reaches this track.
      }
      const running = new Set();
      let nextRead = 0, reading = false, prepareFailed = false;
      const pump = () => {
        if (reading || prepareFailed || this.stopRequested || background.signal.aborted ||
            nextRead >= entries.length || nextRead > current + 1) return;
        const entry = entries[nextRead++];
        reading = true;
        const work = (async () => {
          try {
            const pcm = await read(entry);
            reading = false;
            pump();
            entry.resolve(await encode(entry, pcm));
          } catch (error) {
            reading = false;
            prepareFailed = true;
            entry.reject(error);
          }
        })();
        running.add(work);
        work.finally(() => running.delete(work));
      };
      try {
        for (const entry of entries) {
          const { track, i } = entry;
          if (this.stopRequested) break;
          current = i;
          pump();
          publish();
          const file = await entry.ready;
          // Recheck after conversion: users can unplug or replace a disc while
          // an audio encoder is running. Never automatically retry a write.
          disc = await stage(entry, 'check-disc', 'Checking MiniDisc', () => this.assertUnchanged(disc.revision));
          const count = disc.tracks.length;
          try {
            await stage(entry, 'transfer', 'Sending to MiniDisc', () => this.tool('netmdcli', ['-v', 'send', file, track.title], 2 * 60 * 60 * 1000));
          } catch (error) {
            this.recordingBlockedKey = this.deviceKey;
            if (error.exitCode === 2) {
              // The helper explicitly confirmed commit, then failed cleanup.
              // Remove the committed item so a retry cannot duplicate it.
              completed.push(track.id);
              this.files.delete(track.id);
              this.emit('uploaded', track.id);
              this.log('recording-committed-cleanup-failed', { title: track.title });
              throw new Error('The recorder committed the track, but closing the recording session failed. The queue has stopped. Reconnect USB and refresh the disc to check it before another recording.');
            }
            throw new Error('Recording stopped because communication with the recorder failed. Save Diagnostics, then reconnect USB and refresh the disc before trying again. A partial track may exist.');
          }
          // A successful helper has confirmed commit. A later listing failure
          // must not leave this item queued for an accidental duplicate write.
          completed.push(track.id);
          this.files.delete(track.id);
          this.emit('uploaded', track.id);
          await fs.rm(file, { force: true });
          disc = await stage(entry, 'verify', 'Verifying recording', async () => {
            const result = await this.readDisc();
            if (result.tracks.length !== count + 1 || result.tracks.at(-1).name !== track.title) {
              throw new Error('The last recording could not be verified. The queue has stopped. Refresh the disc before retrying.');
            }
            // Group information lives in the disc title. Recording only writes the
            // new track's title, so any change here means something unexpected happened.
            if (result.title !== disc.title || result.groupCount !== disc.groupCount || result.rawTitle !== disc.rawTitle) {
              this.log('recording-disc-title-changed', { before: disc.groupCount, after: result.groupCount });
              throw new Error('The track was recorded, but the disc title or groups changed unexpectedly. The queue has stopped. Check the disc on the recorder before recording more.');
            }
            return result;
          });
        }
        if (groupName && completed.length) {
          // Tracks recorded before a Stop are grouped too; the album title is
          // used only when the whole batch was recorded.
          this.status('Creating group…', { busy: true, recording: true });
          try {
            disc = await this.assertUnchanged(disc.revision);
            if (disc.tracks.length !== firstNew + completed.length) throw new Error('Unexpected track count.');
            const layout = this.groupLayout(disc);
            const title = discTitle && completed.length === selected.length ? discTitle : layout.title;
            disc = await this.writeGroups(disc, { title,
              groups: groupTitles.addGroup(layout.groups, disc.tracks.length, firstNew, disc.tracks.length - 1, groupName) });
          } catch (error) {
            this.log('recording-group-failed', { message: error.message });
            throw new Error('The tracks were recorded, but their group could not be created and verified. Refresh the disc, then select the new tracks and use Group; do not record those tracks again.');
          }
        } else if (discTitle && completed.length === selected.length) {
          this.status('Naming MiniDisc…', { busy: true, recording: true });
          try {
            disc = await this.assertUnchanged(disc.revision);
            await this.tool('netmdcli', ['settitle', discTitle]);
            disc = await this.readDisc();
            if (disc.title !== discTitle) throw new Error('Title readback differs.');
          } catch {
            throw new Error('The tracks were recorded, but the album title could not be verified. Refresh the disc before changing its title; do not record those tracks again.');
          }
        }
        return { completed, cancelled: completed.length < selected.length };
      } finally {
        // Stop any read or encode for a track that will not be recorded now,
        // and let it exit before its scratch files are removed.
        background.abort();
        await Promise.allSettled([...running]);
        // Only this process's uniquely created scratch directory is removed.
        await fs.rm(temporary, { recursive: true, force: true });
      }
    });
  }
}

module.exports = { NetMdService };
