// 색감 보정 · 제목/로고 · 결과 미리보기 · 최근 만든 표지. app.js 의 $, clamp, formatBytes 등을 함께 사용합니다.

// ---------- 색감 보정 ----------
const COLOR_IDS = ['brightness', 'contrast', 'saturation', 'sharpen'];
const COLOR_PRESETS = {
  original: [0, 1, 1, 0],
  romance: [0.08, 1.05, 1.15, 0.2],
  dark: [-0.08, 1.22, 0.9, 0.35],
  anime: [0.02, 1.12, 1.25, 0.65],
  sunset: [0.04, 0.94, 1.18, 0.1],
  noir: [-0.1, 1.28, 0.72, 0.4],
  royal: [0.06, 1.16, 1.3, 0.45],
  snow: [0.12, 0.92, 0.85, 0.15],
  battle: [-0.02, 1.32, 1.35, 0.85],
  ink: [0.01, 1.08, 0.65, 0.3],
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
    titlePosition: $('textPosition').value,
    titleX: Number($('titleX').value) / 100,
    titleY: Number($('titleY').value) / 100,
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
const customMargin = (W, H) => Math.min(W, H) * 0.02;
// overlay.py 의 place(): 중심 좌표 → 가장자리 안으로 제한한 시작 좌표
function placeTitle(center, size, total, margin) {
  const high = total - size - margin;
  return high < margin ? (total - size) / 2 : clamp(center - size / 2, margin, high);
}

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
  let rect = null; // 제목이 그려진 영역 (드래그 손잡이 위치)
  const image = $('logoThumb');
  if (logo && image.complete && image.naturalWidth) {
    const scale = Math.min((W * options.logoWidth) / 100 / image.naturalWidth, (H * 0.45) / image.naturalHeight);
    const w = image.naturalWidth * scale;
    const h = image.naturalHeight * scale;
    groups[options.logoPosition].push({ height: h, draw: (y) => ctx.drawImage(image, (W - w) / 2, y, w, h) });
  }
  let custom = null;
  let customWidth = 0;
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
    const textWidth = Math.max(0, ...lines.map((line) => ctx.measureText(line).width)) + pad * 2;
    const title = {
      height: lineHeight * lines.length + pad * 2,
      draw: (y, cx = W / 2) => {
        rect = { x: cx - textWidth / 2, y, w: textWidth, h: title.height };
        ctx.font = `700 ${size}px "Malgun Gothic", sans-serif`;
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
          ctx.strokeText(line, cx, ly);
          ctx.shadowColor = 'transparent';
          ctx.fillText(line, cx, ly);
        });
      },
    };
    if (options.titlePosition === 'custom') custom = title;
    else groups[options.titlePosition].push(title);
    customWidth = textWidth;
  }
  for (const [position, blocks] of Object.entries(groups)) {
    const total = blocks.reduce((sum, b) => sum + b.height, 0);
    let y = { top: H * 0.05, middle: (H - total) / 2, bottom: H * 0.95 - total }[position];
    for (const block of blocks) {
      block.draw(Math.max(0, y));
      y += block.height;
    }
  }
  if (custom) {
    const margin = customMargin(W, H);
    const left = placeTitle(options.titleX * W, customWidth, W, margin);
    custom.draw(placeTitle(options.titleY * H, custom.height, H, margin), left + customWidth / 2);
  }
  return rect;
}

// 영상·이미지 탭의 크롭 상자 안에 같은 내용을 그림
function drawOverlayPreview() {
  for (const id of ['titleX', 'titleY']) {
    document.querySelector(`output[for="${id}"]`).textContent = `${Math.round(Number($(id).value))}%`;
  }
  for (const canvas of document.querySelectorAll('.preview-overlay')) {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    const rect = drawTitle(ctx, canvas.width, canvas.height);
    ctx.restore();
    const handle = canvas.parentElement.querySelector('.title-handle');
    handle.hidden = !rect;
    if (!rect) continue;
    handle.style.left = `${(rect.x / canvas.width) * 100}%`;
    handle.style.top = `${(rect.y / canvas.height) * 100}%`;
    handle.style.width = `${(rect.w / canvas.width) * 100}%`;
    handle.style.height = `${(rect.h / canvas.height) * 100}%`;
  }
}
for (const id of ['titleText', 'textPosition', 'fontSize', 'textColor', 'strokeColor', 'logoPosition', 'logoWidth']) {
  $(id).addEventListener('input', drawOverlayPreview);
  $(id).addEventListener('change', drawOverlayPreview);
}
$('logoThumb').addEventListener('load', drawOverlayPreview);

