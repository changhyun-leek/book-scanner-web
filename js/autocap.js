// 자동 촬영 판단. DOM 없이 숫자 배열만 다루므로 Node 테스트에서 돈다(app.js가 카메라 화면에서 값을 재서 넣는다).
//
// 흐름: 종이를 찾고 → 움직임이 멈추고 → 초점이 가장 선명할 때 찍는다 → 쪽을 넘길 때까지 기다린다.
// 옛 판(0.1)의 문제와 고친 점
//  1) 처리(원근 보정·필터)가 카메라와 같은 스레드에서 돌아 그동안 화면 검사가 멈췄고, 그 사이 넘긴 쪽을 놓쳐
//     다음 장이 영영 안 찍혔다 → 카메라가 켜져 있는 동안 처리를 미루고(app.js), 넘김은 마지막 촬영 때 장면과 비교해 판단.
//  2) 연속한 두 검사 사이의 차이만 봐서 휴대폰이 살짝 흔들려도 재무장돼 같은 쪽을 또 찍었다
//     → 화면 전체가 같이 밀린 것(손떨림)은 위치를 맞춰 빼고(alignedDiff), 국소 변화(손·종이)만 넘김으로 센다.
//  3) 선명도 검사가 없어 초점이 덜 잡힌 사진이 찍혔다 → 멈춘 동안 본 가장 선명한 값의 85% 이상일 때만 찍는다.
//  4) 종이를 놓쳐도 정지 시간이 이어져 다시 잡히자마자 찍혔다 → 놓치면 처음부터 다시 잰다.
//  5) 직전에 찍은 쪽과 같은 쪽이면(손만 들어왔다 나간 경우) 다시 찍지 않는다(pageSignature로 비교).

// 회색 영상을 ow×oh로 줄인다(상자 평균). src: Uint8ClampedArray RGBA 또는 길이 w*h의 회색 배열.
export function downsampleGray(src, w, h, ow, oh, rgba = true) {
  const out = new Float32Array(ow * oh);
  const cnt = new Uint16Array(ow * oh);
  const sx = ow / w, sy = oh / h;
  for (let y = 0; y < h; y++) {
    const oy = Math.min(oh - 1, (y * sy) | 0);
    for (let x = 0; x < w; x++) {
      const ox = Math.min(ow - 1, (x * sx) | 0);
      const v = rgba ? (src[(y * w + x) * 4] * 299 + src[(y * w + x) * 4 + 1] * 587 + src[(y * w + x) * 4 + 2] * 114) / 1000 : src[y * w + x];
      out[oy * ow + ox] += v;
      cnt[oy * ow + ox]++;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= cnt[i] || 1;
  return out;
}

// 두 작은 회색 영상의 차이(0~1). raw: 그대로 비교, aligned: ±maxShift 칸 안에서 가장 잘 맞춘 뒤 비교(손떨림 제거).
// 밝기 평균 차이도 빼서 노출이 조금 바뀐 것은 움직임으로 치지 않는다.
export function alignedDiff(a, b, w, h, maxShift = 2) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  const off = (ma - mb) / a.length;
  let raw = 0, best = Infinity;
  for (let dy = -maxShift; dy <= maxShift; dy++) {
    for (let dx = -maxShift; dx <= maxShift; dx++) {
      let s = 0, n = 0;
      for (let y = maxShift; y < h - maxShift; y++) {
        for (let x = maxShift; x < w - maxShift; x++) {
          s += Math.abs(a[y * w + x] - b[(y + dy) * w + x + dx] - off);
          n++;
        }
      }
      const d = s / n / 255;
      if (!dx && !dy) raw = d;
      if (d < best) best = d;
    }
  }
  return { raw, aligned: best };
}

// 선명도: 4이웃 라플라시안 제곱 평균을 밝기로 나눈 값. 절대값보다 같은 장면에서의 상대 비교에 쓴다.
export function sharpness(gray, w, h) {
  let s = 0, m = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      s += l * l;
      m += gray[i];
      n++;
    }
  }
  m /= n || 1;
  return s / (n || 1) / (m * m / 1000 + 1);
}

