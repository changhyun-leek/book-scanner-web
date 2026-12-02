// 스캔한 쪽을 읽기 좋게 다듬는 필터. DOM 없이 {width, height, data} 객체만 다루므로 Node 테스트에서도 돈다.

export function lum(r, g, b) {
  return (r * 299 + g * 587 + b * 114) / 1000;
}

// 종이 바탕 밝기를 추정한다. 블록마다 가장 밝은 값을 잡고(글자는 어두우니 빠진다),
// 넓게 퍼뜨려 그림·사진 같은 어두운 덩어리를 메운 뒤 흐리게 한다.
export function estimateBackground(img, block) {
  const { width: w, height: h, data } = img;
  const B = block || Math.max(8, Math.round(Math.max(w, h) / 96));
  const bw = Math.ceil(w / B);
  const bh = Math.ceil(h / B);
  let small = new Float32Array(bw * bh);
  const step = B >= 16 ? 2 : 1;
  for (let by = 0; by < bh; by++) {
    const y1 = Math.min(h, (by + 1) * B);
    for (let bx = 0; bx < bw; bx++) {
      const x1 = Math.min(w, (bx + 1) * B);
      let m = 0;
      for (let y = by * B; y < y1; y += step) {
        let i = (y * w + bx * B) * 4;
        for (let x = bx * B; x < x1; x += step, i += 4 * step) {
          const v = lum(data[i], data[i + 1], data[i + 2]);
          if (v > m) m = v;
        }
      }
      small[by * bw + bx] = m;
    }
  }
  // 3x3 최댓값 필터 두 번: 블록 하나보다 큰 그림 영역 안쪽도 바탕값으로 메운다.
  for (let pass = 0; pass < 2; pass++) small = maxFilter3(small, bw, bh);
  for (let pass = 0; pass < 2; pass++) small = boxBlur(small, bw, bh, 2);
  return { small, bw, bh, B };
}

function maxFilter3(src, w, h) {
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = src[yy * w + xx];
          if (v > m) m = v;
        }
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

export function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < w) { s += src[y * w + xx]; n++; }
      }
      tmp[y * w + x] = s / n;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy >= 0 && yy < h) { s += tmp[yy * w + x]; n++; }
      }
      out[y * w + x] = s / n;
    }
  }
  return out;
}

// 블록(또는 셀) 중심 기준 쌍선형 보간으로 한 줄을 채운다. grid: {small, bw, bh, B}
function gridRow(grid, y, w, out) {
  const { small, bw, bh, B } = grid;
  let fy = (y + 0.5) / B - 0.5;
  if (fy < 0) fy = 0;
  if (fy > bh - 1) fy = bh - 1;
  const y0 = Math.floor(fy);
  const y1 = Math.min(bh - 1, y0 + 1);
  const ty = fy - y0;
  for (let x = 0; x < w; x++) {
    let fx = (x + 0.5) / B - 0.5;
    if (fx < 0) fx = 0;
    if (fx > bw - 1) fx = bw - 1;
    const x0 = Math.floor(fx);
    const x1 = Math.min(bw - 1, x0 + 1);
    const tx = fx - x0;
    const a = small[y0 * bw + x0] * (1 - tx) + small[y0 * bw + x1] * tx;
    const b = small[y1 * bw + x0] * (1 - tx) + small[y1 * bw + x1] * tx;
    out[x] = a * (1 - ty) + b * ty;
  }
}

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

// 바탕을 고르게 편 밝기 히스토그램에서 오츠 임계값을 구한다.
export function otsu(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; t = i; }
  }
  return t;
}

// 새 쪽의 기본값은 '자동'이다. 글자만 있는 쪽은 흑백, 사진·컬러 도판이 있는 쪽은 그 부분만 컬러로 살린다.
export const FILTERS = {
  auto: '자동',
  bw: '흑백',
  gray: '회색',
  color: '컬러 문서',
  original: '원본',
};

// 자동 판정 결과(page.autoKind)를 화면에 보일 이름
export const AUTO_KINDS = {
  text: '흑백',
  mixed: '흑백 + 그림 보존',
  photo: '컬러',
};

// 종이 색을 흰색으로 맞추는 채널별 배율(화이트 밸런스). 바탕만큼 밝은 화소를 종이로 보고 채널별 평균을 잰다.
// 이게 없으면 누렇게 바랜 옛 책이 밝기만 올라가 주황색으로 짙어졌다(실제 사진 43·53번).
function paperBalance(img, bg) {
  const { width: w, height: h, data } = img;
  const row = new Float32Array(w);
  let sr = 0, sg = 0, sb = 0, n = 0;
  for (let y = 0; y < h; y += 4) {
    gridRow(bg, y, w, row);
    for (let x = 0; x < w; x += 4) {
      const i = (y * w + x) * 4;
      if (lum(data[i], data[i + 1], data[i + 2]) >= row[x] * 0.9) { sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; n++; }
    }
  }
  if (n <= 50) return [1, 1, 1];
  const L = lum(sr, sg, sb);
  const f = v => Math.max(0.7, Math.min(1.6, L / Math.max(v, 1)));
  return [f(sr), f(sg), f(sb)];
}

