import { createCornerEditor } from '../vendor/scanic/scanic.js';
import * as store from './store.js';
import { FILTERS } from './enhance.js';
import {
  loadCanvas, toBlob, makeCanvas, detect, detectBest, defaultCorners,
  buildBases, renderPage, spreadPreview, imageToCanvas, guessLayout,
} from './pipeline.js';

const $ = id => document.getElementById(id);
const S = store.settings;
const state = {
  doc: null,
  pages: [],
  pageIndex: 0,
  edit: null,
  queue: Promise.resolve(),
  pending: 0,
  urls: [],
};

// ---------- 공통 ----------
function show(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
  if (id !== 'camera') stopCamera();
}
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function busy(msg) {
  $('busy').hidden = !msg;
  if (msg) $('busyMsg').textContent = msg;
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
function segSet(seg, v) {
  seg.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === v)));
}
function segGet(seg) {
  return seg.querySelector('[aria-checked="true"]')?.dataset.v || 'single';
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
// 사진 처리는 메모리를 많이 쓰므로 한 장씩 차례로 한다.
function enqueue(label, fn) {
  state.pending++;
  updatePending();
  state.queue = state.queue
    .then(fn)
    .catch(err => {
      console.error(err);
      toast(`${label}: ${err.message || err}`);
    })
    .finally(() => {
      state.pending--;
      updatePending();
    });
  return state.queue;
}
function updatePending() {
  const el = $('docBusy');
  el.hidden = state.pending === 0;
  el.textContent = `사진 ${state.pending}장 처리 중… 끝나면 아래에 쪽이 나타납니다.`;
  $('camMsg').dataset.pending = state.pending;
}

async function processShot(shot) {
  const doc = await store.get('docs', shot.docId);
  if (!doc) return;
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
      filter: prev?.filter || S.get('filter', 'color'),
      rotate: prev?.rotate || 0,
      base: await toBlob(imageToCanvas(part.image), 0.92),
    };
    await renderPage(page);
    await store.put('pages', page);
    fresh.push(page.id);
  }
  // 문서의 쪽 순서에서 이 사진의 옛 쪽 자리에 새 쪽을 끼운다(처음이면 맨 뒤).
  const latest = await store.get('docs', doc.id);
  const oldIds = old.map(p => p.id);
  const at = latest.order.findIndex(id => oldIds.includes(id));
  const order = latest.order.filter(id => !oldIds.includes(id) && !fresh.includes(id));
  order.splice(at >= 0 ? at : order.length, 0, ...fresh);
  latest.order = order;
  latest.updated = Date.now();
  await store.put('docs', latest);
  for (const p of old) if (!fresh.includes(p.id)) await store.del('pages', p.id);
  if (state.doc?.id === doc.id) {
    state.doc = latest;
    if ($('doc').classList.contains('active')) await renderDoc();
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

// ---------- 카메라 ----------
const cam = {
  stream: null, track: null, timer: null, det: null, busy: false, capturing: false,
  auto: false, armed: true, stableSince: 0, prevSig: null, count: 0, torch: false,
  small: makeCanvas(1, 1), sigCanvas: makeCanvas(32, 24),
};

async function openCamera(doc) {
  state.doc = doc;
  cam.count = 0;
  $('shotCount').textContent = '0';
  $('lastThumb').removeAttribute('src');
  segSet($('layoutSeg'), S.get('layout', 'single'));
  show('camera');
  await startCamera();
}

async function startCamera() {
  if (cam.stream) return;
  const msg = $('camMsg');
  if (!navigator.mediaDevices?.getUserMedia) {
    msg.textContent = '이 브라우저에서는 카메라를 바로 쓸 수 없습니다. 「사진 앱」 버튼을 쓰세요.';
    return;
  }
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
  } catch (e) {
    console.warn(e);
    msg.textContent = '카메라 권한이 없습니다. 「사진 앱」 버튼으로 찍을 수 있습니다.';
    return;
  }
  const video = $('video');
  video.srcObject = cam.stream;
  cam.track = cam.stream.getVideoTracks()[0];
  await video.play().catch(() => {});
  await new Promise(r => (video.readyState >= 2 ? r() : video.addEventListener('loadeddata', r, { once: true })));
  $('camRes').textContent = `${video.videoWidth}×${video.videoHeight}`;
  const caps = cam.track.getCapabilities?.() || {};
  $('torch').hidden = !caps.torch;
  try { await cam.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch {}
  msg.textContent = '';
  cam.armed = true;
  cam.prevSig = null;
  cam.timer = setInterval(tick, 200);
}

function stopCamera() {
  clearInterval(cam.timer);
  cam.timer = null;
  cam.stream?.getTracks().forEach(t => t.stop());
  cam.stream = cam.track = null;
  cam.det = null;
  cam.torch = false;
  $('torch').classList.remove('on');
  const v = $('video');
  if (v) v.srcObject = null;
}

function frameSignature(src) {
  const ctx = cam.sigCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, 32, 24);
  const d = ctx.getImageData(0, 0, 32, 24).data;
  const sig = new Float32Array(32 * 24);
  for (let i = 0; i < sig.length; i++) sig[i] = (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
  return sig;
}

const STABLE_MS = 900;
async function tick() {
  const video = $('video');
  if (cam.busy || cam.capturing || video.readyState < 2 || !video.videoWidth) return;
  cam.busy = true;
  try {
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.min(1, 640 / Math.max(vw, vh));
    cam.small.width = Math.round(vw * s);
    cam.small.height = Math.round(vh * s);
    cam.small.getContext('2d').drawImage(video, 0, 0, cam.small.width, cam.small.height);

    // 움직임: 쪽을 넘기는 동안은 크게 바뀌고, 다 넘기면 멈춘다.
    const sig = frameSignature(cam.small);
    let diff = 1;
    if (cam.prevSig) {
      let sum = 0;
      for (let i = 0; i < sig.length; i++) sum += Math.abs(sig[i] - cam.prevSig[i]);
      diff = sum / sig.length / 255;
    }
    cam.prevSig = sig;
    const now = performance.now();
    if (diff > 0.05) cam.armed = true;
    if (diff >= 0.012) cam.stableSince = now;

    const r = await detect(cam.small, { dim: 640 }).catch(() => null);
    cam.det = r && r.confidence >= 0.45
      ? { corners: scale(r.corners, 1 / s), confidence: r.confidence }
      : null;
    drawOverlay();

    let progress = 0;
    if (cam.auto && cam.armed && cam.det && cam.det.confidence >= 0.55) {
      progress = Math.min(1, (now - cam.stableSince) / STABLE_MS);
      if (progress >= 1) {
        cam.armed = false;
        capture('auto');
      }
    }
    $('autoRing').style.strokeDashoffset = String(226 * (1 - progress));
    const m = $('camMsg');
    if (!cam.capturing) {
      m.textContent = cam.auto
        ? (cam.armed ? (cam.det ? '그대로 멈추면 찍습니다' : '책을 화면에 담아 주세요') : '다음 쪽으로 넘기세요')
        : (cam.det ? '' : '종이를 찾는 중…');
    }
  } finally {
    cam.busy = false;
  }
}

function scale(c, k) {
  const f = p => ({ x: p.x * k, y: p.y * k });
  return { topLeft: f(c.topLeft), topRight: f(c.topRight), bottomRight: f(c.bottomRight), bottomLeft: f(c.bottomLeft) };
}

function drawOverlay() {
  const video = $('video');
  const cv = $('overlay');
  const dpr = window.devicePixelRatio || 1;
  const cw = cv.clientWidth, ch = cv.clientHeight;
  if (cv.width !== Math.round(cw * dpr)) { cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr); }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  if (!cam.det) return;
  const vw = video.videoWidth, vh = video.videoHeight;
  const k = Math.min(cw / vw, ch / vh);
  const ox = (cw - vw * k) / 2, oy = (ch - vh * k) / 2;
  const P = p => [ox + p.x * k, oy + p.y * k];
  const c = cam.det.corners;
  ctx.beginPath();
  ctx.moveTo(...P(c.topLeft));
  ctx.lineTo(...P(c.topRight));
  ctx.lineTo(...P(c.bottomRight));
  ctx.lineTo(...P(c.bottomLeft));
  ctx.closePath();
  ctx.fillStyle = 'rgba(47,111,222,.18)';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = cam.det.confidence >= 0.55 ? '#4f8dff' : '#ffcc33';
  ctx.stroke();
  if (segGet($('layoutSeg')) === 'spread') {
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(...P(mid(c.topLeft, c.topRight)));
    ctx.lineTo(...P(mid(c.bottomLeft, c.bottomRight)));
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

async function capture(kind) {
  if (cam.capturing) return;
  const video = $('video');
  if (!video.videoWidth) return;
  cam.capturing = true;
  const flash = $('flash');
  flash.classList.add('on');
  setTimeout(() => flash.classList.remove('on'), 60);
  try {
    const c = makeCanvas(video.videoWidth, video.videoHeight);
    c.getContext('2d').drawImage(video, 0, 0);
    const live = cam.det?.corners;
    const blob = await toBlob(c, 0.95);
    // 큰 해상도에서 한 번 더 찾아 모서리를 정확히 한다. 못 찾으면 화면에 보이던 사각형을 쓴다.
    const r = await detectBest(c).catch(() => null);
    const corners = (r && r.confidence >= 0.5 ? r.corners : live) || defaultCorners(c.width, c.height);
    const shot = newShot(blob, corners);
    await store.put('shots', shot);
    cam.count++;
    $('shotCount').textContent = String(cam.count);
    $('lastThumb').src = url(blob);
    if (kind === 'manual' && S.get('review', true)) {
      stopCamera();
      await openEditor(shot, { isNew: true, from: 'camera' });
    } else {
      enqueue('사진 처리', () => processShot(shot));
    }
  } catch (e) {
    console.error(e);
    toast('촬영에 실패했습니다: ' + e.message);
  } finally {
    cam.capturing = false;
  }
}

function newShot(blob, corners, layout) {
  return {
    id: store.uid(),
    docId: state.doc.id,
    blob,
    corners,
    layout: layout || S.get('layout', 'single'),
    spine: null,
    dewarp: S.get('dewarp', false),
  };
}

// 사진 앱 카메라나 앨범에서 가져온 사진
async function importFiles(files, review) {
  if (!files.length) return;
  busy('사진을 읽는 중…');
  try {
    const shots = [];
    for (const f of files) {
      const c = await loadCanvas(f);
      const r = await detectBest(c);
      // 너무 커서 줄였거나 JPEG가 아니면 줄인 그림을 저장한다(모서리 좌표가 그 그림 기준이다).
      const blob = c.scaled || f.type !== 'image/jpeg' ? await toBlob(c, 0.93) : f;
      // 앨범 사진은 카메라 화면의 배치 선택을 거치지 않으므로 사각형 모양으로 고른다.
      // 종이를 못 찾았으면 종이가 화면을 꽉 채운 사진일 가능성이 높아 거의 전체(2% 안쪽)를 잡는다.
      const shot = r ? newShot(blob, r.corners, guessLayout(r.corners)) : newShot(blob, defaultCorners(c.width, c.height, 0.02));
      if (!r && !review) toast('종이 테두리를 못 찾아 사진 전체를 썼습니다. 쪽 보기에서 「다시 자르기」로 맞출 수 있습니다.', 4000);
      await store.put('shots', shot);
      shots.push(shot);
    }
    busy(null);
    if (review && shots.length === 1) {
      await openEditor(shots[0], { isNew: true, from: $('camera').classList.contains('active') ? 'camera' : 'doc' });
    } else {
      shots.forEach(s => enqueue('사진 처리', () => processShot(s)));
      if (!$('camera').classList.contains('active')) await openDoc(state.doc.id);
      else toast(`${shots.length}장을 넣었습니다`);
    }
  } catch (e) {
    busy(null);
    console.error(e);
    toast('사진을 읽지 못했습니다: ' + e.message);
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
  ed.shot.layout = segGet($('editLayout'));
  ed.shot.dewarp = $('editDewarp').checked;
  if (ed.shot.layout === 'spread') {
    await openSplit(ed);
  } else {
    ed.shot.spine = null;
    await finishShot(ed);
  }
}

async function finishShot(ed) {
  await store.put('shots', ed.shot);
  enqueue('사진 처리', () => processShot(ed.shot));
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
  const pages = await store.byDoc('pages', state.doc.id);
  const map = Object.fromEntries(pages.map(p => [p.id, p]));
  state.pages = state.doc.order.map(id => map[id]).filter(Boolean);
}

async function renderDoc() {
  releaseUrls();
  await loadPages();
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

async function saveDoc() {
  state.doc.updated = Date.now();
  await store.put('docs', state.doc);
}

// ---------- 쪽 보기 ----------
let pageUrl = null;
function openPage(i) {
  if (!state.pages.length) return openDoc(state.doc.id);
  state.pageIndex = Math.max(0, Math.min(state.pages.length - 1, i));
  const p = state.pages[state.pageIndex];
  show('page');
  if (pageUrl) URL.revokeObjectURL(pageUrl);
  pageUrl = URL.createObjectURL(p.out);
  $('pageImg').src = pageUrl;
  $('pageNo').textContent = `${state.pageIndex + 1} / ${state.pages.length}`;
  $('filterRow').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.f === p.filter));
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
    await saveDoc();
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
  const o = state.doc.order;
  const a = o.indexOf(state.pages[i].id), b = o.indexOf(state.pages[j].id);
  [o[a], o[b]] = [o[b], o[a]];
  await saveDoc();
  await loadPages();
  openPage(j);
  toast(`${j + 1}쪽으로 옮겼습니다`, 1200);
}

async function deletePage() {
  const p = state.pages[state.pageIndex];
  if (!confirm(`${state.pageIndex + 1}쪽을 지울까요?`)) return;
  state.doc.order = state.doc.order.filter(id => id !== p.id);
  await store.del('pages', p.id);
  const rest = (await store.byDoc('pages', state.doc.id)).filter(x => x.shotId === p.shotId);
  if (!rest.length) await store.del('shots', p.shotId);
  await saveDoc();
  await loadPages();
  if (state.pages.length) openPage(state.pageIndex);
  else openDoc(state.doc.id);
}

// ---------- 내보내기 ----------
// iOS는 공유 시트를 사용자의 탭 직후에만 열어 준다. PDF를 만드는 데 시간이 걸리면 그 기회가 지나가므로,
// 다 만든 뒤 「공유」 버튼을 한 번 더 누르게 한다.
function offerShare(files, title) {
  const dlg = document.createElement('dialog');
  dlg.innerHTML = `<h2>준비됐습니다</h2><p class="small"></p><menu style="gap:8px">
    <button class="btn ghost" value="close">닫기</button><button class="btn primary" value="share">공유 · 저장</button></menu>`;
  dlg.querySelector('p').textContent = files.length === 1
    ? `${files[0].name} (${(files[0].size / 1048576).toFixed(1)}MB). 공유 시트에서 「파일에 저장」이나 굿노트를 고르세요.`
    : `사진 ${files.length}장. 공유 시트에서 「이미지 저장」을 고르면 사진 앱에 들어갑니다.`;
  document.body.append(dlg);
  dlg.showModal();
  dlg.querySelector('menu').addEventListener('click', async e => {
    const v = e.target.closest('button')?.value;
    if (!v) return;
    if (v === 'share') {
      if (navigator.canShare?.({ files })) {
        try { await navigator.share({ files, title }); } catch (err) { if (err.name !== 'AbortError') toast('공유 실패: ' + err.message); }
      } else {
        for (const f of files) {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(f);
          a.download = f.name;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        }
      }
    }
    dlg.close();
    dlg.remove();
  });
}

function safeName(s) {
  const t = (s || '스캔').replace(/:/g, '-').replace(/[\\/*?"<>|]+/g, ' ').trim().slice(0, 80);
  return t || '스캔';
}

async function exportPdf() {
  await state.queue;
  await loadPages();
  if (!state.pages.length) return;
  const { jsPDF } = window.jspdf;
  const a4 = S.get('pdfSize', 'image') === 'a4';
  busy('PDF를 만드는 중…');
  try {
    let pdf = null;
    for (let i = 0; i < state.pages.length; i++) {
      busy(`PDF를 만드는 중… ${i + 1}/${state.pages.length}`);
      const p = state.pages[i];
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
    pdf.setProperties({ title: state.doc.title });
    const blob = pdf.output('blob');
    busy(null);
    offerShare([new File([blob], safeName(state.doc.title) + '.pdf', { type: 'application/pdf' })], state.doc.title);
  } catch (e) {
    busy(null);
    console.error(e);
    toast('PDF를 만들지 못했습니다: ' + e.message);
  }
}

async function exportImages() {
  await state.queue;
  await loadPages();
  const base = safeName(state.doc.title);
  const files = state.pages.map((p, i) => new File([p.out], `${base}_${String(i + 1).padStart(3, '0')}.jpg`, { type: 'image/jpeg' }));
  if (files.length) offerShare(files, state.doc.title);
}

// ---------- 설정 ----------
function openSettings() {
  const sel = $('setFilter');
  sel.innerHTML = Object.entries(FILTERS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  sel.value = S.get('filter', 'color');
  $('setReview').checked = S.get('review', true);
  $('setDewarp').checked = S.get('dewarp', false);
  $('setPdfSize').value = S.get('pdfSize', 'image');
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
    S.set('dewarp', $('setDewarp').checked);
    S.set('pdfSize', $('setPdfSize').value);
  });

  segInit($('layoutSeg'), v => S.set('layout', v));
  $('camClose').onclick = () => (cam.count || state.pending ? openDoc(state.doc.id) : discardEmptyAndHome());
  $('camDone').onclick = () => openDoc(state.doc.id);
  $('shutter').onclick = () => capture('manual');
  $('autoBtn').onclick = () => {
    cam.auto = !cam.auto;
    cam.armed = true;
    $('autoBtn').classList.toggle('on', cam.auto);
    toast(cam.auto ? '자동 촬영: 책이 멈추면 찍고, 쪽을 넘기면 다음 장을 기다립니다' : '자동 촬영을 껐습니다');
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

  segInit($('editLayout'), v => S.set('layout', v));
  $('editOk').onclick = editConfirm;
  $('editCancel').onclick = async () => {
    const ed = state.edit;
    if (ed?.opts.isNew) {
      await store.del('shots', ed.shot.id);
      cam.count = Math.max(0, cam.count - 1);
      $('shotCount').textContent = String(cam.count);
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
  window.addEventListener('resize', () => $('split').classList.contains('active') && placeSplitLine());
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
    state.doc.title = $('docTitle').value.trim() || docTitleNow();
    await saveDoc();
  };
  $('docAdd').onclick = () => openCamera(state.doc);
  $('docPdf').onclick = exportPdf;
  $('docMenu').onclick = () => $('docMenuDlg').showModal();
  $('docMenuDlg').addEventListener('close', async () => {
    const v = $('docMenuDlg').returnValue;
    $('docMenuDlg').returnValue = '';
    if (v === 'images') await exportImages();
    if (v === 'reverse') {
      state.doc.order.reverse();
      await saveDoc();
      await renderDoc();
    }
    if (v === 'delete' && confirm(`「${state.doc.title}」과 쪽 ${state.doc.order.length}개를 지울까요? 되돌릴 수 없습니다.`)) {
      await store.deleteDoc(state.doc.id);
      await showHome();
    }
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
  $('pageMoveL').onclick = () => movePage(-1);
  $('pageMoveR').onclick = () => movePage(1);
  $('pageDelete').onclick = deletePage;
  $('pageRecrop').onclick = async () => {
    const shot = await store.get('shots', state.pages[state.pageIndex].shotId);
    if (shot) await openEditor(shot, { isNew: false, from: 'page' });
  };
  let sx = null;
  const view = document.querySelector('.page-view');
  view.addEventListener('touchstart', e => { sx = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  view.addEventListener('touchend', e => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx;
    if (Math.abs(dx) > 60) openPage(state.pageIndex + (dx < 0 ? 1 : -1));
    sx = null;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopCamera();
    else if ($('camera').classList.contains('active')) startCamera();
  });
}

async function discardEmptyAndHome() {
  if (state.doc && !state.doc.order.length && !state.pending) await store.deleteDoc(state.doc.id);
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
  // 빈 문서(카메라만 켰다 끈 것) 정리
  for (const d of await store.all('docs')) {
    if (!d.order.length && (await store.byDoc('shots', d.id)).length === 0 && Date.now() - d.created > 60000) await store.deleteDoc(d.id);
  }
  await renderHome();
  // 남아 있는(처리 도중 앱이 닫힌) 사진을 다시 처리한다.
  const pages = await store.all('pages');
  const done = new Set(pages.map(p => p.shotId));
  for (const s of await store.all('shots')) if (!done.has(s.id)) enqueue('남은 사진 처리', () => processShot(s));
}

window.__bookscan = { state, store, processShot, importFiles, newDoc, openDoc, openEditor }; // 디버깅용
init();