const CORNERS = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];

// 두 사각형의 모서리 이동 중 가장 큰 것을 화면 대각선으로 나눈 값
export function quadDistance(a, b, diag) {
  let m = 0;
  for (const k of CORNERS) m = Math.max(m, Math.hypot(a[k].x - b[k].x, a[k].y - b[k].y));
  return m / diag;
}

function lerpQuad(a, b, t) {
  const o = {};
  for (const k of CORNERS) o[k] = { x: a[k].x + (b[k].x - a[k].x) * t, y: a[k].y + (b[k].y - a[k].y) * t };
  return o;
}

// 사각형 (u,v) ∈ [0,1]² 위치(쌍선형 보간)
export function quadPoint(q, u, v) {
  const top = { x: q.topLeft.x + (q.topRight.x - q.topLeft.x) * u, y: q.topLeft.y + (q.topRight.y - q.topLeft.y) * u };
  const bot = { x: q.bottomLeft.x + (q.bottomRight.x - q.bottomLeft.x) * u, y: q.bottomLeft.y + (q.bottomRight.y - q.bottomLeft.y) * u };
  return { x: top.x + (bot.x - top.x) * v, y: top.y + (bot.y - top.y) * v };
}

// 쪽 서명: 사각형 안을 sw×sh 격자로 펴서(쌍선형) 회색으로 뽑고, 3×3 흐리게 한 뒤 평균 0·표준편차 1로 맞춘다.
// 같은 쪽인지 가리는 데 쓴다(sigDistance).
export function pageSignature(rgba, w, h, quad, sw = 160, sh = 216) {
  // 칸마다 3×3 점을 평균한다(점 하나만 찍으면 글자 획이 앨리어싱돼 몇 px만 밀려도 값이 크게 바뀐다).
  const g = new Float32Array(sw * sh);
  const L = (xx, yy) => { const k = (yy * w + xx) * 4; return (rgba[k] * 299 + rgba[k + 1] * 587 + rgba[k + 2] * 114) / 1000; };
  const S = 3;
  for (let j = 0; j < sh; j++) {
    for (let i = 0; i < sw; i++) {
      let acc = 0;
      for (let b = 0; b < S; b++) for (let a = 0; a < S; a++) {
        const p = quadPoint(quad, (i + (a + 0.5) / S) / sw, (j + (b + 0.5) / S) / sh);
        const x = Math.max(0, Math.min(w - 1.001, p.x)), y = Math.max(0, Math.min(h - 1.001, p.y));
        const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
        acc += (L(x0, y0) * (1 - fx) + L(x0 + 1, y0) * fx) * (1 - fy) + (L(x0, y0 + 1) * (1 - fx) + L(x0 + 1, y0 + 1) * fx) * fy;
      }
      g[j * sw + i] = acc / (S * S);
    }
  }
  return { sig: prepSig(g, sw, sh), w: sw, h: sh };
}

export function prepSig(s, w, h) {
  const b = new Float32Array(s.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let t = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) { t += s[yy * w + xx]; n++; }
    }
    b[y * w + x] = t / n;
  }
  let m = 0;
  for (let i = 0; i < b.length; i++) m += b[i];
  m /= b.length;
  let sd = 0;
  for (let i = 0; i < b.length; i++) sd += (b[i] - m) ** 2;
  sd = Math.sqrt(sd / b.length);
  if (sd < 2) sd = 2; // 거의 빈 쪽: 잡음이 부풀지 않게
  for (let i = 0; i < b.length; i++) b[i] = (b[i] - m) / sd;
  return b;
}

// 두 서명의 거리(±maxShift 칸 안에서 가장 잘 맞춘 평균 절대 차이)
export function sigDistance(a, b, maxShift = 2) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return Infinity;
  const { w, h } = a;
  let best = Infinity;
  for (let dy = -maxShift; dy <= maxShift; dy++) for (let dx = -maxShift; dx <= maxShift; dx++) {
    let s = 0, n = 0;
    for (let y = maxShift; y < h - maxShift; y++) for (let x = maxShift; x < w - maxShift; x++) {
      s += Math.abs(a.sig[y * w + x] - b.sig[(y + dy) * w + x + dx]);
      n++;
    }
    if (s / n < best) best = s / n;
  }
  return best;
}

