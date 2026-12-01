// 책 스캔 전용 처리: 펼친 두 쪽의 가운데(제본선) 찾기, 휜 쪽의 위·아래 테두리를 따라 펴기,
// 모서리 확장. scanic이 해 주는 원근 보정 위에 덧붙인다. DOM 없이 {width,height,data}만 다룬다.

import { lum } from './enhance.js';

export function createImage(w, h) {
  return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
}

function smooth(arr, r) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let s = 0, n = 0;
    for (let k = -r; k <= r; k++) {
      const j = i + k;
      if (j >= 0 && j < arr.length && !Number.isNaN(arr[j])) { s += arr[j]; n++; }
    }
    out[i] = n ? s / n : NaN;
  }
  return out;
}

// 펼친 책의 제본선은 위에서 아래까지 이어지는 좁은 그림자 골짜기다(양옆은 밝은 종이).
// 처음엔 35~65% 구간에서 가장 어두운 열을 골랐는데, 실제 사진 47장 시험에서 어두운 삽화·사진이 있는 쪽을
// 제본선으로 잘못 고른 경우가 다섯 번 있었다(113·114·119·123·125번). 그래서
//  1) 열마다 평균 대신 중앙값(삽화는 높이에 따라 들쭉날쭉, 제본선 그림자는 위아래로 고르게 어둡다)
//  2) 가장 어두운 곳 대신 양옆보다 얼마나 깊이 꺼졌는지(골짜기 깊이)
//  3) 가운데에서 멀수록 약간 깎기
// 로 고른다.
export function findSpine(img, from = 0.3, to = 0.7) {
  const { width: w, height: h, data } = img;
  const y0 = Math.floor(h * 0.05);
  const y1 = Math.ceil(h * 0.95);
  const ystep = Math.max(1, Math.floor((y1 - y0) / 240));
  const prof = new Float32Array(w);
  const col = [];
  for (let x = 0; x < w; x++) {
    col.length = 0;
    for (let y = y0; y < y1; y += ystep) {
      const i = (y * w + x) * 4;
      col.push(lum(data[i], data[i + 1], data[i + 2]));
    }
    col.sort((a, b) => a - b);
    prof[x] = col[col.length >> 1];
  }
  const sm = smooth(prof, Math.max(2, Math.round(w / 150)));
  const sorted = Array.from(sm).sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1] || 1;
  const W = Math.max(3, Math.round(w * 0.06));
  const x0 = Math.floor(w * from), x1 = Math.ceil(w * to);
  let best = -Infinity, at = Math.round(w / 2), bestDepth = 0;
  for (let x = x0; x < x1; x++) {
    let L = 0, R = 0;
    for (let k = Math.max(0, x - W); k < x; k++) if (sm[k] > L) L = sm[k];
    for (let k = x + 1; k <= Math.min(w - 1, x + W); k++) if (sm[k] > R) R = sm[k];
    const depth = Math.min(L, R) - sm[x];
    const score = depth - median * 0.25 * Math.abs(x / w - 0.5);
    if (score > best) { best = score; at = x; bestDepth = depth; }
  }
  const confidence = Math.max(0, bestDepth / median);
  // 골짜기가 거의 없으면(그림자 없는 평평한 펼침) 엉뚱한 곳보다 한가운데가 낫다.
  if (confidence < 0.04) return { x: Math.round(w / 2), ratio: 0.5, confidence };
  return { x: at, ratio: at / w, confidence };
}

export function cropImage(img, x0, y0, cw, ch) {
  const out = createImage(cw, ch);
  for (let y = 0; y < ch; y++) {
    const s = ((y + y0) * img.width + x0) * 4;
    out.data.set(img.data.subarray(s, s + cw * 4), y * cw * 4);
  }
  return out;
}

export function splitAt(img, x) {
  const xi = Math.max(1, Math.min(img.width - 1, Math.round(x)));
  return [cropImage(img, 0, 0, xi, img.height), cropImage(img, xi, 0, img.width - xi, img.height)];
}

