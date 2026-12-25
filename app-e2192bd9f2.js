'use strict';
// The page around the emulator: the game file, saves, touch, sound and what
// to do when the phone puts the page in the background.
const $ = (id) => document.getElementById(id);
const GAME = '/HyperHLE_apps/game.ipa', SANDBOX = '/HyperHLE_sandbox', PHOTOS = '/HyperHLE_photos';
const params = new URLSearchParams(location.search);
const logs = [];
const log = (line) => { logs.push(String(line)); if (logs.length > 300) logs.shift(); if (params.has('log')) console.log(line); };
const remember = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
const recall = (k) => { try { return localStorage.getItem(k); } catch { return null; } };

// MARK: Storage

// Safari may close the database while the page is in the background, so it's
// opened again whenever that has happened.
let database = null;
const openDatabase = () => database ||= new Promise((resolve, reject) => {
  const r = indexedDB.open('fighter', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('game'); r.result.createObjectStore('saves'); };
  r.onsuccess = () => { r.result.onclose = r.result.onversionchange = () => { r.result.close(); database = null; }; resolve(r.result); };
  r.onerror = () => { database = null; reject(r.error); };
});
async function attempt(name, mode, act) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const t = db.transaction(name, mode, {durability: 'strict'});
    const r = act(t.objectStore(name));
    t.oncomplete = () => resolve(r && r.result);
    t.onerror = t.onabort = () => reject(t.error || new Error('storage'));
  });
}
async function store(...args) {
  try { return await attempt(...args); } catch (e) {
    log('PAGE storage again: ' + e);
    try { (await database).close(); } catch {}
    database = null;
    return attempt(...args);
  }
}
function checksum(files) {
  let h = 2166136261;
  const mix = (b) => { h = Math.imul(h ^ b, 16777619); };
  for (const [path, data] of files) { for (const c of path) mix(c.codePointAt(0)); mix(data.length); for (const b of data) mix(b); }
  return h >>> 0;
}
const valid = (s) => s && Array.isArray(s.files) && s.files.every((f) => Array.isArray(f) && typeof f[0] == 'string' && f[0].startsWith(SANDBOX + '/') && !f[0].includes('/../') && f[1] instanceof Uint8Array) && checksum(s.files) === s.sum;

// Two copies of the saves are kept and the older one is replaced, so there is
// always a complete one even if the phone stops the page halfway.
async function loadSave() {
  const all = (await Promise.all(['a', 'b'].map((k) => store('saves', 'readonly', (s) => s.get(k))))).filter(valid);
  return all.sort((x, y) => y.count - x.count)[0] || null;
}
let latest = null, writing = null, again = false, timer = 0, failures = 0, started = false, dead = false;
function sandboxFiles() {
  const files = [];
  const walk = (dir) => {
    for (const name of FS.readdir(dir)) {
      if (name == '.' || name == '..') continue;
      const path = dir + '/' + name;
      if (FS.isDir(FS.stat(path).mode)) walk(path);
      else if (!path.includes('/tmp/')) files.push([path, FS.readFile(path)]);
    }
  };
  if (FS.analyzePath(SANDBOX).exists) walk(SANDBOX);
  return files.sort((x, y) => (x[0] < y[0] ? -1 : 1));
}
async function commit(last) {
  clearTimeout(timer); timer = 0;
  if (!started || (dead && !last)) return;
  if (writing) { again = true; return writing; }
  writing = (async () => {
    do {
      again = false;
      const files = sandboxFiles(), sum = checksum(files);
      if (!files.length || (latest && latest.sum === sum)) continue;
      const save = {count: (latest ? latest.count : 0) + 1, time: Date.now(), sum, files};
      await store('saves', 'readwrite', (s) => s.put(save, save.count % 2 ? 'a' : 'b'));
      latest = save;
      log('PAGE saved ' + save.count);
    } while (again);
  })().then(() => { failures = 0; $('unsaved').hidden = true; }, (e) => {
    log('PAGE save failed ' + e);
    if (++failures > 2) $('unsaved').hidden = false;
    if (!dead) timer = setTimeout(() => commit(), 3000);
  }).finally(() => { writing = null; });
  return writing;
}
const changed = () => { if (!timer) timer = setTimeout(() => commit(), 400); };
function watchFiles() {
  const inside = (p) => typeof p == 'string' && p.includes('HyperHLE_sandbox');
  const close = FS.close, rename = FS.rename, unlink = FS.unlink;
  FS.close = (stream) => { const touched = (stream.flags & 3) != 0 && inside(stream.path || ''); close(stream); if (touched) changed(); };
  FS.rename = (a, b) => { rename(a, b); if (inside(a) || inside(b)) changed(); };
  FS.unlink = (p) => { unlink(p); if (inside(p)) changed(); };
}

