// Makes a Govee light follow the picture on a rooted LG webOS TV.
// Runs on the TV itself (Node.js, no modules). Settings: config.json.
//
//   node sync.js                 run (the start-up hook does this)
//   node sync.js pattern         show a test pattern on the light for 10 minutes
//   node sync.js test image.ppm  print the zone colours for a picture (P6)
'use strict';
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execFile } = require('child_process');

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// Milliseconds, for timers. Not Date.now(): the TV corrects its clock after booting.
const clock = () => process.uptime() * 1000;

// ---------------------------------------------------------------- settings

const DEFAULTS = {
  saturation: 1.2, gamma: 1.5, brightness: 1.05, dim_green: 0, dim_blue: 0, calm: 0, tv_brightness: .5, white: [1, 1, 1], joints: [], ends_meet: false,
  fps: 25, backend: 'libvtcapture',
  piccap: '/media/developer/apps/usr/palm/services/org.webosbrew.piccap.service',
  control: { port: 8094, allow: [] },
};
const DEPTH = { left: .16, right: .16, top: .2, bottom: .2 };

// Throws unless v is a number (not text) from lo to hi.
function number(name, v, lo, hi) {
  if (!Number.isFinite(v) || v < lo || v > hi) throw new Error('"' + name + '" must be a number from ' + lo + ' to ' + hi + ', is ' + JSON.stringify(v));
}

function loadConfig() {
  const c = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')) };
  c.control = { ...DEFAULTS.control, ...c.control };
  number('saturation', c.saturation, 0, 10); number('gamma', c.gamma, .1, 10);
  number('brightness', c.brightness, 0, 10); number('dim_green', c.dim_green, 0, 1); number('dim_blue', c.dim_blue, 0, 1); number('calm', c.calm, 0, 1); number('tv_brightness', c.tv_brightness, 0, 1); number('fps', c.fps, 1, 60);
  for (const k of ['backend', 'piccap']) if (!c[k] || typeof c[k] !== 'string') throw new Error('"' + k + '" must be text');
  number('control.port', c.control.port, 1, 65535);
  if (!Array.isArray(c.control.allow) || !c.control.allow.every(a => typeof a === 'string' && net.isIPv4(a))) throw new Error('"control.allow" must be a list of IPv4 addresses, like ["192.168.1.10"]');
  // One light: "light", "layout"... at the top level. More: a list, "lights".
  if (c.lights !== undefined && (!Array.isArray(c.lights) || !c.lights.length)) throw new Error('"lights" must be a list of lights');
  if (c.lights && (c.light !== undefined || c.layout !== undefined)) throw new Error('with "lights", put "light" and "layout" inside it');
  c.lights = (c.lights || [{ light: c.light, layout: c.layout }]).map(l => oneLight({ white: c.white, joints: c.joints, ...l }));
  if (new Set(c.lights.map(l => l.address)).size < c.lights.length) throw new Error('"lights" has the same "light" twice');
  if (typeof c.ends_meet !== 'boolean' || (c.ends_meet && c.lights.length !== 2)) throw new Error('"ends_meet" must be true or false, and needs two "lights"');
  return c;
}

function oneLight({ light, layout, white, joints }) {
  if (typeof light !== 'string' || !net.isIPv4(light)) throw new Error('"light" must be the IPv4 address of the light');
  const zones = areas(layout);
  // The packet's length byte allows 84 zones at most.
  if (!zones.length || zones.length > 84) throw new Error('"layout" must have 1 to 84 zones, has ' + zones.length);
  if (!Array.isArray(white) || white.length !== 3 || !white.every(v => v >= 0 && v <= 1)) throw new Error('"white" must be three numbers from 0 to 1');
  if (!Array.isArray(joints) || !joints.every(k => Number.isInteger(k) && k >= 0 && k < zones.length - 1)) throw new Error('"joints" must be zone numbers, from 0 to ' + (zones.length - 2));
  return { address: light, areas: zones, white, joints, until: 0 };
}