// 검출한 사각형을 시간에 따라 부드럽게 한다. 작은 떨림은 섞어 없애고, 크게 바뀐 값은 두 번 연달아 나와야 옮긴다
// (한 번 튄 오검출이 화면을 흔들지 않게). 잠깐 놓쳐도 holdMs 동안은 마지막 사각형을 유지한다.
export class QuadSmoother {
  constructor({ alpha = 0.5, jump = 0.06, confirm = 0.035, holdMs = 450 } = {}) {
    Object.assign(this, { alpha, jump, confirm, holdMs });
    this.reset();
  }
  reset() { this.q = null; this.cand = null; this.seen = -Infinity; }
  update(raw, t, diag) {
    if (!raw) {
      if (this.q && t - this.seen > this.holdMs) this.q = null;
      return this.q;
    }
    if (!this.q) { this.q = raw; this.cand = null; this.seen = t; return this.q; }
    if (quadDistance(raw, this.q, diag) > this.jump) {
      if (this.cand && quadDistance(raw, this.cand, diag) < this.confirm) { this.q = raw; this.cand = null; }
      else this.cand = raw;
    } else {
      this.q = lerpQuad(this.q, raw, this.alpha);
      this.cand = null;
    }
    this.seen = t;
    return this.q;
  }
}

// 카메라 화면에 그리는 종이 테두리만 안정시킨다(자동 촬영 판단은 위 QuadSmoother 값을 그대로 쓴다).
// 같은 장면에서도 AI 모서리 검출은 검출마다 흔들린다. 실사진 8장에 잡음·1px 안쪽 이동을 넣어 30번씩 검출해 보니
// 모서리 표준편차가 대각선의 0.07~3.6%였고, 두 후보 사각형을 오가거나(20·09번) 절반은 못 찾는(12번) 사진도 있었다.
// 그대로 그리면 테두리가 0.1초마다 들썩이고 깜박였다(사용자: "연한 파란 사각형이 자꾸 움직여 정신사납다").
//  - 최근 검출 keep개(maxAgeMs 안)를 모서리 좌표별 중앙값으로 묶는다. 시간 창(0.9초)으로 묶으면 검출이 드문 사진(12번)에서
//    한두 개만 남아 소용이 없었다. 두 후보를 오가는 경우에도 많은 쪽에 머문다.
//  - 중앙값이 지금 그리는 목표에서 dead(대각선 비율) 넘게 벗어날 때만 목표를 옮긴다.
//  - 책을 크게 옮기면(목표에서 jump 넘게, 서로는 confirm 안쪽인 검출이 두 번 연달아) 옛 검출을 버리고 바로 따라간다.
//  - 그리는 사각형은 목표로 tauMs 시정수로 미끄러지듯 따라간다(뚝뚝 끊기지 않게).
//  - holdMs 동안 못 찾아도 그대로 두고, 그 뒤 fadeMs에 걸쳐 흐리게 사라진다.
export const OVERLAY = { keep: 7, maxAgeMs: 2500, dead: 0.015, jump: 0.08, confirm: 0.025, holdMs: 1500, tauMs: 110, fadeMs: 220 };

// 짝수 개면 가운데 둘의 평균 대신 아래쪽 값을 쓴다(두 후보가 반반일 때 그 사이 엉뚱한 곳으로 옮기지 않게).
function medianOf(v) {
  const s = v.slice().sort((a, b) => a - b);
  return s[(s.length - 1) >> 1];
}

export function medianQuad(qs) {
  const o = {};
  for (const k of CORNERS) o[k] = { x: medianOf(qs.map(q => q[k].x)), y: medianOf(qs.map(q => q[k].y)) };
  return o;
}

