import { createCornerEditor } from '../vendor/scanic/scanic.js';
import * as store from './store.js';
import { FILTERS, AUTO_KINDS } from './enhance.js';
import * as ocr from './ocr.js';
import {
  loadCanvas, toBlob, makeCanvas, detect, detectBest, defaultCorners, grabFrame,
  buildBases, renderPage, spreadPreview, imageToCanvas, guessLayout, quadCheck, QUALITY,
} from './pipeline.js';
import {
  AutoShooter, QuadSmoother, OverlayStabilizer, AUTO_SHOT, PHASE_MSG, alignedDiff, downsampleGray, sharpness, quadDistance, quadPoint,
  pageSignature, sigDistance,
} from './autocap.js';

const $ = id => document.getElementById(id);
const TRACE = new URLSearchParams(location.search).has('trace') ? [] : null; // 시험용: ?trace 로 열면 검사 기록을 남긴다
const S = store.settings;
// 휜 쪽 펴기 설정. 0.4.0에서 글자 줄 방식으로 바꾸며 이름을 새로 해 기본(켜짐)으로 다시 시작한다(예전 'dewarp'는 테두리 방식 시절 값).
const DEWARP_KEY = 'dewarpLines';
const OUTLINE_KEY = 'showOutline'; // 카메라 화면에 종이 테두리 보이기(0.6.0, 기본 켜짐)
const PHOTO_KEY = 'photoCapture'; // 지원하는 브라우저에서 사진 품질로 찍기(0.6.0, 기본 켜짐)
const state = {
  doc: null,
  pages: [],
  pageIndex: 0,
  edit: null,
  urls: [],
};

// 설정 옮기기: 0.2부터 새 쪽 기본 필터는 '자동'(글자 쪽은 흑백), 배치는 '자동'이다.
if (S.get('v', 1) < 2) {
  S.set('filter', 'auto');
  if (S.get('layout', 'single') === 'single') S.set('layout', 'auto');
  S.set('v', 2);
}

