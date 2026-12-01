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
export function dewarpByEdges(img, top, bottom) {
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
