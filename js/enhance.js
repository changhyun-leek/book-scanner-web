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

// 블록 중심 기준 쌍선형 보간으로 한 줄의 바탕값을 채운다.
function bgRow(bg, y, w, out) {
  const { small, bw, bh, B } = bg;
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

export const FILTERS = {
  original: '원본',
  color: '컬러 문서',
  gray: '회색',
  bw: '흑백',
};

// mode: original | color | gray | bw. img.data를 그 자리에서 바꾸고 img를 돌려준다.
export function applyFilter(img, mode) {
  if (mode === 'original') return img;
  const { width: w, height: h, data } = img;
  const bg = estimateBackground(img);
  const row = new Float32Array(w);

  if (mode === 'bw') {
    // 1차: 바탕으로 나눈 밝기를 계산해 히스토그램을 만든다.
    const norm = new Uint8Array(w * h);
    const hist = new Uint32Array(256);
    for (let y = 0; y < h; y++) {
      bgRow(bg, y, w, row);
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const g = Math.min(3, 255 / Math.max(row[x], 40));
        const v = clamp255(lum(data[i], data[i + 1], data[i + 2]) * g) | 0;
        norm[y * w + x] = v;
        hist[v]++;
      }
    }
    let t = otsu(hist, w * h);
    t = Math.max(130, Math.min(215, t + 12));
    for (let p = 0, i = 0; p < w * h; p++, i += 4) {
      // 경계를 4배 기울기로 살짝 부드럽게 해서 글자 가장자리가 계단처럼 깨지지 않게 한다.
      const v = clamp255((norm[p] - t) * 4 + 128);
      data[i] = data[i + 1] = data[i + 2] = v;
    }
    return img;
  }

  const black = mode === 'gray' ? 28 : 18;
  const scale = 255 / (255 - black);
  // 컬러 문서: 종이 색을 흰색으로 맞춘다(화이트 밸런스). 바탕만큼 밝은 화소를 종이로 보고 채널별 평균을 잰다.
  // 이게 없으면 누렇게 바랜 옛 책이 밝기만 올라가 주황색으로 짙어졌다(실제 사진 43·53번).
  let fr = 1, fg = 1, fb = 1;
  if (mode === 'color') {
    let sr = 0, sg = 0, sb = 0, n = 0;
    for (let y = 0; y < h; y += 4) {
      bgRow(bg, y, w, row);
      for (let x = 0; x < w; x += 4) {
        const i = (y * w + x) * 4;
        if (lum(data[i], data[i + 1], data[i + 2]) >= row[x] * 0.9) { sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; n++; }
      }
    }
    if (n > 50) {
      const L = lum(sr, sg, sb);
      const f = v => Math.max(0.7, Math.min(1.6, L / Math.max(v, 1)));
      fr = f(sr); fg = f(sg); fb = f(sb);
    }
  }
  for (let y = 0; y < h; y++) {
    bgRow(bg, y, w, row);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const g = Math.min(3, 255 / Math.max(row[x], 40));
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