// 검출한 사각형이 종이로 믿을 만한 모양인지 본다. 실제 책 사진 47장 시험에서 AI 검출은 확신도를 늘 1.0 가까이 내면서도
// 평행사변형처럼 찌그러지거나(29·30번) 가늘게 접힌(18번) 사각형을 낸 적이 있어, 확신도 대신 모양으로 거른다.
export function quadCheck(c, w, h) {
  const P = [c.topLeft, c.topRight, c.bottomRight, c.bottomLeft];
  const reasons = [];
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = P[i], b = P[(i + 1) % 4], d = P[(i + 2) % 4];
    const cross = (b.x - a.x) * (d.y - b.y) - (b.y - a.y) * (d.x - b.x);
    const s = Math.sign(cross);
    if (!s || (sign && s !== sign)) { reasons.push('볼록하지 않음'); break; }
    sign = s;
  }
  let area = 0;
  for (let i = 0; i < 4; i++) area += P[i].x * P[(i + 1) % 4].y - P[(i + 1) % 4].x * P[i].y;
  area = Math.abs(area) / 2;
  if (area < 0.12 * w * h) reasons.push('너무 작음');
  for (let i = 0; i < 4; i++) {
    const p = P[(i + 3) % 4], q = P[i], r = P[(i + 1) % 4];
    const v1x = p.x - q.x, v1y = p.y - q.y, v2x = r.x - q.x, v2y = r.y - q.y;
    const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1);
    const deg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    if (deg < 50 || deg > 130) { reasons.push('각이 너무 찌그러짐'); break; }
  }
  const len = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const r1 = len(P[0], P[1]) / (len(P[3], P[2]) || 1);
  const r2 = len(P[0], P[3]) / (len(P[1], P[2]) || 1);
  if (Math.min(r1, 1 / r1) < 0.45 || Math.min(r2, 1 / r2) < 0.45) reasons.push('마주 보는 변 길이 차이가 큼');
  const m = 0.05;
  if (P.some(p => p.x < -w * m || p.y < -h * m || p.x > w * (1 + m) || p.y > h * (1 + m))) reasons.push('사진 밖으로 나감');
  return { ok: reasons.length === 0, reasons, areaRatio: area / (w * h) };
}

// 종이 사각형이 가로로 넓으면 펼친 두 쪽으로 본다. 책 한 쪽은 보통 가로/세로 0.6~0.8이라
// 두 쪽이면 1.2~1.6이 된다. 1.15로 두었다가 세로로 긴 책의 펼친 면(112번, 약 1.1)을 한 쪽으로 오판해 1.0으로 낮췄다.
// 검출한 사각형의 네 변이 실제 종이 테두리인지 본다: 변을 따라 조금 안쪽과 바깥쪽의 밝기 차이(중앙값)를 잰다.
// AI 검출은 종이 테두리가 안 보이는 사진(쪽이 화면을 꽉 채운 스캔·캡처)에서 본문 한가운데를 가로지르는 사각형을
// 확신도 1.0으로 내기도 했다. 그런 변은 안팎이 모두 종이라 차이가 작다.
// gray: 밝기(0~255) 배열 w×h, c: 같은 좌표계의 모서리. 돌려주는 값: 변마다 [위, 오른쪽, 아래, 왼쪽] 밝기 차이,
// 변의 바깥이 화면 밖이라 잴 수 없으면 null(종이가 화면 가장자리까지 차 있음).
export function edgeSupport(gray, w, h, c) {
  const pts = [c.topLeft, c.topRight, c.bottomRight, c.bottomLeft];
  const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4, cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
  const off = Math.max(2, Math.round(Math.min(w, h) * 0.015));
  const patch = (x, y) => {
    const xi = Math.round(x), yi = Math.round(y);
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = xi + dx, yy = yi + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) { s += gray[yy * w + xx]; n++; }
    }
    return n ? s / n : 0;
  };
  const out = [];
  for (let k = 0; k < 4; k++) {
    const a = pts[k], b = pts[(k + 1) % 4];
    let nx = b.y - a.y, ny = -(b.x - a.x);
    const L = Math.hypot(nx, ny) || 1;
    nx /= L; ny /= L;
    if (((a.x + b.x) / 2 - cx) * nx + ((a.y + b.y) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; } // 바깥쪽을 향하게
    const diffs = [];
    let outside = 0, n = 0;
    for (let t = 0.1; t <= 0.901; t += 0.05) {
      const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
      const ox = x + nx * off, oy = y + ny * off;
      n++;
      if (ox < 1 || oy < 1 || ox > w - 2 || oy > h - 2) { outside++; continue; }
      diffs.push(Math.abs(patch(x - nx * off, y - ny * off) - patch(ox, oy)));
    }
    if (outside > n / 2 || !diffs.length) { out.push(null); continue; }
    diffs.sort((p, q) => p - q);
    out.push(diffs[diffs.length >> 1]);
  }
  return out;
}