const gainOf = bgv => Math.min(3, 255 / Math.max(bgv, 40));

// ---------- 자동 판정 ----------
// 바탕으로 나눈 밝기(N)와 화이트 밸런스를 맞춘 채도로 블록마다 셈을 한다.
//  - 글자 블록: 대부분이 종이이고, 획 경계가 촘촘해 밝기가 2px 사이에 크게 바뀌는 곳(경계)이 많다.
//    흐리게 찍혀 획이 회색으로 번져도 경계 비율은 20~50%로 남는다(합성 시험에서 확인).
//  - 사진·회색 도판 블록: 중간 밝기가 깔리고 종이가 적으며, 계조가 부드러워 경계가 드물다.
//    밝기는 블록마다 그 블록의 종이 밝기에 대한 비율로 잰다(조명이 고르지 않은 실사진 46·14번에서
//    고정 기준(215)으로 재니 그늘진 글자 블록이 그림으로 오판됐다).
//  - 컬러 도판 블록: 채도가 높은 화소가 많고 경계가 드물다. 형광펜은 밝아서(N>=185) 세지 않는다
//    → 형광펜 친 글자 쪽은 흑백. 색 글자(파란 제목 등)는 경계가 많아 흑백으로 간다(OCR에 유리).
// 그림 블록이 이어진 덩어리(4블록 이상)만 남기고, 쪽 테두리에 붙은 얇은 띠(책상·그림자)는 버린다.
export const AUTO = {
  blocksAcross: 48, // 긴 변을 몇 블록으로 나눌지
  picMid: 0.25, // 블록의 중간 밝기 비율이 이 이상이고
  picPaper: 0.4, // 종이(블록 종이 밝기의 85% 이상) 비율이 이 미만이고
  paperFloor: 0.95, // 경계가 드문 블록의 종이 기준은 쪽 종이 밝기의 이 배 아래로 잡지 않는다
  picEdge: 0.15, // 경계 비율이 이 미만이면 그림 블록
  picInk: 0.6, // 어두운+중간 비율이 이 이상이고 경계가 inkEdge 미만이어도 그림 블록(검은 바탕 사진)
  inkEdge: 0.25,
  colorS: 0.25, // 채도 기준 (max-min)/max
  colorFrac: 0.1, // 블록의 컬러 화소 비율
  colorEdge: 0.3,
  colorPaper: 0.6, // 종이가 이만큼 넘는 블록의 컬러는 그림이 아니라 색 잉크(빨간 펜·색 인쇄 글자)로 본다
  textEdge: 0.08, // 이 이상이면 글자가 있는 블록으로 센다(쪽 전체 사진 판정용)
  minComponent: 4, // 그림 덩어리 최소 블록 수
  photoArea: 0.25, // 그림이 쪽의 이만큼 넘고
  photoText: 0.08, // 그림 밖 글자 블록이 쪽의 이만큼도 안 되면 쪽 전체를 컬러로
};