export class OverlayStabilizer {
  constructor(opts = {}) {
    this.o = { ...OVERLAY, ...opts };
    this.reset();
  }
  reset() { this.hist = []; this.target = null; this.shown = null; this.alpha = 0; this.lastT = null; this.seen = -Infinity; }
  // 검출할 때마다 부른다(못 찾았으면 raw = null).
  push(raw, t, diag) {
    const o = this.o;
    if (raw) { this.hist.push({ t, q: raw }); this.seen = t; }
    this.hist = this.hist.filter(h => t - h.t <= o.maxAgeMs).slice(-o.keep);
    if (!raw || !this.hist.length) return;
    const n = this.hist.length;
    if (this.target && n >= 2) {
      const a = this.hist[n - 1].q, b = this.hist[n - 2].q;
      if (quadDistance(a, b, diag) < o.confirm && quadDistance(a, this.target, diag) > o.jump && quadDistance(b, this.target, diag) > o.jump) this.hist = this.hist.slice(-2);
    }
    const med = medianQuad(this.hist.map(h => h.q));
    if (!this.target || quadDistance(med, this.target, diag) > this.o.dead) this.target = med;
  }
  // 그릴 때마다 부른다. busy가 참이면 움직이거나 흐려지는 중이라 다음 화면도 그려야 한다.
  frame(t, diag) {
    const dt = this.lastT === null ? 0 : Math.max(0, Math.min(250, t - this.lastT));
    this.lastT = t;
    const live = !!this.target && t - this.seen <= this.o.holdMs;
    if (live && (!this.shown || this.alpha === 0)) this.shown = this.target; // 처음 나타날 때는 날아오지 않고 제자리에서 나타난다
    const step = dt / this.o.fadeMs;
    this.alpha = live ? Math.min(1, this.alpha + step) : Math.max(0, this.alpha - step);
    if (!live && this.alpha === 0) {
      this.target = this.shown = null;
      this.hist = [];
      return { quad: null, alpha: 0, busy: false };
    }
    let moving = false;
    if (live && this.shown !== this.target) {
      this.shown = lerpQuad(this.shown, this.target, 1 - Math.exp(-dt / this.o.tauMs));
      if (quadDistance(this.shown, this.target, diag) < 0.0008) this.shown = this.target;
      else moving = true;
    }
    return { quad: this.shown, alpha: this.alpha, busy: moving || (this.alpha > 0 && this.alpha < 1) };
  }
}

export const AUTO_SHOT = {
  stableMs: 650, // 이만큼 멈춰 있어야 찍는다
  still: 0.022, // 손떨림을 뺀 장면 변화(alignedDiff.aligned)가 이 아래면 멈춘 것
  quadStill: 0.015, // 검출 사각형 이동(대각선 비율)이 이 아래면 멈춘 것
  sharpRatio: 0.85, // 멈춘 동안 본 가장 선명한 값의 이 비율 이상일 때 찍는다
  focusWaitMs: 900, // 그래도 이만큼 더 기다렸으면 찍는다(선명도가 계속 오르내리는 경우)
  turn: 0.05, // 마지막 촬영 장면과의 국소 변화가 이만큼 넘으면 쪽을 넘기는 중(재무장)
  turnTicks: 2, // 연속 몇 번
  lostMs: 400, // 종이를 이만큼 놓쳐도 재무장(손이 가렸거나 책을 옮김)
  sameSig: 0.38, // 쪽 서명 거리가 이 아래면 같은 쪽(합성 시험: 모서리 3~8px 어긋난 같은 쪽 0.14~0.32, 다른 쪽 0.58~0.77)
  recheckMs: 1000, // 기다리는 동안 멈춰 있으면 이 간격으로 쪽 서명을 다시 본다(넘김 장면을 놓친 경우)
};

