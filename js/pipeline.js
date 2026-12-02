// 사진 한 장(shot)을 쪽 이미지로 만드는 과정. 종이 찾기·원근 보정은 scanic, 나머지는 book.js / enhance.js.
import { Scanner, extractDocument } from '../vendor/scanic/scanic.js';
import { applyFilter } from './enhance.js';
import { findSpine, splitAt, cropImage, expandVertical, dewarpByEdges, lineWarpEdges, quadCheck, edgeSupport } from './book.js';
export { guessLayout, quadCheck } from './book.js';

export const ML_BASE = new URL('../vendor/scanic-ml/', import.meta.url).href;
export const EXPAND = 0.05; // 휜 쪽 펴기 때 위아래로 더 잘라 오는 비율
export const MAX_SRC_PIXELS = 16e6; // iOS 캔버스 한도(16.7M 화소) 아래로
// 화질 설정. 찍은 사진(shot) → 바탕(base: 펴고 자른 쪽) → 최종 쪽(crisp: 흑백 글자 / photo: 컬러)으로 JPEG를 세 번 거치므로
// 손실이 쌓인다. 0.6.0에서 올렸다(옛 값 0.93 / 0.92 / 0.92 / 0.88, 미리보기 360px, 긴 변 3200px).
//  - 측정(같은 사진을 단계마다 PNG로 돌린 기준과 비교): 최종 쪽 PSNR 2~3dB 오름, 자동 흑백에서 기준과 흑백이 뒤집힌 화소 약 절반.
//  - shot·base는 기기 안에만 두는 중간 파일이라 높게, 내보내는 최종 쪽은 크기와 맞바꿔 조금 낮게 둔다.
//  - 미리보기(목록)는 아이폰에서 칸이 약 360×510 기기 화소로 보여 360px이면 1.4배 늘려 흐렸다.
//  - 긴 변 상한 3200px은 12MP(4032×3024) 프레임을 꽉 채운 한 쪽을 0.8배로 줄였다. 카메라 긴 변과 같게 둔다.
export const QUALITY = { shot: 0.96, base: 0.97, crisp: 0.95, photo: 0.93, thumb: 0.82, thumbSide: 720, maxSide: 4032 };

const scanner = new Scanner();

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export async function loadCanvas(blob) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, Math.sqrt(MAX_SRC_PIXELS / (bmp.width * bmp.height)));
  const c = makeCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  c.scaled = s < 1;
  return c;
}

// 카메라 프레임을 iOS 캔버스 한도 아래 크기로 뜬다. 돌려준 s는 원래 좌표에 곱할 배율이다.
export function grabFrame(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.min(1, Math.sqrt(MAX_SRC_PIXELS / (vw * vh)));
  const c = makeCanvas(Math.round(vw * s), Math.round(vh * s));
  c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
  return { canvas: c, s };
}

export function toBlob(canvas, q = 0.9) {
  return new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('이미지 저장 실패'))), 'image/jpeg', q));
}

export function imageToCanvas(img) {
  const c = makeCanvas(img.width, img.height);
  const data = img instanceof ImageData ? img : new ImageData(img.data, img.width, img.height);
  c.getContext('2d').putImageData(data, 0, 0);
  return c;
}

function readImage(canvas) {
  return canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
}

function limit(canvas, maxSide) {
  const s = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
  if (s === 1) return canvas;
  const c = makeCanvas(Math.round(canvas.width * s), Math.round(canvas.height * s));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return c;
}

export async function detect(source, { ml = false, dim = 1000 } = {}) {
  const opts = ml
    ? { mode: 'detect', detector: 'ml', ml: { assetBaseUrl: ML_BASE } }
    : { mode: 'detect', maxProcessingDimension: dim };
  const r = await scanner.scan(source, opts);
  if (!r.success || !r.corners) return null;
  return { corners: r.corners, confidence: r.confidence ?? 0 };
}

