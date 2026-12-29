// 탭 1·2: 장르별 연출 세트 + 크롭 상자 위의 가벼운 캔버스 미리보기.
// 완성본(motion.py)을 흉내 낸 것으로, 입자 모양과 위치는 완전히 같지 않습니다.

// ---------- 장르별 원클릭 연출 ----------
const GENRES = {
  romance: { motion: 'breath', effects: ['petals', 'bokeh'], intensity: 'medium', strengths: { bokeh: 0.8 } },
  dark: { motion: 'float', effects: ['embers', 'mist', 'lightning'], intensity: 'medium', strengths: { mist: 1.2, lightning: 0.8 } },
  noir: { motion: 'zoomin', effects: ['rain', 'droplets'], intensity: 'medium', strengths: { droplets: 0.7 } },
  holy: { motion: 'breath', effects: ['sweep', 'sparkle', 'glow'], intensity: 'medium', strengths: { glow: 1.2 } },
  winter: { motion: 'sway', effects: ['snow', 'bokeh', 'glow'], intensity: 'medium', strengths: { bokeh: 0.7, glow: 0.8 } },
  awaken: { motion: 'shake', effects: ['aura', 'lightning', 'sparkle'], intensity: 'high', strengths: { sparkle: 0.7 } },
  thriller: { motion: 'heartbeat', effects: ['mist', 'sweep'], intensity: 'medium', strengths: { mist: 1.3, sweep: 0.6 } },
  dream: { motion: 'orbit', effects: ['bokeh', 'aura', 'glow'], intensity: 'medium', strengths: { aura: 0.7 } },
  martial: { motion: 'tilt', effects: ['embers', 'sweep', 'mist'], intensity: 'medium', strengths: { mist: 0.8 } },
  youth: { motion: 'pan', effects: ['petals', 'sparkle', 'sweep'], intensity: 'low', strengths: { petals: 1.2 } },
};
$('genrePresets').addEventListener('click', (e) => {
  const genre = GENRES[e.target.dataset.genre];
  if (!genre) return;
  $('motionType').value = genre.motion;
  $('intensity').value = genre.intensity;
  $('motionStrength').value = 1;
  setEffectSelection($('effects'), genre.effects, genre.strengths);
  updateMotionCompat();
});

// ---------- 영상 탭: 적용 중 배지 · 초기화 ----------
function updateVideoFx() {
  const { motion, effects } = videoFxValues();
  const parts = [
    ...(motion !== 'none' ? [MOTION_LABELS[motion]] : []),
    ...(effects.length ? [`${effects.length}개 효과`] : []),
  ];
  $('videoFxBadge').textContent = parts.length ? `적용 중: ${parts.join(' · ')}` : '';
  $('videoFxBadge').hidden = $('videoFxReset').hidden = !parts.length;
  updateCompat();
}
function setVideoFx({ motion, effects, intensity, strengths }) {
  $('videoMotion').value = motion;
  $('videoMotionStrength').value = 1;
  $('videoIntensity').value = intensity;
  setEffectSelection($('videoEffects'), effects, strengths);
  // change 이벤트를 보내 배지와 미리보기를 함께 갱신
  $('videoMotion').dispatchEvent(new Event('change', { bubbles: true }));
}
$('videoGenrePresets').addEventListener('click', (e) => {
  const genre = GENRES[e.target.dataset.genre];
  if (genre) setVideoFx(genre);
});
$('videoFxReset').addEventListener('click', (e) => {
  e.preventDefault(); // summary 안의 버튼이라 패널이 여닫히지 않게
  videoRegion.off();
  setVideoFx({ motion: 'none', effects: [], intensity: 'medium' });
});

