'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const context = new AsyncLocalStorage();
const active = new Set();

// Register before downloading speech or measuring clips so cancelled setup cannot start later.
function wrap(scope, action) {
  return async (player, values, query) => {
    const system = player.system;
    const target = scope === 'room' ? player.roomName.toLowerCase() :
      scope === 'preset' ? decodeURIComponent(values[0]) : undefined;
    const session = { system, scope, target, controller: new AbortController() };
    active.add(session);
    try {
      return await context.run(session, action, player, values, query);
    } finally {
      active.delete(session);
    }
  };
}

async function stop(system, scope, target) {
  if (scope === 'room') target = target.toLowerCase();
  const matches = [...active].filter(item =>
    item.system === system && item.scope === scope && item.target === target &&
    !item.restoring && !item.controller.signal.aborted);
  for (const item of matches) item.controller.abort();
  await Promise.all(matches.map(item => item.playback));
  return { status: 'success', cancelled: matches.length };
}

function wait(emitter, event, complete, timeout, signal, failOnTimeout = false) {
  return new Promise((resolve, reject) => {
    function finish() {
      clearTimeout(timer);
      emitter.removeListener(event, changed);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    function changed(value) {
      if (complete(value)) finish();
    }
    const timer = setTimeout(() => {
      if (failOnTimeout) reject(new Error('Announcement grouping timed out'));
      finish();
    }, timeout);
    emitter.on(event, changed);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

function snapshot(player) {
  const { state, avTransportUri: uri } = player;
  const preset = {
    players: [{ roomName: player.roomName, volume: state.volume }],
    uri, metadata: player.avTransportUriMetadata, state: state.playbackState,
    playMode: { repeat: state.playMode.repeat }
  };
  if (!require('./is-radio-or-line-in')(uri)) {
    preset.trackNo = state.trackNo;
    preset.elapsedTime = state.elapsedTime;
  }
  return preset;
}

function backup(system, player, grouped, selected) {
  if (grouped) {
    return system.zones.filter(zone => zone.members.some(member => selected.includes(member.uuid))).map(zone => {
      const preset = snapshot(zone.coordinator);
      for (const member of zone.members) {
        if (member.uuid !== zone.coordinator.uuid) {
          preset.players.push({ roomName: member.roomName, volume: member.state.volume });
        }
      }
      return preset;
    });
  }
  const zone = system.zones.find(zone => zone.coordinator.uuid === player.coordinator.uuid);
  if (zone.members.length === 1) return [snapshot(player)];
  const preset = { players: [{ roomName: player.roomName, volume: player.state.volume }] };
  if (player.uuid === player.coordinator.uuid) preset.group = zone.id;
  else preset.uri = 'x-rincon:' + player.coordinator.uuid;
  return [preset];
}

async function play(session, player, preset, duration) {
  const { system, controller: { signal }, scope } = session;
  const grouped = scope !== 'room';
  const saved = backup(system, player, grouped, session.selected);
  session.player = player;
  try {
    if (scope === 'preset') await player.pause().catch(() => {});
    if (signal.aborted) return;
    await system.applyPreset(preset);
    if (grouped && !signal.aborted) {
      const ready = zones => zones.some(zone => zone.coordinator.uuid === player.uuid &&
        zone.members.length === preset.players.length &&
        zone.members.every(member => session.selected.includes(member.uuid)));
      if (!ready(system.zones)) await wait(system, 'topology-change', ready, 10000, signal, true);
      if (!signal.aborted) await player.play();
    }
    const start = Date.now();
    await wait(player, 'transport-state', state =>
      state.playbackState === 'STOPPED' && Date.now() - start >= duration / 2,
    duration + 2000, signal);
  } finally {
    session.restoring = true;
    const current = player.avTransportUri;
    const replaced = current !== preset.uri && current !== session.originalUri;
    if (!replaced) {
      const errors = [];
      if (signal.aborted && current === preset.uri) {
        try { await player.stop(); } catch (error) { errors.push(error); }
      }
      for (const prior of saved) {
        // A second coordinator may have left the announcement for a new source.
        // Check again before each restore, since earlier commands can take time.
        if (grouped && prior.players.some(info => {
          const member = system.getPlayer(info.roomName);
          if (!member) return true;
          const uri = member.avTransportUri;
          return uri !== session.sources.get(member.uuid) && uri !== preset.uri &&
            uri !== 'x-rincon:' + player.uuid;
        })) continue;
        const zone = prior.group && system.zones.find(item => item.id === prior.group);
        if (zone && zone.coordinator.uuid !== player.uuid) prior.uri = 'x-rincon:' + zone.coordinator.uuid;
        try { await system.applyPreset(prior); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Announcement cleanup failed');
    }
  }
}

function start(player, preset, duration) {
  const session = context.getStore();
  if (session.controller.signal.aborted) return Promise.resolve();
  session.selected = session.scope === 'room' ? [player.uuid] :
    preset.players.map(info => session.system.getPlayer(info.roomName).uuid);
  // Remember membership before applyPreset splits the original group.
  session.members = session.system.zones
    .find(zone => zone.coordinator.uuid === player.coordinator.uuid).members.map(member => member.uuid);
  for (const other of active) {
    if (other.system === session.system && other.player &&
        (session.scope !== 'room' || other.scope !== 'room' ||
          session.members.some(uuid => other.members.includes(uuid)))) {
      throw new Error('An overlapping announcement is already active');
    }
  }
  session.originalUri = player.avTransportUri;
  if (session.scope !== 'room') {
    session.sources = new Map(session.system.players.map(member => [member.uuid, member.avTransportUri]));
  }
  session.playback = play(session, player, preset, duration);
  return session.playback;
}

function room(player, uri, volume, duration) {
  return start(player, { uri, players: [{ roomName: player.roomName, volume }], playMode: { repeat: false } }, duration);
}

function preset(system, uri, options, duration) {
  return start(system.getPlayer(options.players[0].roomName), {
    uri, players: options.players, playMode: options.playMode, state: 'STOPPED'
  }, duration);
}

function all(system, uri, volume, duration) {
  const { coordinator } = system.zones.reduce((a, b) => a.members.length >= b.members.length ? a : b);
  const members = [coordinator, ...system.players.filter(p => p.uuid !== coordinator.uuid)];
  return start(coordinator, {
    uri, players: members.map(p => ({ roomName: p.roomName, volume })),
    playMode: { repeat: false }, pauseOthers: true, state: 'STOPPED'
  }, duration);
}

module.exports = { wrap, stop, room, preset, all };