// 찍은 사진은 AI 모델(scanic DocCornerNet)로 먼저 찾는다. 시험 사진에서 기본 검출은 확신도 0.92를 내고도
// 휜 책의 모서리를 100px 넘게 틀렸고, AI 모델은 20px 안쪽이었다. 모델을 못 쓰면 기본 검출로 돌아간다.
// 둘 다 모양 검사(quadCheck)를 통과하지 못하면 null을 돌려준다. 그때 화면은 사진 거의 전체를 잡아 두고
// 사용자가 모서리를 끌어 맞추게 한다(책에 바짝 대고 찍어 종이가 화면을 꽉 채운 경우도 이쪽이 맞다).
// 작은 밝기 그림(긴 변 400px): 검출한 변이 실제 종이 테두리인지 볼 때 쓴다.
function grayThumb(source) {
  const s = Math.min(1, 400 / Math.max(source.width, source.height));
  const c = makeCanvas(Math.max(1, Math.round(source.width * s)), Math.max(1, Math.round(source.height * s)));
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(source, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const gray = new Uint8Array(c.width * c.height);
  for (let i = 0; i < gray.length; i++) gray[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
  return { gray, w: c.width, h: c.height, s };
}

// 잴 수 있는 변이 둘 이상인데 모두 안팎 밝기 차이가 거의 없으면(5 미만) 종이 테두리가 아니라고 본다.
// 실사진 21장의 올바른 검출은 가장 약한 경우에도 한 변이 8 이상이었고, 쪽이 화면을 꽉 채운 합성 쪽에서
// AI가 본문을 가로질러 잡은 사각형은 모든 변이 1이었다.
export const EDGE_MIN = 5;
function weakEdges(r, thumb) {
  const k = thumb.s;
  const sc = p => ({ x: p.x * k, y: p.y * k });
  const c = r.corners;
  const sup = edgeSupport(thumb.gray, thumb.w, thumb.h, { topLeft: sc(c.topLeft), topRight: sc(c.topRight), bottomRight: sc(c.bottomRight), bottomLeft: sc(c.bottomLeft) });
  const m = sup.filter(v => v !== null);
  return m.length >= 2 && Math.max(...m) < EDGE_MIN;
}

export async function detectBest(source) {
  const w = source.width, h = source.height;
  const good = r => r && r.confidence >= 0.4 && quadCheck(r.corners, w, h).ok;
  try {
    const m = await detect(source, { ml: true });
    if (good(m) && !weakEdges(m, grayThumb(source))) return { ...m, by: 'ml' };
  } catch (e) { console.warn('ml', e); }
  try {
    const c = await detect(source);
    if (good(c)) return { ...c, by: 'classical' };
  } catch (e) { console.warn('classical', e); }
  return null;
}

export function defaultCorners(w, h, inset = 0.06) {
  const x0 = w * inset, x1 = w * (1 - inset), y0 = h * inset, y1 = h * (1 - inset);
  return { topLeft: { x: x0, y: y0 }, topRight: { x: x1, y: y0 }, bottomRight: { x: x1, y: y1 }, bottomLeft: { x: x0, y: y1 } };
}

export function scaleCorners(c, s) {
  const f = p => ({ x: p.x * s, y: p.y * s });
  return { topLeft: f(c.topLeft), topRight: f(c.topRight), bottomRight: f(c.bottomRight), bottomLeft: f(c.bottomLeft) };
}

async function extract(src, corners) {
  const r = await extractDocument(src, corners, { output: 'canvas' });
  if (!r.success || !r.output) throw new Error('잘라내기에 실패했습니다');
  return limit(r.output, QUALITY.maxSide);
}

// 두 쪽 나누기 화면에 보여 줄 펼친 면과 자동으로 찾은 제본선 위치(가로 비율).
export async function spreadPreview(shot) {
  const src = await loadCanvas(shot.blob);
  const ext = await extract(src, shot.corners);
  const spine = findSpine(readImage(ext));
  return { canvas: ext, ratio: spine.ratio, confidence: spine.confidence };
}

// shot → [{side, image}] (필터 적용 전 바탕 이미지)
export async function buildBases(shot) {
  const src = await loadCanvas(shot.blob);
  const quad = shot.dewarp ? expandVertical(shot.corners, EXPAND) : shot.corners;
  const ext = await extract(src, quad);
  const img = readImage(ext);
  let parts;
  if (shot.layout === 'spread') {
    const ratio = shot.spine ?? findSpine(img).ratio;
    const skip = shot.skipSides || [];
    const [l, r] = splitAt(img, ratio * img.width);
    // 제본선 바로 옆 그림자 띠(쪽 너비의 2%)는 잘라 낸다.
    const gutter = im => Math.round(im.width * 0.02);
    parts = [
      { side: 'left', image: cropImage(l, 0, 0, l.width - gutter(l), l.height) },
      { side: 'right', image: cropImage(r, gutter(r), 0, r.width - gutter(r), r.height) },
    ].filter(p => !skip.includes(p.side)); // 사용자가 지운 반쪽은 다시 자를 때도 살리지 않는다
  } else {
    parts = [{ side: 'full', image: img }];
  }
  if (shot.dewarp) {
    for (const p of parts) {
      // 글자 줄로 휨을 재고(테두리가 안 보여도 된다), 글자 줄이 적거나 모형이 안 맞으면 쪽 테두리로 편다.
      const L = lineWarpEdges(p.image, EXPAND);
      p.image = L.ok ? dewarpByEdges(p.image, L.top, L.bottom, L.fill) : dewarpByEdges(p.image, L.edges.top, L.edges.bottom);
      p.warpBy = L.ok ? 'lines' : 'edges';
    }
  }
  return parts;
}

// 바탕 이미지에 회전과 필터를 얹어 최종 쪽과 미리보기를 만든다.
export async function renderPage(page) {
  const bmp = await createImageBitmap(page.base);
  const rot = ((page.rotate || 0) % 360 + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const c = makeCanvas(swap ? bmp.height : bmp.width, swap ? bmp.width : bmp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  bmp.close?.();
  page.autoKind = null;
  page.ocr = null; // 그림이 바뀌면 읽어 둔 글자도 다시 읽어야 한다
  if (page.filter !== 'original') {
    const data = ctx.getImageData(0, 0, c.width, c.height);
    applyFilter(data, page.filter);
    if (page.filter === 'auto') page.autoKind = data.autoKind;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.putImageData(data, 0, 0);
  }
  // 흑백 글자는 JPEG 손실이 획 가장자리에 얼룩으로 남기 쉬워 조금 더 높은 화질로 저장한다(OCR용).
  const crisp = page.filter === 'bw' || (page.filter === 'auto' && page.autoKind !== 'photo');
  page.out = await toBlob(c, crisp ? QUALITY.crisp : QUALITY.photo);
  page.thumb = await toBlob(limit(c, QUALITY.thumbSide), QUALITY.thumb);
  page.w = c.width;
  page.h = c.height;
  return page;
}