export function analyzeBlocks(img, bg, bal, withStats = false) {
  const { width: w, height: h, data } = img;
  const B = Math.max(8, Math.round(Math.max(w, h) / AUTO.blocksAcross));
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B);
  const nb = bw * bh;
  const cnt = new Uint32Array(nb), mid = new Uint32Array(nb), dark = new Uint32Array(nb), col = new Uint32Array(nb);
  const paper = new Uint32Array(nb), edge = new Uint32Array(nb);
  const hist = new Uint16Array(nb * 64);
  const row = new Float32Array(w);
  const [fr, fg, fb] = bal;
  // 1차: ST px 간격으로 N(바탕으로 나눈 밝기)을 뽑아 두고, 블록마다 밝기 히스토그램과 컬러 화소를 센다.
  // 간격은 해상도에 비례시킨다(긴 변 약 600칸). 고정 2px이면 같은 쪽을 2배 해상도로 찍었을 때 획 경계가 덜 세어져
  // 판정이 바뀌었다(실사진을 2배로 키워 시험: 흑백 → 혼합·컬러). 아이폰 사진(긴 변 2000~4000px)에서도 같은 기준이 되게 한다.
  const ST = Math.max(2, Math.round(Math.max(w, h) / 600));
  const sw = Math.ceil(w / ST), sh = Math.ceil(h / ST);
  const Ns = new Uint8ClampedArray(sw * sh);
  for (let sy = 0; sy < sh; sy++) {
    const y = sy * ST;
    gridRow(bg, y, w, row);
    const by = (y / B) | 0;
    for (let sx = 0; sx < sw; sx++) {
      const x = sx * ST;
      const i = (y * w + x) * 4;
      const g = gainOf(row[x]);
      const r = data[i] * g * fr, gg = data[i + 1] * g * fg, b = data[i + 2] * g * fb;
      const N = lum(r, gg, b);
      Ns[sy * sw + sx] = N;
      const k = by * bw + ((x / B) | 0);
      cnt[k]++;
      hist[k * 64 + (Ns[sy * sw + sx] >> 2)]++;
      const mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b);
      const mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
      if (mx > 50 && N < 185 && (mx - mn) / mx >= AUTO.colorS) col[k]++;
    }
  }
  // 블록의 종이 밝기 P = 상위 5% 밝기.
  const P = new Float32Array(nb);
  for (let k = 0; k < nb; k++) {
    const n = cnt[k];
    let acc = 0, bin = 63;
    for (; bin > 0; bin--) { acc += hist[k * 64 + bin]; if (acc >= n * 0.05) break; }
    P[k] = bin * 4 + 2;
  }
  const sortedP = Array.from(P).sort((a, b) => a - b);
  const pagePaper = sortedP[Math.floor(sortedP.length * 0.75)] || 255;
  // 2차: 이웃 표본 사이 큰 밝기 변화(획 경계)를 센다. 문턱은 블록 밝기에 비례(어두운 그늘 속 글자도 세어지게).
  for (let sy = 0; sy < sh; sy++) {
    const by = ((sy * ST) / B) | 0;
    for (let sx = 0; sx < sw; sx++) {
      const k = by * bw + (((sx * ST) / B) | 0);
      const N = Ns[sy * sw + sx];
      const thr = Math.max(25, Math.max(P[k], pagePaper * 0.5) * 0.2);
      if ((sx > 0 && Math.abs(N - Ns[sy * sw + sx - 1]) > thr) || (sy > 0 && Math.abs(N - Ns[(sy - 1) * sw + sx]) > thr)) edge[k]++;
    }
  }
  // 종이 기준 R: 획 경계가 있는 블록(글자가 있을 법한 곳)은 그 블록의 P로 잰다. 조명이 고르지 않아 바탕 정규화가
  // 종이를 덜 밝힌 곳(실사진 46·14번 그늘)에서도 글자 블록은 대부분이 P 가까이(종이)에 있기 때문이다.
  // 경계가 드문 블록은 쪽 종이 밝기로 잰다. 사진은 계조가 부드러워 블록 안 밝기 폭이 좁아서, 자기 P로 재면 종이로 세어진다.
  const R = new Float32Array(nb);
  for (let k = 0; k < nb; k++) {
    const e = edge[k] / (cnt[k] || 1);
    R[k] = e >= AUTO.textEdge ? Math.max(P[k], pagePaper * 0.5) : Math.max(P[k], pagePaper * AUTO.paperFloor);
  }
  // 3차: 블록 기준 R에 대한 상대 밝기로 어두움·중간·종이를 나눈다.
  for (let sy = 0; sy < sh; sy++) {
    const by = ((sy * ST) / B) | 0;
    for (let sx = 0; sx < sw; sx++) {
      const k = by * bw + (((sx * ST) / B) | 0);
      const ref = R[k];
      const N = Ns[sy * sw + sx];
      if (N < ref * 0.35) dark[k]++;
      else if (N < ref * 0.85) mid[k]++;
      else paper[k]++;
    }
  }
  const pic = new Uint8Array(nb); // 1 = 회색 그림, 2 = 컬러 그림
  const text = new Uint8Array(nb);
  for (let k = 0; k < nb; k++) {
    const n = cnt[k] || 1;
    const m = mid[k] / n, d = dark[k] / n, c = col[k] / n, p = paper[k] / n, e = edge[k] / n;
    // 빨간 펜 동그라미가 블록의 10%를 넘으면 컬러 그림으로 세어져, 둘레에 회색 네모가 생기고 동그라미 일부만 빨갛게 남았다(실사진 20번).
    // 펜 획 블록은 대부분 종이(20번 중앙값 76%), 컬러 사진 블록은 종이가 적다(38번 10%, 11번 19%).
    if (c >= AUTO.colorFrac && e < AUTO.colorEdge && p < AUTO.colorPaper) pic[k] = 2;
    else if ((m >= AUTO.picMid && p < AUTO.picPaper && e < AUTO.picEdge) || (m + d >= AUTO.picInk && e < AUTO.inkEdge)) pic[k] = 1;
    if (e >= AUTO.textEdge) text[k] = 1;
  }
  // 사진 속 경계가 많은 곳(머리카락·나뭇잎)이 구멍으로 남지 않게: 이웃 8칸 중 5칸 이상이 그림이면 그림으로.
  for (let pass = 0; pass < 2; pass++) {
    const src = pic.slice();
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const k = y * bw + x;
      if (src[k]) continue;
      let on = 0, colr = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((dx || dy) && xx >= 0 && yy >= 0 && xx < bw && yy < bh && src[yy * bw + xx]) { on++; if (src[yy * bw + xx] === 2) colr++; }
      }
      if (on >= 5) pic[k] = colr * 2 >= on ? 2 : 1;
    }
  }
  const out = { pic, text, bw, bh, B };
  if (withStats) {
    out.stats = Array.from(pic, (_, k) => {
      const n = cnt[k] || 1;
      return [mid[k] / n, paper[k] / n, dark[k] / n, edge[k] / n, col[k] / n].map(v => Math.round(v * 100));
    });
  }
  return out;
}