// ---------- 실시간 미리보기 ----------
(() => {
  const base = $('liveBase');
  const fx = $('liveFx');
  const W = 320;
  const H = 480;
  base.width = fx.width = W;
  base.height = fx.height = H;
  const bg = base.getContext('2d');
  const imageCtx = fx.getContext('2d');
  const videoFx = $('videoLiveFx');
  videoFx.width = W;
  videoFx.height = H;
  const videoCtx = videoFx.getContext('2d');
  let ctx = imageCtx; // 지금 효과를 그리는 캔버스
  let loopSeconds = 4;
  const TAU = Math.PI * 2;
  const ZOOM = {
    zoomin: 1.12, zoomout: 1.12, breath: 1.06, pan: 1.12, float: 1.07,
    tilt: 1.12, orbit: 1.12, sway: 1.08, shake: 1.08, heartbeat: 1.08,
  };
  // motion.py 처럼 줌 여유를 강도에 비례해 늘림
  const zoomFor = (motion, strength) => 1 + ((ZOOM[motion] || 1) - 1) * strength;
  const AMOUNT = { low: 0.5, medium: 1, high: 1.8 };
  let running = false;
  let endPreview = null; // 끝 이미지 (선택)

  // 0~1 의 고정 난수 (프레임마다 같은 입자가 되도록)
  const rand = (i, k) => {
    const v = Math.sin(i * 127.1 + k * 311.7) * 43758.5453;
    return v - Math.floor(v);
  };
  const wrap = (v) => ((v % 1) + 1) % 1;

  function dot(x, y, radius, color, alpha) {
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, TAU);
    ctx.fill();
  }
  function glow(x, y, radius, rgb, alpha) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0, `rgba(${rgb},${alpha})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.globalAlpha = 1;
    ctx.fillStyle = g;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }
  // 꼬리(x0,y0)에서 머리(x1,y1)로 갈수록 밝아지는 빛줄기
  function streak(x0, y0, x1, y1, width, rgb, alpha) {
    const length = Math.hypot(x1 - x0, y1 - y0);
    if (length < 1) return;
    const nx = ((y0 - y1) / length) * (width / 2);
    const ny = ((x1 - x0) / length) * (width / 2);
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(${rgb},0)`);
    g.addColorStop(1, `rgba(${rgb},1)`);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1 + nx, y1 + ny);
    ctx.lineTo(x1 - ny * 1.5, y1 + nx * 1.5);
    ctx.lineTo(x1 - nx, y1 - ny);
    ctx.fill();
  }
  const each = (count, strength, fn) => {
    for (let i = 0; i < Math.max(1, Math.round(count * strength)); i++) fn(i);
  };

  // t: 초 단위 시간, p: 루프 진행률(0~1), k: 강도
  const EFFECT_DRAW = {
    glow(t, p, k) {
      glow(W / 2, H * 0.45, H * 0.6, '255,235,210', Math.max(0, 0.1 + 0.07 * Math.sin(TAU * p)) * k);
    },
    mist(t, p, k) {
      each(9, 1, (i) => glow(wrap(rand(i, 1) + (i % 2 ? p : -p)) * W * 1.4 - W * 0.2,
        H * (0.68 + rand(i, 2) * 0.32), 90 + rand(i, 3) * 60, '228,232,245', 0.2 * k));
    },
    sweep(t, p, k) {
      const center = (-0.4 + 1.8 * p) * (W + H * 0.45);
      const g = ctx.createLinearGradient(center - 45, 0, center + 45, 40);
      g.addColorStop(0, 'rgba(255,240,215,0)');
      g.addColorStop(0.5, `rgba(255,240,215,${Math.min(0.6, 0.3 * k)})`);
      g.addColorStop(1, 'rgba(255,240,215,0)');
      ctx.globalAlpha = 1;
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    },
    aura(t, p, k) {
      each(30, k, (i) => {
        const progress = wrap(rand(i, 2) + t / 4);
        const x = (rand(i, 1) + 0.04 * Math.sin(TAU * (progress + rand(i, 3)))) * W;
        glow(x, (1.06 - progress * 0.95) * H, 8, i % 3 ? '190,70,255' : '255,190,50', 0.8 * (1 - progress));
      });
    },
    snow(t, p, k) {
      each(80, k, (i) => dot(
        (rand(i, 1) + 0.03 * Math.sin(TAU * (p + rand(i, 3)))) * W,
        wrap(rand(i, 2) + t / (rand(i, 4) > 0.6 ? 3 : 6)) * H * 1.1 - H * 0.05,
        1 + rand(i, 4) * 2.2, '#fff', 0.5 + rand(i, 5) * 0.4));
    },
    petals(t, p, k) {
      each(24, k, (i) => {
        const x = (wrap(rand(i, 1) + t / 9) * 1.16 - 0.08) * W + 12 * Math.sin(TAU * (p + rand(i, 3)));
        const y = (wrap(rand(i, 2) + t / 4) * 1.16 - 0.08) * H;
        const r = 4 + rand(i, 4) * 5;
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = i % 2 ? '#ffb7cb' : '#ffd3de';
        ctx.beginPath();
        ctx.ellipse(x, y, r, r * (0.2 + 0.35 * Math.abs(Math.cos(t * 2 + i))), t * (i % 2 ? 1.4 : -1.4) + i, 0, TAU);
        ctx.fill();
      });
    },
    embers(t, p, k) {
      each(45, k, (i) => {
        const progress = wrap(rand(i, 2) + t / 3.5);
        const x = (rand(i, 1) + 0.03 * Math.sin(TAU * (p + rand(i, 3) + progress))) * W;
        const y = (1.05 - progress) * H;
        const alpha = Math.min(1, progress * 6) * (1 - progress);
        glow(x, y, 7, '255,90,0', alpha * 0.6);
        dot(x, y, 1 + rand(i, 4) * 1.4, '#ffcd6e', alpha);
      });
    },
    sparkle(t, p, k) {
      each(24, k, (i) => {
        const wave = Math.max(0, Math.sin(TAU * (t / 2 + rand(i, 3)))) ** 3;
        const x = rand(i, 1) * W;
        const y = rand(i, 2) * H;
        const r = 4 + rand(i, 4) * 8;
        ctx.globalAlpha = wave;
        ctx.fillStyle = '#fff6dc';
        ctx.fillRect(x - r, y - 0.7, r * 2, 1.4);
        ctx.fillRect(x - 0.7, y - r, 1.4, r * 2);
        dot(x, y, 1.8, '#fff', wave);
      });
    },
    rain(t, p, k) {
      ctx.strokeStyle = '#d2e8ff';
      each(150, k, (i) => {
        const y = wrap(rand(i, 2) + t / (0.6 + rand(i, 3) * 0.5)) * H * 1.2 - H * 0.1;
        const x = rand(i, 1) * W * 1.2 - W * 0.2 + y * 0.22;
        const length = 10 + rand(i, 4) * 26;
        ctx.globalAlpha = 0.25 + rand(i, 5) * 0.3;
        ctx.lineWidth = rand(i, 6) > 0.8 ? 1.6 : 0.8;
        ctx.beginPath();
        ctx.moveTo(x - length * 0.22, y - length);
        ctx.lineTo(x, y);
        ctx.stroke();
      });
    },
    bokeh(t, p, k) {
      const colors = ['255,200,110', '255,185,205', '165,222,255'];
      each(18, k, (i) => {
        const x = (rand(i, 1) + 0.04 * Math.sin(TAU * (p + rand(i, 3)))) * W;
        const y = (rand(i, 2) + 0.03 * Math.cos(TAU * (p + rand(i, 3)))) * H;
        const alpha = 0.3 * (0.65 + 0.35 * Math.sin(TAU * (t / 3 + rand(i, 4))));
        dot(x, y, 7 + rand(i, 5) ** 2 * 26, `rgb(${colors[i % 3]})`, alpha);
      });
    },
    lightning(t, p, k) {
      const since = (p - 0.45) * loopSeconds;
      const pulse = (s) => (s >= 0 && s < 0.45 ? Math.exp(-s / 0.11) : 0);
      const level = Math.max(pulse(since), 0.8 * pulse(since - 0.3));
      if (!level) return;
      ctx.globalAlpha = Math.min(0.6, 0.3 * k) * level;
      ctx.fillStyle = '#d7e1ff';
      ctx.fillRect(0, 0, W, H);
      ctx.globalAlpha = level;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(W * 0.68, 0);
      for (let i = 1; i <= 10; i++) ctx.lineTo(W * (0.68 + (rand(i, 9) - 0.5) * 0.18), (H * 0.65 * i) / 10);
      ctx.stroke();
    },
    droplets(t, p, k) {
      each(30, k, (i) => {
        const sliding = i < 3;
        const r = sliding ? 9 : 2 + rand(i, 3) * 5;
        const x = rand(i, 1) * W;
        const y = sliding ? wrap(rand(i, 2) + t / 5) * H * 1.3 - H * 0.15 : rand(i, 2) * H;
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.fillStyle = 'rgba(220,235,255,0.28)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.ellipse(x, y, r, r * 1.2, 0, 0, TAU);
        ctx.fill();
        ctx.stroke();
        dot(x - r * 0.32, y - r * 0.4, r * 0.24, '#fff', 0.95);
      });
    },
    fireflies(t, p, k) {
      each(22, k, (i) => {
        const fx = 1 + (i % 2);
        const x = (rand(i, 1) + 0.07 * Math.sin(TAU * (fx * p + rand(i, 3)))) * W;
        const y = (rand(i, 2) + 0.045 * Math.cos(TAU * (p + rand(i, 4)))) * H;
        const alpha = 0.15 + 0.85 * Math.max(0, Math.sin(TAU * ((2 + (i % 2)) * p + rand(i, 5)))) ** 1.5;
        glow(x, y, 10 + rand(i, 6) * 6, '190,235,40', alpha * 0.7);
        dot(x, y, 1.3 + rand(i, 7), '#faffbe', alpha);
      });
    },
    feathers(t, p, k) {
      each(14, k, (i) => {
        const wave = TAU * ((1 + (i % 2)) * p + rand(i, 3));
        const x = (rand(i, 1) + 0.08 * Math.sin(wave)) * W;
        const y = (wrap(rand(i, 2) + p) * 1.24 - 0.12) * H;
        const r = 10 + rand(i, 4) * 8;
        ctx.translate(x, y);
        ctx.rotate((rand(i, 5) > 0.5 ? 1 : -1) * 1.05 + 0.66 * Math.cos(wave));
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = '#fafaff';
        ctx.beginPath();
        ctx.ellipse(0, -r * 0.15, r * 0.28, r * 0.85, 0, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, -r);
        ctx.lineTo(-r * 0.05, r);
        ctx.stroke();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      });
    },
    leaves(t, p, k) {
      const colors = ['#c43a24', '#e8701e', '#d6521c', '#ec962c'];
      // 다섯 갈래 잎: 바깥 끝과 안쪽 홈을 번갈아 연결
      const points = [[0, -1], [0.22, -0.38], [0.9, -0.36], [0.45, 0.12], [0.5, 0.58], [0, 0.35],
        [-0.5, 0.58], [-0.45, 0.12], [-0.9, -0.36], [-0.22, -0.38]];
      each(20, k, (i) => {
        const x = (wrap(rand(i, 1) + p) * 1.2 - 0.1 + 0.05 * Math.sin(TAU * (p + rand(i, 3)))) * W;
        const y = (wrap(rand(i, 2) + p) * 1.2 - 0.1) * H;
        const r = 8 + rand(i, 4) * 7;
        ctx.translate(x, y);
        ctx.rotate(TAU * (rand(i, 5) + (i % 2 ? p : -p)));
        ctx.scale(0.3 + 0.7 * Math.abs(Math.cos(Math.PI * (2 * p + rand(i, 3)))), 1);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = colors[i % 4];
        ctx.beginPath();
        points.forEach(([px, py], n) => (n ? ctx.lineTo(px * r, py * r) : ctx.moveTo(px * r, py * r)));
        ctx.fill();
        ctx.fillRect(-0.5, 0, 1, r);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      });
    },
    starlight(t, p, k) {
      each(40, k, (i) => {
        const wave = Math.max(0, Math.sin(TAU * ((2 + (i % 2)) * p + rand(i, 3))));
        const x = rand(i, 1) * W;
        const y = rand(i, 2) * H * 0.85;
        const alpha = 0.2 + 0.8 * wave ** 2;
        dot(x, y, 0.8 + rand(i, 4) * 0.8, '#e1f4ff', alpha);
        if (i % 5 === 0) {
          ctx.fillRect(x - 5, y - 0.5, 10, 1);
          ctx.fillRect(x - 0.5, y - 5, 1, 10);
        }
      });
      const total = Math.max(1, Math.round(Math.max(1, loopSeconds / 2) * k));
      for (let i = 0; i < total; i++) {
        const u = (p - (i + 0.12 + 0.3 * rand(i, 6)) / total) / Math.min(0.5 / total, 0.9 / loopSeconds);
        if (u <= 0 || u >= 1) continue;
        const x = (0.55 + 0.5 * rand(i, 7)) * W - 0.84 * 0.95 * W * u;
        const y = (0.02 + 0.38 * rand(i, 8)) * H + 0.54 * 0.95 * W * u;
        const length = 0.34 * W * Math.sqrt(Math.sin(Math.PI * u));
        const alpha = Math.sin(Math.PI * u) ** 0.6;
        streak(x + 0.84 * length, y - 0.54 * length, x, y, 2.4, '190,215,255', alpha);
        glow(x, y, 9, '235,245,255', alpha);
      }
    },
    lensflare(t, p, k) {
      const amount = Math.min(1, 0.7 * k) * (0.88 + 0.12 * Math.sin(TAU * p));
      const ox = W * 0.9;
      const oy = H * 0.07;
      ctx.globalCompositeOperation = 'screen';
      glow(ox, oy, W * 0.95, '255,215,150', 0.75 * amount);
      for (let i = 0; i < 9; i++) {
        const angle = (i / 9) * TAU + 0.22 * Math.sin(TAU * p) + 0.3 * rand(i, 2);
        const length = H * (0.55 + 0.3 * rand(i, 1));
        streak(ox + Math.cos(angle) * length, oy + Math.sin(angle) * length, ox, oy, 7, '255,220,160', 0.3 * amount);
      }
      [[0.32, 13, '255,200,130', 0.28], [0.55, 6, '190,255,200', 0.38], [0.78, 24, '140,190,255', 0.17],
        [1.05, 10, '255,150,170', 0.3], [1.3, 37, '255,210,140', 0.11]].forEach(([at, r, rgb, alpha]) => {
        const s = at + 0.03 * Math.sin(TAU * p);
        dot(ox + (W * 0.35 - ox) * s, oy + (H * 0.72 - oy) * s, r, `rgb(${rgb})`, alpha * amount);
      });
    },
    slash(t, p, k) {
      const total = Math.min(5, Math.max(1, Math.round(2 * k)));
      const power = Math.min(1, 0.65 + 0.35 * k);
      const ease = (v) => 1 - (1 - clamp(v, 0, 1)) ** 3;
      for (let i = 0; i < total; i++) {
        const u = (p - (i + 0.2 + 0.25 * rand(i, 1)) / total) / Math.min(0.5 / total, 0.65 / loopSeconds);
        if (u <= 0 || u >= 1) continue;
        const tilt = ((25 + 27 * rand(i, 2)) * Math.PI) / 180;
        const dx = Math.cos(tilt) * (i % 2 ? -1 : 1) * W * 0.72;
        const dy = Math.sin(tilt) * W * 0.72;
        const cx = (0.4 + 0.2 * rand(i, 3)) * W;
        const cy = (0.32 + 0.36 * rand(i, 4)) * H;
        const at = (s) => [cx - dx + 2 * dx * s, cy - dy + 2 * dy * s];
        const [hx, hy] = at(ease(u / 0.28));
        const [tx, ty] = at(ease((u - 0.22) / 0.75));
        const fade = Math.min(1, u * 12) * (1 - Math.max(0, (u - 0.35) / 0.65)) * power;
        ctx.globalAlpha = 0.16 * power * Math.max(0, 1 - Math.abs(u - 0.2) / 0.2);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, W, H);
        streak(tx, ty, hx, hy, 14, '90,170,255', fade * 0.7);
        streak(tx, ty, hx, hy, 4, '240,250,255', fade);
        const after = u - 0.18;
        if (after <= 0) continue;
        each(18, k, (j) => {
          const [ox, oy] = at(0.15 + 0.7 * rand(j, i + 5));
          const spread = (rand(j, i + 9) * 2 - 1) * after * 0.3 * W;
          dot(ox - Math.sin(tilt) * spread, oy + Math.cos(tilt) * spread * (i % 2 ? -1 : 1) + 0.12 * H * after ** 2,
            0.8 + rand(j, 3) * 1.4, '#ffe6be', power * (1 - u));
        });
      }
    },
    blood(t, p, k) {
      const opacity = Math.min(1, 0.75 * k);
      const g = ctx.createLinearGradient(0, H * 0.42, 0, H);
      g.addColorStop(0, 'rgba(138,6,22,0)');
      g.addColorStop(1, `rgba(138,6,22,${0.6 * opacity})`);
      ctx.globalAlpha = 1;
      ctx.fillStyle = g;
      ctx.fillRect(0, H * 0.42, W, H * 0.58);
      each(9, 1, (i) => glow(wrap(rand(i, 1) + (i % 2 ? p : -p)) * W * 1.4 - W * 0.2,
        H * (0.82 + rand(i, 2) * 0.2), 60 + rand(i, 3) * 55, '140,4,24', 0.6 * opacity));
      each(40, k, (i) => {
        const progress = wrap(rand(i, 4) + p);
        const x = (rand(i, 5) + 0.03 * Math.sin(TAU * (p + rand(i, 6) + progress))) * W;
        const y = (1.05 - progress * 0.72) * H;
        const life = Math.min(1, progress * 5) * (1 - progress) ** 0.8;
        glow(x, y, 7, '190,0,20', life * 0.7);
        dot(x, y, 1 + rand(i, 7) * 1.6, '#ff283c', life);
      });
    },
    glitch(t, p, k, source) {
      const span = Math.min(0.1, 0.34 / loopSeconds);
      [[0.22, span], [0.66, span * 0.7]].forEach(([start, length], w) => {
        const u = (p - start) / length;
        if (u < 0 || u >= 1) return;
        const step = Math.floor(u * length * loopSeconds * 16) + w * 8;
        const shift = (rand(step, 1) > 0.5 ? 1 : -1) * (0.5 + 0.5 * rand(step, 2)) * 0.022 * W * Math.min(2.5, k);
        ctx.globalCompositeOperation = 'screen';
        ctx.globalAlpha = Math.min(0.35, 0.18 * k);
        ctx.fillStyle = '#ff0040';
        ctx.fillRect(shift, 0, W, H);
        ctx.fillStyle = '#00d0ff';
        ctx.fillRect(-shift - W, 0, W + Math.abs(shift) * 2, H);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        each(6, k, (i) => { // 원본 화면 조각을 옆으로 밀어 그림
          const y = rand(step, i + 3) * H;
          const height = (0.01 + 0.06 * rand(step, i + 20)) * H;
          source?.(ctx, y, Math.min(height, H - y), (rand(step, i + 40) * 2 - 1) * 0.08 * W * Math.min(2, k));
          ctx.fillStyle = 'rgba(255,255,255,0.5)';
          ctx.fillRect(0, rand(step, i + 60) * H, W, 1);
        });
        ctx.fillStyle = `rgba(0,0,0,${Math.min(0.45, 0.22 * k)})`;
        for (let y = 0; y < H; y += 3) ctx.fillRect(0, y, W, 1);
      });
    },
  };
  // motion.py 와 같은 합성 순서
  const ORDER = ['glow', 'mist', 'blood', 'sweep', 'lensflare', 'aura', 'snow', 'petals', 'leaves', 'feathers', 'embers',
    'fireflies', 'starlight', 'sparkle', 'rain', 'bokeh', 'lightning', 'slash', 'droplets', 'glitch'];

  // 효과 영역: 경계를 흐린 마스크를 영역이 바뀔 때만 다시 만듦
  const layer = document.createElement('canvas');
  const mask = document.createElement('canvas');
  layer.width = mask.width = W;
  layer.height = mask.height = H;
  const layerCtx = layer.getContext('2d');
  const maskCtx = mask.getContext('2d');
  let maskKey = '';
  function buildMask({ x, y, w, h }) {
    const key = `${x},${y},${w},${h}`;
    if (key === maskKey) return;
    maskKey = key;
    const sigma = Math.min(W * 0.06, Math.max(1.5, Math.min(w * W, h * H) * 0.035));
    const bleed = (edge) => (edge ? sigma * 3 : 0); // 화면 끝에 닿은 변은 흐려지지 않게 바깥까지 채움
    const left = x * W - bleed(x < 0.005);
    const top = y * H - bleed(y < 0.005);
    maskCtx.clearRect(0, 0, W, H);
    maskCtx.filter = `blur(${sigma}px)`;
    maskCtx.fillRect(left, top, (x + w) * W + bleed(x + w > 0.995) - left, (y + h) * H + bleed(y + h > 0.995) - top);
  }

  // 공통 영역용 임시 캔버스에 모인 효과를 마스크로 잘라 화면에 올림
  function flushLayer(target, region) {
    buildMask(region);
    layerCtx.save();
    layerCtx.globalAlpha = 1;
    layerCtx.globalCompositeOperation = 'destination-in';
    layerCtx.drawImage(mask, 0, 0);
    layerCtx.restore();
    target.drawImage(layer, 0, 0);
    layerCtx.clearRect(0, 0, W, H);
  }

  // fx: { effects, intensity, effectStrengths, effectRegion, effectRegions }, source: 글리치용 원본 조각 그리기 함수
  function paintEffects(target, fx, seconds, now, source) {
    const common = fx.effectRegion;
    loopSeconds = seconds;
    const t = (now / 1000) % seconds;
    const p = t / seconds;
    target.clearRect(0, 0, W, H);
    layerCtx.clearRect(0, 0, W, H);
    let pending = false; // 임시 캔버스에 아직 올리지 않은 효과가 있는지
    for (const name of ORDER) {
      if (!fx.effects.includes(name)) continue;
      const own = fx.effectRegions[name];
      if (own && pending) { // 합성 순서 유지
        flushLayer(target, common);
        pending = false;
      }
      ctx = !own && common ? layerCtx : target;
      ctx.save();
      if (own) {
        ctx.beginPath();
        ctx.rect(own.x * W, own.y * H, own.w * W, own.h * H);
        ctx.clip();
      }
      EFFECT_DRAW[name](t, p, AMOUNT[fx.intensity] * (fx.effectStrengths[name] ?? 1), source);
      ctx.restore();
      if (ctx === layerCtx) pending = true;
    }
    if (pending) flushLayer(target, common);
  }

  // 크롭 영역 area 를 zoom/pan/tilt 로 그림
  function drawView(image, area, zoom, pan, tilt, alpha, angle = 0) {
    const w = area.w / zoom;
    const h = area.h / zoom;
    bg.save();
    bg.globalAlpha = alpha;
    if (angle) {
      bg.translate(W / 2, H / 2);
      bg.rotate((-angle * Math.PI) / 180);
      bg.translate(-W / 2, -H / 2);
    }
    const x = area.x + (area.w - w) * (0.5 + pan * 0.5);
    const y = area.y + (area.h - h) * (0.5 + tilt * 0.5);
    // 회전할 때는 모서리가 비지 않도록 화면 바깥쪽까지 함께 그림
    const m = angle ? 0.1 : 0;
    bg.drawImage(image, x - w * m, y - h * m, w * (1 + 2 * m), h * (1 + 2 * m), -W * m, -H * m, W * (1 + 2 * m), H * (1 + 2 * m));
    bg.restore();
  }

  function drawCamera(image, area, p, alpha) {
    const motion = $('motionType').value;
    const k = Number($('motionStrength').value);
    const zoom = zoomFor(motion, k);
    if (motion === 'breath') return drawView(image, area, 1 + ((zoom - 1) * (1 - Math.cos(TAU * p))) / 2, 0, 0, alpha);
    if (motion === 'pan') return drawView(image, area, zoom, Math.sin(TAU * p), 0, alpha);
    if (motion === 'float') return drawView(image, area, zoom, 0.45 * Math.sin(TAU * p), 0.8 * Math.cos(TAU * p), alpha);
    if (motion === 'tilt') return drawView(image, area, zoom, 0, Math.sin(TAU * p), alpha);
    if (motion === 'orbit') return drawView(image, area, zoom, 0.75 * Math.sin(TAU * p), 0.75 * Math.cos(TAU * p), alpha);
    if (motion === 'sway') return drawView(image, area, zoom, 0.25 * Math.sin(TAU * p), 0, alpha, 1.8 * k * Math.sin(TAU * p));
    if (motion === 'shake') {
      const px = 0.35 * Math.sin(5 * TAU * p) + 0.25 * Math.sin(11 * TAU * p) + 0.15 * Math.cos(17 * TAU * p);
      const py = 0.35 * Math.cos(7 * TAU * p) + 0.25 * Math.sin(13 * TAU * p) + 0.15 * Math.sin(19 * TAU * p);
      return drawView(image, area, zoom, px, py, alpha, 0.7 * k * Math.sin(9 * TAU * p));
    }
    if (motion === 'heartbeat') {
      const q = p % 1;
      const pulse = Math.exp(-(((q - 0.18) / 0.045) ** 2)) + 0.75 * Math.exp(-(((q - 0.34) / 0.055) ** 2));
      return drawView(image, area, 1 + (zoom - 1) * pulse, 0, 0, alpha);
    }
    if (motion === 'zoomin' || motion === 'zoomout') {
      const at = (q) => {
        const progress = (q + 0.25) / 1.25;
        return 1 + (zoom - 1) * (motion === 'zoomout' ? 1 - progress : progress);
      };
      drawView(image, area, at(p), 0, 0, alpha);
      if (p > 0.75) drawView(image, area, at(p - 1), 0, 0, alpha * ((p - 0.75) / 0.25));
      return undefined;
    }
    return drawView(image, area, 1, 0, 0, alpha);
  }

  function endAlpha(p) {
    if ($('transition').value === 'crossfade') return 0.5 - 0.5 * Math.cos(TAU * p);
    const t = clamp((1 - Math.abs(2 * p - 1) - 0.3) / 0.4, 0, 1);
    return t * t * (3 - 2 * t);
  }

  let rafId = null;

  function frame(now) {
    rafId = null;
    if (!running) return;
    rafId = requestAnimationFrame(frame);
    if ($('imageTab').hidden || !imgMeta || !sourceImage.complete || !sourceImage.naturalWidth) return;

    const seconds = duration() || 4;
    const t = (now / 1000) % seconds;
    const p = t / seconds;
    base.style.filter = cssColorFilter();

    drawCamera(sourceImage, imgCrop, p, 1);
    if (endImage) {
      if (endPreview?.dataset.id !== endImage.id) {
        endPreview = new Image();
        endPreview.dataset.id = endImage.id;
        endPreview.src = endImage.previewUrl;
      }
      const alpha = endAlpha(p);
      if (alpha > 0 && endPreview.complete && endPreview.naturalWidth) {
        drawCamera(endPreview, largestCrop(0, { width: endPreview.naturalWidth, height: endPreview.naturalHeight }), p, alpha);
      }
    }

    paintEffects(imageCtx, {
      effects: selectedEffects(),
      intensity: $('intensity').value,
      effectStrengths: effectStrengthValues($('effects')),
      effectRegion: imageRegion.value(),
      effectRegions: imageFxRegions.value(),
    }, seconds, now, (c, y, height, dx) => c.drawImage(base, 0, y, W, height, dx, y, W, height));
  }

  // ---------- 영상 탭 미리보기: 효과를 고르거나 카메라 모션을 켠 동안만 동작 ----------
  // 카메라 모션 → 영상 요소의 CSS 변형. 크롭 상자는 고정하고 그 안의 화면이 완성본처럼 움직임 (motion.py VideoCamera)
  function videoPose(motion, p, k) {
    const zoom = zoomFor(motion, k);
    const pose = { zoom, pan: 0, tilt: 0, angle: 0 };
    const sin = (n) => Math.sin(n * TAU * p);
    const cos = (n) => Math.cos(n * TAU * p);
    if (motion === 'breath') pose.zoom = 1 + ((zoom - 1) * (1 - cos(1))) / 2;
    else if (motion === 'pan') pose.pan = sin(1);
    else if (motion === 'float') Object.assign(pose, { pan: 0.45 * sin(1), tilt: 0.8 * cos(1) });
    else if (motion === 'tilt') pose.tilt = sin(1);
    else if (motion === 'orbit') Object.assign(pose, { pan: 0.75 * sin(1), tilt: 0.75 * cos(1) });
    else if (motion === 'sway') Object.assign(pose, { pan: 0.25 * sin(1), angle: 1.8 * k * sin(1) });
    else if (motion === 'shake') {
      pose.pan = 0.35 * sin(5) + 0.25 * sin(11) + 0.15 * cos(17);
      pose.tilt = 0.35 * cos(7) + 0.25 * sin(13) + 0.15 * sin(19);
      pose.angle = 0.7 * k * sin(9);
    } else if (motion === 'heartbeat') {
      pose.zoom = 1 + (zoom - 1) * (Math.exp(-(((p - 0.18) / 0.045) ** 2)) + 0.75 * Math.exp(-(((p - 0.34) / 0.055) ** 2)));
    } else if (motion === 'zoomin' || motion === 'zoomout') {
      const rise = p < 0.75 ? p / 0.75 : (1 - p) / 0.25;
      const progress = (1 - Math.cos(Math.PI * rise)) / 2;
      pose.zoom = 1 + (zoom - 1) * (motion === 'zoomout' ? 1 - progress : progress);
    }
    return pose;
  }

  function moveVideo(motion, p, strength) {
    // '워터마크 · 구간' 서브 탭에서는 워터마크/크롭 상자를 원본 위치에 정확히 맞출 수 있게 카메라 모션 미리보기를 잠시 멈춤
    const editingWm = $('v-cut') && !$('v-cut').hidden;
    if (motion === 'none' || editingWm || stage.classList.contains('dragging')) {
      video.style.transform = '';
      return;
    }
    const { zoom, pan, tilt, angle } = videoPose(motion, p, strength);
    const scale = stage.clientWidth / meta.width;
    const w = crop.w * scale;
    const h = crop.h * scale;
    video.style.transformOrigin = `${(crop.x + crop.w / 2) * scale}px ${(crop.y + crop.h / 2) * scale}px`;
    video.style.transform = `rotate(${-angle}deg) scale(${zoom}) `
      + `translate(${(-(w - w / zoom) * pan) / 2}px, ${(-(h - h / zoom) * tilt) / 2}px)`;
  }

  // 글리치 조각: 지금 보이는 영상의 크롭 영역에서 가져옴
  function videoSlice(c, y, height, dx) {
    if (!video.videoWidth) return;
    const k = video.videoWidth / meta.width;
    c.drawImage(video, crop.x * k, (crop.y + (y / H) * crop.h) * k, crop.w * k, (height / H) * crop.h * k, dx, y, W, height);
  }

  let videoRafId = null;
  function videoFrame(now) {
    videoRafId = requestAnimationFrame(videoFrame);
    if ($('videoTab').hidden || !meta) return;
    const fx = videoFxValues();
    const seconds = Math.max(0.1, end - start);
    moveVideo(fx.motion, ((now / 1000) % seconds) / seconds, fx.motionStrength);
    paintEffects(videoCtx, fx, seconds, now, videoSlice);
  }
  function syncVideoPreview() {
    const { motion, effects } = videoFxValues();
    const on = !$('videoTab').hidden && (effects.length > 0 || motion !== 'none');
    videoFx.hidden = !on || !effects.length;
    if (on && videoRafId === null) videoRafId = requestAnimationFrame(videoFrame);
    if (!on && videoRafId !== null) {
      cancelAnimationFrame(videoRafId);
      videoRafId = null;
    }
    if (!on || motion === 'none') video.style.transform = '';
  }
  $('tabVideo')?.addEventListener('click', syncVideoPreview);
  $('tabImage')?.addEventListener('click', syncVideoPreview);
  for (const id of ['videoMotion', 'videoEffects', 'videoIntensity']) {
    $(id).addEventListener('change', () => {
      updateVideoFx();
      syncVideoPreview();
    });
  }
  updateVideoFx(); // 새로고침 시 브라우저가 선택을 복원해도 반영
  syncVideoPreview();

  function setRunning(on) {
    running = Boolean(on);
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    base.hidden = fx.hidden = !running;
    $('liveHint').hidden = !running;
    $('liveBtn').textContent = running ? '⏹ 미리보기 끄기' : '▶ 효과 미리보기';
    $('liveBtn').setAttribute('aria-pressed', String(running));
    if (running) rafId = requestAnimationFrame(frame);
  }

  function autoStartPreview() {
    if (!imgMeta || running) return;
    setRunning(true);
  }

  $('liveBtn').addEventListener('click', () => setRunning(!running));

  // 효과·장르 프리셋·카메라 모션·강도·전환 방식을 고르면 버튼 누를 필요 없이 즉시 실시간 미리보기 시작
  $('effects')?.addEventListener('change', autoStartPreview);
  $('imageFxRegion').addEventListener('change', autoStartPreview);
  $('effects').addEventListener('click', (e) => {
    if (e.target.closest('.fx-region-toggle')) autoStartPreview();
  });
  $('genrePresets')?.addEventListener('click', (e) => {
    if (e.target.closest('button[data-genre]')) autoStartPreview();
  });
  $('motionStrength').addEventListener('input', autoStartPreview);
  for (const id of ['motionType', 'intensity', 'transition', 'durationRange', 'durationNum']) {
    $(id)?.addEventListener('change', autoStartPreview);
  }
  sourceImage.addEventListener('load', () => {
    if (imgMeta && (selectedEffects().length || $('motionType').value !== 'none' || endImage)) {
      setRunning(true);
    }
  });
})();