// ---------- 제목 자유 위치: 슬라이더 · 가운데 정렬 · 드래그 ----------
function useCustomTitle() {
  $('textPosition').value = 'custom';
  drawOverlayPreview();
}
for (const id of ['titleX', 'titleY']) $(id).addEventListener('input', useCustomTitle);
$('titleCenterBtn').addEventListener('click', () => {
  $('titleX').value = 50;
  useCustomTitle();
});

for (const handle of document.querySelectorAll('.title-handle')) {
  let drag = null;
  handle.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); // 크롭 상자는 움직이지 않음
    if (e.button !== 0 || drag) return;
    e.preventDefault();
    const box = handle.parentElement.querySelector('.preview-overlay').getBoundingClientRect();
    const own = handle.getBoundingClientRect();
    // 지금 보이는 제목의 중심(0~1)에서 끌기 시작 (상단/중단/하단에서도 튀지 않음)
    const x = (own.left + own.width / 2 - box.left) / box.width;
    const y = (own.top + own.height / 2 - box.top) / box.height;
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x, y, box, w: own.width / box.width, h: own.height / box.height };
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (e.pointerId !== drag?.id) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (!dx && !dy) return;
    const { box } = drag;
    const margin = customMargin(box.width, box.height);
    // 제목이 실제로 갈 수 있는 범위로 제한해 슬라이더 값과 화면이 어긋나지 않게 함
    const limit = (value, size, total) => {
      const min = Math.min(size / 2 + margin / total, 0.5);
      return clamp(value, min, 1 - min) * 100;
    };
    $('titleX').value = limit(drag.x + dx / box.width, drag.w, box.width);
    $('titleY').value = limit(drag.y + dy / box.height, drag.h, box.height);
    useCustomTitle();
  });
  const stop = (e) => {
    if (e.pointerId !== drag?.id) return;
    drag = null;
    handle.classList.remove('dragging');
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(type, stop);
}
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

