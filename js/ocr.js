// 기기 안 글자 읽기(OCR). tesseract.js(Apache-2.0)와 한국어·영어 모델을 처음 쓸 때만 불러온다(약 12MB).
// 받은 모델은 tesseract.js가 IndexedDB에 저장해 두어 다음부터는 오프라인에서도 돈다. 사진은 어디로도 보내지 않는다.

export const OCR_LANGS = { 'kor+eng': '한국어 + 영어', kor: '한국어', eng: '영어' };

// WebAssembly SIMD 지원 여부(wasm-feature-detect의 simd 검사와 같은 바이트). 아이폰 Safari 16.4부터 지원한다.
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const MAX_SIDE = 3200; // 이보다 큰 쪽은 줄여서 읽는다(시간·메모리). 본문 글자 높이가 20px 넘게 남는 크기.
const IDLE_MS = 90_000; // 이만큼 안 쓰면 일꾼을 닫아 메모리를 돌려준다(아이폰은 메모리가 빠듯하다).

let workerP = null, workerLang = null, idleTimer = null, progressCb = null;

function base() {
  return new URL('../vendor/tesseract/', import.meta.url).href;
}

async function getWorker(lang) {
  clearTimeout(idleTimer);
  if (workerP && workerLang === lang) return workerP;
  if (workerP) close();
  workerLang = lang;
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

// 한 장을 읽는다. 돌려주는 값: { text(문단 정리한 글), raw(엔진이 준 그대로), conf(0~100) }
export async function recognize(blob, { lang = 'kor+eng', onProgress } = {}) {
  progressCb = onProgress || null;
  try {
    const w = await cancellable(getWorker(lang));
    const img = await shrink(blob);
    const { data } = await cancellable(w.recognize(img, {}, { text: true }));
    return { text: tidyText(data.text || ''), raw: data.text || '', conf: Math.round(data.confidence || 0) };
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
