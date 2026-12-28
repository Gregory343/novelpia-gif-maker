// 노벨피아 GIF 메이커 - 화면 동작
// 모든 좌표(crop, wm)는 "원본 영상 픽셀" 기준으로 저장하고, 화면에는 %로 그립니다.
const $ = (id) => document.getElementById(id);
const video = $('video');
const stage = $('stage');

let meta = null; // 업로드한 영상 정보
let crop = { x: 0, y: 0, w: 0, h: 0 };
let wm = null; // 워터마크 상자
let start = 0;
let end = 0;
let busy = false;

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

// ---------- 업로드 ----------
const dropzone = $('dropzone');
['dragenter', 'dragover'].forEach((type) => dropzone.addEventListener(type, (e) => {
  e.preventDefault();
  dropzone.classList.add('over');
}));
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('over');
  if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
});
// 상자 밖에 떨어뜨려도 브라우저가 영상을 열어버리지 않도록
['dragover', 'drop'].forEach((type) => window.addEventListener(type, (e) => e.preventDefault()));

$('fileInput').addEventListener('change', (e) => {
  if (e.target.files[0]) uploadFile(e.target.files[0]);
  e.target.value = '';
});

function uploadFile(file) {
  if (busy) return;
  const status = $('uploadStatus');
  if (!/\.(mp4|webm|mov)$/i.test(file.name)) {
    status.textContent = '⚠ MP4, WebM, MOV 파일만 지원합니다.';
    return;
  }
  if (file.size > 200 * 1024 * 1024) {
    status.textContent = '⚠ 파일이 200MB 를 넘습니다.';
    return;
  }

  setBusy(true);
  const form = new FormData();
  form.append('video', file);
  const xhr = new XMLHttpRequest(); // 업로드 진행률 표시용
  xhr.open('POST', '/api/upload');
  xhr.upload.onprogress = (e) => {
    const percent = Math.round((e.loaded / e.total) * 100);
    status.textContent = percent < 100 ? `업로드 중… ${percent}%` : '영상 분석 중…';
  };
  xhr.onload = () => {
    setBusy(false);
    let data;
    try { data = JSON.parse(xhr.responseText); } catch { data = { error: '서버 응답 오류' }; }
    if (xhr.status !== 200) {
      status.textContent = `⚠ ${data.error}`;
      return;
    }
    status.textContent = `✅ ${file.name}`;
    loadVideo(data);
  };
  xhr.onerror = () => {
    setBusy(false);
    status.textContent = '⚠ 업로드 실패: 서버가 켜져 있는지 확인하세요.';
  };
  xhr.send(form);
}

function loadVideo(data) {
  meta = data;
  video.src = data.previewUrl;
  $('editor').hidden = false;
  $('result').hidden = true;
  $('convertStatus').textContent = '';
  $('videoInfo').textContent =
    `원본 ${meta.width}×${meta.height} · ${meta.duration.toFixed(2)}초 · ${meta.fps}FPS · ${formatBytes(meta.size)}`;

  for (const id of ['seek', 'startRange', 'endRange', 'startNum', 'endNum']) $(id).max = meta.duration;
  start = 0;
  end = Math.min(meta.duration, 5);
  renderTime();

  crop = largestCrop(0);
  applyPreset();
  fitStage();
  setBusy(false);
}

video.addEventListener('error', () => {
  if (video.getAttribute('src')) $('uploadStatus').textContent = '⚠ 브라우저에서 이 영상을 미리 볼 수 없습니다.';
});

// ---------- 화면 크기 맞춤 ----------
function fitStage() {
  if (!meta) return;
  const maxW = $('stageWrap').clientWidth;
  const maxH = Math.max(300, window.innerHeight * 0.65);
  const scale = Math.min(maxW / meta.width, maxH / meta.height);
  stage.style.width = `${meta.width * scale}px`;
  stage.style.height = `${meta.height * scale}px`;
}
window.addEventListener('resize', fitStage);

// ---------- 크롭 / 워터마크 상자 ----------
// margin: 상하좌우에서 제외할 비율. 남은 영역에 들어가는 가장 큰 2:3 상자(가운데)
function largestCrop(margin) {
  const availW = meta.width * (1 - margin * 2);
  const availH = meta.height * (1 - margin * 2);
  const w = Math.min(availW, (availH * 2) / 3);
  const h = w * 1.5;
  return { x: (meta.width - w) / 2, y: (meta.height - h) / 2, w, h };
}

function drawBox(el, box) {
  el.style.left = `${(box.x / meta.width) * 100}%`;
  el.style.top = `${(box.y / meta.height) * 100}%`;
  el.style.width = `${(box.w / meta.width) * 100}%`;
  el.style.height = `${(box.h / meta.height) * 100}%`;
}

