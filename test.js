// Tests: node test.js        (on a Linux computer, not on the TV)
//        node test.js light  only the tests with "light" in their name
// Runs a copy of sync.js against a fake light and TV on this computer. Uses the
// same ports as the real thing: UDP 4002 and 4003, TCP 19400, and TCP 18094.
'use strict';
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'webos-govee-sync-'));
const file = name => path.join(DIR, name);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const source = fs.readFileSync(path.join(__dirname, 'sync.js'), 'utf8');
const example = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'examples', name), 'utf8'));

async function until(what, check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await check()) return;
  throw new Error('waited too long for: ' + what);
}
function swap(text, from, to) {
  assert.strictEqual(text.split(from).length, 2, 'must be there exactly once: ' + from);
  return text.replace(from, () => to);
}

// ---------------------------------------------------------------- pictures

// f(x, y) gives [r, g, b].
function pixels(w, h, f) {
  const b = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b.set(f(x, y), (y * w + x) * 3);
  return b;
}

// Zones: 0-1 left (from the bottom), 2-4 top, 5-6 right (from the top), 7-8 bottom.
const LOOK = { gamma: 1.5, brightness: 1.05, calm_brightness: 1.05 }; // the numbers below are for these
const REAL = { brightness: .45, calm_brightness: .4, gamma: 1.1 };
const CONFIG = {
  light: '127.0.0.1', piccap: DIR, control: { port: 18094 }, ...LOOK,
  layout: [{ edge: 'left', count: 2, from: 1, to: 0 }, { edge: 'top', count: 3 },
    { edge: 'right', count: 2 }, { edge: 'bottom', count: 2, from: 1, to: 0 }],
};

const setCalm = on => { if (on) fs.writeFileSync(file('calm'), ''); else if (fs.existsSync(file('calm'))) fs.unlinkSync(file('calm')); };

