// Cálculos puros: sem DOM e sem GPS, para poderem ser testados isoladamente.
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function dist(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(a, b) {
  const dLon = rad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLon);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Diferença entre dois rumos, de -180 (esquerda) a 180 (direita).
export const turn = (from, to) => ((to - from + 540) % 360) - 180;

export function cumulative(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  return cum;
}

// Ponto da rota mais próximo da posição. `last` é o progresso anterior, em metros:
// resolve rotas circulares e de ida e volta, onde dois trechos passam pelo mesmo lugar.
export function project(route, pos, last = null) {
  const kx = rad(1) * R * Math.cos(rad(pos.lat));
  const ky = rad(1) * R;
  const scan = (from, to) => {
    const found = [];
    let min = Infinity;
    for (let i = 0; i < route.pts.length - 1; i++) {
      if (route.cum[i + 1] < from || route.cum[i] > to) continue;
      const a = route.pts[i];
      const b = route.pts[i + 1];
      const ax = (a.lon - pos.lon) * kx, ay = (a.lat - pos.lat) * ky;
      const dx = (b.lon - a.lon) * kx, dy = (b.lat - a.lat) * ky;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < min) min = d;
      found.push({ d, along: route.cum[i] + t * (route.cum[i + 1] - route.cum[i]), i, lon: a.lon + t * (b.lon - a.lon), lat: a.lat + t * (b.lat - a.lat) });
    }
    const near = found.filter((f) => f.d <= min + 12);
    const ref = last ?? 0;
    near.sort((p, q) => Math.abs(p.along - ref) - Math.abs(q.along - ref));
    // Entre candidatos vizinhos no mesmo trecho, fica com o realmente mais próximo.
    const first = near[0];
    if (!first) return null;
    return near.filter((f) => Math.abs(f.along - first.along) < 60).sort((p, q) => p.d - q.d)[0];
  };
  if (last !== null) {
    const local = scan(last - 200, last + 1500);
    if (local && local.d <= 40) return local;
  }
  return scan(-Infinity, Infinity);
}

function eleAt(route, m) {
  let lo = 0, hi = route.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (route.cum[mid] <= m) lo = mid; else hi = mid;
  }
  const span = route.cum[hi] - route.cum[lo];
  const t = span ? (m - route.cum[lo]) / span : 0;
  return route.pts[lo].ele + t * (route.pts[hi].ele - route.pts[lo].ele);
}

const STEP = 50;
function profile(route) {
  if (route.pts.length < 2 || !route.pts.every((p) => Number.isFinite(p.ele))) return null;
  const total = route.cum.at(-1);
  const raw = [];
  for (let m = 0; m <= total; m += STEP) raw.push(eleAt(route, m));
  return raw.map((_, i) => {
    const w = raw.slice(Math.max(0, i - 1), i + 2);
    return w.reduce((s, v) => s + v, 0) / w.length;
  });
}

export function gainOf(eles, threshold = 4) {
  if (!eles.length) return 0;
  let gain = 0, ref = eles[0];
  for (const e of eles) {
    if (e - ref >= threshold) { gain += e - ref; ref = e; }
    else if (e < ref) ref = e;
  }
  return gain;
}

// Subidas com pelo menos 20 m de ganho e 3% de média.
export function climbs(route) {
  const p = profile(route);
  if (!p) return [];
  const out = [];
  let lo = 0, hi = 0;
  const close = () => {
    let s = lo;
    while (s + 4 < hi && (p[s + 4] - p[s]) / (4 * STEP) < 0.02) s++;
    const gain = p[hi] - p[s], len = (hi - s) * STEP;
    if (gain >= 20 && gain / len >= 0.03) out.push({ start: s * STEP, end: hi * STEP, gain, grade: gain / len });
  };
  for (let i = 1; i < p.length; i++) {
    if (p[i] > p[hi]) hi = i;
    else if (p[hi] - p[i] > 8 || (hi > lo && (i - hi) * STEP > 500)) { close(); lo = hi = i; }
    if (p[i] <= p[lo] && hi <= lo) lo = hi = i;
  }
  close();
  return out;
}

export function buildRoute({ id, name, pts, wpts = [] }) {
  const clean = pts.filter((p, i) => i === 0 || dist(pts[i - 1], p) > 0.5);
  const route = { id, name, pts: clean, wpts };
  route.cum = cumulative(clean);
  route.total = route.cum.at(-1);
  const p = profile(route);
  route.gain = p ? gainOf(p) : null;
  route.climbs = climbs(route);
  route.marks = wpts
    .map((w) => ({ name: w.name, ...project(route, w) }))
    .filter((w) => w.d < 150)
    .map(({ name: n, along }) => ({ name: n, along }))
    .sort((a, b) => a.along - b.along);
  return route;
}

// O que vem pela frente, do mais próximo ao mais distante.
export function ahead(route, along) {
  const items = [];
  for (const c of route.climbs) {
    if (c.end <= along + 20) continue;
    const on = c.start <= along;
    items.push({ kind: 'climb', on, at: on ? c.end - along : c.start - along, gain: on ? c.gain * (c.end - along) / (c.end - c.start) : c.gain, grade: c.grade });
  }
  for (const m of route.marks) if (m.along > along + 15) items.push({ kind: 'mark', name: m.name, at: m.along - along });
  items.sort((a, b) => (b.on ? 1 : 0) - (a.on ? 1 : 0) || a.at - b.at);
  items.push({ kind: 'end', name: 'Fim da rota', at: Math.max(0, route.total - along) });
  return items;
}

