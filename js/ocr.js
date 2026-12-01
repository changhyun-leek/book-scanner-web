// 기기 안 글자 읽기(OCR). tesseract.js(Apache-2.0)와 한국어·영어 모델을 처음 쓸 때만 불러온다(약 12MB).
// 받은 모델은 tesseract.js가 IndexedDB에 저장해 두어 다음부터는 오프라인에서도 돈다. 사진은 어디로도 보내지 않는다.

export const OCR_LANGS = { 'kor+eng': '한국어 + 영어', kor: '한국어', eng: '영어' };

// WebAssembly SIMD 지원 여부(wasm-feature-detect의 simd 검사와 같은 바이트). 아이폰 Safari 16.4부터 지원한다.
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const MAX_SIDE = 3200; // 이보다 큰 쪽은 줄여서 읽는다(시간·메모리). 본문 글자 높이가 20px 넘게 남는 크기.
const IDLE_MS = 90_000; // 이만큼 안 쓰면 일꾼을 닫아 메모리를 돌려준다(아이폰은 메모리가 빠듯하다).

let workerP = null, workerLang = null, curLang = null, idleTimer = null, progressCb = null;

function base() {
  return new URL('../vendor/tesseract/', import.meta.url).href;
}

async function getWorker(lang) {
  clearTimeout(idleTimer);
  if (workerP && workerLang === lang) return workerP;
  if (workerP) close();
  workerLang = lang;
  curLang = lang;
  const p = (async () => {
    const B = base();
    const mod = await import(B + 'tesseract.esm.min.js');
    const { createWorker } = mod.default || mod; // ESM 판은 CommonJS 묶음을 default로 내보낸다
    const core = B + (WebAssembly.validate(SIMD_PROBE) ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js');
    return createWorker(lang, 1 /* LSTM만: best_int 모델은 LSTM 전용 */, {
      workerPath: B + 'worker.min.js',
      corePath: core,
      langPath: B + 'lang',
      logger: m => progressCb?.(m),
      errorHandler: e => console.warn('OCR', e),
    });
  })();
  workerP = p;
  p.catch(() => { if (workerP === p) { workerP = null; workerLang = null; } });
  return p;
}

// tesseract.js는 일꾼을 닫아도 진행 중인 작업의 promise를 끝내 주지 않는다(그만두기를 누르면 화면이 멈춰 있었다).
// 그래서 기다리는 일마다 끊을 수 있게 감싸 두고, close()가 모두 끊는다.
export class OcrCancelled extends Error {}
const cancelers = new Set();
function cancellable(p) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new OcrCancelled('글자 읽기를 그만뒀습니다'));
    cancelers.add(cancel);
    p.then(v => { cancelers.delete(cancel); resolve(v); }, e => { cancelers.delete(cancel); reject(e); });
  });
}

// 일꾼을 닫는다. 진행 중인 읽기는 OcrCancelled로 끝난다. 아직 여는 중인 일꾼은 다 열리는 대로 닫는다(기다리지 않음).
export function close() {
  clearTimeout(idleTimer);
  for (const c of [...cancelers]) c();
  cancelers.clear();
  const p = workerP;
  workerP = null;
  workerLang = null;
  curLang = null;
  p?.then(w => w.terminate(), () => {});
}

// 진행 메시지를 사람이 읽는 말로. tesseract.js의 status 문자열을 그대로 보여 주지 않는다.
export function progressText(m) {
  const pct = m && typeof m.progress === 'number' ? ` ${Math.round(m.progress * 100)}%` : '';
  switch (m?.status) {
    case 'loading tesseract core': return '글자 읽기 도구를 여는 중…' + pct;
    case 'loading language traineddata': return '글자 모델을 받는 중(처음 한 번, 약 5MB)…' + pct;
    case 'loading language traineddata (from cache)': return '글자 모델을 여는 중…';
    case 'initializing api': case 'initializing tesseract': case 'initialized api': case 'initialized tesseract':
      return '글자 읽기를 준비하는 중…';
    case 'recognizing text': return '글자를 읽는 중…' + pct;
    case 'rechecking korean': return '한글 낱말을 다시 확인하는 중…' + pct;
    default: return null;
  }
}