// The part of the picture each zone looks at, as fractions: [x0, x1, y0, y1].
function areas(layout) {
  const out = [];
  if (!Array.isArray(layout)) throw new Error('"layout" must be a list of parts');
  for (const part of layout) {
    if (!Object.keys(DEPTH).includes(part.edge)) throw new Error('unknown edge "' + part.edge + '"');
    const { from = 0, to = 1, depth = DEPTH[part.edge] } = part;
    const n = part.at ? part.at.length : part.count;
    if (!Number.isInteger(n) || n < 1 || (part.at && !Array.isArray(part.at))) throw new Error('each layout part needs "count" (a whole number) or "at" (a list)');
    number('from', from, 0, 1); number('to', to, 0, 1); number('depth', depth, .01, 1);
    if (part.spread !== undefined) number('spread', part.spread, 0, 1);
    if (part.at) part.at.forEach(v => number('at', v, 0, 1));
    const spread = part.spread || Math.abs(to - from) / n / 2 + .02;
    for (let i = 0; i < n; i++) {
      const p = part.at ? part.at[i] : from + (to - from) * (i + .5) / n;
      const a = clip(p - spread, 0, 1), b = clip(p + spread, 0, 1);
      out.push({
        left: [0, depth, a, b], right: [1 - depth, 1, a, b],
        top: [a, b, 0, depth], bottom: [a, b, 1 - depth, 1],
      }[part.edge]);
    }
  }
  return out;
}

let cfg;
try { cfg = loadConfig(); } catch (e) { console.error('config.json:', e.message); process.exit(1); }
const LIGHTS = cfg.lights;
// TV mode: dark, except for flashes and bright moments. Stays on while this file exists.
// Action mode: not calm at all, until the TV is off. Goes before TV mode.
const TV_MODE = path.join(__dirname, 'tv-mode');
let tvMode = fs.existsSync(TV_MODE), action = false, calmness, background;
function setModes(tv, act) {
  tvMode = tv; action = act;
  background = tv && !act; calmness = act ? 0 : tv ? 1 : cfg.calm;
}
setModes(tvMode, false);
// How much light TV mode gives, 0 to 1. A picture that is suddenly much brighter: all,
// at once, gone in two seconds. A scene brighter than the last 20 seconds: a soft
// glow, until the eyes are used to it. Everything else: dark. In half an hour of
// normal TV that was one flash in 5 minutes, and some light 7% of the time.
// At most one flash in 3 seconds: strobe lights must not make the room flicker.
let before = null, justNow = 0, burst = 0, rest = 0;
function moment(whole) {
  if (before === null) before = justNow = whole;
  const hit = !rest && whole > .55 && whole - justNow > .3;
  rest = hit ? Math.round(cfg.fps * 3) : Math.max(0, rest - 1);
  burst = hit ? 1 : burst * Math.exp(-1 / cfg.fps / .7);
  const glow = whole > .55 ? .6 * clip((whole - before - .15) / .25, 0, 1) : 0;
  justNow += (whole - justNow) * (1 - Math.exp(-1 / cfg.fps / .4));
  before += (whole - before) * (1 - Math.exp(-1 / cfg.fps / 20));
  return { hit, level: burst > .05 ? Math.max(burst, glow) : glow };
}
// TV mode: every zone moves a third of the way to the average of them all, one that
// is brighter than usual (a window in a dark room) is held back, neighbours are
// mixed until no small part stands out, and all of it is dimmer.
function softer(lights, usual, level) {
  const all = lights.flat(), average = [0, 1, 2].map(k => all.reduce((sum, c) => sum + c[k], 0) / all.length);
  lights = lights.map(zones => zones.map(c => {
    const mix = c.map((v, k) => v + (average[k] - v) * .35), most = Math.max(...mix);
    const to = most > usual ? usual + (most - usual) * .3 : most;
    // Less contrast than "gamma" gives, which comes later: undo that here.
    const want = Math.pow(cfg.tv_brightness * level * Math.pow(to, 1.2), 1 / cfg.gamma);
    return mix.map(v => most ? v / most * want : 0);
  }));
  for (let i = 0; i < 7; i++) lights = meet(lights.map((zones, n) => blend(zones, LIGHTS[n].joints)));
  return lights;
}

// ----------------------------------------------------------------- colours