// Acumula o percurso a partir das leituras do GPS.
export class Recorder {
  constructor(saved = {}) {
    this.segs = saved.segs ?? [];
    this.distance = saved.distance ?? 0;
    this.moving = saved.moving ?? 0;
    this.elapsed = saved.elapsed ?? 0;
    this.max = saved.max ?? 0;
    this.climb = saved.climb ?? 0;
    this.break();
  }

  break() {
    this.prev = null;
    this.anchor = null;
    this.rejected = 0;
    this.recent = [];
    this.eleRef = null;
    this.eleAvg = null;
  }

  // Devolve o ponto gravado (ou null) e se houve interrupção.
  add(fix) {
    if (fix.acc > 35) return { point: null };
    let gap = 0;
    if (this.prev) {
      const dt = (fix.t - this.prev.t) / 1000;
      if (dt <= 0) return { point: null };
      if (dt > 60) { gap = dt; this.break(); }
      else if (dist(this.prev, fix) / dt > 30 && ++this.rejected < 4) return { point: null };
      else if (this.rejected >= 4) this.break();
    }
    this.rejected = 0;
    const point = { lon: fix.lon, lat: fix.lat, ele: fix.ele, t: fix.t };
    if (!this.prev) {
      this.segs.push([point]);
      this.prev = this.anchor = fix;
      this.altitude(fix);
      return { point, gap, fresh: true };
    }
    const dt = (fix.t - this.prev.t) / 1000;
    this.elapsed += dt;
    const speed = fix.speed ?? dist(this.prev, fix) / dt;
    if (speed > 0.7) this.moving += dt;
    const step = dist(this.anchor, fix);
    let kept = null;
    if (step >= 4 && speed > 0.5) {
      this.distance += step;
      this.anchor = fix;
      this.segs.at(-1).push(point);
      kept = point;
      this.altitude(fix);
    }
    this.recent.push(speed);
    if (this.recent.length > 3) this.recent.shift();
    if (this.recent.length === 3) this.max = Math.max(this.max, [...this.recent].sort((a, b) => a - b)[1]);
    this.prev = fix;
    return { point: kept, gap };
  }

  altitude(fix) {
    if (!Number.isFinite(fix.ele) || (fix.eleAcc ?? 0) > 15) return;
    this.eleAvg = this.eleAvg === null ? fix.ele : this.eleAvg * 0.85 + fix.ele * 0.15;
    if (this.eleRef === null) this.eleRef = this.eleAvg;
    else if (this.eleAvg - this.eleRef >= 4) { this.climb += this.eleAvg - this.eleRef; this.eleRef = this.eleAvg; }
    else if (this.eleAvg < this.eleRef) this.eleRef = this.eleAvg;
  }

  stats() {
    const { distance, moving, elapsed, max, climb } = this;
    return { distance, moving, elapsed, max, climb };
  }
}

export const OFF = { limit: 40, back: 25, wait: 6000, repeat: 30000 };

// Decide quando você saiu da rota e quando a voz deve falar.
export class Guide {
  constructor(route) {
    this.route = route;
    this.along = null;
    this.phase = 'approach'; // approach, on, off, done
    this.since = null;
    this.spoken = 0;
    this.muted = false;
  }

  update(fix, heading) {
    const say = [];
    const p = project(this.route, fix, this.along);
    const rel = heading === null ? null : turn(heading, bearing(fix, p));
    this.near = p;
    this.d = p.d;
    this.rel = rel;
    if (fix.acc > 35 || this.phase === 'done') return say;
    if (this.phase === 'approach') {
      if (p.d <= OFF.limit) { this.phase = 'on'; this.along = p.along; }
      return say;
    }
    if (this.phase === 'on') {
      if (p.d <= OFF.limit) {
        this.since = null;
        this.along = p.along;
        if (this.route.total - p.along < 25 && p.d < 25) { this.phase = 'done'; say.push('Rota concluída'); }
      } else {
        this.since ??= fix.t;
        if (fix.t - this.since >= OFF.wait) { this.phase = 'off'; this.spoken = fix.t; say.push(this.phrase()); }
      }
      return say;
    }
    if (p.d <= OFF.back) {
      this.phase = 'on';
      this.since = null;
      this.along = p.along;
      if (!this.muted) say.push('De volta à rota');
      this.muted = false;
    } else if (!this.muted && fix.t - this.spoken >= OFF.repeat) {
      this.spoken = fix.t;
      say.push(this.phrase());
    }
    return say;
  }

  side() {
    if (this.rel === null) return null;
    const a = Math.abs(this.rel);
    if (a < 25) return 'ahead';
    if (a > 150) return 'behind';
    return this.rel < 0 ? 'left' : 'right';
  }

  phrase() {
    const m = this.d < 1000 ? `${Math.round(this.d / 10) * 10} metros` : `${(this.d / 1000).toFixed(1).replace('.', ',')} quilômetros`;
    return { left: `Rota à esquerda, ${m}`, right: `Rota à direita, ${m}`, ahead: `Rota à frente, ${m}`, behind: `Rota atrás de você, ${m}` }[this.side()] ?? `Você está a ${m} da rota`;
  }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function toGPX(rides) {
  const trk = rides.map((r) => `<trk><name>${esc(r.name)}</name>${r.segs.map((s) => `<trkseg>${s.map((p) => `<trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${Number.isFinite(p.ele) ? `<ele>${p.ele.toFixed(1)}</ele>` : ''}<time>${new Date(p.t).toISOString()}</time></trkpt>`).join('')}</trkseg>`).join('')}</trk>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Pedal" xmlns="http://www.topografix.com/GPX/1/1">${trk.join('')}</gpx>`;
}

export { esc };