async function shrink(blob) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  if (s >= 1) { bmp.close?.(); return blob; }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s);
  c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return c;
}

// 일꾼이 지금 들고 있는 언어를 바꾼다(모델은 이미 받아 둔 것을 다시 여는 것이라 빠르다, PC에서 약 60ms).
async function useLang(w, lang) {
  if (curLang === lang) return;
  await cancellable(w.reinitialize(lang, 1));
  curLang = lang;
}

// 한 장을 읽는다. 돌려주는 값: { text(문단 정리한 글), raw(엔진이 준 그대로), conf(0~100), fixed(한국어로 다시 읽어 고친 낱말 수) }
// 한국어+영어로 읽으면 한글 낱말 몇 개를 영어 글자로 잘못 읽는다(「희게」→「4A」, 「어둡게」→「OFA」). 이런 낱말은 확신도가 낮다
// (합성 쪽에서 1~68, 진짜 영어 낱말은 95). 한글이 많은 쪽에서 그런 낱말이 있으면 한국어 모델로 한 번 더 읽어 그 자리만 바꿔 끼운다.
// 한국어 모델만 쓰면 영어 낱말을 망가뜨려서(「Scanner」→「568006『」) 통째로 바꾸지는 않는다.
export async function recognize(blob, { lang = 'kor+eng', onProgress } = {}) {
  progressCb = onProgress || null;
  try {
    const w = await cancellable(getWorker(lang));
    await useLang(w, lang);
    const img = await shrink(blob);
    const mix = lang === 'kor+eng';
    const { data } = await cancellable(w.recognize(img, {}, { text: true, blocks: mix }));
    let raw = data.text || '', fixed = 0;
    if (mix && suspectWords(data.blocks).length) {
      const cb = progressCb;
      progressCb = m => cb?.(m?.status === 'recognizing text' ? { ...m, status: 'rechecking korean' } : m);
      await useLang(w, 'kor');
      const k = await cancellable(w.recognize(img, {}, { text: true }));
      const m = mergeKorean(raw, data.blocks, k.data.text || '');
      if (m.fixed) { raw = m.text; fixed = m.fixed; }
    }
    return { text: tidyText(raw), raw, conf: Math.round(data.confidence || 0), fixed };
  } finally {
    progressCb = null;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(close, IDLE_MS);
  }
}