export function guessLayout(c) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const w = d(c.topLeft, c.topRight) + d(c.bottomLeft, c.bottomRight);
  const h = d(c.topLeft, c.bottomLeft) + d(c.topRight, c.bottomRight);
  return w / h > 1.0 ? 'spread' : 'single';
}

// 위 두 모서리와 아래 두 모서리를 쪽의 세로 방향으로 frac만큼 바깥으로 민다.
// 휜 쪽은 테두리가 모서리를 이은 직선 밖으로 부풀어 나가기 때문에, 조금 넓게 잘라 와서 실제 테두리를 찾는다.
export function expandVertical(c, frac) {
  const push = (p, from) => ({ x: p.x + (p.x - from.x) * frac, y: p.y + (p.y - from.y) * frac });
  return {
    topLeft: push(c.topLeft, c.bottomLeft),
    topRight: push(c.topRight, c.bottomRight),
    bottomLeft: push(c.bottomLeft, c.topLeft),
    bottomRight: push(c.bottomRight, c.topRight),
  };
}

function percentile(values, p) {
  const s = Array.from(values).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

// 최소제곱 다항식 맞춤(x는 -1..1로 정규화). 두 번째 판에서 큰 이탈값을 빼고 다시 맞춘다.
export function robustPolyfit(xs, ys, deg) {
  let idx = xs.map((_, i) => i);
  let coef = null;
  for (let pass = 0; pass < 3; pass++) {
    coef = polyfit(idx.map(i => xs[i]), idx.map(i => ys[i]), deg);
    if (!coef) return null;
    const res = idx.map(i => ys[i] - evalPoly(coef, xs[i]));
    const sd = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length) || 1;
    const keep = idx.filter((_, k) => Math.abs(res[k]) <= 2.5 * sd);
    if (keep.length === idx.length || keep.length < deg + 3) break;
    idx = keep;
  }
  return coef;
}

function polyfit(xs, ys, deg) {
  const n = deg + 1;
  const A = Array.from({ length: n }, () => new Float64Array(n + 1));
  for (let k = 0; k < xs.length; k++) {
    const pw = [1];
    for (let j = 1; j < 2 * n; j++) pw[j] = pw[j - 1] * xs[k];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) A[r][c] += pw[r + c];
      A[r][n] += pw[r] * ys[k];
    }
  }
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    [A[col], A[piv]] = [A[piv], A[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let c = col; c <= n; c++) A[r][c] -= f * A[col][c];
    }
  }
  return A.map((row, i) => row[n] / row[i]);
}

export function evalPoly(coef, x) {
  let v = 0;
  for (let i = coef.length - 1; i >= 0; i--) v = v * x + coef[i];
  return v;
}

