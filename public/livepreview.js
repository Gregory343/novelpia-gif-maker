// 탭 2: 장르별 연출 세트 + 크롭 상자 위의 가벼운 캔버스 미리보기.
// 완성본(motion.py)을 흉내 낸 것으로, 입자 모양과 위치는 완전히 같지 않습니다.

// ---------- 장르별 원클릭 연출 ----------
const GENRES = {
  romance: { motion: 'breath', effects: ['petals', 'bokeh'], intensity: 'medium' },
  dark: { motion: 'float', effects: ['embers', 'mist', 'lightning'], intensity: 'medium' },
  noir: { motion: 'zoomin', effects: ['rain', 'droplets'], intensity: 'medium' },
  holy: { motion: 'breath', effects: ['sweep', 'sparkle', 'glow'], intensity: 'medium' },
};
$('genrePresets').addEventListener('click', (e) => {
  const genre = GENRES[e.target.dataset.genre];
  if (!genre) return;
  $('motionType').value = genre.motion;
  $('intensity').value = genre.intensity;
  for (const box of $('effects').querySelectorAll('input')) box.checked = genre.effects.includes(box.value);
  updateMotionCompat();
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
  const ctx = fx.getContext('2d');
  const TAU = Math.PI * 2;
  const ZOOM = { zoomin: 1.12, zoomout: 1.12, breath: 1.06, pan: 1.12, float: 1.07 };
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
  const each = (count, strength, fn) => {
    for (let i = 0; i < Math.round(count * strength); i++) fn(i);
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
      const since = (p - 0.45) * duration();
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
  };
  // motion.py 와 같은 합성 순서
  const ORDER = ['glow', 'mist', 'sweep', 'aura', 'snow', 'petals', 'embers', 'sparkle', 'rain', 'bokeh', 'lightning', 'droplets'];

  // 크롭 영역 area 를 zoom/pan/tilt 로 그림
  function drawView(image, area, zoom, pan, tilt, alpha) {
    const w = area.w / zoom;
    const h = area.h / zoom;
    bg.globalAlpha = alpha;
    bg.drawImage(image, area.x + (area.w - w) * (0.5 + pan * 0.5), area.y + (area.h - h) * (0.5 + tilt * 0.5), w, h, 0, 0, W, H);
  }

  function drawCamera(image, area, p, alpha) {
    const motion = $('motionType').value;
    const zoom = ZOOM[motion] || 1;
    if (motion === 'breath') return drawView(image, area, 1 + ((zoom - 1) * (1 - Math.cos(TAU * p))) / 2, 0, 0, alpha);
    if (motion === 'pan') return drawView(image, area, zoom, Math.sin(TAU * p), 0, alpha);
    if (motion === 'float') return drawView(image, area, zoom, 0.45 * Math.sin(TAU * p), 0.8 * Math.cos(TAU * p), alpha);
    if (motion === 'zoomin' || motion === 'zoomout') {
      const at = (q) => {
        const progress = (q + 0.25) / 1.25;
        return 1 + 0.12 * (motion === 'zoomout' ? 1 - progress : progress);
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

  function wrapText(text, maxWidth) {
    const lines = [];
    let line = '';
    for (const word of text.split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const char of word) {
        if (line && ctx.measureText(line + char).width > maxWidth) {
          lines.push(line);
          line = '';
        }
        line += char;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  // 로고 + 제목 (overlay.py 와 같은 배치)
  function drawTitle() {
    const options = overlayValues();
    const groups = { top: [], middle: [], bottom: [] };
    const image = $('logoThumb');
    if (logo && image.complete && image.naturalWidth) {
      const scale = Math.min((W * options.logoWidth) / 100 / image.naturalWidth, (H * 0.45) / image.naturalHeight);
      const w = image.naturalWidth * scale;
      const h = image.naturalHeight * scale;
      groups[options.logoPosition].push({ height: h, draw: (y) => ctx.drawImage(image, (W - w) / 2, y, w, h) });
    }
    if (options.text) {
      const size = (options.fontSize * W) / 400;
      const stroke = Math.max(2, size * 0.09);
      ctx.font = `700 ${size}px "Malgun Gothic", sans-serif`;
      const lines = wrapText(options.text, W * 0.92 - stroke * 2);
      const lineHeight = size * 1.28;
      const pad = stroke + size * 0.25;
      groups[options.textPosition].push({
        height: lineHeight * lines.length + pad * 2,
        draw: (y) => {
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.lineJoin = 'round';
          ctx.lineWidth = stroke * 2;
          ctx.strokeStyle = options.strokeColor;
          ctx.fillStyle = options.textColor;
          lines.forEach((line, i) => {
            const ly = y + pad + lineHeight * (i + 0.5);
            ctx.shadowColor = 'rgba(0,0,0,0.75)';
            ctx.shadowBlur = size * 0.2;
            ctx.shadowOffsetY = size * 0.09;
            ctx.strokeText(line, W / 2, ly);
            ctx.shadowColor = 'transparent';
            ctx.fillText(line, W / 2, ly);
          });
        },
      });
    }
    ctx.globalAlpha = 1;
    for (const [position, blocks] of Object.entries(groups)) {
      const total = blocks.reduce((sum, b) => sum + b.height, 0);
      let y = { top: H * 0.05, middle: (H - total) / 2, bottom: H * 0.95 - total }[position];
      for (const block of blocks) {
        block.draw(Math.max(0, y));
        y += block.height;
      }
    }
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
    const color = colorValues();
    base.style.filter = `brightness(${1 + color.brightness * 1.5}) contrast(${color.contrast}) saturate(${color.saturation})`;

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

    ctx.clearRect(0, 0, W, H);
    const selected = selectedEffects();
    const strength = AMOUNT[$('intensity').value];
    for (const name of ORDER) {
      if (!selected.includes(name)) continue;
      ctx.save();
      EFFECT_DRAW[name](t, p, strength);
      ctx.restore();
    }
    ctx.save();
    drawTitle();
    ctx.restore();
  }

  $('liveBtn').addEventListener('click', () => {
    running = !running;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    base.hidden = fx.hidden = !running;
    $('liveHint').hidden = !running;
    $('liveBtn').textContent = running ? '⏹ 미리보기 끄기' : '▶ 효과 미리보기';
    $('liveBtn').setAttribute('aria-pressed', String(running));
    if (running) rafId = requestAnimationFrame(frame);
  });
})();