function openViewer({ heading = '완성!', filename, url, downloadUrl, isVideo = false, rows, warn = '', before = null }) {
  viewerRequest += 1;
  viewerFile = filename;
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

// ---------- 자동 업데이트 ----------
let updateInfo = null;
let updateStatusTimer = null;

// 변경 내역(간단한 마크다운)을 HTML 해석 없이 글자만 넣어 표시
function renderNotes(markdown) {
  const nodes = [];
  let list = null;
  for (const line of markdown.split('\n')) {
    const text = line.replace(/\*\*|`/g, '').trim();
    if (!text) continue;
    const bullet = /^[-*] +(.*)/.exec(text);
    const heading = /^#{2,4} +(.*)/.exec(text);
    const el = document.createElement(bullet ? 'li' : heading ? 'h3' : 'p');
    el.textContent = bullet ? bullet[1] : heading ? heading[1] : text;
    if (bullet) {
      if (!list) nodes.push(list = document.createElement('ul'));
      list.append(el);
    } else {
      list = null;
      nodes.push(el);
    }
  }
  $('updateNotes').replaceChildren(...nodes);
  if (!nodes.length) $('updateNotes').textContent = '변경 내역을 불러오지 못했습니다.';
}

function showUpdateStatus(message) {
  clearTimeout(updateStatusTimer);
  $('updateStatus').textContent = message;
  updateStatusTimer = setTimeout(() => { $('updateStatus').textContent = ''; }, 3500);
}

async function checkUpdate(manual) {
  try {
    const res = await fetch(`/api/update/check${manual ? '?force=1' : ''}`);
    if (!res.ok) throw new Error();
    const data = await res.json();
    $('versionBadge').textContent = `v${data.currentVersion}`;
    $('versionBadge').hidden = false;
    if (data.hasUpdate) {
      updateInfo = data;
      const titleText = `🆕 새 버전 v${data.latestVersion} 이 나왔습니다! (현재 v${data.currentVersion})`;
      $('updateTitle').textContent = titleText;
      renderNotes(data.notes);
      $('updateApplyBtn').hidden = !data.canUpdate;
      $('updateLocalOnly').hidden = data.canUpdate;
      $('updateBanner').hidden = false;

      // 처음 시작할 때 최신 버전이 아니면 중앙 알림 팝업으로 바로 안내
      const modal = $('updateModal');
      if (modal && !modal.open) {
        $('updateModalTitle').textContent = `🆕 노벨GIF v${data.latestVersion} 업데이트 안내`;
        $('updateModalSub').textContent = `현재 설치된 버전은 v${data.currentVersion} 입니다. 버튼 한 번으로 최신 버전으로 업데이트할 수 있어요.`;
        $('updateModalNotes').replaceChildren(...[...$('updateNotes').childNodes].map((n) => n.cloneNode(true)));
        $('updateModalApply').hidden = !data.canUpdate;
        $('updateModalLocalOnly').hidden = data.canUpdate;
        $('updateModalProgress').textContent = '';
        modal.showModal();
      }
      if (manual) showUpdateStatus('');
    } else if (manual) {
      if (data.checked) $('updateBanner').hidden = true; // 이전 알림이 남아 있으면 치움
      showUpdateStatus(data.checked ? `✅ 최신 버전(v${data.currentVersion})을 사용 중입니다.` : `⚠ ${data.error}`);
    }
  } catch {
    if (manual) showUpdateStatus('⚠ 업데이트를 확인할 수 없습니다.');
  }
}

// 새 버전의 서버가 응답할 때까지 최대 20초 대기 (/api/ping 은 즉시 응답)
async function waitForRestart(version) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    try {
      const res = await fetch('/api/ping', { cache: 'no-store', signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())) });
      if (res.ok && (await res.json()).version === version) return true;
    } catch { /* 아직 재시작 중 */ }
  }
  return false;
}

$('updateCheckBtn').addEventListener('click', async () => {
  const button = $('updateCheckBtn');
  button.disabled = true;
  $('updateStatus').textContent = '확인 중…';
  await checkUpdate(true);
  button.disabled = false;
});

$('updateNotesBtn').addEventListener('click', () => {
  const open = $('updateNotes').hidden;
  $('updateNotes').hidden = !open;
  $('updateNotesBtn').setAttribute('aria-expanded', String(open));
});

$('updateCloseBtn').addEventListener('click', () => { $('updateBanner').hidden = true; });

async function runAutoUpdate(button, progress) {
  button.disabled = true;
  if ($('updateApplyBtn')) $('updateApplyBtn').disabled = true;
  if ($('updateModalApply')) $('updateModalApply').disabled = true;
  progress.textContent = '⏳ 최신 버전을 내려받아 업데이트 중입니다…';
  try {
    const res = await fetch('/api/update/apply', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (!data.restarting) {
      progress.textContent = `✅ 받을 수 있는 새 파일이 아직 없습니다. (현재 v${updateInfo.currentVersion}) 잠시 후 다시 시도해 주세요.`;
      if ($('updateApplyBtn')) $('updateApplyBtn').disabled = false;
      if ($('updateModalApply')) $('updateModalApply').disabled = false;
      return;
    }
    progress.textContent = '🔄 새 버전으로 재시작 중입니다…';
    if (await waitForRestart(data.updatedTo)) location.reload();
    else progress.textContent = '⚠ 업데이트는 끝났지만 서버가 다시 켜지지 않았습니다. 실행하기.bat 을 다시 실행한 뒤 새로고침해 주세요.';
  } catch (err) {
    progress.textContent = `⚠ ${err.message}`;
    if ($('updateApplyBtn')) $('updateApplyBtn').disabled = false;
    if ($('updateModalApply')) $('updateModalApply').disabled = false;
  }
}

$('updateApplyBtn').addEventListener('click', () => runAutoUpdate($('updateApplyBtn'), $('updateProgress')));
$('updateModalApply')?.addEventListener('click', () => runAutoUpdate($('updateModalApply'), $('updateModalProgress')));
$('updateModalClose')?.addEventListener('click', () => $('updateModal').close());
$('updateModalLater')?.addEventListener('click', () => $('updateModal').close());

checkUpdate(false);