function runTest(config, w = 160, h = 90, f = () => [150, 150, 150]) {
  fs.writeFileSync(file('sync.js'), source); setCalm(true);
  fs.writeFileSync(file('config.json'), JSON.stringify(config));
  fs.writeFileSync(file('x.ppm'), Buffer.concat([Buffer.from(`P6 ${w} ${h} 255\n`), pixels(w, h, f)]));
  return spawnSync(process.execPath, [file('sync.js'), 'test', file('x.ppm')], { encoding: 'utf8' });
}
function colours(w, h, f, config = {}) {
  const p = runTest({ ...CONFIG, ...config }, w, h, f);
  assert.strictEqual(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
const grey = v => [v, v, v], noise = (x, y) => [x * 31 % 256, y * 17 % 256, (x + y) * 7 % 256];
const bars = f => (x, y) => y < 12 || y >= 78 ? [0, 0, 0] : f(x, y);
const allSame = zones => zones.forEach(z => assert.deepStrictEqual(z, zones[0]));

const tests = [];
const test = (name, run) => tests.push({ name, run });

// ---------------------------------------------------------------- settings

test('the examples are valid, 28 zones for each light', () => {
  for (const [name, lights] of [['around-the-tv.json', 1], ['on-the-table.json', 1], ['two-lights.json', 2]]) {
    const p = runTest(example(name));
    assert.strictEqual(p.status, 0, name + ': ' + p.stderr);
    assert.deepStrictEqual(p.stdout.trim().split('\n').map(l => JSON.parse(l).length), Array(lights).fill(28));
  }
});

const part = more => ({ layout: [{ edge: 'left', count: 2, ...more }] });
for (const [setting, wrong] of [
  ['light', { light: 'my-light' }], ['fps', { fps: 0 }], ['fps', { fps: '25' }], ['gamma', { gamma: null }],
  ['saturation', { saturation: 'x' }], ['brightness', { brightness: -1 }], ['calm_brightness', { calm_brightness: 'x' }],
  ['light_brightness', { light_brightness: 101 }], ['dark', { dark: 0 }],
  ['backend', { backend: 5 }], ['piccap', { piccap: '' }], ['white', { white: [2, 1, 1] }], ['joints', { joints: [99] }],
  ['control.port', { control: { port: 70000 } }], ['control.allow', { control: { allow: '192.168.1.10' } }],
  ['control.allow', { control: { allow: ['ha.local'] } }], ['layout', { layout: {} }], ['layout', { layout: [] }],
  ['edge', { layout: [{ edge: 'middle', count: 2 }] }], ['count', part({ count: 2.5 })], ['from', part({ from: 'a' })],
  ['depth', part({ depth: 2 })], ['spread', part({ spread: -1 })], ['at', part({ at: [.1, 5] })], ['at', part({ at: 'abc' })],
]) test('refuses ' + JSON.stringify(wrong), () => {
  const p = runTest({ ...CONFIG, ...wrong });
  assert.strictEqual(p.status, 1);
  assert(/^config\.json: .*\n$/.test(p.stderr) && p.stderr.includes(setting), 'unclear message: ' + p.stderr);
});

// ----------------------------------------------------------------- colours

test('each zone looks at its own part of the picture', () => {
  const z = colours(160, 90, x => x < 80 ? [200, 0, 0] : [0, 0, 200]);
  for (const i of [0, 1]) assert(z[i][0] > 100 && z[i][2] < 60, 'left is red: ' + z[i]);
  for (const i of [5, 6]) assert(z[i][2] > 100 && z[i][0] < 60, 'right is blue: ' + z[i]);
});
test('black bars are ignored', () => {
  const z = colours(160, 90, bars(() => grey(150)));
  allSame(z); assert.deepStrictEqual(z, colours(160, 66, () => grey(150)));
});
test('a volume bar in the black bars moves nothing', () => {
  const film = bars((x, y) => [100 + x, 100 + y, 90]);
  assert.deepStrictEqual(colours(160, 90, (x, y) => y >= 82 && y < 86 && x >= 60 && x < 100 ? grey(255) : film(x, y)), colours(160, 90, film));
});
test('a scene that is dark on one side keeps that side dark', () => {
  for (const from of [48, 70, 90]) {
    const z = colours(160, 90, bars(x => grey(x >= from ? 150 : 0)));
    for (const i of [0, 1]) assert(Math.max(...z[i]) < 10, 'left, lit from ' + from + ': ' + z[i]);
    for (const i of [5, 6]) assert(z[i][0] > 100, 'right, lit from ' + from + ': ' + z[i]);
  }
});
test('odd picture sizes leave no zone black', () => {
  for (const [w, h] of [[160, 91], [161, 90], [161, 91]]) allSame(colours(w, h, () => grey(150)));
});
test('a small vivid spot does not light up a dark zone', () => {
  const z = colours(160, 90, (x, y) => x < 6 && y > 60 && y < 66 ? [255, 0, 0] : grey(20));
  assert(Math.max(...z[0]) < 40, 'zone 0: ' + z[0]);
});
test('both sides of a joint get the same colour', () => {
  const z = colours(160, 90, noise, { joints: [3] });
  assert.deepStrictEqual(z[3], z[4]);
  const without = colours(160, 90, noise); assert.notDeepStrictEqual(without[3], without[4]);
});
test('each of two lights has its own layout, white and joints', () => {
  const left = { light: '127.0.0.1', layout: [{ edge: 'left', count: 2 }], white: [1, 1, 0] };
  const right = { light: '127.0.0.2', layout: [{ edge: 'right', count: 3 }] };
  const two = { piccap: DIR, control: { port: 18094 }, ...LOOK, lights: [left, right] };
  const p = runTest(two, 160, 90, x => x < 80 ? [200, 0, 0] : [0, 0, 200]);
  assert.strictEqual(p.status, 0, p.stderr);
  const [a, b] = p.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.strictEqual(a.length, 2); assert.strictEqual(b.length, 3);
  for (const z of a) assert(z[0] > 100 && z[2] === 0, 'left is red: ' + z);
  for (const z of b) assert(z[2] > 100 && z[0] < 60, 'right is blue: ' + z);
  for (const [wrong, says] of [[{ ...two, lights: [] }, 'lights'], [{ ...two, lights: [left, left] }, 'twice'],
    [{ ...two, light: '127.0.0.1' }, 'inside'], [{ ...two, lights: [left, { ...right, light: 'x' }] }, 'light'],
    [{ ...two, lights: [left, { ...right, joints: [2] }] }, 'joints']]) {
    const q = runTest(wrong); assert.strictEqual(q.status, 1); assert(q.stderr.includes(says), q.stderr);
  }
});
test('two lights that meet have the same colour there', () => {
  const lights = [{ light: '127.0.0.1', layout: [{ edge: 'top', count: 5, from: 0, to: .7 }] },
    { light: '127.0.0.2', layout: [{ edge: 'top', count: 4, from: 1, to: .7 }] }];
  const last = ends_meet => {
    const p = runTest({ piccap: DIR, control: { port: 18094 }, ...LOOK, lights, ends_meet }, 160, 90, x => x < 112 ? [200, 0, 0] : [0, 0, 200]);
    assert.strictEqual(p.status, 0, p.stderr); return p.stdout.trim().split('\n').map(l => JSON.parse(l).pop());
  };
  const [a, b] = last(true); assert.deepStrictEqual(a, b);
  const [c, d] = last(false); assert.notDeepStrictEqual(c, d);
  const p = runTest({ ...CONFIG, ends_meet: true }); assert.strictEqual(p.status, 1); assert(p.stderr.includes('ends_meet'), p.stderr);
});
test('orange, skin and brown keep their colour, bright or dim', () => {
  for (const [r, g, b] of [[255, 128, 0], [235, 190, 165], [140, 90, 65], [110, 65, 30]]) {
    const z = colours(160, 90, () => [r, g, b], { saturation: 1 })[0];
    assert(Math.abs(z[1] / z[0] - g / r) < .03 && Math.abs(z[2] / z[0] - b / r) < .03, [r, g, b] + ' became ' + z);
  }
});
test('"white" scales each colour', () => {
  const [r, g, b] = colours(160, 90, () => grey(150), { white: [.5, 1, 0] })[0];
  assert(Math.abs(r - g / 2) <= 1 && b === 0);
});

// ------------------------------------------------------- the whole program

// A Hyperion "image" message, as hyperion-webos sends it.
function message(w, h, f) {
  const px = pixels(w, h, f), b = Buffer.alloc(100 + px.length);
  const u16 = (at, ...v) => v.forEach((x, i) => b.writeUInt16LE(x, at + 2 * i));
  const i32 = (at, ...v) => v.forEach((x, i) => b.writeInt32LE(x, at + 4 * i));
  i32(0, 20); u16(8, 8, 12, 4, 8); i32(20, 12); b[24] = 2; i32(28, 12); // Request at 20, 2 = image
  u16(32, 8, 12, 4, 8); i32(40, 8); b[44] = 1; i32(48, 20);              // Image at 40
  u16(54, 10, 16, 4, 8, 12); i32(68, 14, 20, w, h);                     // RawImage at 68
  i32(92, px.length); px.copy(b, 96);
  const size = Buffer.alloc(4); size.writeUInt32BE(b.length, 0);
  return Buffer.concat([size, b]);
}

const light = { address: '127.0.0.1', on: 0, zones: null, socket: null };
const light2 = { address: '127.0.0.2', on: 0, zones: null, socket: null };
function startLight(light) {
  light.socket = dgram.createSocket('udp4');
  light.socket.on('message', m => {
    const { cmd, data } = JSON.parse(m).msg;
    if (cmd === 'turn') light.on = data.value;
    if (cmd === 'brightness') light.brightness = data.value;
    if (cmd === 'devStatus') light.socket.send(JSON.stringify({ msg: { cmd, data: { onOff: light.on, brightness: light.brightness } } }), 4002, '127.0.0.1');
    if (cmd !== 'razer') return;
    const b = Buffer.from(data.pt, 'base64');
    if (b.reduce((x, y) => x ^ y) !== 0) light.zones = 'bad checksum';
    else if (b[3] === 0xB0) light.zones = Array.from({ length: b[5] }, (_, i) => [...b.slice(6 + 3 * i, 9 + 3 * i)]);
  });
  return new Promise((ok, bad) => { light.socket.on('error', bad); light.socket.bind(4003, light.address, ok); });
}

const tv = state => fs.writeFileSync(file('tv'), JSON.stringify({ state }));
const control = body => new Promise((ok, bad) => {
  const q = http.request({ port: 18094, host: '127.0.0.1', method: body ? 'POST' : 'GET', agent: false }, a => {
    let s = ''; a.on('data', d => { s += d; }); a.on('end', () => ok({ code: a.statusCode, ...JSON.parse(s) }));
  });
  q.on('error', bad); q.end(body);
});

let program = null, output = '', camera = null, timer = null;
function launch(config) {
  // "No picture for a minute" is a second here, and the TV is asked more often.
  let s = swap(source, "'/usr/bin/luna-send'", JSON.stringify(file('luna-send')));
  s = swap(swap(s, 'lastFrame > 60000', 'lastFrame > 1000'), '}, 2500);', '}, 150);');
  fs.writeFileSync(file('sync.js'), s);
  fs.writeFileSync(file('config.json'), JSON.stringify(config));
  fs.writeFileSync(file('luna-send'), `#!/bin/sh\ncat '${file('tv')}'\n`, { mode: 0o755 });
  fs.writeFileSync(file('hyperion-webos'), '#!/bin/sh\nexec sleep 100\n', { mode: 0o755 });
  // Date.now() is wrong by what the file "jump" says.
  fs.writeFileSync(file('clock.js'), `const now = Date.now, fs = require('fs');
    Date.now = () => { try { return now() + Number(fs.readFileSync(${JSON.stringify(file('jump'))}, 'utf8')); } catch (_) { return now(); } };`);
  const p = spawn(process.execPath, ['-r', file('clock.js'), file('sync.js')]);
  p.stdout.on('data', d => { output += d; }); p.stderr.on('data', d => { output += d; });
  return p;
}
const ended = p => new Promise(ok => p.exitCode !== null || p.signalCode ? ok(p.exitCode) : p.on('exit', ok));
async function start(first = 'Active', config = CONFIG, calm = false) {
  setCalm(calm);
  output = ''; for (const l of [light, light2]) { l.on = 0; l.zones = null; l.brightness = 18; } tv(first);
  try { fs.unlinkSync(file('jump')); } catch (_) {}
  program = launch(config);
  await until('the program to listen', () => output.includes('waiting for the TV'));
}
async function play(w, h, f) { // from now on this is the picture
  if (!camera) {
    // This port opens a moment after the one for the remote control.
    await until('the picture port', () => new Promise(ok => {
      const c = net.connect(19400, '127.0.0.1', () => { camera = c; ok(true); });
      c.on('error', () => ok(false)); c.resume();
    }));
  }
  clearInterval(timer); const m = message(w, h, f), send = () => camera.write(m);
  send(); timer = setInterval(send, 40);
}
function cut() { clearInterval(timer); if (camera) camera.destroy(); camera = null; }
async function finish() {
  cut(); if (!program) return;
  const p = program; program = null; p.kill('SIGTERM');
  const slow = setTimeout(() => p.kill('SIGKILL'), 5000); await ended(p); clearTimeout(slow);
}
const showing = v => () => Array.isArray(light.zones) && light.zones.length === 9 && light.zones.every(z => z.every(c => Math.abs(c - v) <= 1));

test('follows the TV on and off, and the remote control', async () => {
  await start('Active Standby'); await sleep(500);
  assert.strictEqual(light.on, 0); assert.strictEqual((await control('on')).code, 409);
  tv('Active'); await until('light on', () => light.on === 1);
  await play(160, 90, () => grey(150)); await until('the picture on the light', showing(120));
  assert.strictEqual((await control('off')).on, false); await until('light off by hand', () => light.on === 0);
  await sleep(500); assert.strictEqual(light.on, 0, 'must stay off');
  assert.strictEqual((await control('on')).on, true); await until('light on by hand', () => light.on === 1);
  assert.strictEqual((await control('nonsense')).code, 400);
  tv('Active Standby'); await until('light off with the TV', () => light.on === 0);
  assert.strictEqual((await control('auto off')).auto, false);
  tv('Active'); await sleep(500); assert.strictEqual(light.on, 0, '"auto off" must keep it off');
  assert.strictEqual((await control('auto on')).auto, true);
});
test('drives two lights, also when one of them is unplugged', async () => {
  const layout = CONFIG.layout, two = lights => ({ piccap: DIR, control: CONFIG.control, ...LOOK, lights });
  await start('Active', two([{ light: '127.0.0.1', layout }, { light: '127.0.0.2', layout: [{ edge: 'top', count: 5 }] }]));
  await play(160, 90, () => grey(150));
  await until('both lights on', () => light.on === 1 && light2.on === 1);
  await until('the picture on both', () => showing(120)() && Array.isArray(light2.zones) && light2.zones.length === 5 && light2.zones.every(z => Math.abs(z[0] - 120) <= 1));
  await until('both confirmed', () => /127\.0\.0\.1 confirmed on/.test(output) && /127\.0\.0\.2 confirmed on/.test(output));
  await control('off'); await until('both lights off', () => light.on === 0 && light2.on === 0);
  await finish();
  await start('Active', two([{ light: '127.0.0.3', layout }, { light: '127.0.0.1', layout }]));
  await play(160, 90, () => grey(150)); await until('the picture on the one that is left', showing(120));
});
test('comes back by itself after a time without a picture', async () => {
  await start(); await until('light on', () => light.on === 1);
  await until('light off without a picture', () => light.on === 0);
  await play(160, 90, () => grey(150));
  await until('light on again', () => light.on === 1); await until('the picture on the light', showing(120));
});
test('a clock that jumps does not turn it off', async () => {
  await start(); await until('light on', () => light.on === 1);
  fs.writeFileSync(file('jump'), '3600000'); await sleep(500);
  assert.strictEqual(light.on, 1); assert(!/no picture/.test(output), output);
});
test('one odd picture size leaves no zone black afterwards', async () => {
  await start(); await play(160, 91, () => grey(150)); await until('the picture on the light', showing(120));
  await play(160, 90, () => grey(200)); await until('the new picture on the light', showing(186));
});
test('a dark scene in a film keeps the zones off the black bars', async () => {
  await start('Active', CONFIG, true); await play(160, 90, bars(() => grey(60))); await until('the film on the light', showing(30));
  await play(160, 90, bars(x => grey(x < 80 ? 60 : 8))); await sleep(700);
  for (const i of [0, 1]) assert(light.zones[i][0] >= 24, 'zone ' + i + ' was 30, is ' + light.zones[i]);
});
test('calm mode is slower than action, but a flash is fast and bright', async () => {
  const level = () => light.zones[0][0];
  const change = async (calm, to, done) => { // from a dim scene; all levels seen on the way
    await start('Active', CONFIG, calm); await play(160, 90, () => grey(60));
    await until('the dim scene', () => Array.isArray(light.zones) && level() >= 20); await sleep(1500);
    const dim = level(), seen = [], watch = setInterval(() => { if (level() !== seen[seen.length - 1]) seen.push(level()); }, 5);
    try { await play(160, 90, () => grey(to)); await sleep(100); await until('the new scene', done); } finally { clearInterval(watch); await finish(); }
    assert(Math.abs(dim - 30) <= 1, 'the same brightness: ' + dim); return seen;
  };
  const action = await change(false, 130, () => level() >= 95), calm = await change(true, 130, () => level() >= 95);
  assert(calm.length >= action.length + 3, 'calm is slower: ' + action + ' / ' + calm);
  const flash = await change(true, 255, () => level() >= 225);
  assert(flash.slice(0, 4).some(v => v >= 225), 'the flash is fast and bright: ' + flash);
});
test('action mode or calm stays as it is, also after a restart', async () => {
  await start(); assert.strictEqual((await control()).action, true, 'action first');
  assert.strictEqual((await control('action off')).action, false); await finish();
  program = launch(CONFIG); output = ''; await until('the program to listen', () => output.includes('waiting for the TV'));
  assert.strictEqual((await control()).action, false, 'after a restart');
  tv('Active Standby'); await sleep(400); assert.strictEqual((await control()).action, false);
  assert.strictEqual((await control('action on')).action, true); assert.strictEqual((await control('action maybe')).code, 400);
});
// In a picture with a little noise, as a real capture has: how many
// different things the light showed in 2 seconds, and the last one.
const noisyPicture = async (f, calm = false) => {
  await start('Active', calm ? CONFIG : { ...CONFIG, gamma: 1.1, brightness: 1.3 }, calm);
  const noisy = () => message(160, 90, (x, y) => f(x, y).map(v => clip255(v + Math.random() * 6 - 3)));
  await play(160, 90, f); clearInterval(timer); const some = Array.from({ length: 12 }, noisy); let i = 0;
  timer = setInterval(() => camera.write(some[i++ % 12]), 40); await until('a picture', () => Array.isArray(light.zones)); await sleep(2500);
  const seen = new Set(), end = Date.now() + 2000; while (Date.now() < end) { seen.add(JSON.stringify(light.zones)); await sleep(20); }
  const z = light.zones; await finish(); return { seen, z };
};
const clip255 = v => Math.max(0, Math.min(255, Math.round(v)));
for (const calm of [false, true]) test('a picture that stands still does not flicker, ' + (calm ? 'calm' : 'action') + ' mode', async () => {
  for (const f of [(x, y) => [40 + x / 16, 44 + x / 15, 50 + y / 7], x => [64 + x / 20, 46, 30]]) {
    const { seen } = await noisyPicture(f, calm); assert.strictEqual(seen.size, 1, 'different ones: ' + [...seen].slice(0, 4));
  }
});
test('action mode: fireworks in the middle light the whole wall, a black picture is off', async () => {
  const { z } = await noisyPicture((x, y) => Math.hypot(x - 80, y - 45) < 25 ? [255, 40, 60] : [4, 4, 4]);
  assert(z.every(c => c[0] >= 12 && c[0] > c[2] * 2), 'red everywhere: ' + JSON.stringify(z));
  const black = await noisyPicture(() => [5, 5, 5]); assert(black.z.every(c => Math.max(...c) === 0), 'off: ' + JSON.stringify(black.z));
});
test('action mode: a small thing that moves does not repaint the wall, a new scene does at once', async () => {
  const menu = at => (x, y) => y > 12 && y < 45 && x >= at && x < at + 35 ? [20, 90, 230] : grey(60);
  const far = (a, b) => Math.max(...a.map((c, i) => Math.max(...c.map((v, k) => Math.abs(v - b[i][k])))));
  await start(); await play(160, 90, menu(5));
  await until('a picture', () => Array.isArray(light.zones)); await sleep(2500); const old = light.zones;
  let last = old, step = 0; const watch = setInterval(() => { step = Math.max(step, far(last, light.zones)); last = light.zones; }, 5);
  await play(160, 90, menu(40)); await sleep(1200); clearInterval(watch); assert(step > 0 && step < 15, 'small steps, no jump: ' + step);
  await play(160, 90, () => [200, 40, 20]); await until('the new scene', () => light.zones.every(c => c[0] > 150 && c[2] < 80), 500);
});
test('action mode: bars next to a black sky are soft, not brown', async () => {
  // Many colours in the middle, purple light at the bottom, black above and at the sides.
  const spark = [[255, 60, 40], [255, 200, 60], [240, 240, 255], [60, 220, 80]];
  const { z } = await noisyPicture((x, y) => y > 78 ? [150, 30, 190] : x > 40 && x < 120 && y > 30 && (x * 7 + y * 13) % 40 === 0 ? spark[(x + y) % 4] : [9, 7, 6]);
  for (const i of [2, 3, 4]) assert(Math.max(...z[i]) >= 13 && Math.max(...z[i]) < 50 && z[i][2] > z[i][1], 'top is soft, in the scene\'s colour: ' + JSON.stringify(z));
  for (const i of [7, 8]) assert(z[i][2] > 60 && z[i][2] > z[i][1] * 2, 'bottom is purple: ' + JSON.stringify(z));
});
for (const calm of [false, true]) test('no zone is off or blinks when something small moves in a dark menu, ' + (calm ? 'calm' : 'action') + ' mode', async () => {
  const menu = at => (x, y) => y > 8 && y < 14 && x >= at && x < at + 20 ? grey(250) : y > 40 && x > 30 && x < 80 ? [200, 160, 90] : y > 30 ? [8, 14, 20] : grey(3);
  await start('Active', { ...CONFIG, ...REAL, layout: [{ edge: 'left', count: 9, from: 1, to: 0 }, { edge: 'top', count: 19 }] }, calm);
  await play(160, 90, menu(20)); await until('light', () => Array.isArray(light.zones) && light.zones.every(z => Math.max(...z) >= 13)); let least = 255;
  const watch = setInterval(() => { least = Math.min(least, ...light.zones.map(z => Math.max(...z))); }, 5);
  try { for (const at of [50, 80, 110, 20, 130]) { await play(160, 90, menu(at)); await sleep(500); } } finally { clearInterval(watch); }
  assert(least >= 13, 'the dimmest zone: ' + least);
});
test('action mode: looking away from a bright sky does not turn the lights off for a moment', async () => {
  const all = () => light.zones.every(z => Math.max(...z) >= 10); // the picture as in a game: sky at the left, then a dark stage
  await start('Active', { ...CONFIG, brightness: .45, gamma: 1.1 }); await play(160, 90, () => grey(50)); await until('light', () => Array.isArray(light.zones) && all()); await sleep(500);
  let off = 0; const watch = setInterval(() => { if (!all()) off++; }, 10);
  try { for (const [sky, rest] of [[210, 14], [180, 8], [90, 9], [30, 20], [40, 36]]) { await play(160, 90, x => grey(x < 50 ? sky : rest)); await sleep(500); } } finally { clearInterval(watch); }
  assert.strictEqual(off, 0, 'off at some moment');
  await play(160, 90, () => grey(2)); await until('a dark scene is off', () => light.zones.every(z => Math.max(...z) === 0), 400);
});
test('sets the brightness of the light itself, also when a packet is lost', async () => {
  await start(); let lost = 0, level = 18;
  Object.defineProperty(light, 'brightness', { configurable: true, get: () => level, set: v => { if (v === 100 && !lost++) return; level = v; } });
  try { await play(160, 90, () => grey(150)); await until('100', () => level === 100, 4000); await until('confirmed', () => /confirmed on/.test(output)); assert(lost > 1); }
  finally { Object.defineProperty(light, 'brightness', { configurable: true, writable: true, enumerable: true, value: 18 }); }
});
test('calm mode: a dark scene fades to off in about a second', async () => {
  await start('Active', CONFIG, true); await play(160, 90, () => grey(120)); await until('the picture', () => Array.isArray(light.zones) && light.zones[0][0] > 80); await sleep(500);
  const seen = new Set(), watch = setInterval(() => seen.add(light.zones[0][0]), 5), off = () => light.zones.every(z => Math.max(...z) === 0);
  try { await play(160, 90, () => grey(10)); await until('off', off, 1500); } finally { clearInterval(watch); }
  assert(seen.size > 6, 'softly: ' + [...seen]);
});
test('action mode: after a change the colours stand still within a second', async () => {
  await start();
  for (const f of [() => [200, 70, 90], x => [45 + x / 8, 50, 55], x => [60 + x / 8, 50, 50], () => [200, 70, 90], x => [45 + x / 8, 50, 55]]) {
    const some = Array.from({ length: 12 }, () => message(160, 90, (x, y) => f(x, y).map(v => clip255(v + Math.random() * 6 - 3))));
    await play(160, 90, f); clearInterval(timer); let i = 0; timer = setInterval(() => camera.write(some[i++ % 12]), 40);
    await sleep(1000); const seen = new Set(); for (let n = 0; n < 50; n++) { seen.add(JSON.stringify(light.zones)); await sleep(20); }
    assert.strictEqual(seen.size, 1, 'nothing moves: ' + [...seen].slice(0, 3).join(' / '));
  }
});
test('action mode: off in a dark scene, on in a brighter one, no blinking in between', async () => {
  const off = () => light.zones.every(z => Math.max(...z) === 0), lit = () => Array.isArray(light.zones) && light.zones.every(z => Math.max(...z) >= 20);
  await start(); await play(160, 90, () => grey(60)); await until('light', lit);
  await play(160, 90, () => grey(12)); await until('off at once', off, 450);
  for (let i = 0; i < 8; i++) { await play(160, 90, () => grey(i % 2 ? 14 : 20)); await sleep(200); assert(off(), 'still off'); }
  await play(160, 90, () => grey(60)); await until('on again', lit, 900);
  for (let i = 0; i < 8; i++) { await play(160, 90, () => grey(i % 2 ? 30 : 20)); await sleep(300); assert(!off(), 'still on'); }
});
test('an old programme with black on all sides lights the sides, after 5 seconds', async () => {
  await start(); await play(160, 90, () => grey(120)); await until('the picture', () => Array.isArray(light.zones) && light.zones[0][0] > 60);
  await play(160, 90, (x, y) => x >= 30 && x < 130 && y >= 6 && y < 84 ? grey(120) : [0, 0, 0]);
  await until('dark sides', () => light.zones[0][0] < 40); await until('light on the sides', () => light.zones.every(z => z[0] > 80), 7000);
});
test('"/picture" tells how bright the picture is, without its black bars', async () => {
  const get = () => new Promise((ok, bad) => http.get({ port: 18094, host: '127.0.0.1', path: '/picture', agent: false }, a => {
    let s = ''; a.on('data', d => { s += d; }); a.on('end', () => ok(JSON.parse(s)));
  }).on('error', bad));
  await start(); assert.deepStrictEqual(await get(), {}, 'no picture yet');
  await play(160, 90, bars(x => x < 80 ? [255, 0, 0] : [0, 0, 0])); await until('the picture', () => Array.isArray(light.zones) && light.zones[0][0] > 60);
  const p = await get(), near = (v, to) => Math.abs(v - to) < .03;
  assert(near(p.whole, .5) && near(p.bright, .5) && near(p.dark, .5) && near(p.colour[0] / 255, .5) && p.colour[2] === 0, JSON.stringify(p));
  assert(p.edges > .3 && p.edges < .7 && p.lights[0] > 60, JSON.stringify(p));
  await control('off'); assert.deepStrictEqual(await get(), {}, 'off');
});
test('calm mode mixes neighbours, but each side keeps its colour, and goes dark with the picture', async () => {
  // Half red, half blue; as many zones as a real light.
  await start('Active', { ...CONFIG, layout: [{ edge: 'top', count: 28 }] }, true); await play(160, 90, x => x < 80 ? [200, 0, 0] : [0, 0, 200]);
  await until('the picture', () => Array.isArray(light.zones) && light.zones[0][0] > 60); await sleep(2000); const z = light.zones, said = JSON.stringify(z);
  const step = Math.max(...z.slice(1).map((c, i) => Math.max(...c.map((v, k) => Math.abs(v - z[i][k])))));
  assert(step < 65, 'small steps between neighbours: ' + step + ' ' + said);
  assert(z[0][0] > 180 && z[0][2] < 8 && z[27][2] > 180 && z[27][0] < 8, 'the ends keep their colour: ' + said);
  await play(160, 90, () => grey(0)); await until('dark', () => light.zones.every(c => Math.max(...c) === 0), 4000);
});
test('a dark menu does not look like a film with black bars on all sides', async () => {
  const seen = new Set(), dot = (x, y) => x > 20 && x < 140 && y > 12 && y < 78;
  await start(); await play(160, 90, () => grey(120)); await until('the picture', () => Array.isArray(light.zones) && light.zones[0][0] > 60);
  await play(160, 90, (x, y) => grey(dot(x, y) ? 120 : 0)); await sleep(900);
  for (let i = 0; i < 40; i++) { seen.add(JSON.stringify(light.zones)); await sleep(60); }
  assert.strictEqual(seen.size, 1, 'nothing changes: ' + [...seen]);
});
test('a second copy says why it stops, and leaves the first alone', async () => {
  await start(); const second = launch(CONFIG); assert.strictEqual(await ended(second), 1); await sleep(50);
  assert(/cannot start, is it running already/.test(output), output);
  assert.strictEqual((await control()).code, 200);
});
test('stops a capture left behind by a killed copy', async () => {
  // Same command line as the real one, but it is a shell that runs the file "127.0.0.1".
  fs.writeFileSync(file('127.0.0.1'), 'while :; do sleep 0.2; done\n');
  const old = spawn('/bin/sh', ['-a', '127.0.0.1'], { argv0: './hyperion-webos', cwd: DIR, stdio: 'ignore' });
  let gone = false; old.on('exit', () => { gone = true; });
  try { await sleep(100); await start(); await until('the old capture to stop', () => gone, 4000); } finally { old.kill('SIGKILL'); }
});
test('the start-up hook replaces a running copy', async () => {
  // A stand-in for sync.js that also needs a moment to stop.
  const said = () => { try { return fs.readFileSync(file('said'), 'utf8'); } catch (_) { return ''; } };
  fs.writeFileSync(file('sync.js'), `const say = s => require('fs').appendFileSync(${JSON.stringify(file('said'))}, s + ' ');
    say('start'); setInterval(() => {}, 1000); process.on('SIGTERM', () => setTimeout(() => { say('stop'); process.exit(); }, 500));`);
  let hook = swap(fs.readFileSync(path.join(__dirname, 'webos-govee-sync'), 'utf8'), '/home/root/webos-govee-sync/sync.js', file('sync.js'));
  hook = swap(hook, '/tmp/webos-govee-sync.log', file('log')); fs.writeFileSync(file('hook'), hook);
  const env = { ...process.env, PATH: path.dirname(process.execPath) + ':' + process.env.PATH };
  const run = () => assert.strictEqual(spawnSync('/bin/sh', [file('hook')], { env }).status, 0);
  const loops = () => spawnSync('pgrep', ['-f', '^sh -c while :; do node ' + file('sync.js')], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  try {
    run(); await until('the first copy', () => said() === 'start ');
    run(); await until('the second copy, after the first has stopped', () => said() === 'start stop start ');
    assert.strictEqual(loops().length, 1);
  } finally { for (const p of loops()) process.kill(-p, 'SIGKILL'); }
});

// --------------------------------------------------------------------------

(async () => {
  let failed = 0;
  await startLight(light); await startLight(light2);
  const part = process.argv[2] ? new RegExp(process.argv[2]) : /./;
  const chosen = tests.filter(t => part.test(t.name));
  for (const { name, run } of chosen) {
    let timeout; const tooLong = new Promise((_, bad) => { timeout = setTimeout(() => bad(new Error('took too long')), 20000); });
    try { await Promise.race([run(), tooLong]); console.log('ok    ' + name); } catch (e) {
      failed++; console.log('FAIL  ' + name + '\n      ' + e.message.replace(/\n/g, '\n      ') + (program ? '\n      ' + output.trim().replace(/\n/g, '\n      ') : ''));
    }
    clearTimeout(timeout); await finish();
  }
  light.socket.close(); light2.socket.close();
  for (const f of fs.readdirSync(DIR)) fs.unlinkSync(file(f));
  fs.rmdirSync(DIR);
  console.log(failed ? `${failed} of ${chosen.length} failed` : `all ${chosen.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e.message); process.exit(1); });
