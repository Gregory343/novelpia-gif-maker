// 색감 보정 · 제목/로고 · 결과 미리보기 · 최근 만든 표지. app.js 의 $, clamp, formatBytes 등을 함께 사용합니다.

// ---------- 색감 보정 ----------
const COLOR_IDS = ['brightness', 'contrast', 'saturation', 'sharpen'];
const COLOR_PRESETS = {
  original: [0, 1, 1, 0],
  romance: [0.06, 1.02, 1.18, 0.3],
  dark: [-0.07, 1.18, 0.82, 0.5],
  anime: [0.02, 1.12, 1.3, 0.9],
};

const colorValues = () => Object.fromEntries(COLOR_IDS.map((id) => [id, Number($(id).value)]));

function showColorValues() {
  const values = COLOR_IDS.map((id) => Number($(id).value));
  COLOR_IDS.forEach((id, i) => {
    document.querySelector(`output[for="${id}"]`).textContent = values[i].toFixed(2);
  });
  for (const button of $('colorPresets').children) {
    const active = COLOR_PRESETS[button.dataset.preset].every((v, i) => v === values[i]);
    button.setAttribute('aria-pressed', String(active));
  }
  video.style.filter = $('sourceImage').style.filter = cssColorFilter();
}

// 색감 보정의 CSS 근사값 (FFmpeg eq 와 완전히 같지는 않고, 선명도는 완성본에만 적용)
function cssColorFilter() {
  const { brightness, contrast, saturation } = colorValues();
  if (!brightness && contrast === 1 && saturation === 1) return '';
  return `brightness(${1 + brightness * 1.5}) contrast(${contrast}) saturate(${saturation})`;
}
$('colorPresets').addEventListener('click', (e) => {
  const preset = COLOR_PRESETS[e.target.dataset.preset];
  if (!preset) return;
  COLOR_IDS.forEach((id, i) => { $(id).value = preset[i]; });
  showColorValues();
});
for (const id of COLOR_IDS) $(id).addEventListener('input', showColorValues);
showColorValues();

// ---------- 작품 제목 · 타이틀 로고 ----------
let logo = null; // 업로드한 로고 { id, width, height, previewUrl }

function overlayValues() {
  return {
    text: $('titleText').value.trim(),
    textPosition: $('textPosition').value,
    fontSize: clamp(Number($('fontSize').value) || 36, 20, 72),
    textColor: $('textColor').value,
    strokeColor: $('strokeColor').value,
    logoId: logo?.id,
    logoPosition: $('logoPosition').value,
    logoWidth: clamp(Number($('logoWidth').value) || 70, 20, 95),
  };
}

// 변환 요청에 함께 보내는 꾸미기 설정
const styleOptions = () => ({ color: colorValues(), overlay: overlayValues() });

for (const [id, min, max, fallback] of [['fontSize', 20, 72, 36], ['logoWidth', 20, 95, 70]]) {
  $(id).addEventListener('change', () => { $(id).value = clamp(Math.round(Number($(id).value) || fallback), min, max); });
}

function setLogo(data) {
  logo = data;
  if (data) $('logoThumb').src = data.previewUrl;
  else $('logoThumb').removeAttribute('src');
  $('logoChosen').hidden = !data;
  drawOverlayPreview();
}