function renderBoxes() {
  if (!meta) return;
  const r = Math.round;
  drawBox($('cropBox'), crop);
  $('cropInfo').textContent = `크롭: X ${r(crop.x)}, Y ${r(crop.y)}, 크기 ${r(crop.w)}×${r(crop.h)}`;
  $('wmBox').hidden = !wm;
  if (wm) drawBox($('wmBox'), wm);
  $('wmInfo').textContent = wm ? `워터마크: X ${r(wm.x)}, Y ${r(wm.y)}, 크기 ${r(wm.w)}×${r(wm.h)}` : '';
}

// 드래그: handle 이 없으면 이동, 있으면 반대쪽 모서리를 고정하고 크기 조절
function makeDraggable(el, getBox, setBox, ratio) {
  let activePointerId = null;

  el.addEventListener('pointerdown', (e) => {
    if (!meta || e.button !== 0 || activePointerId !== null) return;
    e.preventDefault();
    activePointerId = e.pointerId;
    const handle = e.target.dataset.h;
    const orig = { ...getBox() };
    const sx = e.clientX;
    const sy = e.clientY;
    const scale = meta.width / stage.getBoundingClientRect().width;
    el.setPointerCapture(e.pointerId);

    const move = (ev) => {
      if (ev.pointerId !== activePointerId) return;
      const dx = (ev.clientX - sx) * scale;
      const dy = (ev.clientY - sy) * scale;
      if (!handle) {
        setBox({
          ...orig,
          x: clamp(orig.x + dx, 0, meta.width - orig.w),
          y: clamp(orig.y + dy, 0, meta.height - orig.h),
        });
      } else {
        const left = handle.includes('w');
        const top = handle.includes('n');
        const ax = left ? orig.x + orig.w : orig.x; // 고정점
        const ay = top ? orig.y + orig.h : orig.y;
        const maxW = left ? ax : meta.width - ax;
        const maxH = top ? ay : meta.height - ay;
        let w = orig.w + (left ? -dx : dx);
        let h = orig.h + (top ? -dy : dy);
        if (ratio) {
          // 가로/세로 중 더 많이 움직인 쪽을 따라가며 2:3 유지
          if (Math.abs(dy) * ratio > Math.abs(dx)) w = h * ratio;
          const limit = Math.min(maxW, maxH * ratio);
          w = clamp(w, Math.min(40, limit), limit);
          h = w / ratio;
        } else {
          w = clamp(w, Math.min(8, maxW), maxW);
          h = clamp(h, Math.min(8, maxH), maxH);
        }
        setBox({ x: left ? ax - w : ax, y: top ? ay - h : ay, w, h });
      }
      renderBoxes();
    };
    const up = (ev) => {
      if (ev.pointerId !== activePointerId) return;
      activePointerId = null;
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('lostpointercapture', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
  });
}
makeDraggable($('cropBox'), () => crop, (b) => { crop = b; }, 2 / 3);
makeDraggable($('wmBox'), () => wm, (b) => { wm = b; }, null);

$('centerBtn').addEventListener('click', () => {
  crop = { ...crop, x: (meta.width - crop.w) / 2, y: (meta.height - crop.h) / 2 };
  renderBoxes();
});
$('maxBtn').addEventListener('click', () => { crop = largestCrop(0); renderBoxes(); });
$('marginBtn').addEventListener('click', () => { crop = largestCrop(0.08); renderBoxes(); });

// ---------- 워터마크 프리셋 ----------
// 값은 영상의 짧은 변에 대한 비율 (너비, 높이, 오른쪽 여백, 아래 여백)
const PRESETS = {
  kling: [0.24, 0.07, 0.02, 0.02],
  runway: [0.22, 0.065, 0.025, 0.025],
  pika: [0.17, 0.065, 0.025, 0.025],
  midjourney: [0.3, 0.065, 0.015, 0.015],
  custom: [0.2, 0.08, 0.03, 0.03],
};

function applyPreset() {
  const preset = PRESETS[$('preset').value];
  $('wmMode').disabled = !preset;
  if (!meta || !preset) {
    wm = null;
  } else {
    const base = Math.min(meta.width, meta.height);
    const [w, h, right, bottom] = preset.map((v) => v * base);
    wm = { x: meta.width - w - right, y: meta.height - h - bottom, w, h };
  }
  renderBoxes();
}
$('preset').addEventListener('change', () => {
  $('wmMode').value = 'delogo';
  applyPreset();
});
$('wmMode').disabled = true;

// ---------- 재생 & 구간 ----------
$('playBtn').addEventListener('click', () => {
  if (!video.paused) return video.pause();
  if ($('loopRange').checked && (video.currentTime < start || video.currentTime >= end - 0.05)) video.currentTime = start;
  video.play().catch(() => {});
});
video.addEventListener('play', () => { $('playBtn').textContent = '⏸ 정지'; tick(); });
video.addEventListener('pause', () => { $('playBtn').textContent = '▶ 재생'; });
video.addEventListener('ended', () => {
  if (!$('loopRange').checked) return;
  video.currentTime = start;
  video.play().catch(() => {});
});

function showPosition() {
  if (!meta) return;
  $('seek').value = video.currentTime;
  $('timeLabel').textContent = `${video.currentTime.toFixed(2)} / ${meta.duration.toFixed(2)}초`;
}
function tick() {
  if (video.paused) return;
  if ($('loopRange').checked && video.currentTime >= end) video.currentTime = start;
  showPosition();
  requestAnimationFrame(tick);
}
video.addEventListener('timeupdate', showPosition);
video.addEventListener('loadeddata', showPosition);
$('seek').addEventListener('input', (e) => {
  video.pause();
  video.currentTime = Number(e.target.value);
});

const MIN_MS = 100;
const toMs = (sec) => Math.round(sec * 1000);
function setStart(value) {
  const maxMs = toMs(meta.duration);
  let sMs = clamp(toMs(value), 0, Math.max(0, maxMs - MIN_MS));
  let eMs = toMs(end);
  if (eMs < sMs + MIN_MS) eMs = Math.min(maxMs, sMs + MIN_MS);
  start = sMs / 1000;
  end = eMs / 1000;
  renderTime();
}
function setEnd(value) {
  const maxMs = toMs(meta.duration);
  let eMs = clamp(toMs(value), Math.min(MIN_MS, maxMs), maxMs);
  let sMs = toMs(start);
  if (sMs > eMs - MIN_MS) sMs = Math.max(0, eMs - MIN_MS);
  start = sMs / 1000;
  end = eMs / 1000;
  renderTime();
}
function renderTime() {
  $('startRange').value = start;
  $('endRange').value = end;
  $('startNum').value = start.toFixed(2);
  $('endNum').value = end.toFixed(2);
  const length = end - start;
  $('lengthInfo').textContent =
    `선택 길이 ${length.toFixed(2)}초` + (length > 8 ? ' · 길면 용량이 커지고 변환이 오래 걸립니다.' : '');
}

for (const [prefix, setter] of [['start', setStart], ['end', setEnd]]) {
  $(`${prefix}Range`).addEventListener('input', (e) => {
    if (!meta) return;
    setter(Number(e.target.value));
    video.pause();
    video.currentTime = prefix === 'start' ? start : end;
  });
  $(`${prefix}Num`).addEventListener('change', (e) => {
    if (!meta) return;
    if (e.target.value === '') renderTime();
    else setter(Number(e.target.value));
  });
}
$('setStartBtn').addEventListener('click', () => meta && setStart(video.currentTime));
$('setEndBtn').addEventListener('click', () => meta && setEnd(video.currentTime));

// ---------- 변환 ----------
function setBusy(value) {
  busy = value;
  $('convertBtn').disabled = value || !meta;
  $('fileInput').disabled = value;
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

$('convertBtn').addEventListener('click', async () => {
  if (!meta || busy) return;
  setBusy(true);
  video.pause();
  const status = $('convertStatus');
  const began = Date.now();
  const showElapsed = () => {
    status.textContent = `⏳ GIF 만드는 중… ${Math.round((Date.now() - began) / 1000)}초`;
  };
  showElapsed();
  const timer = setInterval(showElapsed, 1000);

  try {
    const res = await fetch('/api/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: meta.id,
        startTime: start,
        endTime: end,
        crop,
        watermark: wm,
        watermarkMode: wm ? $('wmMode').value : 'none',
        size: $('size').value,
        fps: Number($('fps').value),
        colors: Number($('colors').value),
        dither: $('dither').value,
        targetMB: Number($('targetMB').value),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    status.textContent = '✅ 완료';
    showResult(data);
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  } finally {
    clearInterval(timer);
    setBusy(false);
  }
});

function showResult(data) {
  const s = data.settings;
  $('resultImg').src = data.url;
  $('downloadLink').href = data.downloadUrl;

  const rows = [
    ['용량', formatBytes(data.bytes)],
    ['해상도', `${data.width}×${data.height}`],
    ['구간', `${data.startTime.toFixed(2)} ~ ${data.endTime.toFixed(2)}초`],
    ['설정', `${s.fps}FPS · ${s.colors}색 · 디더링 ${s.dither}`],
    ['자동 압축', data.retries
      ? `적용 (${data.retries}회 재변환, 처음 ${data.requested.fps}FPS · ${data.requested.colors}색)`
      : data.targetMB ? '불필요 (첫 변환이 목표 이하)' : '사용 안 함'],
    ['워터마크', data.delogo ? 'delogo 적용' : '적용 안 함'],
    ['파일명', data.filename],
  ];
  $('resultMeta').replaceChildren(...rows.flatMap(([key, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = key;
    dd.textContent = value;
    return [dt, dd];
  }));

  $('resultWarn').hidden = data.targetMet;
  $('resultWarn').textContent =
    `⚠ 목표 ${data.targetMB}MB 이하로 줄이지 못했습니다. 구간을 짧게 하거나 해상도를 낮춰 보세요.`;
  $('result').hidden = false;
  $('result').scrollIntoView({ behavior: 'smooth' });
}

$('openFolderBtn').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/open-output', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) {
    alert(`폴더를 열 수 없습니다: ${err.message}`);
  }
});