// MARK: The emulator

let engineReady;
const engine = new Promise((r) => { engineReady = r; });
window.Module = {
  canvas: $('canvas'), noInitialRun: true, print: log, printErr: log,
  onRuntimeInitialized: () => engineReady(),
  onAbort: (what) => stopped('ABORT ' + what),
  onKeyboard: showKeyboard, onText: showText, onAlert: showAlert, onAlertClosed: closeAlert, onPickPhoto: () => { $('photo').hidden = false; },
};
async function unpacked(names, headers) {
  const parts = await Promise.all([names].flat().map(async (name) => {
    const r = await fetch(name);
    if (!r.ok) throw new Error(name + ' ' + r.status);
    return r.arrayBuffer();
  }));
  // Some hosts unpack .gz files by themselves.
  const start = new Uint8Array(parts[0]), all = new Blob(parts).stream();
  const packed = start[0] == 0x1f && start[1] == 0x8b;
  return new Response(packed ? all.pipeThrough(new DecompressionStream('gzip')) : all, {headers});
}
Module.instantiateWasm = (imports, done) => {
  unpacked(['engine1-a4fcfaf24b.bin', 'engine2-d3061b013d.bin', 'engine3-f27a5e29f2.bin'], {'content-type': 'application/wasm'}).then((r) => WebAssembly.instantiateStreaming(r, imports)).then((r) => done(r.instance, r.module))
    .catch((e) => { log(e); status('The page didn’t load completely. Check the connection and open it again.'); });
  return {};
};
async function loadPack() {
  const bytes = new Uint8Array(await (await unpacked(['pack1-0396bd200d.bin', 'pack2-4c09c70f96.bin'])).arrayBuffer());
  const n = new DataView(bytes.buffer).getUint32(0, true);
  let at = 4 + n;
  for (const [path, size] of JSON.parse(new TextDecoder().decode(bytes.subarray(4, at)))) {
    write('/' + path, bytes.slice(at, at + size)); at += size;
  }
}
function write(path, data) {
  FS.mkdirTree(path.slice(0, path.lastIndexOf('/')) || '/');
  FS.writeFile(path, data, {canOwn: true});
}
function stopped(reason) {
  if (dead) return;
  // Files the game has finished writing are complete, so keep them.
  if (started) commit(true);
  dead = true;
  log(reason);
  remember('open', null);
  $('log').textContent = logs.slice(-60).join('\n');
  $('stopped').hidden = false;
  try { audio && audio.suspend(); } catch {}
}
addEventListener('error', (e) => { if (started) stopped('ERROR ' + (e.error && e.error.stack || e.message)); });
addEventListener('unhandledrejection', (e) => { if (started) stopped('REJECTED ' + (e.reason && e.reason.stack || e.reason)); });
$('canvas').addEventListener('webglcontextlost', (e) => { e.preventDefault(); commit().then(() => stopped('GRAPHICS LOST')); });

// MARK: Layout and touch