// 위·아래로 넓혀 잘라 온 쪽 이미지에서, 열마다 바탕(책상)이 끝나고 종이가 시작되는 줄을 찾는다.
// expandFrac은 expandVertical에 준 값. 테두리를 못 찾은 열은 원래 모서리 직선으로 되돌린다.
export function detectPageEdges(img, expandFrac) {
  const { width: w, height: h, data } = img;
  const defTop = (h * expandFrac) / (1 + 2 * expandFrac);
  const defBottom = h - defTop;
  const L = (x, y) => {
    const i = (y * w + x) * 4;
    return lum(data[i], data[i + 1], data[i + 2]);
  };
  // 종이 밝기 기준: 가운데 영역의 80번째 백분위(글자는 어두우니 위쪽 백분위가 종이다).
  const sample = [];
  for (let y = Math.floor(h * 0.35); y < h * 0.65; y += Math.max(1, Math.floor(h / 120)))
    for (let x = Math.floor(w * 0.2); x < w * 0.8; x += Math.max(1, Math.floor(w / 120))) sample.push(L(x, y));
  const paper = percentile(sample, 0.8);
  const isPaper = v => v > paper * 0.82;
  const run = Math.max(4, Math.round(h / 250));
  const limit = Math.floor(h * 0.3);
  const xstep = Math.max(1, Math.floor(w / 300));
  const xs = [], tops = [], bottoms = [];
  let foundT = 0, foundB = 0, bgSeenT = 0, bgSeenB = 0;
  for (let x = 1; x < w - 1; x += xstep) {
    const col = y => (L(x - 1, y) + L(x, y) + L(x + 1, y)) / 3;
    let t = NaN, b = NaN;
    if (!isPaper(col(0)) || !isPaper(col(1))) {
      bgSeenT++;
      for (let y = 0, c = 0; y < limit; y++) {
        c = isPaper(col(y)) ? c + 1 : 0;
        if (c >= run) { t = y - run + 1; break; }
      }
    }
    if (!isPaper(col(h - 1)) || !isPaper(col(h - 2))) {
      bgSeenB++;
      for (let y = h - 1, c = 0; y > h - 1 - limit; y--) {
        c = isPaper(col(y)) ? c + 1 : 0;
        if (c >= run) { b = y + run; break; }
      }
    }
    xs.push((2 * x) / (w - 1) - 1);
    tops.push(t);
    bottoms.push(b);
    if (!Number.isNaN(t)) foundT++;
    if (!Number.isNaN(b)) foundB++;
  }
  const fit = (vals, found, seen, def) => {
    // 열의 절반 이상에서 바탕이 보이고 그중 대부분에서 테두리를 찾았을 때만 믿는다.
    if (seen < xs.length * 0.5 || found < seen * 0.6) return { ok: false, f: () => def };
    const px = [], py = [];
    vals.forEach((v, i) => { if (!Number.isNaN(v)) { px.push(xs[i]); py.push(v); } });
    const coef = robustPolyfit(px, py, 4);
    if (!coef) return { ok: false, f: () => def };
    return { ok: true, f: xn => evalPoly(coef, xn) };
  };
  const T = fit(tops, foundT, bgSeenT, defTop);
  const B = fit(bottoms, foundB, bgSeenB, defBottom);
  const top = new Float32Array(w);
  const bottom = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const xn = (2 * x) / (w - 1) - 1;
    top[x] = Math.max(0, Math.min(h * 0.45, T.f(xn)));
    bottom[x] = Math.min(h, Math.max(h * 0.55, B.f(xn)));
  }
  return { top, bottom, okTop: T.ok, okBottom: B.ok };
}

// 열마다 [top, bottom] 구간을 출력 높이에 맞게 늘이거나 줄여 위·아래 테두리를 곧게 편다.
// fill([r,g,b])을 주면 사진 범위를 벗어난 곳을 그 색으로 칠한다(안 주면 맨 끝 줄을 늘인다 → 세로 줄무늬).
export function dewarpByEdges(img, top, bottom, fill = null) {
  const { width: w, height: h, data } = img;
  const spans = Array.from(top, (t, x) => bottom[x] - t);
  const outH = Math.max(2, Math.round(percentile(spans, 0.5)));
  const out = createImage(w, outH);
  const od = out.data;
  for (let x = 0; x < w; x++) {
    const t = top[x];
    const k = (bottom[x] - t) / outH;
    for (let y = 0; y < outH; y++) {
      const sy = t + (y + 0.5) * k - 0.5;
      if (fill && (sy < -0.5 || sy > h - 0.5)) {
        const o = (y * w + x) * 4;
        od[o] = fill[0]; od[o + 1] = fill[1]; od[o + 2] = fill[2]; od[o + 3] = 255;
        continue;
      }
      const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
      const y1 = Math.min(h - 1, y0 + 1);
      const f = Math.max(0, Math.min(1, sy - y0));
      const a = (y0 * w + x) * 4;
      const b = (y1 * w + x) * 4;
      const o = (y * w + x) * 4;
      od[o] = data[a] * (1 - f) + data[b] * f;
      od[o + 1] = data[a + 1] * (1 - f) + data[b + 1] * f;
      od[o + 2] = data[a + 2] * (1 - f) + data[b + 2] * f;
      od[o + 3] = 255;
    }
  }
  return out;
}

// ── 글자 줄을 따라 휜 쪽 펴기 ──
// 쪽 테두리가 안 보여도(쪽을 화면 가득 찍었거나 밑에 다른 쪽이 겹침) 본문 글자 줄은 곧아야 한다는 사실로 휨을 잰다.
// 모형: 편 쪽에서 높이 v인 점은 사진의 열 x에서 y = a(x) + b(x)·v 에 있다.
//  - 기울어짐은 a의 1차 항, 제본선 쪽으로 말려 들어간 휨은 a의 고차 항이다.
//  - 말린 부분은 카메라에서 멀어져 작게 찍히므로 위 줄과 아래 줄이 반대로 휜다(b(x) < 1).
// dewarpByEdges가 쓰는 '위·아래 곡선 사이를 선형으로 잇기'와 같은 꼴이라 위·아래 곡선만 만들어 넘기면 된다.