// The picture without its black bars: [x0, x1, y0, y1] in pixels.
let lastCrop = null, newCrop = '', newFor = 0;
function crop(px, o, w, h) {
  const rows = new Uint16Array(h), cols = new Uint16Array(w);
  for (let y = 0; y < h; y += 2) {
    for (let x = 0, p = o + y * w * 3; x < w; x += 2, p += 6) {
      if (px[p] > 12 || px[p + 1] > 12 || px[p + 2] > 12) { rows[y]++; cols[x]++; }
    }
  }
  const span = (counts, size, other) => {
    let first = -1, end = 0, used = 0;
    for (let i = 0; i < size; i += 2) {
      if (counts[i] > other / 2 * .02) { if (first < 0) first = i; end = Math.min(size, i + 2); used++; }
    }
    return { first, end, enough: used >= size / 2 * .4 };
  };
  // The picture is always centred. If little is lit beyond the larger black
  // border, mirrored to the other side, that is a volume bar or a banner: ignore it.
  // Otherwise the scene itself is dark on one side: the smaller border is the real one.
  const centre = ({ first, end }, counts, size, other) => {
    const border = Math.max(first, size - end), least = Math.min(first, size - end); let lit = 0;
    if (size - 2 * border < size * .4) return [least, size - least];
    for (let i = 0; i < size; i += 2) if (i < border || i >= size - border) lit += counts[i];
    return lit < border * other / 4 * .35 ? [border, size - border] : [least, size - least];
  };
  const x = span(cols, w, h), y = span(rows, h, w);
  if (x.enough && y.enough) {
    // In dark scenes the borders seem to move all the time: wait until they stay for a second.
    const box = [...centre(x, cols, w, h), ...centre(y, rows, h, w)], same = String(box) === newCrop;
    newCrop = String(box); newFor = same ? newFor + 1 : 0;
    // Films have bars above and below, or at the sides. On all sides: a dark menu.
    if (box[0] > w * .04 && box[2] > h * .04 && lastCrop && lastCrop.w === w && lastCrop.h === h) newFor = 0;
    if (!lastCrop || lastCrop.w !== w || lastCrop.h !== h || newFor >= cfg.fps) lastCrop = { w, h, box };
  }
  // Mostly black: a dark scene says nothing about black bars, so keep what we had.
  return lastCrop && lastCrop.w === w && lastCrop.h === h ? lastCrop.box : [0, w, 0, h];
}

// Average colour (0-1) of each zone's area, a list per light. Colourful pixels count more for the
// colour, but not for the brightness: a small red tag on a black jacket must
// not light up a whole zone.
function zoneColours(px, o, w, h) {
  const [x0, x1, y0, y1] = crop(px, o, w, h), W = x1 - x0, H = y1 - y0;
  return meet(LIGHTS.map(light => blend(light.areas.map(([xa, xb, ya, yb]) => {
    let R = 0, G = 0, B = 0, T = 0, r0 = 0, g0 = 0, b0 = 0, n = 0;
    const xEnd = x0 + (xb * W | 0), yEnd = y0 + (yb * H | 0);
    for (let y = y0 + (ya * H | 0); y < yEnd; y += 2) {
      let x = x0 + (xa * W | 0);
      for (let p = o + (y * w + x) * 3; x < xEnd; x += 2, p += 6) {
        const r = px[p], g = px[p + 1], b = px[p + 2];
        const weight = Math.max(r, g, b) - Math.min(r, g, b) + 38;
        R += r * weight; G += g * weight; B += b * weight; T += weight;
        r0 += r; g0 += g; b0 += b; n++;
      }
    }
    const dim = Math.min(1, Math.max(r0, g0, b0) / (n || 1) / (Math.max(R, G, B) / (T || 1) || 1));
    T = (T || 1) * 255 / (dim || 1);
    const rgb = [R / T, G / T, B / T], grey = (rgb[0] + rgb[1] + rgb[2]) / 3;
    return rgb.map(v => clip(grey + (v - grey) * cfg.saturation, 0, 1));
  }), light.joints)));
}