// 그림 블록 덩어리를 고르고, 덩어리마다 둘레 1블록을 더한 마스크를 만든다.
export function pictureMask(blocks) {
  const { pic, bw, bh } = blocks;
  const label = new Int32Array(bw * bh).fill(-1);
  const keep = new Uint8Array(bw * bh);
  const stack = [];
  let kept = 0, color = false;
  for (let s = 0; s < pic.length; s++) {
    if (!pic[s] || label[s] >= 0) continue;
    const cells = [];
    label[s] = s;
    stack.push(s);
    let x0 = bw, x1 = -1, y0 = bh, y1 = -1, hasColor = false;
    while (stack.length) {
      const k = stack.pop();
      cells.push(k);
      const x = k % bw, y = (k / bw) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (pic[k] === 2) hasColor = true;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((dx || dy) && xx >= 0 && yy >= 0 && xx < bw && yy < bh) {
          const j = yy * bw + xx;
          if (pic[j] && label[j] < 0) { label[j] = s; stack.push(j); }
        }
      }
    }
    if (cells.length < AUTO.minComponent) continue;
    // 테두리에 붙은 얇은 띠(두께 2블록 이하)는 책상·제본선 그림자이지 그림이 아니다.
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    const touchesX = x0 === 0 || x1 === bw - 1, touchesY = y0 === 0 || y1 === bh - 1;
    if ((touchesX && cw <= 2) || (touchesY && ch <= 2)) continue;
    for (const k of cells) keep[k] = 1;
    kept += cells.length;
    if (hasColor) color = true;
  }
  // 둘레 1블록 넓히기(그림 가장자리가 흑백으로 깎이지 않게)
  const grown = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    let on = 0;
    for (let dy = -1; dy <= 1 && !on; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < bw && yy < bh && keep[yy * bw + xx]) { on = 1; break; }
    }
    grown[y * bw + x] = on;
  }
  let textOut = 0;
  if (blocks.text) for (let k = 0; k < grown.length; k++) if (!grown[k] && blocks.text[k]) textOut++;
  return { mask: grown, area: kept / (bw * bh), textOutside: textOut / (bw * bh), color };
}

