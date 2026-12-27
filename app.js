import { dist, bearing, buildRoute, ahead, Recorder, Guide, toGPX, esc } from './geo.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SIM = params.has('sim');
const STYLES = { light: 'https://tiles.openfreemap.org/styles/liberty', dark: 'https://tiles.openfreemap.org/styles/dark' };
const COLORS = { light: { route: '#C4007A', done: '#14181C', edge: '#FFFFFF' }, dark: { route: '#FF5DB8', done: '#FFFFFF', edge: '#0B0D0F' } };

// ---------- Formatos ----------
const n1 = (v) => v.toFixed(1).replace('.', ',');
const km = (m) => `${n1(m / 1000)} km`;
const short = (m) => (m < 1000 ? `${Math.max(0, Math.round(m / 10) * 10)} m` : km(m));
const clock = (s) => {
  const t = Math.floor(s), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}` : `${m}:${String(t % 60).padStart(2, '0')}`;
};
const hm = (s) => (s < 60 ? `${Math.floor(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`);
const kmh = (v) => `${n1(v * 3.6)} km/h`;
const day = (t) => new Date(t).toLocaleDateString('pt-BR', { day: 'numeric', month: 'short' }).replace('.', '');
const meters = (m) => (m === null || m === undefined ? '' : ` · ${Math.round(m)} m`);

// ---------- Banco de dados no próprio iPhone ----------
const dbp = new Promise((ok, no) => {
  const r = indexedDB.open(SIM ? 'pedal-sim' : 'pedal', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('routes', { keyPath: 'id' });
    r.result.createObjectStore('rides', { keyPath: 'id' });
    r.result.createObjectStore('live', { keyPath: 'k' });
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function tx(store, mode, run) {
  const db = await dbp;
  return new Promise((ok, no) => {
    const t = db.transaction(store, mode);
    const q = run(t.objectStore(store));
    t.oncomplete = () => ok(q?.result);
    t.onerror = t.onabort = () => no(t.error);
  });
}
const all = (s) => tx(s, 'readonly', (o) => o.getAll());
const put = (s, v) => tx(s, 'readwrite', (o) => o.put(v));
const del = (s, k) => tx(s, 'readwrite', (o) => o.delete(k));
const wipe = (s) => tx(s, 'readwrite', (o) => o.clear());

// ---------- Estado ----------
let routes = [];
let rides = [];
let selected = null;
let ride = null; // percurso em andamento
let view = 'map';
let theme = 'light';
try { theme = localStorage.getItem('theme') || 'light'; view = localStorage.getItem('view') || 'map'; } catch { /* sem armazenamento local */ }
const remember = (k, v) => { try { localStorage.setItem(k, v); } catch { /* idem */ } };

let toastTimer;
function toast(text, ms = 4000) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms);
}

// ---------- Voz ----------
let voice = null;
const synth = window.speechSynthesis;
function pickVoice() {
  const list = synth?.getVoices() ?? [];
  voice = list.find((v) => v.lang.replace('_', '-') === 'pt-BR') ?? list.find((v) => v.lang.startsWith('pt')) ?? null;
}
pickVoice();
synth?.addEventListener?.('voiceschanged', pickVoice);
function speak(text) {
  (window.__said ??= []).push(text);
  if (!synth) return;
  if (synth.speaking || synth.pending) synth.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'pt-BR';
  if (voice) u.voice = voice;
  synth.speak(u);
}

// ---------- Tela sempre ligada ----------
let lock = null;
async function keepAwake(on) {
  if (!on) { lock?.release().catch(() => {}); lock = null; return; }
  if (lock && !lock.released) return;
  try { lock = await navigator.wakeLock.request('screen'); }
  catch { if (document.visibilityState === 'visible' && !SIM) toast('Não consegui manter a tela ligada. Em Ajustes, Tela e Brilho, coloque Bloqueio Automático em Nunca.', 9000); }
}

// ---------- Mapa ----------
let map = null;
let marker = null;
let follow = true;
let styled = '';
const styleCache = {};
const line = (pts) => ({ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: pts.filter((s) => s.length > 1).map((s) => s.map((p) => [p.lon, p.lat])) } });
const data = { route: line([]), done: line([]), back: line([]) };

async function loadStyle(name) {
  if (styleCache[name]) return styleCache[name];
  try {
    const r = await fetch(STYLES[name], { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(r.status);
    return (styleCache[name] = await r.json());
  } catch { return null; }
}
const blank = () => ({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': theme === 'dark' ? '#1C2125' : '#E8EBE3' } }] });

async function applyStyle() {
  if (!map) return;
  const name = theme;
  const s = await loadStyle(name);
  if (name !== theme) return;
  styled = s ? name : '';
  map.setStyle(s ? structuredClone(s) : blank(), { diff: false });
}

function overlay() {
  const c = COLORS[theme];
  for (const k of ['route', 'done', 'back']) if (!map.getSource(k)) map.addSource(k, { type: 'geojson', data: data[k] });
  const add = (id, source, paint) => { if (!map.getLayer(id)) map.addLayer({ id, type: 'line', source, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint }); };
  add('route-edge', 'route', { 'line-color': c.edge, 'line-width': 15 });
  add('route-line', 'route', { 'line-color': c.route, 'line-width': 9 });
  add('done-line', 'done', { 'line-color': c.done, 'line-width': 7 });
  add('back-line', 'back', { 'line-color': c.done, 'line-width': 5, 'line-dasharray': [0.2, 2] });
}
function setData(k, value) { data[k] = value; map?.getSource(k)?.setData(value); }

function drawMarker() {
  const el = marker?.getElement();
  if (!el) return;
  const [a, b] = theme === 'dark' ? ['#FFFFFF', '#0B0D0F'] : ['#14181C', '#FFFFFF'];
  el.innerHTML = `<svg width="60" height="60" viewBox="0 0 60 60"><circle cx="30" cy="30" r="28" fill="${a}" stroke="${b}" stroke-width="3"/><path d="M30 8L47 48L30 39L13 48Z" fill="${b}"/></svg>`;
}

function ensureMap(center) {
  if (map) return;
  map = new maplibregl.Map({ container: 'map', style: blank(), center, zoom: 15.5, attributionControl: { compact: true }, dragPitch: false, pitchWithRotate: false, fadeDuration: 0 });
  map.on('style.load', overlay);
  map.on('dragstart', () => { follow = false; });
  const el = document.createElement('div');
  el.className = 'me';
  marker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' });
  drawMarker();
  applyStyle();
}
window.addEventListener('online', () => { if (styled !== theme) applyStyle(); });

function mapInRide() {
  const el = $('map');
  document.body.prepend(el);
  el.classList.remove('boxed');
  el.classList.add('live');
  map.dragPan.enable();
  if (ride?.fix && !marker._map) marker.setLngLat([ride.fix.lon, ride.fix.lat]).addTo(map);
  map.resize();
}
function mapInSummary(segs) {
  const pts = segs.flat();
  if (!pts.length) { $('map').classList.remove('live'); return; }
  ensureMap([pts[0].lon, pts[0].lat]);
  const el = $('map');
  $('sumMap').append(el);
  el.classList.add('live', 'boxed');
  marker.remove();
  setData('done', line(segs));
  setData('back', line([]));
  map.resize();
  const box = new maplibregl.LngLatBounds();
  for (const p of pts) box.extend([p.lon, p.lat]);
  map.stop();
  map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
  map.fitBounds(box, { padding: { top: 28, bottom: 28, left: 28, right: 28 }, bearing: 0, maxZoom: 16, animate: false });
}

function moveCamera(fix, heading, ms) {
  if (!map || view !== 'map') return;
  const portrait = innerHeight > innerWidth;
  const h = $('ride').querySelector('.panel').offsetHeight;
  const o = { center: [fix.lon, fix.lat], duration: ms, easing: (t) => t, padding: portrait ? { top: 190, bottom: h + 20, left: 0, right: 0 } : { top: 80, bottom: 20, left: 0, right: innerWidth * 0.46 } };
  if (heading !== null) o.bearing = heading;
  map.easeTo(o);
}

// ---------- Miniaturas ----------
function thumb(segs, w, h, stroke, color) {
  const pts = segs.flat();
  if (pts.length < 2) return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"></svg>`;
  const k = Math.cos((pts[0].lat * Math.PI) / 180);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of pts) { const x = p.lon * k; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, p.lat); y1 = Math.max(y1, p.lat); }
  const m = stroke, z = Math.min((w - 2 * m) / (x1 - x0 || 1e-6), (h - 2 * m) / (y1 - y0 || 1e-6));
  const ox = (w - (x1 - x0) * z) / 2, oy = (h - (y1 - y0) * z) / 2;
  const every = Math.max(1, Math.floor(pts.length / 300));
  const d = segs.map((s) => s.filter((_, i) => i % every === 0 || i === s.length - 1).map((p, i) => `${i ? 'L' : 'M'}${(ox + (p.lon * k - x0) * z).toFixed(1)} ${(oy + (y1 - p.lat) * z).toFixed(1)}`).join('')).join('');
  return `<svg viewBox="0 0 ${w} ${h}" fill="none" aria-hidden="true"><path d="${d}" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

// ---------- Navegação ----------
function show(id) {
  for (const s of ['routes', 'ride', 'summary', 'history']) $(s).hidden = s !== id;
  if (id === 'routes' || id === 'history') $('map').classList.remove('live');
  if (id === 'routes') renderRoutes();
  if (id === 'history') renderHistory();
}
document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => show(b.dataset.go)));

function setTheme(t) {
  theme = t;
  remember('theme', t);
  document.documentElement.dataset.theme = t;
  drawMarker();
  if (map && styled !== t) applyStyle();
}
$('theme').addEventListener('click', () => setTheme(theme === 'dark' ? 'light' : 'dark'));

// ---------- Rotas ----------
function renderRoutes() {
  if (!routes.some((r) => r.id === selected)) selected = routes[0]?.id ?? null;
  const r = routes.find((x) => x.id === selected);
  $('routeCard').innerHTML = r
    ? `<div class="card">${thumb([r.pts], 320, 160, 7, 'var(--route)')}<div class="in"><div class="head"><span>${esc(r.name)}</span><b>${km(r.total)}${meters(r.gain)}</b></div><button class="main" id="startBtn">Começar</button><button class="danger" id="removeRoute">Remover rota</button></div></div>`
    : '<div class="empty"><b>Nenhuma rota ainda</b><p>Peça uma rota ao Claude, salve o arquivo GPX no iPhone e toque em Importar GPX.</p><p>Para só gravar o percurso, toque em Sair sem rota.</p></div>';
  $('routeList').innerHTML = routes.filter((x) => x.id !== selected).map((x) => `<button class="item" data-id="${esc(x.id)}">${thumb([x.pts], 60, 56, 5, 'var(--route)')}<span>${esc(x.name)}</span><b>${km(x.total)}${meters(x.gain)}</b></button>`).join('');
  $('startBtn')?.addEventListener('click', () => start(r));
  $('removeRoute')?.addEventListener('click', async () => {
    if (!confirm(`Remover a rota "${r.name}"?`)) return;
    await del('routes', r.id);
    routes = routes.filter((x) => x.id !== r.id);
    renderRoutes();
  });
  $('routeList').querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => { selected = b.dataset.id; renderRoutes(); $('routes').querySelector('.scroll').scrollTop = 0; }));
}

function parseGPX(text, fallback) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('arquivo inválido');
  const tags = (n, root = doc) => [...root.getElementsByTagNameNS('*', n)];
  const read = (el) => {
    const raw = tags('ele', el)[0]?.textContent;
    const e = raw?.trim() ? Number(raw) : NaN;
    return { lat: Number(el.getAttribute('lat')), lon: Number(el.getAttribute('lon')), ele: Number.isFinite(e) ? e : null };
  };
  const good = (p) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;
  let pts = tags('trkpt').map(read).filter(good);
  if (pts.length < 2) pts = tags('rtept').map(read).filter(good);
  if (pts.length < 2) throw new Error('sem trajeto');
  const kid = (el, n) => [...el.children].find((c) => c.localName === n)?.textContent?.trim();
  const holder = tags('trk')[0] ?? tags('rte')[0];
  const meta = tags('metadata')[0];
  const name = (holder && kid(holder, 'name')) || (meta && kid(meta, 'name')) || fallback;
  const wpts = tags('wpt').map((el) => ({ ...read(el), name: kid(el, 'name') || 'Ponto' })).filter(good);
  return { name: name.slice(0, 80), pts, wpts };
}

async function importFiles(files) {
  let ok = 0;
  for (const f of files) {
    try {
      const g = parseGPX(await f.text(), f.name.replace(/\.[^.]+$/, ''));
      const raw = { id: crypto.randomUUID(), added: Date.now(), ...g };
      const built = buildRoute(raw);
      if (built.total < 50) throw new Error('trajeto curto demais');
      await put('routes', raw);
      routes.unshift(built);
      selected = raw.id;
      ok++;
    } catch (e) { toast(`Não consegui importar ${f.name}: ${e.message}.`, 7000); }
  }
  if (ok) toast(ok === 1 ? 'Rota importada' : `${ok} rotas importadas`);
  renderRoutes();
}
$('importBtn').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async (e) => { const f = [...e.target.files]; e.target.value = ''; await importFiles(f); });
$('freeBtn').addEventListener('click', () => start(null));

// ---------- Pedalando ----------
let watch = null;
let live = [];
let flushing = Promise.resolve();

function start(route) {
  ride = {
    id: crypto.randomUUID(), start: Date.now(), name: route?.name ?? 'Percurso livre', routeId: route?.id ?? null, route,
    rec: new Recorder(), guide: route ? new Guide(route) : null, fix: null, heading: null, paused: false, seq: 0,
  };
  live = [];
  wipe('live').then(saveMeta).catch(storageError);
  navigator.storage?.persist?.().catch(() => {});
  speak(route ? `${route.name}. Boa pedalada` : 'Percurso iniciado');
  enterRide(true);
}

function enterRide(fresh) {
  show('ride');
  follow = true;
  ride.paused = false;
  const r = ride.route;
  $('rideName').textContent = ride.name;
  $('remain').textContent = r ? '' : 'Sem rota';
  $('switch').hidden = !r;
  if (!r) view = 'map';
  $('off').hidden = true;
  const at = ride.fix ?? r?.pts[0] ?? { lon: -0.49, lat: 38.35 };
  ensureMap([at.lon, at.lat]);
  setData('route', line(r ? [r.pts] : []));
  setData('done', line(ride.rec.segs));
  setData('back', line([]));
  mapInRide();
  if (fresh) map.jumpTo({ center: [at.lon, at.lat], zoom: 15.5, bearing: 0 });
  setView(view);
  layout();
  paint();
  keepAwake(true);
  if (!ride.fix) toast('Procurando o GPS…', 60000);
  if (watch === null) watch = gps.start(onFix, onGpsError);
}
function stopGps() { if (watch !== null) gps.stop(watch); watch = null; }

function layout() { document.documentElement.style.setProperty('--panel-h', `${$('ride').querySelector('.panel').offsetHeight}px`); }
addEventListener('resize', () => { if (!$('ride').hidden) { layout(); map?.resize(); } });

function setView(v) {
  view = v;
  if (ride?.route) remember('view', v);
  $('plan').hidden = v !== 'plan';
  $('switch').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === v));
  paint();
  if (v === 'map' && ride?.fix && follow) moveCamera(ride.fix, ride.heading, 0);
}
$('switch').addEventListener('click', (e) => { const v = e.target.dataset?.view; if (v) setView(v); });
$('center').addEventListener('click', () => { follow = true; map.zoomTo(15.5, { duration: 0 }); if (ride?.fix) moveCamera(ride.fix, ride.heading, 300); });
$('mute').addEventListener('click', () => { if (ride?.guide) ride.guide.muted = true; synth?.cancel(); paint(); });

function onFix(pos) {
  if (!ride || ride.paused) return;
  const c = pos.coords;
  const fix = { lon: c.longitude, lat: c.latitude, ele: c.altitude, eleAcc: c.altitudeAccuracy, acc: c.accuracy, t: pos.timestamp, speed: c.speed !== null && c.speed >= 0 ? c.speed : null };
  const old = ride.fix;
  if (old && fix.t <= old.t) return;
  if (!old) $('toast').hidden = true;
  const dt = old ? (fix.t - old.t) / 1000 : 0;
  fix.shown = fix.speed ?? (old && dt < 15 ? dist(old, fix) / dt : 0);
  if (fix.shown < 0.6) fix.shown = 0;
  if (fix.shown > 1) {
    if (Number.isFinite(c.heading) && c.heading >= 0) ride.heading = c.heading;
    else {
      ride.trail ??= fix;
      if (dist(ride.trail, fix) > 8) { ride.heading = bearing(ride.trail, fix); ride.trail = fix; }
    }
  }
  ride.fix = fix;
  ride.seen = Date.now();
  const { point, gap, fresh } = ride.rec.add(fix);
  if (gap) toast(`A gravação ficou parada por ${hm(gap)}. Esse trecho não entrou no percurso.`, 8000);
  if (point) {
    live.push({ ...point, s: fresh ? 1 : 0 });
    setData('done', line(ride.rec.segs));
    if (live.length >= 5) flush();
  }
  if (ride.guide) {
    for (const s of ride.guide.update(fix, ride.heading)) speak(s);
    setData('back', line(ride.guide.phase === 'off' ? [[fix, ride.guide.near]] : []));
  }
  marker.setLngLat([fix.lon, fix.lat]).setRotation(ride.heading ?? 0);
  if (!marker._map) marker.addTo(map);
  if (follow) moveCamera(fix, ride.heading, old ? Math.min(1000, dt * 1000) : 0);
  paint();
}

function onGpsError(e) {
  if (e.code === 1) {
    toast('Sem permissão para o GPS. Em Ajustes, Privacidade, Serviços de Localização, libere a localização precisa para o Safari.', 15000);
  } else if (!ride?.fix) toast('Ainda sem sinal de GPS. Vá para um lugar aberto.', 8000);
}

// Quando as leituras param de chegar, o app avisa em vez de mostrar uma velocidade velha.
setInterval(() => {
  if (!ride || ride.paused || !ride.fix || $('ride').hidden) return;
  if (Date.now() - ride.seen > 6000) { $('speed').textContent = '--'; $('remain').textContent = 'Sem GPS'; }
}, 1000);

const put1 = (id, t) => { if ($(id).textContent !== t) $(id).textContent = t; };
function paint() {
  if (!ride) return;
  const { rec, guide, fix, route } = ride;
  put1('speed', n1((fix?.shown ?? 0) * 3.6));
  put1('distance', km(rec.distance));
  put1('time', clock(rec.elapsed));
  const off = guide?.phase === 'off';
  $('off').hidden = !off;
  $('switch').hidden = !route || off;
  $('mute').hidden = !off || guide.muted;
  $('center').hidden = view !== 'map';
  $('chip').hidden = true;
  if (!route) return;
  const along = guide.along ?? 0;
  const next = ahead(route, along);
  if (guide.phase === 'approach' && guide.near) put1('remain', `Rota a ${short(guide.d)}`);
  else put1('remain', guide.phase === 'done' ? 'Concluída' : `faltam ${km(Math.max(0, route.total - along))}`);
  if (off) {
    put1('offDist', short(guide.d));
    put1('offSide', { left: 'à sua esquerda', right: 'à sua direita', ahead: 'à sua frente', behind: 'atrás de você' }[guide.side()] ?? 'até a rota');
    $('offArrow').style.transform = `rotate(${guide.rel ?? 0}deg)`;
    $('offArrow').style.visibility = guide.rel === null ? 'hidden' : '';
  }
  if (view === 'map') {
    const c = next.find((i) => i.kind === 'climb');
    if (c && c.at < 3000 && !off && guide.phase === 'on') {
      $('chip').hidden = false;
      $('chip').innerHTML = `<b>${c.on ? `Subindo, faltam ${short(c.at)}` : `Subida em ${short(c.at)}`}</b><span>${Math.round(c.gain)} m a ${Math.round(c.grade * 100)}%</span>`;
    }
  } else renderPlan(next, off);
}

function renderPlan(next, off) {
  const end = next.at(-1);
  const room = innerHeight - $('ride').querySelector('.panel').offsetHeight - 88 - (off ? 210 : 140) - 64;
  const list = next.slice(0, -1).slice(0, Math.max(0, Math.floor((room - 58 - 108) / 64) + 1));
  const html = [...list, end].map((i, k) => {
    const big = k === 0 ? ' next' : '';
    if (i.kind === 'climb') return `<div class="stop climb${big}"><div><span>${i.on ? 'Topo em' : 'Subida em'}</span><br><b>${short(i.at)}</b></div><em>${Math.round(i.gain)} m<br>${Math.round(i.grade * 100)}% média</em></div>`;
    return `<div class="stop${big}"><span>${esc(i.name)}</span><b>${short(i.at)}</b></div>`;
  }).reverse().join('');
  $('plan').innerHTML = `${html}<div class="you">Você está aqui<svg width="64" height="64" viewBox="0 0 60 60" aria-hidden="true"><circle cx="30" cy="30" r="29" fill="var(--ink)"/><path d="M30 8L47 48L30 39L13 48Z" fill="var(--panel)"/></svg></div>`;
}

// ---------- Salvamento contínuo ----------
const storageError = () => toast('Não consegui salvar no iPhone. Verifique o espaço livre.', 8000);
function saveMeta() {
  return put('live', { k: 'meta', id: ride.id, start: ride.start, name: ride.name, routeId: ride.routeId, stats: ride.rec.stats() });
}
function flush() {
  if (!ride) return flushing;
  const pts = live;
  live = [];
  const r = ride;
  flushing = flushing.then(async () => {
    if (pts.length) await put('live', { k: `p${String(r.seq++).padStart(7, '0')}`, pts });
    if (ride === r) await saveMeta();
  }).catch(() => { live = [...pts, ...live]; storageError(); });
  return flushing;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush();
  else if (ride && !ride.paused) keepAwake(true);
});
addEventListener('pagehide', flush);

async function recover() {
  const rows = await all('live');
  const meta = rows.find((r) => r.k === 'meta');
  const chunks = rows.filter((r) => r.k !== 'meta');
  if (!meta || !chunks.length) return false;
  const segs = [];
  for (const p of chunks.flatMap((c) => c.pts)) {
    const { s, ...q } = p;
    if (s || !segs.length) segs.push([]);
    segs.at(-1).push(q);
  }
  const route = routes.find((r) => r.id === meta.routeId) ?? null;
  ride = { ...meta, route, rec: new Recorder({ ...meta.stats, segs }), guide: route ? new Guide(route) : null, fix: null, heading: null, paused: true, seq: Number(chunks.at(-1).k.slice(1)) + 1 };
  openPause('Recuperado');
  return true;
}

// ---------- Pausa, resumo e detalhe ----------
$('pause').addEventListener('click', () => {
  ride.paused = true;
  ride.rec.break();
  synth?.cancel();
  flush();
  stopGps();
  keepAwake(false);
  openPause('Em pausa');
});

function fillSummary(title, r) {
  $('sumTitle').textContent = title;
  $('sumName').textContent = `${r.name} · ${day(r.start)}`;
  $('sumDist').textContent = km(r.distance);
  const cells = [['Em movimento', hm(r.moving)], ['Média', kmh(r.moving > 5 ? r.distance / r.moving : 0)], ['Máxima', kmh(r.max)], ['Subido, aprox.', `${Math.round(r.climb)} m`]];
  $('sumStats').innerHTML = cells.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');
  $('summary').querySelector('.scroll').scrollTop = 0;
}

function openPause(title) {
  show('summary');
  fillSummary(title, { name: ride.name, start: ride.start, ...ride.rec.stats() });
  $('sumBack').hidden = true;
  $('sumActions').innerHTML = '<button class="main" id="go">Continuar</button><button class="ghost" id="end">Terminar e salvar</button><button class="danger" id="drop">Descartar percurso</button>';
  $('go').onclick = () => { enterRide(false); };
  $('end').onclick = finish;
  $('drop').onclick = async () => { if (confirm('Descartar este percurso? Não dá para recuperar.')) { await clearLive(); show('routes'); } };
  mapInSummary(ride.rec.segs);
  setData('route', line(ride.route ? [ride.route.pts] : []));
}

async function clearLive() { stopGps(); ride = null; live = []; await flushing; await wipe('live'); }

async function finish() {
  const segs = ride.rec.segs.filter((s) => s.length > 1);
  if (!segs.length) { await clearLive(); toast('Percurso curto demais, nada foi salvo.'); show('routes'); return; }
  const saved = { id: ride.id, name: ride.name, start: ride.start, segs, ...ride.rec.stats() };
  try { await put('rides', saved); } catch { storageError(); return; }
  rides.unshift(saved);
  await clearLive();
  toast('Percurso salvo');
  openRide(saved);
}

function openRide(r) {
  show('summary');
  fillSummary('Percurso', r);
  $('sumBack').hidden = false;
  $('sumBack').onclick = () => show('history');
  $('sumActions').innerHTML = '<button class="ghost" id="exp">Exportar GPX</button><button class="danger" id="rm">Excluir percurso</button>';
  $('exp').onclick = () => share([r], r.name);
  $('rm').onclick = async () => {
    if (!confirm('Excluir este percurso? Não dá para recuperar.')) return;
    await del('rides', r.id);
    rides = rides.filter((x) => x.id !== r.id);
    show('history');
  };
  mapInSummary(r.segs);
  setData('route', line([]));
}

async function share(list, name) {
  const stamp = new Date(list[0].start).toISOString().slice(0, 10);
  const file = new File([toGPX(list)], `${stamp} ${name.replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ +/g, ' ').trim() || 'percurso'}.gpx`, { type: 'application/gpx+xml' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
$('exportAll').addEventListener('click', () => (rides.length ? share(rides, 'todos os percursos') : toast('Ainda não há percursos.')));

// ---------- Histórico ----------
function renderHistory() {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  const before = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const cur = rides.filter((r) => r.start >= +from);
  const prev = rides.filter((r) => r.start >= +before && r.start < +from);
  const add = (l) => l.reduce((s, r) => s + r.distance, 0);
  const delta = Math.round((add(cur) - add(prev)) / 1000);
  const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const weeks = Array(Math.ceil(days / 7)).fill(0);
  for (const r of cur) weeks[Math.floor((new Date(r.start).getDate() - 1) / 7)] += r.distance;
  const top = Math.max(...weeks, 1);
  const name = now.toLocaleDateString('pt-BR', { month: 'long' });
  const than = before.toLocaleDateString('pt-BR', { month: 'long' });
  $('exportAll').hidden = !rides.length;
  if (!rides.length) {
    $('month').innerHTML = '<div class="empty"><b>Nenhum percurso ainda</b><p>Quando você terminar uma pedalada, ela aparece aqui.</p></div>';
    $('rideList').innerHTML = '';
    return;
  }
  $('month').innerHTML = `<div class="month"><div class="sum"><div>${name[0].toUpperCase()}${name.slice(1)}<br><b>${km(add(cur))}</b></div>${prev.length && delta ? `<span class="${delta > 0 ? 'up' : 'down'}">${delta > 0 ? '▲' : '▼'} ${Math.abs(delta)} km<br>que ${than}</span>` : ''}</div><div class="weeks">${weeks.map((w, i) => `<div><b>${w ? n1(w / 1000) : ''}</b><i style="height:${Math.round((w / top) * 80)}px"></i>${i * 7 + 1}-${Math.min(days, i * 7 + 7)}</div>`).join('')}</div></div>`;
  $('rideList').innerHTML = rides.map((r) => `<button class="item" data-id="${esc(r.id)}">${thumb(r.segs, 60, 56, 5, 'var(--ink)')}<span>${esc(r.name)}<small>${day(r.start)} · ${hm(r.moving)}</small></span><b>${km(r.distance)}</b></button>`).join('');
  $('rideList').querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => openRide(rides.find((r) => r.id === b.dataset.id))));
}

// ---------- GPS real ou simulado (?sim) ----------
const realGps = {
  start: (ok, no) => navigator.geolocation.watchPosition(ok, no, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }),
  stop: (id) => navigator.geolocation.clearWatch(id),
};
let simAt = 0, simClock = Date.now();
const simGps = {
  // Percorre a rota a uns 25 km/h e, entre 35% e 45% do caminho, desvia dela.
  start(ok) {
    const r = ride.route ?? demoRoute();
    const rate = Number(params.get('sim')) || 1;
    return setInterval(() => {
      for (let k = 0; k < rate; k++) {
        simClock += 1000;
        const v = 6.9 + Math.sin(simAt / 180) * 1.2;
        simAt = Math.min(r.total, simAt + v);
        let i = r.cum.findIndex((c) => c >= simAt);
        i = Math.max(1, i);
        const a = r.pts[i - 1], b = r.pts[i], t = (simAt - r.cum[i - 1]) / (r.cum[i] - r.cum[i - 1]);
        const f = simAt / r.total, side = f > 0.35 && f < 0.45 ? Math.sin(((f - 0.35) / 0.1) * Math.PI) * 130 : 0;
        const br = bearing(a, b), rd = ((br + 90) * Math.PI) / 180;
        const lat = a.lat + t * (b.lat - a.lat) + (Math.cos(rd) * side) / 111320;
        const lon = a.lon + t * (b.lon - a.lon) + (Math.sin(rd) * side) / (111320 * Math.cos((a.lat * Math.PI) / 180));
        ok({ timestamp: simClock, coords: { latitude: lat, longitude: lon, altitude: a.ele === null ? null : a.ele + t * (b.ele - a.ele), altitudeAccuracy: 4, accuracy: 6, speed: simAt >= r.total ? 0 : v, heading: br } });
      }
    }, 1000);
  },
  stop: (id) => clearInterval(id),
};
const gps = SIM ? simGps : realGps;

function demoRoute() {
  const pts = [];
  for (let i = 0; i <= 240; i++) {
    const f = i / 240;
    pts.push({ lon: -0.478 + f * 0.055 + Math.sin(f * 9) * 0.004, lat: 38.35 + f * 0.05 + Math.cos(f * 7) * 0.003, ele: 12 + 60 * Math.max(0, Math.sin((f - 0.2) * 5)) });
  }
  const at = (f, name) => ({ ...pts[Math.round(f * 240)], name });
  return buildRoute({ id: 'demo', name: 'Rota de teste', pts, wpts: [at(0.6, 'Fonte de água'), at(0.8, 'Mirante')] });
}

// ---------- Início ----------
document.documentElement.dataset.theme = theme;
(async () => {
  try {
    routes = (await all('routes')).sort((a, b) => b.added - a.added).map((r) => ({ ...buildRoute(r), added: r.added }));
    rides = (await all('rides')).sort((a, b) => b.start - a.start);
    if (SIM) routes.push(demoRoute());
    if (!(await recover())) show('routes');
  } catch {
    show('routes');
    toast('O armazenamento do navegador está indisponível. Saia da navegação privada.', 15000);
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