// ---------- 공통 ----------
function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
  if (id !== 'camera') {
    stopCamera();
    jobs.wake();
  }
}
const onScreen = id => $(id).classList.contains('active');
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
// onCancel을 주면 「그만두기」 버튼을 보인다(글자 읽기처럼 오래 걸리는 일).
function busy(msg, onCancel) {
  $('busy').hidden = !msg;
  if (msg) $('busyMsg').textContent = msg;
  const b = $('busyCancel');
  if (!msg) { b.hidden = true; b.onclick = null; return; }
  if (onCancel !== undefined) {
    b.hidden = !onCancel;
    b.onclick = onCancel ? () => { b.hidden = true; $('busyMsg').textContent = '그만두는 중…'; onCancel(); } : null;
  }
}
function url(blob) {
  const u = URL.createObjectURL(blob);
  state.urls.push(u);
  return u;
}
function releaseUrls() {
  state.urls.forEach(u => URL.revokeObjectURL(u));
  state.urls = [];
}
const nextFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
function segSet(seg, v) {
  seg.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === v)));
}
function segGet(seg, def = 'single') {
  return seg.querySelector('[aria-checked="true"]')?.dataset.v || def;
}
function segInit(seg, onChange) {
  seg.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    segSet(seg, b.dataset.v);
    onChange?.(b.dataset.v);
  });
}
function docTitleNow() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `스캔 ${d.getMonth() + 1}월 ${d.getDate()}일 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- 처리 대기열 ----------
// 사진 → 쪽 처리(원근 보정·필터)는 무거워서 카메라와 같이 돌리면 화면 검사가 멈추고, 그동안 넘긴 쪽을 놓친다.
// 그래서 카메라 화면에 있는 동안은 처리를 미뤄 두고, 카메라를 닫으면 한 장씩 처리한다.
const jobs = {
  list: [],
  running: false,
  waiters: [],
  wakeFn: null,
  add(shotId) {
    if (!this.list.includes(shotId)) this.list.push(shotId);
    updatePending();
    this.run();
  },
  wake() { this.wakeFn?.(); this.wakeFn = null; },
  idle() {
    if (!this.running && !this.list.length) return Promise.resolve();
    return new Promise(r => this.waiters.push(r));
  },
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.list.length) {
        if (onScreen('camera')) {
          await new Promise(r => { this.wakeFn = r; });
          continue;
        }
        const id = this.list[0];
        try {
          await processShot(id);
        } catch (err) {
          console.error(err);
          toast(`사진 처리 실패: ${err.message || err}`);
        }
        // 처리하는 동안 되돌리기 등으로 목록이 바뀌었을 수 있어 자리 대신 id로 뺀다.
        const k = this.list.indexOf(id);
        if (k >= 0) this.list.splice(k, 1);
        updatePending();
      }
    } finally {
      this.running = false;
      updatePending();
      this.waiters.splice(0).forEach(r => r());
    }
  },
};
const pendingCount = () => jobs.list.length;
function updatePending() {
  const n = pendingCount();
  const el = $('docBusy');
  el.hidden = n === 0;
  el.textContent = `사진 ${n}장 처리 중… 끝나면 아래에 쪽이 나타납니다.`;
  const cp = $('camPending');
  cp.hidden = n === 0;
  cp.textContent = `처리 대기 ${n}장 · 카메라를 닫으면 처리합니다`;
}

async function processShot(shotId) {
  const shot = await store.get('shots', shotId);
  if (!shot || shot.reviewing) return;
  const doc = await store.get('docs', shot.docId);
  if (!doc) { await store.del('shots', shot.id); return; }
  const old = (await store.byDoc('pages', doc.id)).filter(p => p.shotId === shot.id);
  const bySide = Object.fromEntries(old.map(p => [p.side, p]));
  const parts = await buildBases(shot);
  const fresh = [];
  for (const part of parts) {
    const prev = bySide[part.side] || (part.side === 'left' ? bySide.full : null);
    const page = {
      id: prev?.id || store.uid(),
      docId: doc.id,
      shotId: shot.id,
      side: part.side,
      filter: prev?.filter || S.get('filter', 'auto'),
      rotate: prev?.rotate || 0,
      base: await toBlob(imageToCanvas(part.image), QUALITY.base),
    };
    await renderPage(page);
    fresh.push(page);
  }
  // 처리하는 동안 문서나 사진이 지워졌을 수 있다. 쪽 쓰기·옛 쪽 지우기·순서 고치기·완료 표시를 한 트랜잭션에서 하고,
  // 그 안에서 문서와 사진이 아직 있는지 다시 확인한다.
  const freshIds = fresh.map(p => p.id);
  const oldIds = old.map(p => p.id);
  const latest = await store.tx(['docs', 'shots', 'pages'], 'readwrite', s => {
    const box = { value: null };
    s.docs.get(doc.id).onsuccess = e1 => {
      const d = e1.target.result;
      if (!d) return;
      s.shots.get(shot.id).onsuccess = e2 => {
        const sh = e2.target.result;
        if (!sh) return;
        for (const p of fresh) s.pages.put(p);
        for (const id of oldIds) if (!freshIds.includes(id)) s.pages.delete(id);
        // 문서의 쪽 순서에서 이 사진의 옛 쪽 자리에 새 쪽을 끼운다(처음이면 맨 뒤).
        const at = d.order.findIndex(id => oldIds.includes(id));
        const order = d.order.filter(id => !oldIds.includes(id) && !freshIds.includes(id));
        order.splice(at >= 0 ? at : order.length, 0, ...freshIds);
        d.order = order;
        d.updated = Date.now();
        s.docs.put(d);
        if (fresh.length) { sh.done = true; s.shots.put(sh); } else s.shots.delete(sh.id);
        box.value = d;
      };
    };
    return box;
  });
  if (latest && state.doc?.id === latest.id) {
    state.doc = latest;
    if (onScreen('doc')) await renderDoc();
  }
}

// ---------- 목록 ----------
async function renderHome() {
  releaseUrls();
  const docs = (await store.all('docs')).sort((a, b) => b.updated - a.updated);
  const list = $('docList');
  list.innerHTML = '';
  $('emptyHome').hidden = docs.length > 0;
  for (const d of docs) {
    const li = document.createElement('li');
    const first = d.order[0] ? await store.get('pages', d.order[0]) : null;
    const img = document.createElement('img');
    img.alt = '';
    if (first?.thumb) img.src = url(first.thumb);
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = '<div class="t"></div><div class="s"></div>';
    meta.querySelector('.t').textContent = d.title;
    meta.querySelector('.s').textContent = `${d.order.length}쪽 · ${new Date(d.updated).toLocaleDateString('ko-KR')}`;
    li.append(img, meta);
    li.onclick = () => openDoc(d.id);
    list.append(li);
  }
}

async function newDoc() {
  const d = { id: store.uid(), title: docTitleNow(), created: Date.now(), updated: Date.now(), order: [] };
  await store.put('docs', d);
  return d;
}

// ---------- 소리 ----------
// iOS는 사용자가 누른 뒤에만 소리를 낼 수 있어, 첫 탭에서 오디오를 준비해 둔다.
let audio = null;
function unlockAudio() {
  if (audio) return;
  try {
    audio = new (window.AudioContext || window.webkitAudioContext)();
    const b = audio.createBuffer(1, 1, 22050);
    const src = audio.createBufferSource();
    src.buffer = b;
    src.connect(audio.destination);
    src.start(0);
  } catch { audio = null; }
}
function shutterSound() {
  navigator.vibrate?.(30);
  if (!audio || !S.get('sound', true)) return;
  try {
    const t = audio.currentTime;
    const len = Math.round(audio.sampleRate * 0.07);
    const buf = audio.createBuffer(1, len, audio.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len / 6));
    const src = audio.createBufferSource();
    const g = audio.createGain();
    g.gain.value = 0.35;
    src.buffer = buf;
    src.connect(g).connect(audio.destination);
    src.start(t);
  } catch {}
}

// ---------- 카메라 ----------
const cam = {
  stream: null, track: null, gen: 0, running: false, capturing: false, auto: false, torch: false,
  det: null, rawPrev: null, smoother: new QuadSmoother(), shooter: new AutoShooter(),
  overlay: new OverlayStabilizer(), ovRaf: 0, outline: true, // 화면에 그리는 종이 테두리(판단과 따로 안정시킨다)
  ic: null, photoOk: false, photoSettings: null, photoFails: 0, // 사진 품질로 찍기(ImageCapture)
  prevScene: null, lastDetAt: 0, detMs: 150, mlBroken: false, mlReady: false,
  ana: makeCanvas(1, 1), sharpCv: makeCanvas(128, 128), sigCv: makeCanvas(1, 1),
  shots: [], // 이번 촬영에서 찍은 사진(되돌리기용): {id, url, scene, sig}
  phase: 'search',
};

function effectiveLayout(corners) {
  const v = segGet($('layoutSeg'), 'auto');
  if (v !== 'auto') return v;
  return corners ? guessLayout(corners) : 'single';
}

async function openCamera(doc) {
  state.doc = doc;
  cam.shots.forEach(s => URL.revokeObjectURL(s.url));
  cam.shots = [];
  updateShotUi();
  segSet($('layoutSeg'), S.get('layout', 'auto'));
  cam.auto = S.get('autoStart', true);
  cam.outline = S.get(OUTLINE_KEY, true);
  $('autoBtn').classList.toggle('on', cam.auto);
  $('shutter').classList.toggle('auto', cam.auto);
  cam.shooter.reset();
  show('camera');
  await startCamera();
}

async function startCamera() {
  if (cam.stream) return;
  const gen = ++cam.gen;
  const msg = $('camMsg');
  if (!navigator.mediaDevices?.getUserMedia) {
    msg.textContent = '이 브라우저에서는 카메라를 바로 쓸 수 없습니다. 「사진 앱」 버튼을 쓰세요.';
    return;
  }
  msg.textContent = '카메라를 켜는 중…';
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
  } catch (e) {
    console.warn(e);
    if (gen === cam.gen) msg.textContent = '카메라 권한이 없습니다. 「사진 앱」 버튼으로 찍을 수 있습니다.';
    return;
  }
  // 권한을 묻는 사이 화면을 떠났거나 다시 켜졌으면 늦게 온 스트림은 바로 끈다.
  if (gen !== cam.gen || !onScreen('camera') || document.hidden) {
    stream.getTracks().forEach(t => t.stop());
    return;
  }
  cam.stream = stream;
  const video = $('video');
  video.srcObject = stream;
  cam.track = stream.getVideoTracks()[0];
  await video.play().catch(() => {});
  await Promise.race([
    new Promise(r => (video.readyState >= 2 ? r() : video.addEventListener('loadeddata', r, { once: true }))),
    sleep(5000),
  ]);
  if (gen !== cam.gen || !cam.stream) return;
  $('camRes').textContent = `${video.videoWidth}×${video.videoHeight}`;
  const caps = cam.track.getCapabilities?.() || {};
  $('torch').hidden = !caps.torch;
  try { await cam.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch {}
  msg.textContent = cam.mlReady ? '' : 'AI 모서리 찾기 준비 중…';
  cam.smoother.reset();
  cam.overlay.reset();
  preparePhoto(video, gen);
  cam.prevScene = null;
  cam.rawPrev = null;
  cam.det = null;
  if (!cam.running) loop(gen);
}

function stopCamera() {
  cam.gen++;
  cam.stream?.getTracks().forEach(t => t.stop());
  cam.stream = cam.track = null;
  cam.det = null;
  cam.ic = null;
  cam.overlay.reset();
  requestOverlay();
  cam.torch = false;
  $('torch').classList.remove('on');
  const v = $('video');
  if (v) v.srcObject = null;
}

// 검사 고리: 약 0.1초마다 화면을 재고, AI 검출은 걸린 시간에 맞춰 띄엄띄엄 돌린다.
async function loop(gen) {
  cam.running = true;
  try {
    while (gen === cam.gen && cam.stream) {
      const t0 = performance.now();
      if (!cam.capturing && !document.hidden) {
        try { await tick(); } catch (e) { console.warn('tick', e); }
      }
      await sleep(Math.max(30, 100 - (performance.now() - t0)));
    }
  } finally {
    cam.running = false;
  }
}

async function detectLive(canvas) {
  if (!cam.mlBroken) {
    const t0 = performance.now();
    try {
      const r = await detect(canvas, { ml: true });
      cam.detMs = cam.detMs * 0.7 + (performance.now() - t0) * 0.3;
      if (!cam.mlReady) { cam.mlReady = true; }
      return r;
    } catch (e) {
      console.warn('ml live', e);
      cam.mlBroken = true;
      toast('AI 모서리 찾기를 쓸 수 없어 기본 검출로 바꿉니다');
    }
  }
  const t0 = performance.now();
  const r = await detect(canvas, { dim: 480 }).catch(() => null);
  cam.detMs = cam.detMs * 0.7 + (performance.now() - t0) * 0.3;
  return r && r.confidence >= 0.5 ? r : null;
}

async function tick() {
  const video = $('video');
  if (video.readyState < 2 || !video.videoWidth) return;
  const vw = video.videoWidth, vh = video.videoHeight;
  const diag = Math.hypot(vw, vh);
  const now = performance.now();

  // 1) 분석용 작은 화면(긴 변 480)
  const s = Math.min(1, 480 / Math.max(vw, vh));
  const aw = Math.round(vw * s), ah = Math.round(vh * s);
  if (cam.ana.width !== aw || cam.ana.height !== ah) { cam.ana.width = aw; cam.ana.height = ah; }
  const actx = cam.ana.getContext('2d', { willReadFrequently: true });
  actx.drawImage(video, 0, 0, aw, ah);
  const px = actx.getImageData(0, 0, aw, ah).data;

  // 2) 장면 변화: 화면 전체를 64칸 너비로 줄여 직전과 비교(손떨림은 위치를 맞춰 뺀다)
  const sw = 64, sh = Math.max(8, Math.round((64 * ah) / aw));
  const scene = downsampleGray(px, aw, ah, sw, sh);
  const motion = cam.prevScene ? alignedDiff(scene, cam.prevScene, sw, sh, 2).aligned : 1;
  cam.prevScene = scene;

  // 3) 종이 찾기(AI 우선). 걸린 시간에 맞춰 간격을 둔다.
  let quadMove = 0;
  if (now - cam.lastDetAt >= Math.max(120, Math.min(450, cam.detMs * 1.3))) {
    cam.lastDetAt = now;
    const r = await detectLive(cam.ana);
    if (!cam.stream) return;
    let raw = null;
    if (r) {
      const c = scaleQuad(r.corners, 1 / s);
      if (quadCheck(c, vw, vh).ok) raw = c;
    }
    quadMove = raw && cam.rawPrev ? quadDistance(raw, cam.rawPrev, diag) : 0;
    cam.rawPrev = raw;
    cam.det = cam.smoother.update(raw, now, diag);
    cam.overlay.push(raw, now, diag);
    if (cam.mlReady || cam.mlBroken) {
      if ($('camMsg').textContent.startsWith('AI 모서리')) $('camMsg').textContent = '';
    }
  } else {
    cam.det = cam.smoother.update(cam.rawPrev, now, diag);
  }

  // 4) 선명도: 종이 안쪽 두 곳을 원래 해상도로 잘라 잰다.
  let sharp = 0;
  if (cam.det) {
    const sctx = cam.sharpCv.getContext('2d', { willReadFrequently: true });
    for (const u of [0.32, 0.68]) {
      const p = quadPoint(cam.det, u, 0.42);
      const sx = Math.max(0, Math.min(vw - 128, Math.round(p.x - 64)));
      const sy = Math.max(0, Math.min(vh - 128, Math.round(p.y - 64)));
      sctx.drawImage(video, sx, sy, 128, 128, 0, 0, 128, 128);
      const g = downsampleGray(sctx.getImageData(0, 0, 128, 128).data, 128, 128, 128, 128);
      sharp += sharpness(g, 128, 128);
    }
  }

  // 5) 자동 촬영 판단
  let r = { phase: cam.det ? 'manual' : 'search', progress: 0, fire: false };
  if (cam.auto) {
    r = cam.shooter.update({ t: now, quad: cam.det, quadMove, motion, sharp, scene, sceneW: sw, sceneH: sh });
    if (r.wantSig) cam.shooter.recheck(liveSignature(video, cam.det), now);
    if (r.fire) {
      const sig = liveSignature(video, cam.det);
      if (cam.shooter.isSame(sig)) cam.shooter.markSame();
      else capture('auto', { scene, sig });
    }
  }
  cam.phase = r.phase;
  if (TRACE) TRACE.push({ t: Math.round(now), phase: r.phase, motion: +motion.toFixed(4), move: +quadMove.toFixed(4), sharp: Math.round(sharp), det: !!cam.det, ml: cam.mlReady, detMs: Math.round(cam.detMs) });
  requestOverlay();
  $('autoRing').style.strokeDashoffset = String(226 * (1 - (r.progress || 0)));
  const m = $('camMsg');
  if (!cam.capturing && !m.textContent.startsWith('AI 모서리')) {
    m.dataset.phase = r.phase;
    m.textContent = cam.auto ? (PHASE_MSG[r.phase] ?? '') : (cam.det ? '' : '종이를 찾는 중…');
  }
}

// 지금 화면의 쪽 서명(같은 쪽인지 가리는 데 쓴다). 긴 변 720으로 떠서 사각형 안을 편다.
function liveSignature(video, quad) {
  if (!quad) return null;
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.min(1, 720 / Math.max(vw, vh));
  const w = Math.round(vw * s), h = Math.round(vh * s);
  if (cam.sigCv.width !== w || cam.sigCv.height !== h) { cam.sigCv.width = w; cam.sigCv.height = h; }
  const ctx = cam.sigCv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  return pageSignature(ctx.getImageData(0, 0, w, h).data, w, h, scaleQuad(quad, s));
}

function scaleQuad(c, k) {
  const f = p => ({ x: p.x * k, y: p.y * k });
  return { topLeft: f(c.topLeft), topRight: f(c.topRight), bottomRight: f(c.bottomRight), bottomLeft: f(c.bottomLeft) };
}

// 종이 테두리는 검사 고리(0.1초)와 따로 화면 주기(requestAnimationFrame)로 그린다. 움직이거나 흐려지는 동안만 이어 그린다.
function requestOverlay() {
  if (cam.ovRaf) return;
  cam.ovRaf = requestAnimationFrame(t => {
    cam.ovRaf = 0;
    if (drawOverlay(t)) requestOverlay();
  });
}

// 반환값: 다음 화면도 그려야 하면 참
function drawOverlay(t = performance.now()) {
  const video = $('video');
  const cv = $('overlay');
  const dpr = window.devicePixelRatio || 1;
  const cw = cv.clientWidth, ch = cv.clientHeight;
  if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
    cv.width = Math.round(cw * dpr);
    cv.height = Math.round(ch * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  if (!cam.stream || !video.videoWidth || !cam.outline) return false;
  const vw = video.videoWidth, vh = video.videoHeight;
  const f = cam.overlay.frame(t, Math.hypot(vw, vh));
  if (!f.quad) return f.busy;
  const k = Math.min(cw / vw, ch / vh);
  const ox = (cw - vw * k) / 2, oy = (ch - vh * k) / 2;
  const P = p => [ox + p.x * k, oy + p.y * k];
  const c = f.quad;
  const color = { wait: '#3ccf7a', same: '#3ccf7a', steady: '#4f8dff', focus: '#4f8dff', manual: '#4f8dff', fire: '#ffffff' }[cam.phase] || '#ffcc33';
  // 안을 칠하지 않고 가는 선만 긋는다(칠한 면이 흔들릴 때 가장 거슬렸다).
  ctx.globalAlpha = 0.9 * f.alpha;
  ctx.beginPath();
  ctx.moveTo(...P(c.topLeft));
  ctx.lineTo(...P(c.topRight));
  ctx.lineTo(...P(c.bottomRight));
  ctx.lineTo(...P(c.bottomLeft));
  ctx.closePath();
  ctx.lineWidth = 2;
  ctx.strokeStyle = color;
  ctx.stroke();
  if (effectiveLayout(c) === 'spread') {
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(...P(mid(c.topLeft, c.topRight)));
    ctx.lineTo(...P(mid(c.bottomLeft, c.bottomRight)));
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

// 사진 품질로 찍기. 브라우저가 ImageCapture.takePhoto를 지원하면 카메라의 사진 처리를 거친 정지 사진을 받는다.
// 영상 프레임보다 해상도가 높을 수 있다(아이폰 Safari 영상은 720p~1080p로 나온다는 보고가 많다).
// 카메라를 켤 때 사진 크기를 미리 물어 영상보다 STILL_GAIN배 넘게 크지 않으면 이 카메라에서는 쓰지 않는다(느리기만 하다).
const STILL_GAIN = 1.2;
async function preparePhoto(video, gen) {
  cam.ic = null;
  cam.photoOk = false;
  cam.photoSettings = null;
  cam.photoFails = 0;
  if (!S.get(PHOTO_KEY, true) || typeof ImageCapture !== 'function' || !cam.track) return;
  try {
    const ic = new ImageCapture(cam.track);
    let pc = null;
    try { pc = await ic.getPhotoCapabilities(); } catch {}
    if (gen !== cam.gen) return;
    const mw = pc?.imageWidth?.max, mh = pc?.imageHeight?.max;
    const frame = video.videoWidth * video.videoHeight;
    if (mw && mh && mw * mh < frame * STILL_GAIN) return; // 사진이 영상보다 크지 않다
    cam.ic = ic;
    cam.photoSettings = mw && mh ? { imageWidth: mw, imageHeight: mh } : null;
    cam.photoOk = true; // 크기를 모르면 한 번 찍어 보고 정한다
  } catch (e) { console.warn('ImageCapture', e); }
}

// 다음 경우엔 null을 돌려주고 셔터 순간의 영상 프레임을 쓴다: 지원 안 함·설정에서 끔·3초 넘게 걸림·화면 비율이 영상과
// 다름(모서리 좌표를 옮길 수 없음)·영상보다 크지 않음·받는 사이 쪽이 바뀜(셔터 순간과 쪽 서명이 다름).
// 기기 탓으로 두 번 못 쓰면(시간 초과·오류) 이 카메라에서는 더 시도하지 않는다.
async function takeStill(video, quad, sig0) {
  const ic = cam.ic;
  if (!cam.photoOk || !ic || !S.get(PHOTO_KEY, true)) return null;
  const vw = video.videoWidth, vh = video.videoHeight;
  let fail = '';
  try {
    $('camMsg').textContent = '사진을 받는 중… 잠깐 그대로 두세요';
    const settings = cam.photoSettings;
    const p = ic.takePhoto(settings || undefined).catch(e => {
      if (!settings) throw e;
      cam.photoSettings = null; // 가장 큰 크기를 거절하면 기본 크기로 다시
      return ic.takePhoto();
    });
    p.catch(() => {}); // 시간이 넘은 뒤 실패해도 조용히
    const blob = await Promise.race([p, sleep(3000).then(() => null)]);
    if (!blob?.size) { fail = 'timeout'; return null; }
    const c = await loadCanvas(blob);
    const k = c.width / vw;
    const drop = () => { c.width = c.height = 0; return null; };
    if (Math.abs(c.height / vh - k) / k > 0.02 || c.width * c.height < vw * vh * STILL_GAIN) {
      cam.photoOk = false; // 비율이 다르거나 크지 않다: 이 카메라에서는 그만 쓴다
      return drop();
    }
    if (sig0 && quad && !(sigDistance(sig0, stillSignature(c, scaleQuad(quad, k))) < AUTO_SHOT.sameSig)) return drop(); // 쪽을 넘기기 시작했다
    cam.photoFails = 0;
    return { canvas: c, k, blob: c.scaled || blob.type !== 'image/jpeg' ? null : blob };
  } catch (e) {
    console.warn('takePhoto', e);
    fail = e?.name || 'error';
    return null;
  } finally {
    if (fail && ++cam.photoFails >= 2) cam.photoOk = false;
  }
}

// 정지 사진의 쪽 서명(liveSignature와 같은 방법, 긴 변 720)
function stillSignature(c, quad) {
  const s = Math.min(1, 720 / Math.max(c.width, c.height));
  const w = Math.round(c.width * s), h = Math.round(c.height * s);
  const cv = makeCanvas(w, h);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(c, 0, 0, w, h);
  return pageSignature(ctx.getImageData(0, 0, w, h).data, w, h, scaleQuad(quad, s));
}

async function capture(kind, extra = {}) {
  if (cam.capturing) return;
  const video = $('video');
  if (!video.videoWidth || !state.doc) return;
  const docId = state.doc.id; // 저장하는 동안 화면이 바뀌어도 찍은 문서에 넣는다
  cam.capturing = true;
  try {
    const frame = grabFrame(video); // 셔터 순간의 프레임(사진 품질로 못 찍으면 이것을 쓴다)
    const quad0 = cam.det;
    const sig0 = extra.sig || liveSignature(video, quad0);
    const still = await takeStill(video, quad0, sig0);
    // 그림을 손에 넣은 뒤에 번쩍임·소리를 낸다(사진을 받는 동안 쪽을 넘기지 않게).
    const flash = $('flash');
    flash.classList.add('on');
    setTimeout(() => flash.classList.remove('on'), 60);
    shutterSound();
    let c, s, kept = null;
    if (still) {
      ({ canvas: c, k: s, blob: kept } = still);
      frame.canvas.width = frame.canvas.height = 0; // 큰 캔버스 메모리를 바로 돌려준다
    } else {
      ({ canvas: c, s } = frame);
    }
    // 실제로 저장한 그림의 크기를 보여 준다(사진 품질로 찍었는지, 영상 프레임인지).
    $('camRes').textContent = still ? `사진 ${c.width}×${c.height}` : `영상 ${video.videoWidth}×${video.videoHeight}`;
    const live = quad0 ? scaleQuad(quad0, s) : null;
    // 찍은 그 프레임에서 AI로 한 번 더 찾아 모서리를 정확히 한다. 화면에 보이던 사각형과 크게 다르면 화면 쪽을 믿는다.
    const r = await detectBest(c).catch(() => null);
    const diag = Math.hypot(c.width, c.height);
    let corners = live || defaultCorners(c.width, c.height);
    if (r && (!live || quadDistance(r.corners, live, diag) < 0.05)) corners = r.corners;
    else if (!live && r) corners = r.corners;
    const blob = kept || await toBlob(c, QUALITY.shot); // 받은 사진이 JPEG 그대로면 다시 압축하지 않는다
    const shot = {
      id: store.uid(),
      docId,
      blob,
      corners,
      layout: effectiveLayout(corners),
      spine: null,
      dewarp: S.get(DEWARP_KEY, true),
    };
    const review = kind === 'manual' && S.get('review', true);
    if (review) shot.reviewing = true;
    await store.put('shots', shot);
    const sig = sig0;
    cam.shooter.captured(extra.scene || cam.prevScene, sig);
    cam.shots.push({ id: shot.id, url: URL.createObjectURL(blob), scene: extra.scene || cam.prevScene, sig });
    updateShotUi(true);
    if (review) {
      stopCamera();
      await openEditor(shot, { isNew: true, from: 'camera' });
    } else {
      jobs.add(shot.id);
    }
  } catch (e) {
    console.error(e);
    cam.shooter.failed(performance.now());
    toast('촬영에 실패했습니다: ' + e.message);
  } finally {
    cam.capturing = false;
  }
}

function updateShotUi(pop = false) {
  const n = cam.shots.length;
  $('shotCount').textContent = String(n);
  const last = cam.shots[n - 1];
  if (last) $('lastThumb').src = last.url;
  else $('lastThumb').removeAttribute('src');
  $('camUndo').hidden = n === 0;
  if (pop) {
    const b = $('camDone');
    b.classList.remove('pop');
    void b.offsetWidth;
    b.classList.add('pop');
  }
}

// 방금 찍은 사진 지우기(흐리게 찍혔거나 같은 쪽을 또 찍은 경우). 지우면 그 쪽을 다시 찍을 수 있게 무장한다.
async function undoLastShot() {
  const last = cam.shots.pop();
  if (!last) return;
  jobs.list = jobs.list.filter(id => id !== last.id);
  const pages = (await store.byDoc('pages', state.doc.id)).filter(p => p.shotId === last.id);
  await store.tx(['shots', 'pages'], 'readwrite', s => {
    s.shots.delete(last.id);
    for (const p of pages) s.pages.delete(p.id);
  });
  if (pages.length) await store.updateDoc(state.doc.id, d => { d.order = d.order.filter(id => !pages.some(p => p.id === id)); });
  URL.revokeObjectURL(last.url);
  const prev = cam.shots[cam.shots.length - 1];
  cam.shooter.captured(prev?.scene || null, prev?.sig || null);
  cam.shooter.armed = true;
  updateShotUi();
  updatePending();
  toast('방금 찍은 사진을 지웠습니다', 1500);
}

// 사진 앱 카메라나 앨범에서 가져온 사진
async function importFiles(files, review) {
  if (!files.length) return;
  const docId = state.doc.id;
  let ok = 0, failed = 0, single = null, fullFallback = 0;
  for (let i = 0; i < files.length; i++) {
    busy(files.length > 1 ? `사진을 읽는 중… ${i + 1}/${files.length}` : '사진을 읽는 중…');
    try {
      const f = files[i];
      const c = await loadCanvas(f);
      const r = await detectBest(c);
      // 너무 커서 줄였거나 JPEG가 아니면 줄인 그림을 저장한다(모서리 좌표가 그 그림 기준이다).
      const blob = c.scaled || f.type !== 'image/jpeg' ? await toBlob(c, QUALITY.shot) : f;
      // 앨범 사진은 카메라 화면의 배치 선택을 거치지 않으므로 사각형 모양으로 고른다.
      // 종이를 못 찾았으면 종이가 화면을 꽉 채운 사진일 가능성이 높아 거의 전체(2% 안쪽)를 잡는다.
      const corners = r ? r.corners : defaultCorners(c.width, c.height, 0.02);
      if (!r) fullFallback++;
      const shot = { id: store.uid(), docId, blob, corners, layout: r ? guessLayout(r.corners) : 'single', spine: null, dewarp: S.get(DEWARP_KEY, true) };
      if (review && files.length === 1) shot.reviewing = true;
      await store.put('shots', shot);
      ok++;
      if (shot.reviewing) single = shot;
      else jobs.add(shot.id);
    } catch (e) {
      console.error(e);
      failed++;
    }
  }
  busy(null);
  if (failed) toast(`사진 ${failed}장을 읽지 못했습니다`, 3500);
  else if (fullFallback && !single) toast('종이 테두리를 못 찾은 사진은 전체를 썼습니다. 쪽 보기의 「다시 자르기」로 맞출 수 있습니다.', 4000);
  if (single) {
    await openEditor(single, { isNew: true, from: onScreen('camera') ? 'camera' : 'doc' });
  } else if (ok) {
    if (!onScreen('camera')) await openDoc(docId);
    else toast(`${ok}장을 넣었습니다`);
  }
}

// ---------- 모서리 편집 ----------
async function openEditor(shot, opts) {
  show('edit');
  busy('사진을 여는 중…');
  try {
    const src = await loadCanvas(shot.blob);
    segSet($('editLayout'), shot.layout);
    $('editDewarp').checked = !!shot.dewarp;
    await nextFrame();
    state.edit?.editor?.destroy();
    $('editorHost').innerHTML = '';
    const editor = createCornerEditor({
      container: $('editorHost'),
      image: src,
      corners: shot.corners,
      magnifier: { zoom: 2.2, size: 120 },
      toolbar: { enabled: false },
      theme: { accent: '#4f8dff', mask: 'rgba(0,0,0,.55)', handleSize: 22 },
      handleHitArea: 48,
    });
    state.edit = { shot, opts, src, editor };
  } finally {
    busy(null);
  }
}

async function closeEditor(to) {
  state.edit?.editor?.destroy();
  const ed = state.edit;
  state.edit = null;
  if (to === 'camera') {
    show('camera');
    await startCamera();
  } else if (to === 'page' && state.doc) {
    await openDoc(state.doc.id, false);
    openPage(Math.min(state.pageIndex, state.pages.length - 1));
  } else if (state.doc) {
    await openDoc(state.doc.id);
  }
  return ed;
}

async function editConfirm() {
  const ed = state.edit;
  if (!ed) return;
  ed.shot.corners = ed.editor.getCorners();
  const layout = segGet($('editLayout'));
  if (layout !== ed.shot.layout) ed.shot.skipSides = []; // 배치를 바꾸면 지운 반쪽 기록은 의미가 없다
  ed.shot.layout = layout;
  ed.shot.dewarp = $('editDewarp').checked;
  if (ed.shot.layout === 'spread') {
    await openSplit(ed);
  } else {
    ed.shot.spine = null;
    await finishShot(ed);
  }
}

async function finishShot(ed) {
  ed.shot.reviewing = false;
  ed.shot.done = false;
  await store.put('shots', ed.shot);
  jobs.add(ed.shot.id);
  state.edit = ed;
  await closeEditor(ed.opts.from);
}

// ---------- 두 쪽 나누기 ----------
let splitRatio = 0.5;
async function openSplit(ed) {
  busy('펼친 면을 펴는 중…');
  try {
    const prev = await spreadPreview(ed.shot);
    show('split');
    const cv = $('splitCanvas');
    cv.width = prev.canvas.width;
    cv.height = prev.canvas.height;
    cv.getContext('2d').drawImage(prev.canvas, 0, 0);
    splitRatio = ed.shot.spine ?? prev.ratio;
    await nextFrame();
    placeSplitLine();
  } finally {
    busy(null);
  }
}
function placeSplitLine() {
  const cv = $('splitCanvas').getBoundingClientRect();
  const stage = $('splitStage').getBoundingClientRect();
  const line = $('splitLine');
  line.style.left = `${cv.left - stage.left + cv.width * splitRatio}px`;
  line.style.top = `${cv.top - stage.top}px`;
  line.style.bottom = 'auto';
  line.style.height = `${cv.height}px`;
}
function initSplitDrag() {
  const stage = $('splitStage');
  const move = e => {
    const r = $('splitCanvas').getBoundingClientRect();
    splitRatio = Math.max(0.2, Math.min(0.8, (e.clientX - r.left) / r.width));
    placeSplitLine();
  };
  stage.addEventListener('pointerdown', e => {
    stage.setPointerCapture(e.pointerId);
    move(e);
  });
  stage.addEventListener('pointermove', e => {
    if (stage.hasPointerCapture(e.pointerId)) move(e);
  });
}

// ---------- 문서 ----------
async function openDoc(id, showScreen = true) {
  state.doc = await store.get('docs', id);
  if (!state.doc) return showHome();
  $('docTitle').value = state.doc.title;
  if (showScreen) show('doc');
  await renderDoc();
}

async function loadPages() {
  const id = state.doc.id;
  const [doc, pages] = await Promise.all([store.get('docs', id), store.byDoc('pages', id)]);
  if (!doc) { state.pages = []; return; }
  if (state.doc?.id === id) state.doc = doc;
  const map = Object.fromEntries(pages.map(p => [p.id, p]));
  state.pages = doc.order.map(pid => map[pid]).filter(Boolean);
}

let renderSeq = 0;
async function renderDoc() {
  const seq = ++renderSeq;
  await loadPages();
  if (seq !== renderSeq) return; // 더 늦게 시작한 그리기가 있으면 이건 버린다
  releaseUrls();
  const grid = $('pageGrid');
  grid.innerHTML = '';
  state.pages.forEach((p, i) => {
    const li = document.createElement('li');
    const img = document.createElement('img');
    img.src = url(p.thumb);
    img.alt = `${i + 1}쪽`;
    const n = document.createElement('div');
    n.className = 'n';
    n.textContent = String(i + 1);
    li.append(img, n);
    li.onclick = () => openPage(i);
    grid.append(li);
  });
  $('docPdf').disabled = state.pages.length === 0;
  updatePending();
}

// ---------- 쪽 보기 ----------
let pageUrl = null;
function openPage(i) {
  if (!state.pages.length) return openDoc(state.doc.id);
  state.pageIndex = Math.max(0, Math.min(state.pages.length - 1, i));
  const p = state.pages[state.pageIndex];
  show('page');
  $('pageView').classList.remove('zoomed');
  if (pageUrl) URL.revokeObjectURL(pageUrl);
  pageUrl = URL.createObjectURL(p.out);
  $('pageImg').src = pageUrl;
  $('pageNo').textContent = `${state.pageIndex + 1} / ${state.pages.length}`;
  $('filterRow').querySelectorAll('button').forEach(b => {
    b.classList.toggle('on', b.dataset.f === p.filter);
    b.textContent = b.dataset.f === 'auto' && p.filter === 'auto' && p.autoKind
      ? `자동 · ${AUTO_KINDS[p.autoKind] || ''}` : FILTERS[b.dataset.f];
  });
  $('pagePrev').disabled = state.pageIndex === 0;
  $('pageNext').disabled = state.pageIndex === state.pages.length - 1;
}

async function rerender(change) {
  const p = state.pages[state.pageIndex];
  busy('다시 그리는 중…');
  try {
    change(p);
    await renderPage(p);
    await store.put('pages', p);
    await store.updateDoc(state.doc.id, () => {});
    openPage(state.pageIndex);
  } catch (e) {
    toast('실패했습니다: ' + e.message);
  } finally {
    busy(null);
  }
}

async function movePage(delta) {
  const i = state.pageIndex, j = i + delta;
  if (j < 0 || j >= state.pages.length) return;
  const a = state.pages[i].id, b = state.pages[j].id;
  await store.updateDoc(state.doc.id, d => {
    const ia = d.order.indexOf(a), ib = d.order.indexOf(b);
    if (ia < 0 || ib < 0) return false;
    [d.order[ia], d.order[ib]] = [d.order[ib], d.order[ia]];
  });
  await loadPages();
  openPage(j);
  toast(`${j + 1}쪽으로 옮겼습니다`, 1200);
}

async function deletePage() {
  const p = state.pages[state.pageIndex];
  if (!confirm(`${state.pageIndex + 1}쪽을 지울까요?`)) return;
  const rest = (await store.byDoc('pages', state.doc.id)).filter(x => x.shotId === p.shotId && x.id !== p.id);
  const shot = await store.get('shots', p.shotId);
  await store.tx(['pages', 'shots'], 'readwrite', s => {
    s.pages.delete(p.id);
    if (!rest.length) s.shots.delete(p.shotId);
    else if (shot && p.side !== 'full') {
      // 펼친 면의 한쪽만 지웠으면 기록해 두어, 다시 자를 때 지운 쪽이 되살아나지 않게 한다.
      shot.skipSides = [...new Set([...(shot.skipSides || []), p.side])];
      s.shots.put(shot);
    }
  });
  await store.updateDoc(state.doc.id, d => { d.order = d.order.filter(id => id !== p.id); });
  await loadPages();
  if (state.pages.length) openPage(state.pageIndex);
  else openDoc(state.doc.id);
}

async function filterAll(f) {
  await jobs.idle();
  await loadPages();
  const list = state.pages.slice();
  try {
    for (let i = 0; i < list.length; i++) {
      busy(`모든 쪽에 「${FILTERS[f]}」 적용 중… ${i + 1}/${list.length}`);
      const p = list[i];
      if (p.filter === f && f !== 'auto') continue;
      p.filter = f;
      await renderPage(p);
      await store.put('pages', p);
    }
    await store.updateDoc(state.doc.id, () => {});
    S.set('filter', f);
    toast(`모든 쪽을 「${FILTERS[f]}」로 바꿨습니다. 새로 찍는 쪽도 이 필터로 시작합니다.`, 3500);
  } catch (e) {
    toast('실패했습니다: ' + e.message);
  } finally {
    busy(null);
    await renderDoc();
  }
}

// ---------- 글자 읽기(OCR) ----------
// 한 쪽을 읽어 page.ocr에 둔다(이미 읽었고 언어가 같으면 다시 읽지 않는다). 읽기는 기기 안에서만 한다.
class Cancelled extends Error {}
let ocrCancel = false;
async function readPage(p, label) {
  const lang = S.get('ocrLang', 'kor+eng');
  if (p.ocr && p.ocr.lang === lang) return p.ocr;
  const r = await ocr.recognize(p.out, {
    lang,
    onProgress: m => { const t = ocr.progressText(m); if (t && !ocrCancel) $('busyMsg').textContent = label ? `${label} · ${t}` : t; },
  });
  if (ocrCancel) throw new Cancelled();
  p.ocr = { text: r.text, conf: r.conf, lang };
  // 읽는 동안 이 쪽이 지워졌거나 다시 그려졌으면 저장하지 않는다(다시 그린 그림과 글이 어긋나지 않게).
  await store.tx(['pages'], 'readwrite', s => {
    s.pages.get(p.id).onsuccess = e => {
      const cur = e.target.result;
      if (cur && cur.out === p.out) { cur.ocr = p.ocr; s.pages.put(cur); }
    };
  });
  return p.ocr;
}

function startOcrBusy(msg) {
  ocrCancel = false;
  busy(msg, () => { ocrCancel = true; ocr.close(); });
}

async function readCurrentPage() {
  const p = state.pages[state.pageIndex];
  if (!p) return;
  if (!(p.ocr && p.ocr.lang === S.get('ocrLang', 'kor+eng'))) startOcrBusy('글자를 읽는 중…');
  try {
    const r = await readPage(p);
    busy(null);
    showText([{ n: state.pageIndex + 1, ...r }], `${state.pageIndex + 1}쪽`);
  } catch (e) {
    busy(null);
    if (!(e instanceof Cancelled) && !ocrCancel) toast('글자를 읽지 못했습니다: ' + e.message, 4500);
  }
}

async function readAllPages() {
  const docId = state.doc.id;
  startOcrBusy('남은 사진을 처리하는 중…');
  await jobs.idle();
  if (state.doc?.id !== docId) return busy(null);
  await loadPages();
  const pages = state.pages.slice();
  const out = [];
  try {
    for (let i = 0; i < pages.length; i++) {
      if (ocrCancel) throw new Cancelled();
      const label = `${i + 1}/${pages.length}쪽`;
      $('busyMsg').textContent = `글자를 읽는 중… ${label}`;
      out.push({ n: i + 1, ...(await readPage(pages[i], label)) });
    }
    busy(null);
    showText(out, state.doc.title);
  } catch (e) {
    busy(null);
    if (e instanceof Cancelled || ocrCancel) {
      if (out.length) showText(out, state.doc.title, `${pages.length}쪽 중 ${out.length}쪽까지만 읽었습니다. 다시 누르면 읽은 쪽은 건너뜁니다.`);
    } else toast('글자를 읽지 못했습니다: ' + e.message, 4500);
  }
}

let textParts = [], textTitle = '';
function composeText() {
  const withNo = $('textPages').checked && textParts.length > 1;
  return textParts.map(p => (withNo ? `[${p.n}쪽]\n` : '') + (p.text || '(읽은 글자 없음)')).join('\n\n');
}
function showText(parts, title, note) {
  textParts = parts;
  textTitle = title;
  $('textTitle').textContent = parts.length > 1 ? `읽은 글자 · 전체 ${parts.length}쪽` : `읽은 글자 · ${title}`;
  const conf = Math.round(parts.reduce((a, p) => a + (p.conf || 0), 0) / Math.max(1, parts.length));
  const low = parts.filter(p => (p.conf || 0) < 60).map(p => p.n);
  $('textInfo').textContent = [
    note,
    `엔진 확신도 평균 ${conf}점${low.length ? ` · 낮은 쪽: ${low.slice(0, 8).join(', ')}${low.length > 8 ? '…' : ''}` : ''}.`,
    '틀린 곳은 여기서 고친 뒤 복사하세요. 흑백(자동) 필터에서 가장 잘 읽힙니다.',
  ].filter(Boolean).join(' ');
  $('textPages').closest('label').hidden = parts.length < 2;
  $('textOut').value = composeText();
  $('textDlg').showModal();
}
async function copyText() {
  const v = $('textOut').value;
  try {
    await navigator.clipboard.writeText(v);
  } catch {
    $('textOut').select();
    document.execCommand('copy');
  }
  toast('복사했습니다', 1500);
}
async function saveText() {
  const f = new File([$('textOut').value], safeName(textTitle) + '.txt', { type: 'text/plain' });
  if (navigator.canShare?.({ files: [f] })) {
    try { await navigator.share({ files: [f], title: textTitle }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  download(f);
}

// ---------- 내보내기 ----------
// iOS는 공유 시트를 사용자의 탭 직후에만 열어 준다. PDF를 만드는 데 시간이 걸리면 그 기회가 지나가므로,
// 다 만든 뒤 「공유」 버튼을 한 번 더 누르게 한다. 공유가 안 되면 같은 창에서 「파일로 받기」를 쓸 수 있다.
function download(f) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(f);
  a.download = f.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function offerShare(files, title) {
  const dlg = document.createElement('dialog');
  dlg.innerHTML = `<h2>준비됐습니다</h2><p class="small"></p><menu style="gap:8px;flex-wrap:wrap">
    <button class="btn ghost" value="close">닫기</button><button class="btn ghost" value="download">파일로 받기</button>
    <button class="btn primary" value="share">공유 · 저장</button></menu>`;
  dlg.querySelector('p').textContent = files.length === 1
    ? `${files[0].name} (${(files[0].size / 1048576).toFixed(1)}MB). 공유 시트에서 「파일에 저장」이나 굿노트를 고르세요.`
    : `사진 ${files.length}장. 공유 시트에서 「이미지 저장」을 고르면 사진 앱에 들어갑니다.`;
  const canShare = !!navigator.canShare?.({ files });
  if (!canShare) dlg.querySelector('[value="share"]').hidden = true;
  document.body.append(dlg);
  dlg.showModal();
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.querySelector('menu').addEventListener('click', async e => {
    const v = e.target.closest('button')?.value;
    if (!v) return;
    if (v === 'close') return close();
    if (v === 'download') { files.forEach(download); return; }
    try {
      await navigator.share({ files, title });
      close();
    } catch (err) {
      if (err.name !== 'AbortError') toast('공유하지 못했습니다. 「파일로 받기」를 눌러 보세요. (' + err.message + ')', 4500);
    }
  });
}

function safeName(s) {
  const t = (s || '스캔').replace(/:/g, '-').replace(/[\\/*?"<>|]+/g, ' ').trim().slice(0, 80);
  return t || '스캔';
}

async function exportPdf() {
  const docId = state.doc.id;
  busy('남은 사진을 처리하는 중…');
  await jobs.idle();
  if (state.doc?.id !== docId) return busy(null);
  await loadPages();
  if (!state.pages.length) return busy(null);
  try {
    if (!window.jspdf?.jsPDF) throw new Error('PDF 도구를 불러오지 못했습니다. 인터넷에 연결된 상태에서 앱을 한 번 다시 열어 주세요.');
    const { jsPDF } = window.jspdf;
    const a4 = S.get('pdfSize', 'image') === 'a4';
    const pages = state.pages.slice();
    const title = state.doc.title;
    let pdf = null;
    for (let i = 0; i < pages.length; i++) {
      busy(`PDF를 만드는 중… ${i + 1}/${pages.length}`);
      const p = pages[i];
      const bytes = new Uint8Array(await p.out.arrayBuffer());
      const land = p.w > p.h;
      let pw, ph;
      if (a4) { pw = land ? 297 : 210; ph = land ? 210 : 297; }
      else { pw = land ? 297 : 210; ph = (pw * p.h) / p.w; }
      const k = Math.min(pw / p.w, ph / p.h);
      const iw = p.w * k, ih = p.h * k;
      const fmt = [pw, ph];
      const orient = land ? 'l' : 'p';
      if (!pdf) pdf = new jsPDF({ unit: 'mm', format: fmt, orientation: orient, compress: true });
      else pdf.addPage(fmt, orient);
      pdf.addImage(bytes, 'JPEG', (pw - iw) / 2, (ph - ih) / 2, iw, ih, undefined, 'NONE');
    }
    pdf.setProperties({ title });
    const blob = pdf.output('blob');
    busy(null);
    offerShare([new File([blob], safeName(title) + '.pdf', { type: 'application/pdf' })], title);
  } catch (e) {
    busy(null);
    console.error(e);
    toast('PDF를 만들지 못했습니다: ' + e.message, 4500);
  }
}

async function exportImages() {
  await jobs.idle();
  await loadPages();
  const base = safeName(state.doc.title);
  const files = state.pages.map((p, i) => new File([p.out], `${base}_${String(i + 1).padStart(3, '0')}.jpg`, { type: 'image/jpeg' }));
  if (files.length) offerShare(files, state.doc.title);
}

// ---------- 설정 ----------
function openSettings() {
  const sel = $('setFilter');
  sel.innerHTML = Object.entries(FILTERS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  sel.value = S.get('filter', 'auto');
  $('setReview').checked = S.get('review', true);
  $('setAutoStart').checked = S.get('autoStart', true);
  $('setSound').checked = S.get('sound', true);
  $('setDewarp').checked = S.get(DEWARP_KEY, true);
  $('setOutline').checked = S.get(OUTLINE_KEY, true);
  $('setPhoto').checked = S.get(PHOTO_KEY, true);
  $('setPhoto').parentElement.hidden = typeof ImageCapture !== 'function'; // 못 쓰는 브라우저에서는 숨긴다
  $('setPdfSize').value = S.get('pdfSize', 'image');
  const ol = $('setOcrLang');
  ol.innerHTML = Object.entries(ocr.OCR_LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  ol.value = S.get('ocrLang', 'kor+eng');
  navigator.storage?.estimate?.().then(({ usage, quota }) => {
    $('storageInfo').textContent = `저장소 사용량: ${(usage / 1048576).toFixed(0)}MB / 약 ${(quota / 1073741824).toFixed(1)}GB`;
  });
  $('settingsDlg').showModal();
}

async function showHome() {
  state.doc = null;
  show('home');
  await renderHome();
}

// ---------- 연결 ----------
function wire() {
  document.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });
  $('btnNewScan').onclick = async () => openCamera(await newDoc());
  $('fileImport').onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    state.doc = await newDoc();
    await importFiles(files, files.length === 1 && S.get('review', true));
  };
  $('btnSettings').onclick = openSettings;
  $('settingsDlg').addEventListener('close', () => {
    S.set('filter', $('setFilter').value);
    S.set('review', $('setReview').checked);
    S.set('autoStart', $('setAutoStart').checked);
    S.set('sound', $('setSound').checked);
    S.set(DEWARP_KEY, $('setDewarp').checked);
    S.set(OUTLINE_KEY, $('setOutline').checked);
    S.set(PHOTO_KEY, $('setPhoto').checked);
    cam.outline = $('setOutline').checked;
    S.set('pdfSize', $('setPdfSize').value);
    S.set('ocrLang', $('setOcrLang').value);
  });

  segInit($('layoutSeg'), v => S.set('layout', v));
  $('camClose').onclick = () => (cam.shots.length || pendingCount() ? openDoc(state.doc.id) : discardEmptyAndHome());
  $('camDone').onclick = () => openDoc(state.doc.id);
  $('camUndo').onclick = undoLastShot;
  $('shutter').onclick = () => capture('manual');
  $('autoBtn').onclick = () => {
    cam.auto = !cam.auto;
    cam.shooter.armed = true;
    cam.shooter.stillSince = null;
    $('autoBtn').classList.toggle('on', cam.auto);
    $('shutter').classList.toggle('auto', cam.auto);
    S.set('autoStart', cam.auto);
    toast(cam.auto ? '자동 촬영: 책이 멈추고 초점이 맞으면 찍고, 쪽을 넘기면 다음 장을 기다립니다' : '자동 촬영을 껐습니다');
  };
  $('torch').onclick = async () => {
    cam.torch = !cam.torch;
    try {
      await cam.track.applyConstraints({ advanced: [{ torch: cam.torch }] });
      $('torch').classList.toggle('on', cam.torch);
    } catch { toast('플래시를 켤 수 없습니다'); }
  };
  $('fileCapture').onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) await importFiles(files, S.get('review', true));
  };

  segInit($('editLayout')); // 한 장의 배치만 바꾼다(카메라 기본값은 건드리지 않음)
  $('editOk').onclick = editConfirm;
  $('editCancel').onclick = async () => {
    const ed = state.edit;
    if (ed?.opts.isNew) {
      await store.del('shots', ed.shot.id);
      const i = cam.shots.findIndex(s => s.id === ed.shot.id);
      if (i >= 0) { URL.revokeObjectURL(cam.shots[i].url); cam.shots.splice(i, 1); }
      const prev = cam.shots[cam.shots.length - 1];
      cam.shooter.captured(prev?.scene || null, prev?.sig || null);
      cam.shooter.armed = true;
      updateShotUi();
    }
    await closeEditor(ed?.opts.from || 'doc');
  };
  $('editAI').onclick = async () => {
    const ed = state.edit;
    if (!ed) return;
    busy('AI 모델로 찾는 중… (처음 한 번은 3MB를 받습니다)');
    try {
      const r = await detect(ed.src, { ml: true });
      if (r) { ed.editor.setCorners(r.corners); toast(`찾았습니다 (확신도 ${Math.round(r.confidence * 100)}%)`); }
      else toast('AI도 종이를 찾지 못했습니다. 모서리를 직접 끌어 주세요.');
    } catch (e) {
      toast('AI 모델을 불러오지 못했습니다: ' + e.message);
    } finally { busy(null); }
  };
  $('editFull').onclick = () => {
    const ed = state.edit;
    if (ed) ed.editor.setCorners(defaultCorners(ed.src.width, ed.src.height, 0.005));
  };

  initSplitDrag();
  window.addEventListener('resize', () => onScreen('split') && placeSplitLine());
  $('splitBack').onclick = async () => {
    const ed = state.edit;
    show('edit');
    state.edit = ed;
  };
  $('splitOk').onclick = async () => {
    const ed = state.edit;
    ed.shot.spine = splitRatio;
    await finishShot(ed);
  };

  $('docBack').onclick = showHome;
  $('docTitle').onchange = async () => {
    const t = $('docTitle').value.trim() || docTitleNow();
    $('docTitle').value = t;
    const d = await store.updateDoc(state.doc.id, doc => { doc.title = t; });
    if (d) state.doc = d;
  };
  $('docAdd').onclick = () => openCamera(state.doc);
  $('docPdf').onclick = exportPdf;
  $('docMenu').onclick = () => $('docMenuDlg').showModal();
  $('docMenuDlg').addEventListener('close', async () => {
    const v = $('docMenuDlg').returnValue;
    $('docMenuDlg').returnValue = '';
    if (v === 'images') await exportImages();
    if (v === 'ocr') await readAllPages();
    if (v === 'filterAll') $('filterDlg').showModal();
    if (v === 'reverse') {
      await store.updateDoc(state.doc.id, d => { d.order.reverse(); });
      await renderDoc();
    }
    if (v === 'delete' && confirm(`「${state.doc.title}」과 쪽 ${state.doc.order.length}개를 지울까요? 되돌릴 수 없습니다.`)) {
      const id = state.doc.id;
      await store.deleteDoc(id);
      await showHome();
    }
  });
  const fl = $('filterAllList');
  for (const [k, v] of Object.entries(FILTERS)) {
    const b = document.createElement('button');
    b.className = 'btn block';
    b.value = k;
    b.textContent = v;
    fl.append(b);
  }
  $('filterDlg').addEventListener('close', async () => {
    const v = $('filterDlg').returnValue;
    $('filterDlg').returnValue = '';
    if (v && FILTERS[v]) await filterAll(v);
  });

  const fr = $('filterRow');
  for (const [k, v] of Object.entries(FILTERS)) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.f = k;
    b.textContent = v;
    b.onclick = () => rerender(p => { p.filter = k; });
    fr.append(b);
  }
  $('pageBack').onclick = () => openDoc(state.doc.id);
  $('pagePrev').onclick = () => openPage(state.pageIndex - 1);
  $('pageNext').onclick = () => openPage(state.pageIndex + 1);
  $('pageRotate').onclick = () => rerender(p => { p.rotate = ((p.rotate || 0) + 90) % 360; });
  $('pageText').onclick = readCurrentPage;
  $('textCopy').onclick = copyText;
  $('textSave').onclick = saveText;
  $('textPages').onchange = () => { $('textOut').value = composeText(); };
  $('pageMoveL').onclick = () => movePage(-1);
  $('pageMoveR').onclick = () => movePage(1);
  $('pageDelete').onclick = deletePage;
  $('pageRecrop').onclick = async () => {
    const shot = await store.get('shots', state.pages[state.pageIndex].shotId);
    if (shot) await openEditor(shot, { isNew: false, from: 'page' });
  };
  // 쪽 보기: 두 번 탭하면 확대(작은 글자 확인), 확대 중에는 끌어서 보고 넘기기는 멈춘다.
  const view = $('pageView');
  let lastTap = 0, sx = null;
  view.addEventListener('click', e => {
    const t = Date.now();
    if (t - lastTap < 320) {
      const zoom = !view.classList.contains('zoomed');
      view.classList.toggle('zoomed', zoom);
      if (zoom) {
        const img = $('pageImg');
        requestAnimationFrame(() => {
          view.scrollLeft = (img.offsetWidth - view.clientWidth) * ((e.offsetX || 0) / (img.clientWidth || 1));
          view.scrollTop = (img.offsetHeight - view.clientHeight) * ((e.offsetY || 0) / (img.clientHeight || 1));
        });
      }
      lastTap = 0;
    } else lastTap = t;
  });
  view.addEventListener('touchstart', e => { sx = e.touches.length === 1 && !view.classList.contains('zoomed') ? e.touches[0].clientX : null; }, { passive: true });
  view.addEventListener('touchend', e => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx;
    if (Math.abs(dx) > 60) openPage(state.pageIndex + (dx < 0 ? 1 : -1));
    sx = null;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCamera();
    else if (onScreen('camera')) startCamera();
  });
}

async function discardEmptyAndHome() {
  if (state.doc && !state.doc.order.length && !pendingCount()) await store.deleteDoc(state.doc.id);
  await showHome();
}

async function init() {
  wire();
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  $('installHint').hidden = !(ios && !standalone);
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('sw', e));
  }
  const shots = await store.all('shots');
  const pages = await store.all('pages');
  const withPages = new Set(pages.map(p => p.shotId));
  // 모서리 확인 화면에서 확정하지 않고 떠난 새 사진은 버린다.
  for (const s of shots) if (s.reviewing && !withPages.has(s.id)) await store.del('shots', s.id);
  // 빈 문서(카메라만 켰다 끈 것) 정리
  const live = new Set(shots.filter(s => !s.reviewing || withPages.has(s.id)).map(s => s.docId));
  for (const d of await store.all('docs')) {
    if (!d.order.length && !live.has(d.id) && Date.now() - d.created > 60000) await store.deleteDoc(d.id);
  }
  await renderHome();
  // 처리 도중 앱이 닫힌 사진을 다시 처리한다(예전 판의 사진은 쪽이 있으면 끝난 것으로 본다).
  for (const s of shots) {
    if (s.reviewing) continue;
    const done = s.done ?? withPages.has(s.id);
    if (!done) jobs.add(s.id);
  }
}

window.__bookscan = { TRACE, state, store, cam, jobs, processShot, importFiles, newDoc, openDoc, openEditor, capture, readAllPages, readCurrentPage }; // 디버깅·시험용
init();