$('logoInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || busy) return;
  const status = $('logoStatus');
  if (!/\.(png|webp)$/i.test(file.name)) {
    status.textContent = '⚠ 투명 배경 PNG (또는 WebP) 로고를 올려 주세요.';
    return;
  }
  if (file.size > 30 * 1024 * 1024) {
    status.textContent = '⚠ 이미지가 30MB 를 넘습니다.';
    return;
  }
  setBusy(true);
  status.textContent = '업로드 중…';
  try {
    const form = new FormData();
    form.append('image', file);
    const res = await fetch('/api/upload-image?purpose=logo', { method: 'POST', body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    setLogo(data);
    status.textContent = `✅ ${file.name}`;
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  } finally {
    setBusy(false);
  }
});
$('logoRemove').addEventListener('click', () => {
  setLogo(null);
  $('logoStatus').textContent = '';
});

// ---------- 제목 / 로고 실시간 오버레이 (overlay.py 와 같은 배치) ----------
function wrapText(ctx, text, maxWidth) {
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

function drawTitle(ctx, W, H) {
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
    let size = (options.fontSize * W) / 400;
    let stroke;
    let lines;
    // 줄이 너무 많으면 글자를 줄여 다시 배치
    for (;;) {
      stroke = Math.max(2, size * 0.09);
      ctx.font = `700 ${size}px "Malgun Gothic", sans-serif`;
      lines = wrapText(ctx, options.text, W * 0.92 - stroke * 2);
      if ((lines.length <= 4 && size * 1.28 * lines.length <= H * 0.5) || size <= 8) break;
      size = Math.max(8, size * 0.9);
    }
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
  for (const [position, blocks] of Object.entries(groups)) {
    const total = blocks.reduce((sum, b) => sum + b.height, 0);
    let y = { top: H * 0.05, middle: (H - total) / 2, bottom: H * 0.95 - total }[position];
    for (const block of blocks) {
      block.draw(Math.max(0, y));
      y += block.height;
    }
  }
}

// 영상·이미지 탭의 크롭 상자 안에 같은 내용을 그림
function drawOverlayPreview() {
  for (const canvas of document.querySelectorAll('.preview-overlay')) {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    drawTitle(ctx, canvas.width, canvas.height);
    ctx.restore();
  }
}
for (const id of ['titleText', 'textPosition', 'fontSize', 'textColor', 'strokeColor', 'logoPosition', 'logoWidth']) {
  $(id).addEventListener('input', drawOverlayPreview);
  $(id).addEventListener('change', drawOverlayPreview);
}
$('logoThumb').addEventListener('load', drawOverlayPreview);
drawOverlayPreview(); // 새로고침 시 브라우저가 입력값을 복원해도 반영

// ---------- 설정 서브 탭 ----------
for (const list of document.querySelectorAll('.subtabs')) {
  list.addEventListener('click', (e) => {
    const selected = e.target.closest('[data-sub]');
    if (!selected) return;
    for (const button of list.querySelectorAll('[data-sub]')) {
      button.setAttribute('aria-selected', String(button === selected));
      $(button.dataset.sub).hidden = button !== selected;
    }
  });
}

const decorationText = (data) => [data.colorAdjusted && '색감 보정', data.overlayApplied && '제목/로고']
  .filter(Boolean).join(' · ') || '없음';

// ---------- 상단 결과 뷰어 ----------
let viewerRequest = 0; // 늦게 도착한 상세 정보 응답이 새 결과를 덮지 않게
let viewerFile = null;
let viewerVideoMeta = null; // AI 로 만든 영상이면 탭 1 로 넘길 정보

function setViewerMedia(image, clip, url, isVideo) {
  image.hidden = isVideo;
  clip.hidden = !isVideo;
  if (isVideo) {
    image.removeAttribute('src');
    clip.src = url;
  } else {
    if (clip.getAttribute('src')) {
      clip.removeAttribute('src');
      clip.load();
    }
    if (url) image.src = url;
    else image.removeAttribute('src');
  }
}

function openViewer({ heading = '완성!', filename, url, downloadUrl, isVideo = false, rows, warn = '', before = null, videoMeta = null }) {
  viewerRequest += 1;
  viewerFile = filename;
  viewerVideoMeta = videoMeta;
  $('useVideoBtn').hidden = !videoMeta;
  setViewerMedia($('resultImg'), $('resultVideo'), url, isVideo);
  setViewerMedia($('resultThumb'), $('resultThumbVideo'), url, isVideo);
  setCompare(before);
  $('topResult').querySelector('.work-title').textContent = $('titleText').value.trim() || '달빛 서점의 마지막 손님';
  $('resultHeading').textContent = heading;
  $('downloadLink').href = downloadUrl;
  fillMeta($('resultMeta'), rows);
  $('resultWarn').textContent = warn;
  $('resultWarn').hidden = !warn;
  $('topResult').hidden = false;
  $('topResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeViewer() {
  viewerRequest += 1;
  viewerFile = null;
  viewerVideoMeta = null;
  $('topResult').hidden = true;
  setViewerMedia($('resultImg'), $('resultVideo'), '', false);
  setViewerMedia($('resultThumb'), $('resultThumbVideo'), '', false);
  setCompare(null);
}
$('resultClose').addEventListener('click', closeViewer);

async function showSavedCover(filename) {
  const request = ++viewerRequest;
  try {
    const res = await fetch(`/api/output-info/${encodeURIComponent(filename)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (request !== viewerRequest) return;
    $('historyStatus').textContent = '';
    openViewer({
      ...data,
      heading: '표지 상세 정보',
      isVideo: data.type === 'mp4',
      rows: [
        ['파일명', data.filename],
        ['용량', formatBytes(data.size)],
        ['해상도', `${data.width}×${data.height}`],
        ['길이', `${data.duration.toFixed(2)}초`],
        ['FPS', `${data.fps}`],
        ['프레임 수', `${data.frames}`],
        ['생성 시간', new Date(data.mtimeMs).toLocaleString()],
      ],
    });
  } catch (err) {
    if (request === viewerRequest) $('historyStatus').textContent = `⚠ 상세 정보를 불러오지 못했습니다: ${err.message}`;
  }
}

for (const button of document.querySelectorAll('.bg-toggle')) {
  button.addEventListener('click', () => {
    // 두 탭의 미리보기 배경을 함께 전환
    const light = button.closest('.showcase').dataset.bg !== 'light';
    for (const showcase of document.querySelectorAll('.showcase')) showcase.dataset.bg = light ? 'light' : 'dark';
    for (const b of document.querySelectorAll('.bg-toggle')) b.textContent = light ? '🌙 어두운 배경' : '☀️ 밝은 배경';
  });
}

// 현재 화면(선택 구간 밖이면 시작점)에서 크롭 영역만 캡처. 실패하면 null
async function captureBefore() {
  if (video.currentTime < start || video.currentTime > end) {
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        video.removeEventListener('seeked', done);
        resolve();
      };
      const timer = setTimeout(done, 2000);
      video.addEventListener('seeked', done);
      video.currentTime = start;
    });
  }
  if (video.readyState < 2 || !video.videoWidth) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 720;
  const sx = video.videoWidth / meta.width;
  const sy = video.videoHeight / meta.height;
  canvas.getContext('2d').drawImage(video, crop.x * sx, crop.y * sy, crop.w * sx, crop.h * sy, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

function setCompare(beforeDataUrl) {
  if (beforeDataUrl) $('beforeImg').src = beforeDataUrl;
  else $('beforeImg').removeAttribute('src');
  $('compareToggleLabel').hidden = !beforeDataUrl;
  $('compareToggle').checked = false;
  $('compare').hidden = true;
}
function moveCompare() {
  $('compare').style.setProperty('--pos', `${$('compareRange').value}%`);
}
$('compareToggle').addEventListener('change', () => {
  $('compare').hidden = !$('compareToggle').checked;
  $('compareRange').value = 50;
  moveCompare();
});
$('compareRange').addEventListener('input', moveCompare);

// ---------- 최근 만든 표지 ----------
let historyRequest = 0;

function historyCard(item) {
  const li = document.createElement('li');
  const media = document.createElement(item.type === 'mp4' ? 'video' : 'img');
  if (item.type === 'mp4') {
    Object.assign(media, { muted: true, loop: true, playsInline: true, preload: 'metadata' });
  } else {
    media.loading = 'lazy';
    media.alt = item.filename;
  }
  media.src = item.url;
  media.tabIndex = 0;
  media.setAttribute('role', 'button');
  media.setAttribute('aria-label', `${item.filename} 상세 보기`);
  media.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    showSavedCover(item.filename);
  });
  // 버튼·링크를 뺀 카드 어디를 눌러도 상단 뷰어에 표시
  li.addEventListener('click', (e) => {
    if (!e.target.closest('button, a')) showSavedCover(item.filename);
  });

  const info = document.createElement('small');
  info.textContent = `${item.type.toUpperCase()} · ${formatBytes(item.bytes)}`;
  info.title = `${item.filename}\n${new Date(item.mtimeMs).toLocaleString()}`;

  const download = document.createElement('a');
  download.className = 'button';
  download.href = item.downloadUrl;
  download.download = item.filename;
  download.textContent = '다운로드';

  // 실수로 지우지 않도록 두 번 눌러야 삭제
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '삭제';
  let armed = null;
  const disarm = () => {
    clearTimeout(armed);
    armed = null;
    remove.textContent = '삭제';
    remove.classList.remove('danger');
  };
  remove.addEventListener('click', async () => {
    if (!armed) {
      remove.textContent = '정말 삭제?';
      remove.classList.add('danger');
      armed = setTimeout(disarm, 4000);
      return;
    }
    disarm();
    remove.disabled = true;
    try {
      const res = await fetch(item.url, { method: 'DELETE' });
      // 이미 지워진 파일(404)은 목록만 갱신
      if (!res.ok && res.status !== 404) throw new Error((await res.json()).error);
      if (viewerFile === item.filename) closeViewer();
      await loadHistory();
    } catch (err) {
      remove.disabled = false;
      $('historyStatus').textContent = `⚠ 삭제 실패: ${err.message}`;
    }
  });

  const actions = document.createElement('div');
  actions.className = 'row';
  actions.append(download, remove);
  li.append(media, info, actions);
  return li;
}

async function loadHistory() {
  const request = ++historyRequest;
  try {
    const res = await fetch('/api/history');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (request !== historyRequest) return; // 더 새로운 요청이 있으면 버림
    $('historyList').replaceChildren(...data.items.map(historyCard));
    $('historyStatus').textContent = data.items.length ? '' : '아직 만든 표지가 없습니다.';
  } catch (err) {
    $('historyStatus').textContent = `⚠ 목록을 불러오지 못했습니다: ${err.message}`;
  }
}
async function loadOutputDir() {
  try {
    const res = await fetch('/api/settings/output-dir');
    if (!res.ok) return;
    const data = await res.json();
    if (!data.canChange) return;
    $('outputDirBar').hidden = false;
    $('outputDirText').textContent = data.outputDir;
    $('resetOutputDirBtn').hidden = data.isDefault;
  } catch { /* 무시 */ }
}

$('pickOutputDirBtn')?.addEventListener('click', async () => {
  const btn = $('pickOutputDirBtn');
  const status = $('outputDirStatus');
  btn.disabled = true;
  status.textContent = '폴더 선택 창을 여는 중…';
  try {
    const res = await fetch('/api/settings/pick-output-dir', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (data.cancelled) {
      status.textContent = '';
    } else {
      $('outputDirText').textContent = data.outputDir;
      $('resetOutputDirBtn').hidden = data.isDefault;
      status.textContent = '✅ 저장 폴더가 변경되었습니다.';
      closeViewer();
      await loadHistory();
    }
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

$('resetOutputDirBtn')?.addEventListener('click', async () => {
  const status = $('outputDirStatus');
  try {
    const res = await fetch('/api/settings/output-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    $('outputDirText').textContent = data.outputDir;
    $('resetOutputDirBtn').hidden = true;
    status.textContent = '✅ 기본 폴더로 되돌렸습니다.';
    closeViewer();
    await loadHistory();
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  }
});

loadOutputDir();
loadHistory();