// 쪽 테두리에 붙은 어두운 띠(잘라 낸 가장자리에 남은 책상, 쪽 가장자리 그림자)를 찾는다.
// N(바탕으로 나눈 밝기)을 낮은 해상도로 줄여, 테두리에서 시작해 바깥 띠(7%) 안에서만 퍼지는 어두운 덩어리 중
// 테두리를 따라 길게(12% 이상) 붙은 것만 고른다. 쪽 번호·머리말은 테두리와 떨어져 있어 걸리지 않는다.
export function borderJunk(N, w, h) {
  const f = Math.max(1, Math.ceil(Math.max(w, h) / 400));
  const cw = Math.ceil(w / f), ch = Math.ceil(h / f);
  const L = new Float32Array(cw * ch);
  const n = new Uint16Array(cw * ch);
  const st = Math.min(2, f);
  for (let y = 0; y < h; y += st) {
    const cy = (y / f) | 0;
    for (let x = 0; x < w; x += st) {
      const k = cy * cw + ((x / f) | 0);
      L[k] += N[y * w + x];
      n[k]++;
    }
  }
  for (let k = 0; k < L.length; k++) L[k] /= n[k] || 1;
  const bandX = Math.max(2, Math.round(cw * 0.07)), bandY = Math.max(2, Math.round(ch * 0.07));
  const inBand = (x, y) => x < bandX || y < bandY || x >= cw - bandX || y >= ch - bandY;
  const dark = k => L[k] < 120;
  const seen = new Uint8Array(cw * ch);
  const junk = new Uint8Array(cw * ch);
  const seeds = [];
  for (let x = 0; x < cw; x++) seeds.push(x, (ch - 1) * cw + x);
  for (let y = 0; y < ch; y++) seeds.push(y * cw, y * cw + cw - 1);
  let any = false;
  for (const s of seeds) {
    if (seen[s] || !dark(s)) continue;
    const cells = [];
    const stack = [s];
    seen[s] = 1;
    let top = [cw, -1], bot = [cw, -1], lef = [ch, -1], rig = [ch, -1];
    while (stack.length) {
      const k = stack.pop();
      cells.push(k);
      const x = k % cw, y = (k / cw) | 0;
      if (y === 0) { top[0] = Math.min(top[0], x); top[1] = Math.max(top[1], x); }
      if (y === ch - 1) { bot[0] = Math.min(bot[0], x); bot[1] = Math.max(bot[1], x); }
      if (x === 0) { lef[0] = Math.min(lef[0], y); lef[1] = Math.max(lef[1], y); }
      if (x === cw - 1) { rig[0] = Math.min(rig[0], y); rig[1] = Math.max(rig[1], y); }
      const nb = [x > 0 ? k - 1 : -1, x < cw - 1 ? k + 1 : -1, y > 0 ? k - cw : -1, y < ch - 1 ? k + cw : -1];
      for (const j of nb) {
        if (j < 0 || seen[j] || !dark(j)) continue;
        const jx = j % cw, jy = (j / cw) | 0;
        if (!inBand(jx, jy)) continue;
        seen[j] = 1;
        stack.push(j);
      }
    }
    const span = Math.max(top[1] - top[0], bot[1] - bot[0]) / cw;
    const spanV = Math.max(lef[1] - lef[0], rig[1] - rig[0]) / ch;
    if (Math.max(span, spanV) >= 0.12) {
      for (const k of cells) junk[k] = 1;
      any = true;
    }
  }
  if (!any) return null;
  // 가장자리 한 칸 더 덮기(띠의 경계가 회색 줄로 남지 않게)
  const grown = new Uint8Array(junk);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (junk[y * cw + x]) continue;
    if ((x > 0 && junk[y * cw + x - 1]) || (x < cw - 1 && junk[y * cw + x + 1]) ||
      (y > 0 && junk[(y - 1) * cw + x]) || (y < ch - 1 && junk[(y + 1) * cw + x])) {
      if (inBand(x, y)) grown[y * cw + x] = 1;
    }
  }
  return { cells: grown, cw, ch, f };
}

// 흑백 임계값: Wolf–Jolion(2004). 이동 창(반지름은 긴 변의 0.8%)의 평균 m·표준편차 s와 쪽 전체의 잉크 밝기 M,
// 가장 큰 국소 표준편차 R로 t = m − k(1 − s/R)(m − M)을 정한다. 처음 쓴 사우볼라(t = m(1 + k(s/128 − 1)))는
// 대비를 128로 고정해, 잉크와 종이가 60단계밖에 차이 나지 않는 바랜 인쇄(실사진 24번)에서 가는 가로획·세리프를 종이로 날렸다.
// M은 어두운 쪽 0.5% 밝기로 재되, 쪽 대비가 minContrast보다 작다고는 보지 않는다(빈 쪽 종이 결이 글자로 커지지 않게).
// 임계값 ±(128/slope) 사이는 부드럽게 이어 획 가장자리를 계단 없이 둔다.
export const BINARIZE = { k: 0.5, lo: 90, hi: 238, slope: 8, minContrast: 85, minR: 32 };

export const binarizeRadius = (w, h) => Math.max(7, Math.round(Math.max(w, h) * 0.008));

// 이동 창 평균·표준편차를 줄마다 onRow(y, m, s)로 넘긴다. step>1이면 그 간격의 줄·칸만 계산한다(전역 통계용).
function windowRows(N, w, h, r, step, onRow) {
  const col = new Float64Array(w), colSq = new Float64Array(w);
  const sum = new Float64Array(w + 1), sumSq = new Float64Array(w + 1);
  const m = new Float32Array(w), sd = new Float32Array(w);
  for (let y = 0; y < Math.min(h, r + 1); y++) {
    for (let x = 0; x < w; x++) { const v = N[y * w + x]; col[x] += v; colSq[x] += v * v; }
  }
  for (let y = 0; y < h; y++) {
    if (y % step === 0) {
      const wh = Math.min(h, y + r + 1) - Math.max(0, y - r);
      for (let x = 0; x < w; x++) { sum[x + 1] = sum[x] + col[x]; sumSq[x + 1] = sumSq[x] + colSq[x]; }
      for (let x = 0; x < w; x += step) {
        const l = x - r < 0 ? 0 : x - r, rr = x + r + 1 > w ? w : x + r + 1;
        const inv = 1 / ((rr - l) * wh);
        const mm = (sum[rr] - sum[l]) * inv;
        const vr = (sumSq[rr] - sumSq[l]) * inv - mm * mm;
        m[x] = mm;
        sd[x] = vr > 0 ? Math.sqrt(vr) : 0;
      }
      onRow(y, m, sd);
    }
    const yo = y - r, yi = y + r + 1;
    if (yi < h) for (let x = 0; x < w; x++) { const v = N[yi * w + x]; col[x] += v; colSq[x] += v * v; }
    if (yo >= 0) for (let x = 0; x < w; x++) { const v = N[yo * w + x]; col[x] -= v; colSq[x] -= v * v; }
  }
}