// 엔진은 줄마다 줄바꿈을 넣고 문단 사이에 빈 줄을 둔다. 문단 안의 줄은 이어 붙여 복사해 쓰기 좋게 한다.
//  - 영어 줄 끝 하이픈으로 갈린 낱말(exam-\nple)은 하이픈을 지우고 붙인다.
//  - 한글 띄어쓰기는 고치지 않는다. 한 글자 낱말이 이어지는 정상 문장(「이 집 저 집」)과 구별할 수 없다.
export function tidyText(raw) {
  const pars = String(raw).replace(/\r/g, '').split(/\n[ \t]*\n+/);
  const out = [];
  for (const par of pars) {
    const lines = par.split('\n').map(s => s.replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
    let s = '';
    for (const l of lines) {
      if (!s) s = l;
      else if (/[A-Za-z]-$/.test(s) && /^[a-z]/.test(l)) s = s.slice(0, -1) + l;
      else s += ' ' + l;
    }
    if (s) out.push(s);
  }
  return out.join('\n\n');
}

// ── 한국어+영어 결과의 '영어로 잘못 읽힌 한글 낱말' 바로잡기(DOM 없음, Node 테스트 대상) ──
const HANGUL = /[가-힣]/, LATIN = /[A-Za-z]/;
export const SUSPECT_CONF = 80; // 이보다 확신도가 낮은 영어 낱말만 의심한다

function wordsOf(blocks) {
  const out = [];
  for (const b of blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) out.push(w);
  return out;
}

// 한글이 글자의 30% 넘는 쪽에서, 한글 없이 영어 글자가 들어 있고 확신도가 낮은 낱말들
export function suspectWords(blocks) {
  const ws = wordsOf(blocks);
  let han = 0, lat = 0;
  for (const w of ws) for (const ch of w.text || '') { if (HANGUL.test(ch)) han++; else if (LATIN.test(ch)) lat++; }
  if (han < (han + lat) * 0.3) return [];
  return ws.filter(w => LATIN.test(w.text) && !HANGUL.test(w.text) && w.confidence < SUSPECT_CONF);
}

// 두 글을 글자 단위로 정렬해(편집 거리 역추적) a의 각 글자가 b의 몇 번째 글자와 같은 글자로 짝지어졌는지(-1은 짝 없음) 돌려준다.
// 쪽 하나(수천 자)면 표가 수백만 칸이라 한 번은 감당한다. 너무 크면 null.
export function alignChars(a, b, maxCells = 25e6) {
  const n = a.length, m = b.length;
  if ((n + 1) * (m + 1) > maxCells) return null;
  const dir = new Uint8Array((n + 1) * (m + 1)); // 1: 대각선(같음/바꿈), 2: a만 지움, 3: b만 넣음
  let prev = new Uint32Array(m + 1), cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) { prev[j] = j; dir[j] = 3; }
  for (let i = 1; i <= n; i++) {
    cur[0] = i; dir[i * (m + 1)] = 2;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const d = prev[j - 1] + (ai === b.charCodeAt(j - 1) ? 0 : 1), u = prev[j] + 1, l = cur[j - 1] + 1;
      if (d <= u && d <= l) { cur[j] = d; dir[i * (m + 1) + j] = 1; }
      else if (u <= l) { cur[j] = u; dir[i * (m + 1) + j] = 2; }
      else { cur[j] = l; dir[i * (m + 1) + j] = 3; }
    }
    [prev, cur] = [cur, prev];
  }
  const map = new Int32Array(n).fill(-1);
  for (let i = n, j = m; i > 0 || j > 0;) {
    const d = dir[i * (m + 1) + j];
    if (i > 0 && j > 0 && d === 1) { if (a[i - 1] === b[j - 1]) map[i - 1] = j - 1; i--; j--; }
    else if (i > 0 && (d === 2 || j === 0)) i--;
    else j--;
  }
  return map;
}

// 의심 낱말 자리를 한국어 판의 같은 자리 글로 바꾼다. 낱말 목록(blocks)은 의심 낱말을 고르는 데만 쓰고,
// 바꿀 글은 두 판의 전체 글을 정렬해 얻는다. 엔진의 낱말 목록은 한글을 음절 단위로 쪼개고 상자가 서로 겹쳐서,
// 그것으로 글을 다시 짜면 음절마다 띄어쓰기가 들어갔다. 원래 글의 띄어쓰기·줄바꿈은 한국어+영어 판을 그대로 둔다.
export function mergeKorean(mixText, mixBlocks, korText) {
  const sus = new Set(suspectWords(mixBlocks));
  if (!sus.size) return { text: mixText, fixed: 0 };
  // 의심 낱말이 글의 어디에 있는지: 낱말 목록 순서대로 앞에서부터 찾아 나간다.
  const spans = [];
  let cur = 0;
  for (const w of wordsOf(mixBlocks)) {
    const t = w.text || '';
    if (!t) continue;
    const at = mixText.indexOf(t, cur);
    if (at < 0 || at - cur > 120) continue; // 엉뚱하게 먼 곳과 짝짓지 않는다
    if (sus.has(w)) spans.push([at, at + t.length]);
    cur = at + t.length;
  }
  if (!spans.length) return { text: mixText, fixed: 0 };
  const map = alignChars(mixText, korText);
  if (!map) return { text: mixText, fixed: 0 };
  let out = '', last = 0, fixed = 0;
  for (const [s, e] of spans) {
    let l = s - 1;
    while (l >= 0 && map[l] < 0) l--;
    let r = e;
    while (r < mixText.length && map[r] < 0) r++;
    const kFrom = l >= 0 ? map[l] + 1 : 0, kTo = r < mixText.length ? map[r] : korText.length;
    const rep = korText.slice(kFrom, kTo).trim();
    const ok = rep && HANGUL.test(rep) && !LATIN.test(rep) && !/\n/.test(rep) && rep.length <= (e - s) + 6;
    if (!ok) continue;
    out += mixText.slice(last, s) + rep;
    last = e;
    fixed++;
  }
  return { text: out + mixText.slice(last), fixed };
}