const LINE_W = 900; // 줄 찾기는 이 폭으로 줄인 회색 그림에서 한다

function grayDown(img, W) {
  const { width: w, height: h, data } = img;
  const s = Math.min(1, W / w);
  const gw = Math.max(1, Math.round(w * s)), gh = Math.max(1, Math.round(h * s));
  const g = new Float32Array(gw * gh), n = new Float32Array(gw * gh);
  for (let y = 0; y < h; y++) {
    const row = Math.min(gh - 1, Math.floor(y * s)) * gw;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, k = row + Math.min(gw - 1, Math.floor(x * s));
      g[k] += lum(data[i], data[i + 1], data[i + 2]);
      n[k]++;
    }
  }
  for (let k = 0; k < g.length; k++) g[k] /= n[k] || 1;
  return { g, w: gw, h: gh, s: gw / w };
}

// 국소 평균보다 확실히 어두운 화소 = 잉크. 조명이 기울어도 흔들리지 않는다.
function inkMask(g, w, h) {
  const r = Math.max(8, Math.round(w / 40));
  const W1 = w + 1, I = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += g[y * w + x]; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + row; }
  }
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const mean = (I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0]) / ((y1 - y0) * (x1 - x0));
      const v = g[y * w + x];
      if (v < mean * 0.82 && mean - v > 12) m[y * w + x] = 1;
    }
  }
  return m;
}

// 글자 줄 덩어리(span)를 찾는다. 가로로만 번지게 해서 낱말·글자 사이를 메우고(줄 사이는 그대로),
// 세로로 1px 깎아 위아래 줄이 획 끝으로 닿은 곳을 끊은 뒤, 가로로 긴 덩어리만 남긴다.
// 돌려주는 값: [{ xs, ys }] 원래 그림 좌표로, 덩어리 열마다 잉크의 가운데 높이.
export function findTextSpans(img) {
  const { g, w, h, s } = grayDown(img, LINE_W);
  const m = inkMask(g, w, h);
  const k = Math.max(6, Math.round(w / 45));
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let last = -1;
    for (let x = 0; x < w; x++) {
      if (!m[o + x]) continue;
      if (last >= 0 && x - last > 1 && x - last <= k) m.fill(1, o + last + 1, o + x);
      last = x;
    }
  }
  const e = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    e[p] = m[p] & m[p - w] & m[p + w];
  }
  const lab = new Int32Array(w * h), stack = new Int32Array(w * h), comps = [];
  for (let p = 0; p < w * h; p++) {
    if (!e[p] || lab[p]) continue;
    const id = comps.length + 1;
    let sp = 0, x0 = w, x1 = -1, y0 = h, y1 = -1, n = 0;
    stack[sp++] = p; lab[p] = id;
    while (sp) {
      const q = stack[--sp], x = q % w, y = (q - x) / w;
      n++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && e[q - 1] && !lab[q - 1]) { lab[q - 1] = id; stack[sp++] = q - 1; }
      if (x < w - 1 && e[q + 1] && !lab[q + 1]) { lab[q + 1] = id; stack[sp++] = q + 1; }
      if (y > 0 && e[q - w] && !lab[q - w]) { lab[q - w] = id; stack[sp++] = q - w; }
      if (y < h - 1 && e[q + w] && !lab[q + w]) { lab[q + w] = id; stack[sp++] = q + w; }
    }
    comps.push({ id, x0, x1, y0, y1, n });
  }
  // 가로로 긴가는 바운딩 상자 대신 열마다의 두께(화소 수 ÷ 폭)로 잰다. 기울어진 줄은 상자가 높아져 떨어져 나갔다.
  const minW = Math.max(30, w * 0.06);
  let cand = comps.filter(c => {
    const bw = c.x1 - c.x0 + 1, t = c.n / bw;
    return bw >= minW && bw >= t * 4 && t >= 2 && t <= h * 0.05;
  });
  // 두 줄이 붙은 덩어리나 그림 조각은 두께가 보통 줄보다 훨씬 두껍다. 가운데 높이가 열마다 튀므로 뺀다.
  const thick = cand.map(c => c.n / (c.x1 - c.x0 + 1)).sort((a, b) => a - b);
  const medT = thick.length ? thick[thick.length >> 1] : 0;
  cand = cand.filter(c => c.n / (c.x1 - c.x0 + 1) <= medT * 1.7);
  const step = Math.max(2, Math.round(w / 150));
  const spans = [];
  for (const c of cand) {
    const xs = [], ys = [];
    // 가로로 번진 끝부분 몇 칸은 빼고 잰다.
    for (let x = c.x0 + 2; x <= c.x1 - 2; x += step) {
      let sy = 0, cnt = 0;
      for (let y = c.y0; y <= c.y1; y++) if (lab[y * w + x] === c.id) { sy += y; cnt++; }
      if (cnt) { xs.push((x + 0.5) / s); ys.push((sy / cnt + 0.5) / s); }
    }
    if (xs.length >= 4) spans.push({ xs, ys, thick: c.n / (c.x1 - c.x0 + 1) / s });
  }
  return spans;
}