// 쪽 전체 통계: 잉크 밝기 M, 국소 표준편차의 98백분위 R
// skip(x, y)이 참인 곳(테두리에 붙은 책상·책 단면 띠)은 빼고 잰다. 짙은 띠가 0.5%만 넘어도 M이 띠 밝기로 내려가
// 본문 획이 종이로 날아갔다(실사진 24번, 휜 쪽 펴기로 아래 책 단면이 함께 잘려 들어온 경우).
export function binarizeStats(N, w, h, r = binarizeRadius(w, h), skip = null) {
  const { minContrast, minR } = BINARIZE;
  const hist = new Uint32Array(256);
  let n = 0;
  if (!skip) for (let i = 0; i < N.length; i += 3) { hist[N[i]]++; n++; }
  else for (let y = 0; y < h; y++) for (let x = y % 3; x < w; x += 3) if (!skip(x, y)) { hist[N[y * w + x]]++; n++; }
  let acc = 0, M = 0;
  for (; M < 255; M++) { acc += hist[M]; if (acc >= n * 0.005) break; }
  M = Math.min(M, 255 - minContrast);
  const sh = new Uint32Array(129);
  let sn = 0;
  windowRows(N, w, h, r, 4, (y, m, sd) => { for (let x = 0; x < w; x += 4) { if (skip && skip(x, y)) continue; sh[Math.min(128, sd[x] | 0)]++; sn++; } });
  acc = 0;
  let R = 128;
  for (let b = 128; b > 0; b--) { acc += sh[b]; if (acc >= sn * 0.02) { R = b; break; } }
  return { M, R: Math.max(minR, R) };
}

export function binarizeRows(N, w, h, onRow, skip = null) {
  const r = binarizeRadius(w, h);
  const { k, lo, hi, slope } = BINARIZE;
  const { M, R } = binarizeStats(N, w, h, r, skip);
  const out = new Uint8ClampedArray(w);
  windowRows(N, w, h, r, 1, (y, m, sd) => {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const q = sd[x] < R ? sd[x] / R : 1;
      let t = m[x] - k * (1 - q) * (m[x] - M);
      if (t < lo) t = lo; else if (t > hi) t = hi;
      out[x] = (N[o + x] - t) * slope + 128;
    }
    onRow(y, out);
  });
}

// 색 잉크: 종이 색을 맞춘 뒤 채도(최대−최소)가 chroma 이상이고 최대의 sat배 이상이며 종이보다 어두운(maxN 미만) 화소.
// 검은 글자 획 가장자리의 색 번짐은 채도 절대값이 작아 걸리지 않는다. 쪽에서 minFrac 넘게 있을 때만 쓴다.
// 색상각 brownLo~brownHi(주황·갈색·노랑)는 뺀다. 갈색·세피아 잉크(옛 책·필사본, 실사진 47·02번)와 누렇게 바랜 종이 얼룩까지
// 컬러로 남았기 때문이다. 빨간 펜(약 350°)·파란 펜(약 220°)·초록은 그대로 살린다.
export const INK = { chroma: 45, sat: 0.3, maxN: 200, minFrac: 0.0003, brownLo: 20, brownHi: 65 };