// 자동 촬영 상태 기계. 매 검사마다 update()를 부른다.
//  - fire가 참이면: 쪽 서명을 만들어 isSame(sig)로 확인 → 같으면 markSame(), 아니면 찍고 captured(scene, sig).
//  - wantSig가 참이면: 쪽 서명을 만들어 recheck(sig)를 부른다(다른 쪽이면 재무장).
// 입력: t(ms), quad(부드럽게 한 사각형 또는 null), quadMove(직전 원래 검출과의 이동, 대각선 비율, 모르면 0),
//       motion(직전 검사 대비 손떨림 뺀 변화), sharp(선명도), scene(작은 회색 영상), sceneW/H
export class AutoShooter {
  constructor(opts = {}) {
    this.o = { ...AUTO_SHOT, ...opts };
    this.reset();
  }
  reset() {
    this.armed = true;
    this.stillSince = null;
    this.peak = 0;
    this.lostSince = null;
    this.turnCount = 0;
    this.lastScene = null;
    this.lastSig = null;
    this.sameHold = false;
    this.lastCheck = -Infinity;
  }
  // 수동 촬영도 기준 장면을 바꾼다.
  captured(scene, sig) {
    this.armed = false;
    this.lastScene = scene || null;
    this.lastSig = sig || null;
    this.stillSince = null;
    this.peak = 0;
    this.turnCount = 0;
    this.sameHold = false;
  }
  // 촬영(저장)에 실패했으면 무장을 유지하고 정지 시간만 다시 잰다.
  failed(t) { this.stillSince = t; this.peak = 0; }
  isSame(sig) { return !!this.lastSig && sigDistance(sig, this.lastSig) < this.o.sameSig; }
  markSame() { this.armed = false; this.sameHold = true; this.turnCount = 0; }
  recheck(sig, t) {
    this.lastCheck = t;
    if (!this.lastSig || sigDistance(sig, this.lastSig) >= this.o.sameSig * 1.3) { this.armed = true; this.sameHold = false; }
  }

  update({ t, quad, quadMove = 0, motion = 0, sharp = 0, scene = null, sceneW = 0, sceneH = 0 }) {
    const o = this.o;
    if (!quad) {
      if (this.lostSince === null) this.lostSince = t;
      if (!this.armed && t - this.lostSince >= o.lostMs) { this.armed = true; this.sameHold = false; }
      this.stillSince = null;
      this.peak = 0;
      return { phase: 'search', progress: 0, fire: false };
    }
    this.lostSince = null;

    // 쪽 넘김 감지: 마지막 촬영 장면과 비교한다(손떨림은 위치를 맞춰 뺀다).
    if (!this.armed && this.lastScene && scene) {
      const ch = alignedDiff(scene, this.lastScene, sceneW, sceneH, 2).aligned;
      this.turnCount = ch > o.turn ? this.turnCount + 1 : 0;
      if (this.turnCount >= o.turnTicks) { this.armed = true; this.sameHold = false; this.stillSince = null; }
    }

    const still = motion < o.still && quadMove < o.quadStill;
    if (!still) {
      this.stillSince = null;
      this.peak = 0;
      return { phase: this.armed ? 'moving' : (this.sameHold ? 'same' : 'wait'), progress: 0, fire: false };
    }
    if (this.stillSince === null) { this.stillSince = t; this.peak = 0; }
    if (sharp > this.peak) this.peak = sharp;
    const held = t - this.stillSince;
    if (!this.armed) {
      // 넘기는 장면을 놓쳤어도(화면 검사가 잠시 멈춘 경우 등) 멈춘 쪽이 다른 쪽이면 찍을 수 있게 가끔 확인한다.
      const wantSig = held >= o.stableMs && t - this.lastCheck >= o.recheckMs;
      return { phase: this.sameHold ? 'same' : 'wait', progress: 0, fire: false, wantSig };
    }
    const progress = Math.min(1, held / o.stableMs);
    if (held < o.stableMs) return { phase: 'steady', progress, fire: false };
    if (sharp < this.peak * o.sharpRatio && held < o.stableMs + o.focusWaitMs) return { phase: 'focus', progress: 1, fire: false };
    return { phase: 'fire', progress: 1, fire: true };
  }
}

// 상태별 안내 문구
export const PHASE_MSG = {
  search: '책을 화면 안에 담아 주세요',
  moving: '움직임이 멈추면 찍습니다',
  steady: '그대로 멈춰 주세요',
  focus: '초점 맞추는 중…',
  fire: '',
  wait: '다음 쪽으로 넘기세요',
  same: '같은 쪽입니다 · 다음 쪽으로 넘기세요',
};