function solveLinear(A, r) {
  const n = r.length, M = A.map((row, i) => [...row, r[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let i = col + 1; i < n; i++) if (Math.abs(M[i][col]) > Math.abs(M[piv][col])) piv = i;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let i = 0; i < n; i++) {
      if (i === col) continue;
      const f = M[i][col] / M[col][col];
      if (f) for (let c = col; c <= n; c++) M[i][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// 다항식 값과 기울기. t가 [-1, 1] 밖이면 끝에서의 기울기로 곧게 잇는다(글자가 없는 여백에서 고차 항이 튀지 않게).
function polyAt(c, t) {
  const te = Math.max(-1, Math.min(1, t));
  let v = 0, d = 0;
  for (let i = c.length - 1; i >= 0; i--) { d = d * te + v; v = v * te + c[i]; }
  return v + d * (t - te);
}

// spans로 a(x), b(x)를 맞춘다. 덩어리마다 모르는 v(편 높이)가 하나씩 있다.
// a(0)=0, b(0)=1로 기준을 고정하면(v = 글자 범위 가운데 열에서의 높이) 나머지는 가우스–뉴턴으로 한꺼번에 푼다.
// 덩어리별 v는 서로 독립이라 슈어 보수로 소거해 작은 연립방정식(계수 개수만큼)만 푼다.
// (a·b와 v를 번갈아 푸는 방식은 수백 번 돌려도 수렴하지 않았다.)
// 돌려주는 값: { ok, a, b (열마다), rms(px), n(쓴 덩어리 수), cover(글자 폭 비율), vMin, vMax, why }
export function fitLineWarp(spans, w, h, { degA = 4, degB = 2 } = {}) {
  const bad = why => ({ ok: false, why, n: spans.length });
  if (spans.length < 5) return bad('글자 줄이 적다');
  let xmin = Infinity, xmax = -Infinity;
  for (const sp of spans) { xmin = Math.min(xmin, sp.xs[0]); xmax = Math.max(xmax, sp.xs[sp.xs.length - 1]); }
  const cover = (xmax - xmin) / w;
  if (cover < 0.4) return bad('글자가 쪽 폭의 일부에만 있다');
  const xc = (xmin + xmax) / 2, xr = (xmax - xmin) / 2;
  const T = spans.map(sp => sp.xs.map(x => (x - xc) / xr));
  const v = spans.map(sp => sp.ys.reduce((s, y) => s + y, 0) / sp.ys.length);
  const vs = [...v].sort((a, b) => a - b);
  // 줄이 위아래로 넓게 퍼져 있어야 b(x)를 잴 수 있다. 아니면 b = 1(기울기·휨만).
  const dB = vs[vs.length - 1] - vs[0] > h * 0.25 ? degB : 0;
  const P = degA + dB; // 미지 계수: a의 1..degA차, b의 1..dB차
  const al = new Array(degA + 1).fill(0), be = new Array(dB + 1).fill(0);
  be[0] = 1;
  const resid = (j, k) => spans[j].ys[k] - polyAt(al, T[j][k]) - polyAt(be, T[j][k]) * v[j];
  const spanRms = j => { let s2 = 0; for (let k = 0; k < T[j].length; k++) { const d = resid(j, k); s2 += d * d; } return Math.sqrt(s2 / T[j].length); };
  let use = spans.map((_, j) => j);
  const J = new Float64Array(P);
  for (let round = 0; round < 3; round++) {
    for (let it = 0; it < 30; it++) {
      const U = Array.from({ length: P }, () => new Float64Array(P)), g = new Float64Array(P);
      let maxStep = 0;
      const Wj = [], Vj = [], gv = [];
      for (const j of use) {
        const Wc = new Float64Array(P);
        let V = 0, gj = 0;
        const ts = T[j];
        for (let k = 0; k < ts.length; k++) {
          const t = ts[k], r = resid(j, k), bt = polyAt(be, t);
          // r = y − a(t) − b(t)·v 의 계수별 기울기(부호를 뺀 값)
          let p = t;
          for (let i = 0; i < degA; i++) { J[i] = p; p *= t; }
          p = t * v[j];
          for (let i = 0; i < dB; i++) { J[degA + i] = p; p *= t; }
          for (let a = 0; a < P; a++) { g[a] += J[a] * r; Wc[a] += J[a] * bt; for (let b = 0; b <= a; b++) U[a][b] += J[a] * J[b]; }
          V += bt * bt;
          gj += bt * r;
        }
        Wj.push(Wc); Vj.push(V); gv.push(gj);
      }
      // 슈어 보수: (U − W V⁻¹ Wᵀ) dθ = g − W V⁻¹ gv
      const S = Array.from({ length: P }, (_, a) => Array.from({ length: P }, (_, b) => (b <= a ? U[a][b] : U[b][a])));
      const rhs = Array.from(g);
      Wj.forEach((Wc, q) => {
        const iv = 1 / Vj[q];
        for (let a = 0; a < P; a++) { rhs[a] -= Wc[a] * iv * gv[q]; for (let b = 0; b < P; b++) S[a][b] -= Wc[a] * iv * Wc[b]; }
      });
      for (let a = 0; a < P; a++) S[a][a] += 1e-9 * (S[a][a] + 1); // 수치 안정용 아주 작은 감쇠
      const d = P ? solveLinear(S, rhs) : [];
      if (!d) return bad('풀 수 없다');
      for (let i = 0; i < degA; i++) al[i + 1] += d[i];
      for (let i = 0; i < dB; i++) be[i + 1] += d[degA + i];
      use.forEach((j, q) => {
        let wd = 0;
        for (let a = 0; a < P; a++) wd += Wj[q][a] * d[a];
        const dv = (gv[q] - wd) / Vj[q];
        v[j] += dv;
        maxStep = Math.max(maxStep, Math.abs(dv));
      });
      if (maxStep < 1e-3 * (h / 1000)) break;
    }
    if (!(polyAt(be, -1) > 0.5 && polyAt(be, 1) > 0.5)) return bad('모형이 뒤집혔다');
    const rmsJ = use.map(spanRms);
    const med = [...rmsJ].sort((a, b) => a - b)[rmsJ.length >> 1];
    const lim = Math.max(3 * med, h * 0.002);
    const keep = use.filter((_, i) => rmsJ[i] <= lim);
    if (keep.length === use.length) break;
    if (keep.length < 5) return bad('맞는 줄이 적다');
    use = keep;
  }
  let s2 = 0, cnt = 0;
  for (const j of use) for (let k = 0; k < T[j].length; k++) { const d = resid(j, k); s2 += d * d; cnt++; }
  const rms = Math.sqrt(s2 / cnt);
  const a = new Float32Array(w), b = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const t = (x + 0.5 - xc) / xr;
    a[x] = polyAt(al, t);
    b[x] = Math.max(0.6, Math.min(1.4, polyAt(be, t)));
  }
  const vUse = use.map(j => v[j]);
  const thickU = use.map(j => spans[j].thick || 0).sort((p, q) => p - q);
  const len = use.reduce((s, j) => s + spans[j].xs[spans[j].xs.length - 1] - spans[j].xs[0], 0) / w;
  const thick = thickU[thickU.length >> 1];
  // 본문 쪽이라고 믿을 조건(실사진 21장으로 정함): 판화·포스터·풍경·장식·세로쓰기 쪽은 덩어리가 적거나 짧거나
  // 모형에서 크게 벗어났다(잔차 ÷ 글자 두께 0.44~0.74). 본문 쪽은 0.11~0.35였다.
  const info = { rms, n: use.length, cover, len, thick };
  if (use.length < 8) return { ...info, ok: false, why: '글자 줄이 적다' };
  if (len < 3) return { ...info, ok: false, why: '글자 줄이 짧다' };
  if (rms > 0.45 * thick) return { ...info, ok: false, why: '글자 줄이 고르지 않다' };
  return { ok: true, a, b, ...info, vMin: Math.min(...vUse), vMax: Math.max(...vUse) };
}

// 종이 색: 가운데 영역에서 밝은 쪽(85번째 백분위) 화소들의 평균.
export function paperColor(img) {
  const { width: w, height: h, data } = img;
  const px = [];
  const st = Math.max(1, Math.floor(Math.min(w, h) / 80));
  for (let y = Math.floor(h * 0.2); y < h * 0.8; y += st) for (let x = Math.floor(w * 0.2); x < w * 0.8; x += st) {
    const i = (y * w + x) * 4;
    px.push([lum(data[i], data[i + 1], data[i + 2]), data[i], data[i + 1], data[i + 2]]);
  }
  if (!px.length) return [255, 255, 255];
  px.sort((p, q) => p[0] - q[0]);
  const from = Math.floor(px.length * 0.8), to = Math.max(from + 1, Math.floor(px.length * 0.9));
  const c = [0, 0, 0];
  for (let i = from; i < to; i++) for (let k = 0; k < 3; k++) c[k] += px[i][k + 1];
  return c.map(v => Math.round(v / (to - from)));
}

// 글자 줄로 위·아래 곡선을 만든다. 실패하면 { ok:false }(부르는 쪽이 테두리 방식으로 넘어간다).
// 펴낸 쪽의 위·아래 끝(v 범위):
//  - 쪽 테두리를 찾았고 그 곡선이 모형의 '한 줄'(v가 거의 일정)과 맞으면 테두리에 맞춘다.
//    테두리 검출은 그림 테나 제목 띠를 테두리로 잡기도 해서(실사진 10·12번), 맞지 않으면 버린다.
//  - 아니면 원래 모서리(양 끝 열)에 맞춘다.
//  - 글자 줄이 잘려 나가지 않게 넓히되, 가운데가 사진 밖으로 나가지 않게 한다. 그래도 밖으로 나간 곳은 종이색으로 칠한다(fill).
export function lineWarpEdges(img, expandFrac) {
  const { width: w, height: h } = img;
  const spans = findTextSpans(img);
  const fit = fitLineWarp(spans, w, h);
  const edges = detectPageEdges(img, expandFrac);
  if (!fit.ok) return { ok: false, why: fit.why, edges, fit };
  const { a, b } = fit;
  const toV = (y, x) => (y - a[x]) / b[x];
  const ends = [Math.min(w - 1, Math.round(w * 0.02)), Math.max(0, Math.round(w * 0.98) - 1)];
  const defTop = (h * expandFrac) / (1 + 2 * expandFrac), defBottom = h - defTop;
  const vAlong = curve => {
    const vals = [];
    for (let x = 0; x < w; x += Math.max(1, Math.floor(w / 200))) vals.push(curve(x));
    return { mid: percentile(vals, 0.5), spread: percentile(vals, 0.9) - percentile(vals, 0.1) };
  };
  const pick = (ok, curve, def) => {
    if (ok) {
      const e = vAlong(x => toV(curve[x], x));
      if (e.spread < h * 0.02) return e.mid;
    }
    return (toV(def, ends[0]) + toV(def, ends[1])) / 2;
  };
  let v0 = pick(edges.okTop, edges.top, defTop);
  let v1 = pick(edges.okBottom, edges.bottom, defBottom);
  // 맨 위·아래 글자 줄은 가운데선에서 글자 두께의 1.5배까지 담는다(쪽 높이 2%로 넓혔더니 아래 책 단면이 딸려 들어왔다).
  v0 = Math.max(Math.min(v0, fit.vMin - fit.thick * 1.5), vAlong(x => toV(0, x)).mid);
  v1 = Math.min(Math.max(v1, fit.vMax + fit.thick * 1.5), vAlong(x => toV(h - 1, x)).mid);
  const top = new Float32Array(w), bottom = new Float32Array(w);
  let maxShift = 0;
  for (let x = 0; x < w; x++) {
    top[x] = a[x] + b[x] * v0;
    bottom[x] = a[x] + b[x] * v1;
    maxShift = Math.max(maxShift, Math.abs(top[x] - v0), Math.abs(bottom[x] - v1));
  }
  // 모형이 쪽 높이의 15% 넘게 밀어야 한다면 무언가 잘못 잡은 것이다.
  if (maxShift > h * 0.15 || !(v1 - v0 > h * 0.5)) return { ok: false, why: '휨이 지나치게 크다', edges, fit };
  return { ok: true, top, bottom, fill: paperColor(img), edges, fit, maxShift };
}