// 외톨이 화소(잡티)를 지우고(3×3 이웃 3개 미만), 획 가장자리의 옅은 테가 회색으로 남지 않게 조금 넓힌다.
// 잉크가 있는 상자(box = [x0, y0, x1, y1], 끝 포함) 안에서만, 행 순서로 돈다. 쪽 전체를 세로로 훑으면 큰 쪽에서 0.6초쯤 더 걸렸다.
// 결과는 입력 배열 m에 다시 쓰고(큰 쪽에서 메모리 아끼기), 잉크가 있는 행 표시(rows)를 함께 돌려준다.
function inkMask(m, w, h, box) {
  const r = Math.max(1, Math.round(Math.max(w, h) / 1000));
  // 이웃을 세는 범위(c*)와, 넓히기까지 담는 범위(x0~x1: 좌우로 r 더)
  const cx0 = Math.max(1, box[0]), cx1 = Math.min(w - 2, box[2]);
  const cy0 = Math.max(1, box[1]), cy1 = Math.min(h - 2, box[3]);
  const rows = new Uint8Array(h);
  if (cx1 < cx0 || cy1 < cy0) { m.fill(0); return { mask: m, rows }; }
  const x0 = Math.max(0, cx0 - r), x1 = Math.min(w - 1, cx1 + r);
  const bw = x1 - x0 + 1, bh = cy1 - cy0 + 1 + 2 * r;
  // 1) 외톨이 지우기 + 가로 넓히기 → t (넓힌 상자 크기, 위아래 r줄 여유)
  const t = new Uint8Array(bw * bh);
  const k = new Uint8Array(bw);
  for (let y = cy0; y <= cy1; y++) {
    let any = false;
    k.fill(0);
    for (let x = cx0; x <= cx1; x++) {
      const p = y * w + x;
      if (!m[p]) continue;
      const n = m[p - w - 1] + m[p - w] + m[p - w + 1] + m[p - 1] + m[p + 1] + m[p + w - 1] + m[p + w] + m[p + w + 1];
      if (n >= 3) { k[x - x0] = 1; any = true; }
    }
    if (!any) continue;
    const o = (y - cy0 + r) * bw;
    let last = -1e9;
    for (let x = 0; x < bw; x++) { if (k[x]) last = x; if (x - last <= r) t[o + x] = 1; }
    last = 1e9;
    for (let x = bw - 1; x >= 0; x--) { if (k[x]) last = x; if (last - x <= r) t[o + x] = 1; }
  }
  // 2) 세로 넓히기: 결과 행 y는 t의 y−r..y+r 행을 OR한 것
  m.fill(0);
  for (let y = Math.max(0, cy0 - r); y <= Math.min(h - 1, cy1 + r); y++) {
    const o = y * w + x0;
    let any = false;
    for (let d = -r; d <= r; d++) {
      const ty = y + d - cy0 + r;
      if (ty < 0 || ty >= bh) continue;
      const to = ty * bw;
      for (let x = 0; x < bw; x++) if (t[to + x]) { m[o + x] = 1; any = true; }
    }
    if (any) rows[y] = 1;
  }
  return { mask: m, rows };
}

const PAPER_LIFT = 185; // 그림 부분에서 이 밝기부터 흰색 쪽으로 민다(185~230 사이 부드럽게)

// 자동 필터의 판정만 한다(시험·디버그용으로도 쓴다). bg·bal을 안 주면 applyFilter와 같은 방법으로 구한다.
export function autoKindOf(img, bg = estimateBackground(img), bal = paperBalance(img, bg), withStats = false) {
  const blocks = analyzeBlocks(img, bg, bal, withStats);
  const pm = pictureMask(blocks);
  let kind = 'text';
  if (pm.area >= AUTO.photoArea && pm.textOutside < AUTO.photoText) kind = 'photo';
  else if (pm.area > 0) kind = 'mixed';
  return { kind, blocks, pm };
}