// Mix each zone with its neighbours, so one can't stand out as a hard block.
function blend(zones, joints) {
  const mix = zones.map((c, i) => c.map((v, j) => v / 2 + ((zones[i - 1] || c)[j] + (zones[i + 1] || c)[j]) / 4));
  // No light passes a joint: same colour on both sides of it, then fade away.
  for (const k of joints) {
    const m = mix[k].map((v, j) => (v + mix[k + 1][j]) / 2);
    mix[k] = m; mix[k + 1] = m;
    for (const i of [k - 1, k + 2]) if (mix[i]) mix[i] = mix[i].map((v, j) => (v + m[j]) / 2);
  }
  return mix;
}

// Two lights that touch with their last zones: a joint like the ones above.
function meet(lights) {
  if (!cfg.ends_meet) return lights;
  const [a, b] = lights, m = a[a.length - 1].map((v, j) => (v + b[b.length - 1][j]) / 2);
  for (const zones of lights) {
    const n = zones.length;
    zones[n - 1] = m;
    if (n > 1) zones[n - 2] = zones[n - 2].map((v, j) => (v + m[j]) / 2);
  }
  return lights;
}

// "gamma" makes dark scenes darker. Red, green and blue are dimmed together:
// one by one, orange and brown would turn red. The light does its own gamma.
function dimmed(rgb) {
  const most = Math.max(...rgb), to = clip(Math.pow(most, cfg.gamma) * 255 * cfg.brightness, 0, 255);
  return rgb.map(v => most ? v / most * to : 0);
}
// Some lights turn purple when they are dim: up to "dim_green" more green and
// "dim_blue" less blue.
function greener([r, g, b]) {
  const dim = clip((165 - Math.max(r, g, b)) / 130, 0, 1);
  return [r, Math.min(255, g * (1 + cfg.dim_green * dim)), b * (1 - cfg.dim_blue * dim)];
}
// The light shows a 2 but not a 1, so very dim beige (2, 1, 1) would look red.
// Colours that matter in the mix (30% of the strongest) get at least a 2.
// Below about 12 there are too few steps for a colour: a dark blue (2, 1, 4) looks
// pink and a dark brown (4, 2, 1) orange. So the dimmer, the closer to one colour.
// White (2, 2, 2) is really blue there, blue can't be dimmer. That suits a cold
// scene. In a warm one it is red or amber, without blue. This is decided for the
// whole scene: zone by zone it would make blocks.
let warm = false, amber = 0, scene = null;
function look(all) {
  const now = [0, 1, 2].map(k => all.reduce((sum, c) => sum + c[k], 0) / all.length);
  if (Math.max(...now) < .01) return; // black: as it was
  scene = scene ? scene.map((v, k) => v + (now[k] - v) * Math.min(1, 4 / cfg.fps)) : now;
  const [r, g, b] = scene;
  if (warm ? b > r * .93 : b < r * .8) warm = !warm; // grey is not warm
  amber = Math.min(.7, g / Math.max(r, .001));
}
function visible(rgb) {
  const most = Math.max(...rgb), colour = clip((most - 3) / 9, 0, 1);
  if (most < 1.5) return [0, 0, 0];
  const grey = (rgb[0] + rgb[1] + rgb[2]) / 3, one = warm ? [most, most * amber, 0] : [grey, grey, grey];
  const mix = rgb.map((v, k) => one[k] + (v - one[k]) * (warm && k === 2 ? clip((most - 7) / 7, 0, 1) : colour));
  // As much green as red looks olive when it is dim.
  if (warm && mix[1] >= mix[0] * .3) {
    mix[1] = Math.max(2, mix[1]);
    mix[0] += Math.max(0, mix[1] * 1.4 - mix[0]) * (1 - colour);
  }
  const top = Math.max(...mix);
  return mix.map(v => v >= top * .3 ? Math.max(2, v) : v);
}
const exact = (c, white) => visible(greener(dimmed(c).map((v, i) => (v < 8 || calmness ? v : v | 0) * white[i])));
const toLed = (zones, white) => zones.map(c => exact(c, white).map(Math.round));
// The same, but a value only changes when it is clearly another one: no going
// back and forth between 20 and 21.
const steady = (zones, white, old) => zones.map((c, i) => exact(c, white)
  .map((v, k) => old && v >= 1 && old[i][k] !== 1 && Math.abs(v - old[i][k]) < .8 ? old[i][k] : Math.round(v)));