const view = {cx: 0, cy: 0, w: 1, h: 1, turned: false};
const probe = document.createElement('div');
probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
document.body.append(probe);
function layout() {
  const W = innerWidth, H = innerHeight, turned = H > W;
  const s = getComputedStyle(probe), top = parseFloat(s.paddingTop) || 0, bottom = parseFloat(s.paddingBottom) || 0;
  // Only the long sides have a notch; the picture is narrower than that.
  let long = turned ? H - 2 * Math.max(top, bottom) : W, short = turned ? W : H;
  const w = Math.min(long, short * 1.5), h = w / 1.5;
  Object.assign(view, {cx: W / 2, cy: H / 2, w, h, turned});
  const style = $('canvas').style;
  style.setProperty('--cx', W / 2 + 'px'); style.setProperty('--cy', H / 2 + 'px');
  style.setProperty('--cw', w + 'px'); style.setProperty('--ch', h + 'px');
  style.setProperty('--turn', turned ? '90deg' : '0deg');
  document.body.classList.toggle('turned', turned);
}
addEventListener('resize', layout); layout();
// The emulator would shrink its picture to the size on the screen. The page
// scales it instead, so it stays sharp.
$('canvas').getBoundingClientRect = () => new DOMRect(0, 0, $('canvas').width, $('canvas').height);
function locate(e) {
  let x = e.clientX - view.cx, y = e.clientY - view.cy;
  if (view.turned) [x, y] = [y, -x];
  return [x / view.w + .5, y / view.h + .5];
}
const fingers = new Map();
const clamp = (v) => Math.min(.999, Math.max(.001, v));
const send = (kind, id, x, y, e) => { if (!dead) Module._touchHLE_web_touch(kind, id, clamp(x), clamp(y), e.timeStamp >>> 0); };
const pad = $('touch');
pad.addEventListener('pointerdown', (e) => {
  wakeAudio();
  if (!started || e.button > 0) return;
  const [x, y] = locate(e);
  if (x < -.02 || x > 1.02 || y < -.02 || y > 1.02) return;
  let id = 1; while ([...fingers.values()].includes(id)) id++;
  fingers.set(e.pointerId, id);
  try { pad.setPointerCapture(e.pointerId); } catch {}
  send(0, id, x, y, e);
});
pad.addEventListener('pointermove', (e) => { const id = fingers.get(e.pointerId); if (id) send(1, id, ...locate(e), e); });
for (const n of ['pointerup', 'pointercancel']) pad.addEventListener(n, (e) => {
  wakeAudio();
  const id = fingers.get(e.pointerId); if (!id) return;
  fingers.delete(e.pointerId); send(n == 'pointerup' ? 2 : 3, id, ...locate(e), e);
});
for (const n of ['touchstart', 'touchmove', 'touchend']) pad.addEventListener(n, (e) => e.preventDefault(), {passive: false});
for (const n of ['gesturestart', 'contextmenu', 'dblclick', 'selectstart']) document.addEventListener(n, (e) => { if (started && e.target != $('text')) e.preventDefault(); });

// MARK: Sound

let audio = null;
function openAudio() {
  try { navigator.audioSession.type = 'playback'; } catch {}
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context || audio) return;
  audio = new Context({latencyHint: 'interactive'});
  audio.resume().catch(() => {});
  // The emulator asks for its own later, when there's no tap to allow it.
  window.AudioContext = window.webkitAudioContext = function () { return audio; };
}
function wakeAudio() { if (audio && audio.state != 'running') audio.resume().catch(() => {}); }

// MARK: Background and return

let lock = null, pauseTimer = 0;
const keepAwake = async () => { try { lock = await navigator.wakeLock.request('screen'); } catch {} };
document.addEventListener('visibilitychange', () => {
  if (!started || dead) return;
  if (document.hidden) {
    remember('open', 'hidden');
    for (const [p, id] of fingers) { fingers.delete(p); Module._touchHLE_web_touch(2, id, .5, .5, performance.now() >>> 0); }
    Module._touchHLE_web_lifecycle(0); Module._touchHLE_web_lifecycle(1);
    commit();
    // A moment for the game to save, then everything stops.
    pauseTimer = setTimeout(async () => { 
      await commit();
      // The player may have come back while it was saving.
      if (!document.hidden) return;
      if (Module.webPause) Module.webPause();
      if (audio) audio.suspend().catch(() => {});
    }, 350);
  } else {
    clearTimeout(pauseTimer); pauseTimer = 0;
    remember('open', 'playing');
    Module.webResume && Module.webResume();
    Module._touchHLE_web_lifecycle(2); Module._touchHLE_web_lifecycle(3);
    // Safari can claim that sound is running when it isn't.
    if (audio) audio.suspend().then(() => audio.resume()).catch(() => {});
    keepAwake(); layout();
  }
});
addEventListener('pagehide', () => { if (started) commit(); });

