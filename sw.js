// 오프라인에서도 열리도록 앱 파일을 캐시한다. 코드를 고치면 VERSION을 올린다(배포 워크플로가 커밋 SHA로 바꿔 넣는다).
const VERSION = '6c7cb6c2b6bf';
const CACHE = 'bookscan-' + VERSION;
const SHELL = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/store.js', 'js/enhance.js', 'js/book.js', 'js/pipeline.js', 'js/autocap.js', 'js/ocr.js',
  'vendor/scanic/scanic.js', 'vendor/scanic/scanic-mlDetector.js', 'vendor/scanic/scanic-ort.wasm.min.js',
  // 찍을 때마다 쓰는 AI 모서리 모델(약 3.5MB). 처음 설치할 때 받아 두어 오프라인에서도 돈다.
  'vendor/scanic-ml/doccornernet_lean.ort', 'vendor/scanic-ml/ort-wasm-simd-threaded.mjs',
  'vendor/scanic-ml/ort-wasm-simd-threaded.wasm',
  'vendor/jspdf/jspdf.umd.min.js',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => (k.startsWith('bookscan-') && k !== CACHE) || (k.startsWith('ocr-') && k !== OCR_CACHE)).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 글자 읽기(OCR) 도구는 크고(약 12MB) 판이 잘 안 바뀌어서, 배포마다 지워지지 않는 따로 된 캐시에 둔다.
// tesseract 판을 올리면 이 이름도 바꾼다(옛 캐시는 activate에서 지운다).
const OCR_CACHE = 'ocr-tesseract-7.0.0';

// 같은 출처 파일: 캐시 먼저, 없으면 받아서 캐시(AI 모델·OCR 파일도 처음 쓸 때 여기서 저장된다).
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.endsWith('deploy-stamp.json')) return;
  const name = url.pathname.includes('/vendor/tesseract/') ? OCR_CACHE : CACHE;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(name).then(c => c.put(e.request, copy));
      }
      return res;
    })),
  );
});