if (process.argv[2] === 'test') {
  const b = fs.readFileSync(process.argv[3]);
  const m = /^P6\s(\d+)\s(\d+)\s255\s/.exec(b.slice(0, 40).toString('latin1'));
  if (!m) { console.error('not a P6 .ppm picture'); process.exit(1); }
  // One line per light.
  zoneColours(b, m[0].length, +m[1], +m[2]).forEach((zones, i) => console.log(JSON.stringify(toLed(zones, LIGHTS[i].white))));
  process.exit();
}

// -------------------------------------------------------------- the lights
// Govee's LAN API (UDP 4003), plus its undocumented "razer" command, which
// sets the colour of every zone at once.

const udp = dgram.createSocket('udp4');
udp.on('error', () => {});
const send = (light, cmd, data) => udp.send(JSON.stringify({ msg: { cmd, data } }), 4003, light.address, () => {});
function razer(light, op, payload) {
  const b = [0xBB, 0, payload.length, op, ...payload];
  b.push(b.reduce((x, y) => x ^ y));
  send(light, 'razer', { pt: Buffer.from(b).toString('base64') });
}
const syncMode = (light, v) => razer(light, 0xB1, [v ? 1 : 0]);
const setZones = (light, colours) => razer(light, 0xB0, [0, colours.length, ...colours.flat()]);
const black = light => setZones(light, light.areas.map(() => [0, 0, 0]));

if (process.argv[2] === 'pattern') {
  // Blocks of 4 zones: red green blue yellow pink cyan white, then again.
  const C = [[90, 0, 0], [0, 90, 0], [0, 0, 110], [90, 60, 0], [90, 0, 80], [0, 80, 90], [70, 70, 70]];
  console.log('Test pattern for 10 minutes, Ctrl+C stops it. Zone 0 is the first red one.');
  for (const l of LIGHTS) send(l, 'turn', { value: 1 });
  const t = setInterval(() => { for (const l of LIGHTS) { syncMode(l, true); setZones(l, l.areas.map((_, i) => C[(i >> 2) % C.length])); } }, 400);
  const done = () => { clearInterval(t); for (const l of LIGHTS) { black(l); send(l, 'turn', { value: 0 }); } setTimeout(() => { for (const l of LIGHTS) syncMode(l, false); setTimeout(() => process.exit(), 200); }, 500); };
  process.on('SIGINT', done); process.on('SIGTERM', done); setTimeout(done, 600000);
} else {
  run();
}