// MARK: Keyboard

// Something for the backspace key to delete.
const EMPTY = '\u200b'.repeat(24);
// `typed` is what the box had last. The game can refuse characters, so once it
// has seen everything (`pending` is 0) the box shows what the game has.
let typed = EMPTY, pending = 0, composing = false, actual = '';
function showKeyboard(on) {
  // A computer has a real keyboard, which the emulator hears by itself.
  if (!matchMedia('(pointer: coarse)').matches && !params.has('touchkeys')) return;
  $('keyboard').hidden = !on;
  pending = 0; composing = false; actual = '';
  if (on) { typed = $('text').value = EMPTY; $('text').focus(); } else $('text').blur();
}
function showText(text, afterInput) {
  if (afterInput) pending = Math.max(0, pending - 1);
  actual = text; syncText();
}
function syncText() {
  if (pending || composing || $('text').value == EMPTY + actual) return;
  typed = $('text').value = EMPTY + actual;
}
$('text').addEventListener('focus', () => { const n = $('text').value.length; $('text').setSelectionRange(n, n); });
$('text').addEventListener('compositionstart', () => { composing = true; });
$('text').addEventListener('compositionend', () => { composing = false; setTimeout(syncText); });
$('text').addEventListener('input', () => {
  const now = $('text').value;
  // Whole characters, since the game deletes an emoji in one go.
  const a = Array.from(typed), b = Array.from(now);
  let same = 0; while (same < a.length && same < b.length && a[same] == b[same]) same++;
  typed = now;
  const added = b.slice(same).join('').replaceAll('\u200b', '');
  pending += a.length - same + Array.from(added).length;
  for (let i = a.length; i > same; i--) Module._touchHLE_web_key(0);
  if (added) { const p = Module.stringToNewUTF8(added); Module._touchHLE_web_text(p); Module._free(p); }
});
const finish = () => { Module._touchHLE_web_key(1); $('text').blur(); };
for (const n of ['keydown', 'keyup', 'keypress']) $('text').addEventListener(n, (e) => { e.stopPropagation(); if (n == 'keydown' && e.key == 'Enter') { e.preventDefault(); finish(); } });
$('done').onclick = finish;

// MARK: Alerts from the game

const alerts = [];
function showAlert(title, message, buttons, answer, id) {
  alerts.push([title, message, buttons, answer, id]);
  if (alerts.length == 1) nextAlert();
}
function closeAlert(id) {
  const i = alerts.findIndex((a) => a[4] === id);
  if (i >= 0) { alerts.splice(i, 1); if (!i) nextAlert(); }
}
const ask = (title, message, buttons) => new Promise((r) => showAlert(title, message, buttons, r));
function nextAlert() {
  $('alert').hidden = !alerts.length;
  if (!alerts.length) return;
  const [title, message, buttons, answer] = alerts[0];
  $('alert-title').textContent = title; $('alert-text').textContent = message;
  $('alert-buttons').replaceChildren(...buttons.map((text, i) => {
    const b = document.createElement('button'); b.textContent = text;
    b.onclick = () => { alerts.shift(); answer(i); nextAlert(); };
    return b;
  }));
  $('alert-buttons').lastChild.focus({preventScroll: true});
}

// MARK: Pictures

