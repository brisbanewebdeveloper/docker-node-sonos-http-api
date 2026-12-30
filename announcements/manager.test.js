'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'announcement-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'helpers'));
  fs.mkdirSync(path.join(root, 'actions'));
  fs.copyFileSync(path.join(__dirname, 'manager.js'), path.join(root, 'helpers/announcement-manager.js'));
  fs.copyFileSync(path.join(__dirname, 'stop.js'), path.join(root, 'actions/stopannouncement.js'));
  fs.writeFileSync(path.join(root, 'helpers/is-radio-or-line-in.js'), 'module.exports = () => false;');
  const manager = require(path.join(root, 'helpers/announcement-manager'));
  let stop;
  require(path.join(root, 'actions/stopannouncement'))({ registerAction(name, action) {
    assert.equal(name, 'stopannouncement');
    stop = action;
  } });
  const system = new EventEmitter();
  const commands = [];
  const player = Object.assign(new EventEmitter(), {
    system, uuid: 'a', roomName: 'Front Room', avTransportUri: 'music',
    state: { volume: 22, playbackState: 'PLAYING', playMode: { repeat: true }, trackNo: 3, elapsedTime: 12 },
    async stop() { commands.push('stop'); },
    async play() { commands.push('play'); },
    async pause() { commands.push('pause'); }
  });
  player.coordinator = player;
  system.players = [player];
  system.getPlayer = () => player;
  system.zones = [{ coordinator: player, members: [player] }];
  system.applyPreset = async preset => {
    commands.push(preset);
    player.avTransportUri = preset.uri;
    system.emit('applied');
  };
  const run = (scope = 'room') => manager.wrap(scope, () => {
    if (scope === 'room') return manager.room(player, 'clip', 40, 60000);
    if (scope === 'all') return manager.all(system, 'clip', 40, 60000);
    return manager.preset(system, 'clip', { players: [{ roomName: player.roomName }] }, 60000);
  })(player, ['Front%20Room']);
  return { player, system, commands, run, manager, stop: values => stop(player, values) };
}

function addRoom(system, uuid, roomName) {
  const member = Object.assign(new EventEmitter(), {
    uuid, system, roomName, avTransportUri: 'music-' + uuid,
    state: { volume: 14, playbackState: 'PLAYING', playMode: { repeat: false } }
  });
  member.coordinator = member;
  system.players.push(member);
  system.zones.push({ coordinator: member, members: [member] });
  system.getPlayer = name => system.players.find(p => p.roomName.toLowerCase() === name.toLowerCase());
  return member;
}

test('preset matches mixed-case members, preserves changed sources and leaves unrelated zones alone',
  { timeout: 1500 }, async t => {
    const { player, system, manager, commands, stop } = fixture(t);
    const hall = addRoom(system, 'b', 'Hall');
    const office = addRoom(system, 'c', 'Office');
    const kitchen = addRoom(system, 'd', 'Kitchen');
    const ready = once(system, 'playing');
    player.play = async () => system.emit('playing');
    system.applyPreset = async options => {
      commands.push(options);
      const coordinator = system.getPlayer(options.players[0].roomName);
      coordinator.avTransportUri = options.uri;
      if (options.uri === 'clip') {
        assert.ok(!options.pauseOthers);
        hall.avTransportUri = kitchen.avTransportUri = 'x-rincon:a';
        system.zones = [{ coordinator: player, members: [player, hall, kitchen] }, system.zones[2]];
      }
    };
    const request = manager.wrap('preset', () => manager.preset(system, 'clip', {
      players: [{ roomName: 'front room' }, { roomName: 'HALL' }, { roomName: 'Kitchen' }]
    }, 60000))(player, ['Dinner']);
    await ready;
    assert.equal((await stop(['preset', 'dinner'])).cancelled, 0);
    office.avTransportUri = 'new office music';
    hall.avTransportUri = 'new hall music';
    await Promise.all([request, stop(['preset', 'Dinner'])]);
    assert.deepEqual(commands.filter(c => c.players).map(c => c.uri), ['clip', 'music', 'music-d']);
    assert.equal(office.avTransportUri, 'new office music');
    assert.equal(hall.avTransportUri, 'new hall music');
  });