function run() {
  let closing = false, on = false, smooth = null, flash = 0, recent = 0, sent = [], speed = null, capture = null, lastFrame = 0, lastSync = -Infinity, frames = 0, fps = 0;
  let edges = 0, last = null; // the last picture, for "/picture"
  // Numbers about the picture without its black bars, for TV mode and to tune the
  // settings with. 0 to 1, colours 0 to 255.
  function measure({ px, o, w, h }) {
    const [x0, x1, y0, y1] = lastCrop && lastCrop.w === w && lastCrop.h === h ? lastCrop.box : [0, w, 0, h], sum = [0, 0, 0]; let n = 0, all = 0, bright = 0, dark = 0;
    for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) {
      const p = o + (y * w + x) * 3, r = px[p], g = px[p + 1], b = px[p + 2], most = Math.max(r, g, b);
      sum[0] += r; sum[1] += g; sum[2] += b;
      n++; all += most; if (most > 200) bright++; if (most < 30) dark++;
    }
    return { whole: all / n / 255, bright: bright / n, dark: dark / n, colour: sum.map(v => Math.round(v / n)) };
  }
  function report() {
    if (!on || waiting || !last) return {};
    const r = v => Math.round(v * 1000) / 1000, { whole, bright, dark, colour } = measure(last);
    return { edges: r(edges), whole: r(whole), bright: r(bright), dark: r(dark), colour, lights: sent.length ? sent[0][0] : [] };
  }
  let waiting = false; // on, but no picture for a minute: light off until there is one

  // UDP gets lost, above all while the Wi-Fi wakes up: repeat on/off until the
  // light confirms it, for 30 s at most. After that its app may overrule us.
  let want = 0;
  const turn = v => { want = v; for (const l of LIGHTS) { l.until = clock() + 30000; send(l, 'turn', { value: v }); } };
  const replies = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  replies.on('error', e => log('port 4002:', e.message));
  replies.on('message', (m, from) => {
    const light = LIGHTS.find(l => l.address === from.address);
    if (!light || !light.until) return;
    let msg; try { msg = JSON.parse(m).msg; } catch (_) { return; }
    if (!msg || msg.cmd !== 'devStatus' || !msg.data) return;
    if (msg.data.onOff !== want) { send(light, 'turn', { value: want }); lastSync = -Infinity; return; }
    light.until = 0; log('light', light.address, 'confirmed', want ? 'on' : 'off');
    // Leaving sync mode while still lit would flash white.
    if (!want) setTimeout(() => { if (!want) syncMode(light, false); }, 500);
  });
  replies.bind(4002);
  setInterval(() => {
    for (const l of LIGHTS) {
      if (l.until && clock() > l.until) { l.until = 0; log('light', l.address, 'never confirmed', want ? 'on' : 'off'); }
      if (l.until) send(l, 'devStatus', {});
    }
  }, 700);

  function show(lights) {
    if (!on) return;
    const now = clock(); lastFrame = now; frames++;
    if (waiting) { waiting = false; smooth = null; lastSync = -Infinity; log('picture is back'); turn(1); }
    // Until a light confirms that it is on, it may have missed this.
    if (now - lastSync > (LIGHTS.some(l => l.until) ? 100 : 10000)) { for (const l of LIGHTS) syncMode(l, true); lastSync = now; }
    // How bright the whole picture is. Suddenly very bright: a flash or an explosion.
    // "calm" leaves that alone (1), and comes back in half a second (to 0).
    const all = lights.flat(), usual = all.reduce((sum, c) => sum + Math.max(...c), 0) / all.length;
    edges = usual;
    if (!smooth) { flash = 0; recent = usual; scene = before = null; burst = rest = 0; }
    look(all);
    let hit = false;
    if (background) { const m = moment(measure(last).whole); hit = m.hit; lights = softer(lights, usual, m.level); }
    flash = usual > .65 && usual - recent > .4 ? 1 : flash * .85;
    recent = recent * .7 + usual * .3;
    if (!calmness) {
      speed = null;
      // Small changes are smoothed, big ones (a cut) go through at once.
      smooth = !smooth ? lights : smooth.map((zones, n) => zones.map((c, i) => {
        const d = c.map((v, k) => lights[n][i][k] - v), a = Math.min(.9, .35 + 4 * Math.max(...d.map(Math.abs)));
        return c.map((v, k) => v + d[k] * a);
      }));
    } else {
      // "calm" mixes neighbours, a few soft areas instead of many small ones, and
      // moves every colour like a weight on a spring, as HyperHDR does: it starts
      // and stops softly, but is not slow. A flash does not wait for the spring.
      // TV mode is mixed already, and has its own flashes and a weaker spring.
      for (let i = background ? 0 : Math.round(9 * calmness); i > 0; i--) lights = meet(lights.map((zones, n) => blend(zones, LIGHTS[n].joints)));
      if (!smooth || (background ? hit : flash === 1)) { smooth = lights; speed = null; }
      if (!speed) speed = lights.map(zones => zones.map(() => [0, 0, 0]));
      const dt = 1 / cfg.fps / 4, most = .5 / dt;
      smooth = smooth.map((zones, n) => zones.map((c, i) => c.map((v, k) => {
        let s = speed[n][i][k]; const pull = Math.min(most, !background ? 6 / calmness : lights[n][i][k] < v ? 1.6 : 1.1);
        for (let q = 0; q < 4; q++) { s += (pull * pull * (lights[n][i][k] - v) - 2 * pull * s) * dt; v += s * dt; }
        if (v < 0) v = s = 0; // two springs in one can go too far
        speed[n][i][k] = s; return v;
      })));
    }
    sent = LIGHTS.map((l, n) => calmness ? steady(smooth[n], l.white, sent[n]) : toLed(smooth[n], l.white));
    LIGHTS.forEach((l, n) => setZones(l, sent[n]));
  }

  function startCapture() {
    if (!on || capture) return;
    const p = capture = spawn('./hyperion-webos', ['-a', '127.0.0.1', '-f', String(cfg.fps), '-G', '-b', cfg.backend],
      { cwd: cfg.piccap, env: { ...process.env, LD_LIBRARY_PATH: cfg.piccap }, stdio: 'ignore' });
    const gone = why => {
      if (capture !== p) return;
      capture = null;
      if (on) { log('capture stopped:', why); setTimeout(startCapture, waiting ? 30000 : 3000); }
    };
    p.on('error', e => gone(e.message)); p.on('exit', code => gone('exit ' + code));
  }

  // If this program was killed, its capture may still run, and would feed the
  // light together with the new one. Only call this once the ports are ours.
  function killLeftovers() {
    for (const pid of fs.readdirSync('/proc').filter(d => /^\d+$/.test(d))) {
      const ours = () => {
        try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'latin1').startsWith('./hyperion-webos\0-a\x00127.0.0.1\0'); } catch (_) { return false; }
      };
      const kill = signal => { try { process.kill(+pid, signal); } catch (_) {} };
      if (!ours() || (capture && capture.pid === +pid)) continue;
      log('stopping a capture left behind:', pid); kill('SIGINT');
      setTimeout(() => { if (ours() && !(capture && capture.pid === +pid)) kill('SIGKILL'); }, 2000);
    }
  }

  function start() {
    if (on || closing) return;
    on = true; waiting = false; smooth = lastCrop = null; lastFrame = clock(); lastSync = -Infinity;
    log('on'); turn(1); startCapture();
    // The light comes on in its own white: hold it dark until the first picture.
    const t0 = clock(), hold = setInterval(() => {
      if (!on || smooth || clock() - t0 > 6000) return clearInterval(hold);
      for (const l of LIGHTS) { syncMode(l, true); black(l); }
    }, 60);
  }

  function stop(why) {
    if (!on) return;
    on = false; log('off:', why);
    if (capture) { const p = capture; p.kill('SIGINT'); setTimeout(() => p.kill('SIGKILL'), 2000); }
    LIGHTS.forEach(black); turn(0);
  }

  // ------------------------------------------------------- follow the TV
  // "Active", "Screen Off" (sound only)... = on; standby or suspend = off.
  const tvState = cb => execFile('/usr/bin/luna-send',
    ['-n', '1', 'luna://com.webos.service.tvpower/power/getPowerState', '{}'], { timeout: 4000 }, (e, out) => {
      let s = ''; try { s = JSON.parse(out).state || ''; } catch (_) {}
      cb(s, /standby|suspend|power ?off/i.test(s));
    });
  const NO_AUTO = path.join(__dirname, 'no-auto'); // this file exists = "auto off"
  const auto = () => !fs.existsSync(NO_AUTO);
  let tvWasOn = false;
  setInterval(() => {
    if (on && !waiting && clock() - lastFrame > 60000) { waiting = true; log('no picture for a minute, light off until there is one'); LIGHTS.forEach(black); turn(0); }
    tvState((s, off) => {
      if (!s) return; // no answer: change nothing
      if (!off && !tvWasOn && auto()) start();
      if (off && on) stop('TV ' + s);
      if (off) setModes(tvMode, false); // action mode is for one evening
      if (off === tvWasOn) log('TV', s);
      tvWasOn = !off;
    });
  }, 2500);
  setInterval(() => { fps = frames / 10; frames = 0; }, 10000);
  const end = () => { closing = true; stop('program stopped'); setTimeout(() => process.exit(), 2200); };
  process.on('SIGTERM', end); process.on('SIGINT', end); process.on('SIGHUP', () => {});

  const busy = e => { log('cannot start, is it running already?', e.message); process.exit(1); };

  // ------------------------------------------------------ remote control
  const allowed = ['127.0.0.1', ...cfg.control.allow];
  http.createServer((q, a) => {
    if (!allowed.includes(q.socket.remoteAddress)) return q.socket.destroy();
    const reply = (code = 200) => {
      a.writeHead(code, { 'Content-Type': 'application/json' });
      a.end(JSON.stringify({ on, auto: auto(), tv: tvMode, action, fps }) + '\n');
    };
    if (q.method === 'GET' && q.url === '/picture') { a.writeHead(200, { 'Content-Type': 'application/json' }); return a.end(JSON.stringify(report()) + '\n'); }
    if (q.method !== 'POST') return reply();
    let body = '';
    q.on('data', d => { body += d; if (body.length > 100) q.destroy(); });
    q.on('end', () => {
      if (body === 'off') { stop('by hand'); return reply(); }
      if (body === 'on' && closing) return reply(503);
      if (body === 'on') return tvState((s, off) => { if (off) return reply(409); start(); reply(); });
      if (body === 'action on' || body === 'action off') { setModes(tvMode, body === 'action on'); log(body); return reply(); }
      if (body === 'tv on' || body === 'tv off') {
        try { if (body === 'tv on') fs.writeFileSync(TV_MODE, ''); else if (tvMode) fs.unlinkSync(TV_MODE); } catch (e) { log(body, e.message); return reply(500); }
        setModes(body === 'tv on', action); log(body); return reply();
      }
      if (body !== 'auto on' && body !== 'auto off') return reply(400);
      try {
        if (body === 'auto off') fs.writeFileSync(NO_AUTO, ''); else if (!auto()) fs.unlinkSync(NO_AUTO);
      } catch (e) { log(body, e.message); return reply(500); }
      log(body); reply();
    });
  }).on('error', busy).listen(cfg.control.port, cfg.control.allow.length ? '0.0.0.0' : '127.0.0.1', () => log('waiting for the TV'));

  // ------------------------------------------------ pictures from PicCap
  // hyperion-webos sends them as Hyperion flatbuffers: RGB in one image.
  const field = (b, t, n) => {
    const v = t - b.readInt32LE(t), o = 4 + 2 * n;
    if (o >= b.readUInt16LE(v)) return 0;
    const f = b.readUInt16LE(v + o);
    return f ? t + f : 0;
  };
  const ref = (b, o) => o + b.readUInt32LE(o);
  function picture(m) {
    const t = ref(m, 0), type = field(m, t, 0);
    if (!type || m[type] !== 2) return; // 2 = image
    const image = ref(m, field(m, ref(m, field(m, t, 1)), 1));
    const data = ref(m, field(m, image, 0)), size = m.readUInt32LE(data);
    const w = m.readInt32LE(field(m, image, 1)), h = m.readInt32LE(field(m, image, 2));
    if (w * h * 3 === size) { last = { px: m, o: data + 4, w, h }; show(zoneColours(m, data + 4, w, h)); }
  }
  // The "registered" answer that Hyperion would give.
  const ANSWER = Buffer.alloc(32);
  ANSWER.writeUInt32BE(28, 0); ANSWER.writeUInt32LE(16, 4);
  [10, 12, 0, 4, 8, 0].forEach((v, i) => ANSWER.writeUInt16LE(v, 8 + 2 * i));
  ANSWER.writeInt32LE(12, 20); ANSWER.writeInt32LE(-1, 24); ANSWER.writeInt32LE(150, 28);

  net.createServer(c => {
    let parts = [], have = 0;
    c.setNoDelay(true); c.on('error', () => {});
    c.on('data', d => {
      parts.push(d); have += d.length;
      while (have >= 4) {
        if (parts[0].length < 4) parts = [Buffer.concat(parts)];
        const size = parts[0].readUInt32BE(0);
        if (size > 4e6) return c.destroy();
        if (have < 4 + size) return;
        const all = parts.length > 1 ? Buffer.concat(parts) : parts[0], rest = all.subarray(4 + size);
        parts = rest.length ? [rest] : []; have = rest.length;
        try { picture(all.subarray(4, 4 + size)); } catch (e) { log('bad picture:', e.message); }
        c.write(ANSWER);
      }
    });
  }).on('error', busy).listen(19400, '127.0.0.1', killLeftovers);
}