// mode: auto | bw | gray | color | original. img.data를 그 자리에서 바꾸고 img를 돌려준다.
// auto는 img.autoKind에 판정('text' | 'mixed' | 'photo')을 적어 둔다.
export function applyFilter(img, mode) {
  if (mode === 'original') return img;
  const { width: w, height: h, data } = img;
  const bg = estimateBackground(img);
  const row = new Float32Array(w);
  const bal = mode === 'gray' || mode === 'bw' ? [1, 1, 1] : paperBalance(img, bg);

  let kind = mode === 'auto' ? 'text' : null;
  let mask = null;
  if (mode === 'auto') {
    const a = autoKindOf(img, bg, bal);
    kind = a.kind;
    if (kind === 'mixed') mask = a.pm.mask;
    img.autoKind = kind;
    if (kind === 'photo') return colorDoc(img, bg, bal, 'color');
  }
  if (mode === 'color' || mode === 'gray') return colorDoc(img, bg, bal, mode);

  // 흑백(및 자동의 글자 부분)
  const N = new Uint8ClampedArray(w * h);
  // 자동에서는 채도 높은 잉크(빨간·파란 펜, 색 인쇄 글자)를 흑백으로 바꾸지 않고 색을 살린다.
  let ink = mode === 'auto' ? new Uint8Array(w * h) : null, inkN = 0;
  const box = [w, h, -1, -1];
  const [br, bgn, bb] = bal;
  const balHi = Math.max(br, bgn, bb), balLo = Math.min(br, bgn, bb);
  for (let y = 0; y < h; y++) {
    gridRow(bg, y, w, row);
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const i = (o + x) * 4;
      const g = gainOf(row[x]);
      N[o + x] = lum(data[i], data[i + 1], data[i + 2]) * g;
      if (ink) {
        // 먼저 싼 상한으로 거른다: 맞춘 뒤 채도는 g·(원래 최대·balHi − 원래 최소·balLo)를 넘지 못한다(종이·검은 글자 대부분이 여기서 빠진다).
        const R = data[i], G = data[i + 1], Bl = data[i + 2];
        const hi = R > G ? (R > Bl ? R : Bl) : (G > Bl ? G : Bl), lo = R < G ? (R < Bl ? R : Bl) : (G < Bl ? G : Bl);
        if (g * (hi * balHi - lo * balLo) < INK.chroma) continue;
        const r = data[i] * g * br, gg = data[i + 1] * g * bgn, b = data[i + 2] * g * bb;
        const mx = r > gg ? (r > b ? r : b) : (gg > b ? gg : b);
        const mn = r < gg ? (r < b ? r : b) : (gg < b ? gg : b);
        if (mx - mn >= INK.chroma && mx - mn >= INK.sat * mx && lum(r, gg, b) < INK.maxN) {
          let hue = Math.atan2(1.7320508 * (gg - b), 2 * r - gg - b) * 57.29578;
          if (hue < 0) hue += 360;
          if (hue < INK.brownLo || hue > INK.brownHi) {
            ink[o + x] = 1; inkN++;
            if (x < box[0]) box[0] = x; if (x > box[2]) box[2] = x;
            if (y < box[1]) box[1] = y; if (y > box[3]) box[3] = y;
          }
        }
      }
    }
  }
  const inkM = ink && inkN >= w * h * INK.minFrac ? inkMask(ink, w, h, box) : null;
  ink = inkM && inkM.mask;
  const inkRows = inkM && inkM.rows;
  const junk = borderJunk(N, w, h);
  const B = mask ? Math.max(8, Math.round(Math.max(w, h) / AUTO.blocksAcross)) : 0;
  const grid = mask ? { small: mask, bw: Math.ceil(w / B), bh: Math.ceil(h / B), B } : null;
  const alpha = new Float32Array(w);
  const black = 18, scale = 255 / (255 - black);
  const [fr, fg, fb] = bal;
  // 원근 보정이 쪽 바깥(책상)을 가장자리에 한두 줄 집어 오는 일이 잦아, 바깥 테두리(긴 변의 0.3%, 최소 2px)는 희게 둔다.
  const rim = Math.max(2, Math.round(Math.max(w, h) * 0.003));
  const skip = junk ? (x, y) => junk.cells[((y / junk.f) | 0) * junk.cw + ((x / junk.f) | 0)] === 1 : null;
  binarizeRows(N, w, h, (y, bwRow) => {
    if (grid) gridRow(grid, y, w, alpha);
    const inkRow = ink && inkRows[y] === 1;
    if (grid || inkRow) gridRow(bg, y, w, row);
    const o = y * w;
    const jy = junk ? ((y / junk.f) | 0) * junk.cw : 0;
    const rimRow = y < rim || y >= h - rim;
    for (let x = 0; x < w; x++) {
      const i = (o + x) * 4;
      if (rimRow || x < rim || x >= w - rim || (junk && junk.cells[jy + ((x / junk.f) | 0)])) { data[i] = data[i + 1] = data[i + 2] = 255; continue; }
      const v = bwRow[x];
      const a = inkRow && ink[o + x] ? 1 : grid ? alpha[x] : 0;
      if (a <= 0.001) { data[i] = data[i + 1] = data[i + 2] = v; continue; }
      // 그림 부분은 컬러 문서처럼(종이만 희게, 색과 계조는 살림) 그리고 경계는 섞는다.
      const g = gainOf(row[x]);
      let r = clamp255((data[i] * g * fr - black) * scale);
      let gg = clamp255((data[i + 1] * g * fg - black) * scale);
      let b = clamp255((data[i + 2] * g * fb - black) * scale);
      // 그림 둘레(넓힌 1블록)와 그림 사이 종이는 바탕 추정이 낮게 잡혀 회색 테로 남기 쉽다. 밝은 곳은 흰색으로 민다.
      let t = (lum(r, gg, b) - PAPER_LIFT) / 45;
      if (t > 0) {
        if (t > 1) t = 1;
        t = t * t * (3 - 2 * t);
        r += (255 - r) * t; gg += (255 - gg) * t; b += (255 - b) * t;
      }
      const ia = a >= 1 ? 1 : a;
      data[i] = r * ia + v * (1 - ia);
      data[i + 1] = gg * ia + v * (1 - ia);
      data[i + 2] = b * ia + v * (1 - ia);
    }
  }, skip);
  return img;
}

function colorDoc(img, bg, bal, mode) {
  const { width: w, height: h, data } = img;
  const row = new Float32Array(w);
  const black = mode === 'gray' ? 28 : 18;
  const scale = 255 / (255 - black);
  const [fr, fg, fb] = mode === 'color' ? bal : [1, 1, 1];
  for (let y = 0; y < h; y++) {
    gridRow(bg, y, w, row);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const g = gainOf(row[x]);
      if (mode === 'gray') {
        const v = clamp255((lum(data[i], data[i + 1], data[i + 2]) * g - black) * scale);
        data[i] = data[i + 1] = data[i + 2] = v;
      } else {
        data[i] = clamp255((data[i] * g * fr - black) * scale);
        data[i + 1] = clamp255((data[i + 1] * g * fg - black) * scale);
        data[i + 2] = clamp255((data[i + 2] * g * fb - black) * scale);
      }
    }
  }
  return img;
}