const answerPhoto = (state) => { $('photo').hidden = true; Module.photo = state; };
$('nophoto').onclick = () => answerPhoto(2);
$('picture').addEventListener('change', async () => {
  const file = $('picture').files[0]; $('picture').value = '';
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', .93));
    write(PHOTOS + '/photo.jpg', new Uint8Array(await blob.arrayBuffer()));
    answerPhoto(1);
  } catch (e) { log('PAGE picture ' + e); ask('That picture couldn’t be opened', 'Try another one.', ['OK']); } finally { URL.revokeObjectURL(url); }
});

// MARK: Home screen

const status = (t) => { $('status').textContent = t; };
const MB = 1048576;
async function looksLikeGame(file) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (head[0] != 0x50 || head[1] != 0x4b) return false;
  const tail = new TextDecoder('latin1').decode(await file.slice(Math.max(0, file.size - 2 * MB)).arrayBuffer());
  return /Payload\/FaceFighter[^/]*\.app\//.test(tail);
}
$('ipa').addEventListener('change', async () => {
  const file = $('ipa').files[0]; $('ipa').value = '';
  if (!file) return;
  status('Checking and saving the file…');
  try {
    if (!await looksLikeGame(file)) { status('That isn’t the game file. It should be the FaceFighter IPA.'); return; }
    const data = await file.arrayBuffer();
    await store('game', 'readwrite', (s) => s.put(data, 'ipa'));
    try { await navigator.storage.persist(); } catch {}
    status(''); home();
  } catch (e) { status('The file couldn’t be saved. Check that there is free space, then try again.'); log(e); }
});
// The icon comes out of the person's own game file. None is part of this page.
async function iconFrom(data) {
  const v = new DataView(data), b = new Uint8Array(data), text = new TextDecoder('latin1');
  let e = data.byteLength - 22;
  while (e > 0 && v.getUint32(e, true) != 0x06054b50) e--;
  for (let n = v.getUint16(e + 10, true), p = v.getUint32(e + 16, true); n--;) {
    const len = v.getUint16(p + 28, true);
    if (text.decode(b.subarray(p + 46, p + 46 + len)) == 'iTunesArtwork') {
      const at = v.getUint32(p + 42, true), start = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true);
      let part = new Blob([b.subarray(start, start + v.getUint32(p + 20, true))]);
      if (v.getUint16(p + 10, true) == 8) part = await new Response(part.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
      const url = URL.createObjectURL(part), img = new Image();
      img.src = url; await img.decode();
      const c = document.createElement('canvas'); c.width = c.height = 180;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, 180, 180);
      URL.revokeObjectURL(url);
      return c.toDataURL('image/png');
    }
    p += 46 + len + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
}
async function showIcon() {
  let icon = await store('game', 'readonly', (s) => s.get('icon'));
  if (!icon) {
    icon = await iconFrom(await store('game', 'readonly', (s) => s.get('ipa')));
    if (!icon) return;
    await store('game', 'readwrite', (s) => s.put(icon, 'icon'));
  }
  for (const rel of ['apple-touch-icon', 'icon']) {
    document.querySelector(`link[rel="${rel}"]`).remove();
    document.head.append(Object.assign(document.createElement('link'), {rel, href: icon}));
  }
  Object.assign(document.querySelector('.logo'), {src: icon, hidden: false});
}
// Inside another page (such as an artifact) downloads aren't allowed.
if (window !== window.top) $('export').hidden = true;
const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches;
async function home() {
  const has = await store('game', 'readonly', (s) => s.count('ipa')).catch(() => 0);
  $('first').hidden = !!has; $('ready').hidden = !has;
  if (!has) document.querySelector('.logo').hidden = true;
  $('install').hidden = $('install2').hidden = standalone || !/iPhone|iPad/.test(navigator.userAgent);
  if (!has) return;
  await showIcon().catch(log);
  latest = await loadSave();
  await engine;
  $('play').disabled = false; $('play').textContent = 'Play';
}
// Two copies of the game would overwrite each other's progress.
let alone = false;
const claim = () => alone || !navigator.locks ? true : new Promise((r) => {
  navigator.locks.request('game', {ifAvailable: true}, (l) => { alone = !!l; r(alone); return alone && new Promise(() => {}); }).catch(() => r(true));
});
async function play() {
  if (started) return;
  openAudio();
  if (!await claim()) return showAlert('The game is already open', 'Close it in the other tab first.', ['OK'], () => {});
  $('play').disabled = true; $('play').textContent = 'Starting…';
  try {
    await engine;
    const [game] = await Promise.all([store('game', 'readonly', (s) => s.get('ipa')), loadPack()]);
    if (!game) return home();
    write(GAME, new Uint8Array(game));
    FS.mkdirTree(PHOTOS);
    latest = await loadSave();
    if (latest) for (const [path, data] of latest.files) write(path, data.slice());
    watchFiles();
    FS.chdir('/');
    $('home').hidden = true;
    started = true;
    remember('open', 'playing');
    keepAwake();
    const extra = params.getAll('arg');
    const result = await Module.callMain([GAME, '--scale-hack=' + (params.get('scale') || 3), '--ui-scale=1', '--fps-limit=off', ...extra]);
    await commit(); stopped('EXIT ' + result);
  } catch (e) {
    if (started) stopped('STOPPED ' + (e && e.stack || e));
    else { status('The game didn’t start. Close the page and open it again.'); log(e); $('play').disabled = false; $('play').textContent = 'Play'; }
  }
}
$('play').onclick = play;
$('again').onclick = () => location.reload();
$('copylog').onclick = async () => { try { await navigator.clipboard.writeText(logs.join('\n')); $('copylog').textContent = 'Copied'; } catch { $('copylog').textContent = 'Copy the text below'; } };
$('forget').onclick = async () => { if (await ask('Choose another game file?', 'Your progress is kept.', ['Cancel', 'Choose another']) != 1) return; await store('game', 'readwrite', (s) => s.delete('ipa')); home(); };