test('original group remains reserved after a split and room stop ignores case', async t => {
  const { player, system, manager, run, stop } = fixture(t);
  const hall = addRoom(system, 'b', 'Hall');
  system.zones = [{ id: 'original', coordinator: player, members: [player, hall] }];
  hall.coordinator = player;
  const request = run();
  hall.coordinator = hall;
  system.zones = [{ coordinator: player, members: [player] }, { id: 'original', coordinator: hall, members: [hall] }];
  await assert.rejects(manager.wrap('room', () => manager.room(hall, 'second', 20, 60000))(hall, []), /overlapping/);
  assert.equal((await stop(['room', 'front%20ROOM'])).cancelled, 1);
  await request;
  assert.equal(player.avTransportUri, 'x-rincon:b');
});

for (const scope of ['room', 'preset', 'all']) {
  test(scope + ' cancellation stops once and restores promptly', { timeout: 1500 }, async t => {
    const { run, system, player, commands, stop } = fixture(t);
    const applied = once(system, 'applied');
    const request = run(scope);
    await applied;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await stop(['room', 'Other'])).cancelled, 0);
    const values = scope === 'all' ? ['all'] : [scope, 'Front%20Room'];
    await Promise.all([request, stop(values), stop(values)]);
    assert.equal(commands.filter(item => item === 'stop').length, 1);
    assert.equal(commands.at(-1).uri, 'music');
    assert.equal(commands.at(-1).players[0].volume, 22);
    assert.equal(commands.at(-1).elapsedTime, 12);
    assert.equal(player.listenerCount('transport-state'), 0);
    assert.equal(system.listenerCount('topology-change'), 0);
    assert.equal((await stop(values)).cancelled, 0);
  });
}

test('cancel while grouping releases the topology listener and prevents play', async t => {
  const { run, system, commands, stop } = fixture(t);
  system.players.push({ uuid: 'b', roomName: 'Hall' });
  const request = run('all');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(system.listenerCount('topology-change'), 1);
  await stop(['all']);
  await request;
  assert.equal(system.listenerCount('topology-change'), 0);
  assert.ok(!commands.includes('play'));
});

test('cancel during download prevents late playback', async t => {
  const { manager, player, commands, stop } = fixture(t);
  const request = manager.wrap('room', async () => {
    await new Promise(resolve => setImmediate(resolve));
    await manager.room(player, 'clip', 40, 10);
  })(player, []);
  assert.equal((await stop(['room', 'Front%20Room'])).cancelled, 1);
  await request;
  assert.deepEqual(commands, []);
});

test('overlap is rejected and replacement music survives cancellation', async t => {
  const { run, player, commands, stop } = fixture(t);
  const request = run();
  await assert.rejects(run(), /overlapping/);
  player.avTransportUri = 'new music';
  await stop(['room', 'Front%20Room']);
  await request;
  assert.equal(commands.length, 1);
});

test('cancellation during apply waits for its result before restoring', async t => {
  const { run, system, commands, stop } = fixture(t);
  const apply = system.applyPreset;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  system.applyPreset = async preset => {
    if (preset.uri === 'clip') await gate;
    await apply(preset);
  };
  const request = run();
  const cancellation = stop(['room', 'Front%20Room']);
  assert.deepEqual(commands, []);
  release();
  await Promise.all([request, cancellation]);
  assert.equal(commands[1], 'stop');
  assert.equal(commands[2].uri, 'music');
});

test('normal completion restores without native stop and removes listeners', async t => {
  const { manager, player, commands } = fixture(t);
  const request = manager.wrap('room', () => manager.room(player, 'clip', 40, 0))(player, []);
  await new Promise(resolve => setImmediate(resolve));
  player.emit('transport-state', { playbackState: 'STOPPED' });
  await request;
  assert.equal(commands.length, 2);
  assert.equal(commands[1].uri, 'music');
  assert.equal(player.listenerCount('transport-state'), 0);
});

test('failed native stop still restores once and reports failure to both callers', async t => {
  const { run, player, commands, stop } = fixture(t);
  player.stop = async () => { throw new Error('offline'); };
  const request = run();
  const results = await Promise.allSettled([request, stop(['room', 'Front%20Room'])]);
  assert.ok(results.every(result => result.status === 'rejected'));
  assert.equal(commands.length, 2);
  assert.equal(commands[1].uri, 'music');
});