// MARK: Copies of the progress

const b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
$('export').onclick = async () => {
  const save = await loadSave();
  if (!save) return status('There is no saved progress yet.');
  const text = JSON.stringify({kind: 'fighter-save', count: save.count, time: save.time, sum: save.sum, files: save.files.map(([p, d]) => [p, b64(d)])});
  const file = new File([text], 'fighter-save.json', {type: 'application/json'});
  try { if (navigator.canShare && navigator.canShare({files: [file]})) { await navigator.share({files: [file]}); return; } } catch (e) { if (e.name == 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
};
$('import').addEventListener('change', async () => {
  const file = $('import').files[0]; $('import').value = '';
  if (!file) return;
  try {
    const d = JSON.parse(await file.text());
    if (d.kind != 'fighter-save') throw 0;
    const save = {time: d.time, sum: d.sum, files: d.files.map(([p, t]) => [p, Uint8Array.from(atob(t), (c) => c.charCodeAt(0))])};
    if (!valid(save)) throw 0;
    if (await ask('Replace your progress?', 'This copy takes the place of your current progress.', ['Cancel', 'Replace']) != 1) return;
    const old = await loadSave();
    save.count = (old ? old.count : 0) + 1;
    await store('saves', 'readwrite', (s) => s.put(save, save.count % 2 ? 'a' : 'b'));
    latest = save; status('Progress restored.');
  } catch { status('That file isn’t a valid copy.'); }
});

if (recall('open') == 'playing') { $('last').hidden = false; $('last').textContent = 'The game closed unexpectedly last time. Your saved progress is here.'; }
remember('open', null);
if (!('Suspending' in WebAssembly)) status('This device needs the latest system update to run the game.');
else { const s = document.createElement('script'); s.src = 'HyperHLE-51e94f9e12.js'; s.onerror = () => status('The page didn’t load completely. Check the connection and open it again.'); document.body.append(s); }
home().catch((e) => { $('ready').hidden = true; status('Storage isn’t available. Don’t use a private tab.'); log(e); });
if ('serviceWorker' in navigator && !params.has('nosw')) {
  const had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  // A new version of the page has arrived: use it now, unless in the game.
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !started && $('play').textContent != 'Starting…') location.reload(); });
}
