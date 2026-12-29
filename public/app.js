// 노벨GIF - 화면 동작
// 모든 좌표(crop, wms)는 "원본 영상 픽셀" 기준으로 저장하고, 화면에는 %로 그립니다.
const $ = (id) => document.getElementById(id);
const video = $('video');
const stage = $('stage');

let meta = null; // 업로드한 영상 정보
let crop = { x: 0, y: 0, w: 0, h: 0 };
let wms = []; // 워터마크 상자 목록: { id, x, y, w, h }
let nextWmId = 1;
const MAX_WM = 10;
let start = 0;
let end = 0;
let busy = false;
let imgMeta = null; // 업로드한 이미지 정보 (motion.js)
let imgCrop = { x: 0, y: 0, w: 0, h: 0 };
let system = null; // /api/health 로 받은 PC 사양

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
  if (!/\.(mp4|webm|mov|gif)$/i.test(file.name)) {
    status.textContent = '⚠ MP4, WebM, MOV, GIF 파일만 지원합니다.';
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
  $('dropzone').classList.add('compact');
  $('editor').hidden = false;
  closeViewer();
  $('convertStatus').textContent = '';
  $('videoInfo').textContent =
    `원본 ${meta.width}×${meta.height} · ${meta.duration.toFixed(2)}초 · ${meta.fps}FPS · ${formatBytes(meta.size)}`;

  for (const id of ['seek', 'startRange', 'endRange', 'startNum', 'endNum']) $(id).max = meta.duration;
  start = 0;
  end = Math.min(meta.duration, 5);
  renderTime();

  crop = largestCrop(0);
  wms = [];
  fitStage();
  applyPreset();
  setBusy(false);
}

video.addEventListener('error', () => {
  if (video.getAttribute('src')) $('uploadStatus').textContent = '⚠ 브라우저에서 이 영상을 미리 볼 수 없습니다.';
});

// ---------- 화면 크기 맞춤 ----------
// 넓은 화면에서는 고정(sticky)된 미리보기 열이 한 화면에 들어오도록 reserve(버튼·안내 높이)를 뺌
const stageMaxHeight = (reserve) => (window.matchMedia('(max-width: 860px)').matches
  ? Math.max(300, window.innerHeight * 0.65)
  : Math.max(260, window.innerHeight - reserve));

function fitStage() {
  if (!meta || $('videoTab').hidden) return;
  const maxW = $('stageWrap').clientWidth;
  const maxH = stageMaxHeight(380);
  const scale = Math.min(maxW / meta.width, maxH / meta.height);
  stage.style.width = `${meta.width * scale}px`;
  stage.style.height = `${meta.height * scale}px`;
  renderBoxes();
}
window.addEventListener('resize', fitStage);

// ---------- 크롭 / 워터마크 상자 ----------
// margin: 상하좌우에서 제외할 비율. 남은 영역에 들어가는 가장 큰 2:3 상자(가운데)
function largestCrop(margin, media = meta) {
  const availW = media.width * (1 - margin * 2);
  const availH = media.height * (1 - margin * 2);
  const w = Math.min(availW, (availH * 2) / 3);
  const h = w * 1.5;
  return { x: (media.width - w) / 2, y: (media.height - h) / 2, w, h };
}

function drawBox(el, box, media = meta) {
  el.style.left = `${(box.x / media.width) * 100}%`;
  el.style.top = `${(box.y / media.height) * 100}%`;
  el.style.width = `${(box.w / media.width) * 100}%`;
  el.style.height = `${(box.h / media.height) * 100}%`;
}

function renderBoxes() {
  if (!meta) return;
  const r = Math.round;
  drawBox($('cropBox'), crop);
  $('cropInfo').textContent = `크롭: X ${r(crop.x)}, Y ${r(crop.y)}, 크기 ${r(crop.w)}×${r(crop.h)}`;
  renderWatermarks();
  videoRegion.render();
  videoFxRegions.render();
}

// 상자 요소는 id 별로 유지 (드래그 중에 다시 만들면 포인터 추적이 끊김)
function createWmElement(id) {
  const el = document.createElement('div');
  el.className = 'box wm-box';
  el.dataset.id = id;
  el.innerHTML = '<span></span><button type="button" class="wm-del">×</button>'
    + '<i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i>';
  const del = el.querySelector('.wm-del');
  del.addEventListener('pointerdown', (e) => e.stopPropagation()); // 삭제 버튼은 드래그 제외
  del.addEventListener('click', () => {
    wms = wms.filter((b) => b.id !== id);
    renderBoxes();
  });
  stage.appendChild(el);
  makeDraggable(el, () => wms.find((b) => b.id === id), (box) => {
    wms = wms.map((b) => (b.id === id ? { ...box, id } : b));
  }, null);
  return el;
}

function renderWatermarks() {
  const r = Math.round;
  const elements = new Map([...stage.querySelectorAll('.wm-box')].map((el) => [Number(el.dataset.id), el]));
  const scale = stage.clientWidth / meta.width;
  const items = wms.map((box, i) => {
    const el = elements.get(box.id) || createWmElement(box.id);
    elements.delete(box.id);
    drawBox(el, box);
    el.classList.toggle('below', box.y * scale < 24);
    el.classList.toggle('at-left', box.x * scale < 4 && box.w * scale < 80);
    el.classList.toggle('at-right', (meta.width - box.x - box.w) * scale < 24 && box.w * scale < 80);
    el.querySelector('span').textContent = `WM ${i + 1}`;
    el.querySelector('.wm-del').setAttribute('aria-label', `워터마크 ${i + 1} 삭제`);
    const outside = box.x >= crop.x + crop.w || box.x + box.w <= crop.x
      || box.y >= crop.y + crop.h || box.y + box.h <= crop.y;
    const li = document.createElement('li');
    const txt = document.createElement('span');
    txt.textContent = `WM ${i + 1}: X ${r(box.x)}, Y ${r(box.y)}, ${r(box.w)}×${r(box.h)}`
      + (outside ? ' · 크롭 밖 (복원 불필요)' : '');
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.textContent = '삭제';
    delBtn.style.marginLeft = '8px';
    delBtn.style.padding = '1px 6px';
    delBtn.style.fontSize = '11px';
    delBtn.addEventListener('click', () => {
      wms = wms.filter((b) => b.id !== box.id);
      renderBoxes();
    });
    li.append(txt, delBtn);
    return li;
  });
  elements.forEach((el) => el.remove());
  $('wmList').replaceChildren(...items);
  $('wmCount').textContent = `워터마크 ${wms.length}개`;
  $('wmMode').disabled = !wms.length;
  $('addWmBtn').disabled = wms.length >= MAX_WM;
  $('clearWmBtn').disabled = !wms.length;
  updateCompat();
}

// 드래그: handle 이 없으면 이동, 있으면 반대쪽 모서리를 고정하고 크기 조절
// view: 어느 편집기(영상/이미지)의 상자인지
const videoView = { media: () => meta, stage, render: () => renderBoxes() };
function makeDraggable(el, getBox, setBox, ratio, view = videoView) {
  let activePointerId = null;

  el.addEventListener('pointerdown', (e) => {
    const media = view.media();
    if (!media || e.button !== 0 || activePointerId !== null) return;
    e.preventDefault();
    activePointerId = e.pointerId;
    const handle = e.target.dataset.h;
    const orig = { ...getBox() };
    const sx = e.clientX;
    const sy = e.clientY;
    const scale = media.width / view.stage.getBoundingClientRect().width;
    el.setPointerCapture(e.pointerId);
    view.stage.classList.add('dragging'); // 드래그 중에는 모션 미리보기를 멈춤

    const move = (ev) => {
      if (ev.pointerId !== activePointerId) return;
      const dx = (ev.clientX - sx) * scale;
      const dy = (ev.clientY - sy) * scale;
      if (!handle) {
        setBox({
          ...orig,
          x: clamp(orig.x + dx, 0, media.width - orig.w),
          y: clamp(orig.y + dy, 0, media.height - orig.h),
        });
      } else {
        const left = handle.includes('w');
        const top = handle.includes('n');
        const ax = left ? orig.x + orig.w : orig.x; // 고정점
        const ay = top ? orig.y + orig.h : orig.y;
        const maxW = left ? ax : media.width - ax;
        const maxH = top ? ay : media.height - ay;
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
      view.render();
    };
    const up = (ev) => {
      if (ev.pointerId !== activePointerId) return;
      activePointerId = null;
      view.stage.classList.remove('dragging');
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

$('centerBtn').addEventListener('click', () => {
  crop = { ...crop, x: (meta.width - crop.w) / 2, y: (meta.height - crop.h) / 2 };
  renderBoxes();
});
$('maxBtn').addEventListener('click', () => { crop = largestCrop(0); renderBoxes(); });
$('marginBtn').addEventListener('click', () => { crop = largestCrop(0.08); renderBoxes(); });

// ---------- 효과 영역 (두 탭 공용) ----------
// 좌표는 크롭 상자 대비 비율(0~1)로 저장해, 크롭을 옮기거나 크기를 바꿔도 함께 따라감
const FX_REGION_DEFAULT = { x: 0.1, y: 0.1, w: 0.8, h: 0.5 };
const regionToMedia = (rel, c) => ({ x: c.x + rel.x * c.w, y: c.y + rel.y * c.h, w: rel.w * c.w, h: rel.h * c.h });
// 크롭 밖으로 나가지 않게: 이동은 위치를 제한하고, 크기 조절은 크롭과 겹치는 부분만 남김
function regionFromMedia(next, current, c) {
  const moving = Math.abs(next.w - current.w) < 1e-6 && Math.abs(next.h - current.h) < 1e-6;
  const fit = (pos, size, cropPos, cropSize) => {
    if (moving) return [clamp(pos, cropPos, cropPos + cropSize - size), size];
    const from = clamp(pos, cropPos, cropPos + cropSize);
    const length = Math.max(clamp(pos + size, cropPos, cropPos + cropSize) - from, cropSize * 0.08);
    return [Math.min(from, cropPos + cropSize - length), length];
  };
  const [x, w] = fit(next.x, next.w, c.x, c.w);
  const [y, h] = fit(next.y, next.h, c.y, c.h);
  return { x: (x - c.x) / c.w, y: (y - c.y) / c.h, w: w / c.w, h: h / c.h };
}
// 누른 영역 상자를 다른 영역 상자들 위로 (워터마크 상자보다는 아래)
function raiseRegionBox(el) {
  const others = [...el.parentElement.querySelectorAll('.fx-region-box')].filter((b) => b !== el)
    .sort((a, b) => Number(a.style.zIndex || 2) - Number(b.style.zIndex || 2));
  [...others, el].forEach((b, i) => { b.style.zIndex = 3 + i; });
}
function createFxRegion({ toggle, reset, box, getCrop, view }) {
  let rel = { ...FX_REGION_DEFAULT };
  const toMedia = () => regionToMedia(rel, getCrop());
  const render = () => {
    reset.hidden = !toggle.checked;
    box.hidden = !toggle.checked || !view.media();
    if (!box.hidden) drawBox(box, toMedia(), view.media());
  };
  const setBox = (next) => { rel = regionFromMedia(next, toMedia(), getCrop()); };
  box.addEventListener('pointerdown', () => raiseRegionBox(box));
  makeDraggable(box, toMedia, setBox, null, { media: view.media, stage: view.stage, render });
  toggle.addEventListener('change', render);
  const restore = () => { rel = { ...FX_REGION_DEFAULT }; render(); };
  reset.addEventListener('click', restore);
  render(); // 새로고침 시 브라우저가 체크 상태를 복원해도 버튼 표시를 맞춤
  return {
    render,
    value: () => (toggle.checked ? { ...rel } : null),
    off: () => { toggle.checked = false; restore(); },
  };
}
const videoRegion = createFxRegion({
  toggle: $('videoFxRegion'), reset: $('videoFxRegionReset'), box: $('videoFxRegionBox'),
  getCrop: () => crop, view: videoView,
});

// ---------- 효과 선택 + 효과별 강도 슬라이더 (두 탭 공용) ----------
// 체크박스마다 바로 아래에 슬라이더를 붙임. 체크한 효과의 슬라이더만 CSS 로 표시
function buildStrengthSliders(fieldset) {
  for (const label of [...fieldset.querySelectorAll('label.check')]) {
    const item = document.createElement('div');
    const row = document.createElement('div');
    const range = document.createElement('input');
    const output = document.createElement('output');
    item.className = 'fx-item';
    row.className = 'fx-strength';
    Object.assign(range, { type: 'range', min: '0.2', max: '2', step: '0.1' });
    range.defaultValue = '1';
    range.setAttribute('aria-label', `${label.textContent.trim()} 강도`);
    const show = () => { output.textContent = `${Number(range.value).toFixed(1)}×`; };
    range.addEventListener('input', show);
    show();
    const region = document.createElement('button');
    region.type = 'button';
    region.className = 'fx-region-toggle';
    region.textContent = '🎯 영역';
    region.title = '이 효과만 적용할 영역 지정';
    region.dataset.effect = label.querySelector('input').value;
    region.setAttribute('aria-pressed', 'false');
    region.setAttribute('aria-label', `${label.textContent.trim()} 개별 영역`);
    row.append(range, output, region);
    label.replaceWith(item);
    item.append(label, row);
  }
}
const effectBoxes = (fieldset) => [...fieldset.querySelectorAll('input[type="checkbox"]')];
const strengthInput = (box) => box.closest('.fx-item').querySelector('input[type="range"]');
const checkedEffects = (fieldset) => effectBoxes(fieldset).filter((box) => box.checked).map((box) => box.value);
const effectStrengthValues = (fieldset) => Object.fromEntries(effectBoxes(fieldset)
  .filter((box) => box.checked).map((box) => [box.value, Number(strengthInput(box).value)]));
function setEffectSelection(fieldset, effects, strengths = {}) {
  for (const box of effectBoxes(fieldset)) {
    box.checked = effects.includes(box.value);
    const range = strengthInput(box);
    range.value = strengths[box.value] ?? 1;
    range.dispatchEvent(new Event('input')); // 수치 표시 갱신
  }
  fieldset.dispatchEvent(new Event('fxselection')); // 해제된 효과의 개별 영역 정리
}
buildStrengthSliders($('effects'));
buildStrengthSliders($('videoEffects'));

// ---------- 효과별 개별 영역 (두 탭 공용) ----------
function createEffectRegions({ fieldset, getCrop, view }) {
  const active = new Map(); // 효과 이름 → { rel, el, slot }
  const toggleOf = (name) => fieldset.querySelector(`.fx-region-toggle[data-effect="${name}"]`);
  const render = () => {
    const media = view.media();
    for (const { rel, el } of active.values()) {
      el.hidden = !media;
      if (media) drawBox(el, regionToMedia(rel, getCrop()), media);
    }
  };
  const remove = (name) => {
    const entry = active.get(name);
    if (!entry) return;
    entry.el.remove();
    active.delete(name);
    view.stage.classList.remove('dragging');
    toggleOf(name).setAttribute('aria-pressed', 'false');
  };
  const add = (name) => {
    // 비어 있는 가장 앞 번호로 위치를 어긋나게 배치
    const used = new Set([...active.values()].map((e) => e.slot));
    let slot = 0;
    while (used.has(slot)) slot += 1;
    const rel = { x: 0.06 + (slot % 5) * 0.08, y: 0.08 + (slot % 5) * 0.1 + Math.floor(slot / 5) * 0.03, w: 0.6, h: 0.4 };
    const el = document.createElement('div');
    el.className = 'box fx-region-box fx-own';
    el.dataset.effect = name;
    el.innerHTML = '<span><b></b><button type="button" class="fx-del">×</button></span>'
      + '<i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i>';
    el.querySelector('b').textContent = EFFECT_LABELS[name]; // motion.js
    const del = el.querySelector('.fx-del');
    del.setAttribute('aria-label', `${EFFECT_LABELS[name]} 개별 영역 해제`);
    del.addEventListener('pointerdown', (e) => e.stopPropagation()); // 해제 버튼은 드래그 제외
    del.addEventListener('click', () => remove(name));
    const entry = { rel, el, slot };
    const toMedia = () => regionToMedia(entry.rel, getCrop());
    el.addEventListener('pointerdown', () => raiseRegionBox(el));
    view.stage.appendChild(el);
    makeDraggable(el, toMedia, (next) => { entry.rel = regionFromMedia(next, toMedia(), getCrop()); }, null,
      { media: view.media, stage: view.stage, render });
    active.set(name, entry);
    toggleOf(name).setAttribute('aria-pressed', 'true');
    raiseRegionBox(el);
    render();
  };
  fieldset.addEventListener('click', (e) => {
    const name = e.target.closest('.fx-region-toggle')?.dataset.effect;
    if (!name) return;
    if (active.has(name)) remove(name);
    else add(name);
  });
  const prune = () => {
    const checked = checkedEffects(fieldset);
    [...active.keys()].filter((name) => !checked.includes(name)).forEach(remove);
  };
  fieldset.addEventListener('change', prune);
  fieldset.addEventListener('fxselection', prune);
  return {
    render,
    value: () => Object.fromEntries([...active].map(([name, { rel }]) => [name, { ...rel }])),
  };
}
const videoFxRegions = createEffectRegions({ fieldset: $('videoEffects'), getCrop: () => crop, view: videoView });

// ---------- 워터마크 프리셋 ----------
// 크기와 여백은 영상의 짧은 변에 대한 비율. at: tl(좌상단) / br(우하단)
const br = (w, h, mx, my) => ({ at: 'br', w, h, mx, my });
const tl = (w, h, mx, my) => ({ at: 'tl', w, h, mx, my });
const PRESETS = {
  none: [],
  kling: [tl(0.12, 0.09, 0.015, 0.015), br(0.24, 0.07, 0.02, 0.02)],
  runway: [br(0.22, 0.065, 0.025, 0.025)],
  pika: [br(0.17, 0.065, 0.025, 0.025)],
  hailuo: [br(0.28, 0.065, 0.02, 0.02)],
  vidu: [br(0.18, 0.065, 0.02, 0.02)],
  luma: [tl(0.22, 0.065, 0.02, 0.02)],
  midjourney: [],
  custom: [br(0.2, 0.08, 0.03, 0.03)],
};

function presetBox({ at, w, h, mx, my }) {
  const base = Math.min(meta.width, meta.height);
  const box = { id: nextWmId++, w: w * base, h: h * base };
  box.x = at === 'tl' ? mx * base : meta.width - box.w - mx * base;
  box.y = at === 'tl' ? my * base : meta.height - box.h - my * base;
  return box;
}

// '직접 지정'은 기존 상자에 1개를 더하고, 나머지 프리셋은 목록을 교체
function applyPreset() {
  if (!meta) return;
  const name = $('preset').value;
  const added = PRESETS[name].map(presetBox);
  wms = name === 'custom' ? [...wms, ...added].slice(0, MAX_WM) : added;
  renderBoxes();
}
$('preset').addEventListener('change', applyPreset);

$('addWmBtn').addEventListener('click', () => {
  if (!meta || wms.length >= MAX_WM) return;
  const base = Math.min(meta.width, meta.height);
  const w = base * 0.2;
  const h = base * 0.08;
  const col = Math.floor(wms.length / 5);
  const shiftX = (col % 2 === 0 ? 1 : -1) * col * w * 0.35;
  const shiftY = (wms.length % 5) * h * 1.2; // 겹쳐 보이지 않게 배치
  wms.push({
    id: nextWmId++,
    x: clamp((meta.width - w) / 2 + shiftX, 0, meta.width - w),
    y: clamp((meta.height - h) / 2 + shiftY, 0, meta.height - h),
    w,
    h,
  });
  renderBoxes();
});
$('clearWmBtn').addEventListener('click', () => {
  wms = [];
  $('preset').value = 'none';
  renderBoxes();
});
$('wmMode').disabled = true;

// ---------- PC 사양 감지 & 인라인 안내 (팝업 없이 선택 상자 아래에 표시) ----------
const LEVELS = { ok: 0, warn: 1, bad: 2 };
const LEVEL_TITLES = { ok: '✅ 원활 (권장)', warn: '⚠️ 주의', bad: '⛔ 사양 부족 · 권장 안 함 (원하면 실행은 가능)' };
// 설치 용량보다 조금 작게 보고되므로 기준값에 여유를 둠
const RAM_NEED = { 400: [3.5, 3.5], 480: [3.5, 7.5], 720: [7.5, 11.5], 1080: [7.5, 15] }; // [최소, 권장] GB

function newVerdict() {
  const verdict = { level: 'ok', lines: [] };
  verdict.add = (level, text) => {
    if (LEVELS[level] > LEVELS[verdict.level]) verdict.level = level;
    verdict.lines.push(text);
  };
  return verdict;
}

function showVerdict(el, verdict) {
  el.className = `compat ${verdict.level}`;
  const title = document.createElement('strong');
  title.textContent = LEVEL_TITLES[verdict.level];
  el.replaceChildren(title, ...verdict.lines.map((text) => {
    const p = document.createElement('p');
    p.textContent = text;
    return p;
  }));
}

function checkHardware(v, width) {
  if (!system) return v.add('warn', 'PC 사양을 아직 확인하지 못했습니다.');
  // 원본 해상도처럼 표에 없는 너비는 그 이상인 가장 가까운 단계를 적용
  const [min, good] = RAM_NEED[[400, 480, 720].find((tier) => width <= tier) ?? 1080];
  if (system.ramGB < min) v.add('bad', `RAM ${system.ramGB}GB: 이 해상도에는 최소 ${Math.ceil(min)}GB 가 필요합니다.`);
  else if (system.ramGB < good) v.add('warn', `RAM ${system.ramGB}GB: 이 해상도에는 ${Math.ceil(good)}GB 이상을 권장합니다.`);
  if (system.cpuCores < 4) v.add('warn', `CPU ${system.cpuCores}코어: 변환이 오래 걸립니다.`);
  else if (width >= 1080 && system.cpuCores < 8) v.add('warn', '1080p 는 CPU 8코어 이상을 권장합니다.');
}

function checkWatermarkMode(v, width, mode) {
  if (!system || mode !== 'lama') return;
  if (!system.lamaAvailable) return v.add('bad', 'LaMa 패키지가 없어 AI 정밀 복원을 쓸 수 없습니다. 빠른 복원을 선택하세요.');
  if (!system.cudaAvailable) {
    const why = system.gpu
      ? 'GPU 는 있지만 설치된 PyTorch 가 CUDA 를 쓰지 못해(CPU 버전 등) AI 복원이 CPU 로 실행됩니다.'
      : 'NVIDIA GPU 가 없어 AI 복원이 CPU 로 실행됩니다.';
    const level = width >= 1080 && system.cpuCores < 8 ? 'bad' : 'warn';
    return v.add(level, `${why} 워터마크가 크거나 구간이 길면 몇 분 이상 걸릴 수 있습니다.`);
  }
  const vram = system.gpu?.vramGB ?? 0;
  if (vram && vram < 4) v.add(width >= 720 ? 'bad' : 'warn', `VRAM ${vram}GB: AI 복원에는 4GB 이상을 권장합니다.`);
  else if (vram && vram < 8 && width >= 1080) v.add('warn', `VRAM ${vram}GB: 1080p AI 복원은 8GB 이상을 권장합니다.`);
}

function checkGif(v, width, targetMB, seconds) {
  if (width >= 720 && targetMB === 5) {
    v.add('warn', '고해상도 GIF는 5MB 이하로 맞추기 위해 화질/FPS가 크게 낮아질 수 있습니다 (표지용은 400×600, 고화질 보관은 MP4 또는 용량 제한 없음 추천).');
  } else if (width >= 720 && targetMB === 0) {
    v.add('warn', `고해상도 GIF를 용량 제한 없이 만들면 ${width >= 1080 ? '수십~수백' : '수십'}MB가 될 수 있습니다.`);
  }
  if (width >= 720 && seconds > 6) v.add('warn', `${seconds.toFixed(1)}초 구간은 고해상도에서 변환이 오래 걸립니다.`);
}

// 선택한 해상도의 출력 크기. 'original' 은 서버(safeCrop)와 같은 방식으로 크롭 크기를 보정, 업로드 전이면 null
const MAX_ORIGINAL_W = 2160;
function outputSize(value, box, media) {
  if (value !== 'original') {
    const [w, h] = value.split('x').map(Number);
    return { w, h };
  }
  if (!media || !box.w) return null;
  const maxW = Math.floor(Math.min(media.width, (media.height * 2) / 3) / 4) * 4;
  const w = Math.min(clamp(Math.round(box.w / 4) * 4, 4, maxW), MAX_ORIGINAL_W);
  return { w, h: (w / 2) * 3 };
}

// 'original' 안내 문구를 추가하고, 사양 판단에 쓸 너비를 돌려줌
function describeSize(v, value, box, media) {
  const size = outputSize(value, box, media);
  if (value !== 'original') return size.w;
  if (!size) {
    v.lines.push('파일을 올리면 크롭 크기를 기준으로 RAM·용량을 안내합니다.');
    return 400;
  }
  v.lines.push(`원본 해상도 유지: 출력 ${size.w}×${size.h} (크롭 ${Math.round(box.w)}×${Math.round(box.h)} 기준)`);
  if (box.w > MAX_ORIGINAL_W + 2) v.add('warn', '크롭이 너무 커서 안전 상한 2160×3240 으로 줄여 만듭니다.');
  else if (size.w > 1080) v.add('warn', '1080p 보다 큰 출력은 RAM 을 많이 쓰고 오래 걸리며 GIF 용량이 매우 커집니다.');
  return size.w;
}

const HIGH_FPS_NOTE = '높은 FPS는 부드럽지만 GIF 용량이 크게 늘어납니다. 5MB 이하 자동 맞춤은 색상을 먼저 낮추고, 그래도 크면 FPS를 단계적으로 낮춥니다.';

// 카메라 모션 강도 슬라이더: 모션이 '없음'이면 잠그고, 현재 값을 1.0x 형식으로 표시
function syncMotionStrength(selectId, rangeId) {
  const range = $(rangeId);
  range.disabled = $(selectId).value === 'none';
  document.querySelector(`output[for="${rangeId}"]`).textContent = `${Number(range.value).toFixed(1)}x`;
}
for (const [selectId, rangeId] of [['videoMotion', 'videoMotionStrength'], ['motionType', 'motionStrength']]) {
  for (const [id, type] of [[selectId, 'change'], [rangeId, 'input']]) {
    $(id).addEventListener(type, () => syncMotionStrength(selectId, rangeId));
  }
}

function updateCompat() {
  syncMotionStrength('videoMotion', 'videoMotionStrength');
  const sizeNote = newVerdict();
  const width = describeSize(sizeNote, $('size').value, crop, meta);
  const mode = $('wmMode').disabled ? 'none' : $('wmMode').value;

  const wm = newVerdict();
  checkWatermarkMode(wm, width, $('wmMode').value);
  $('wmCompat').hidden = $('wmMode').value !== 'lama';
  if (!wm.lines.length) wm.add('ok', 'AI 정밀 복원을 GPU 로 실행합니다.');
  showVerdict($('wmCompat'), wm);

  const all = sizeNote;
  checkHardware(all, width);
  checkWatermarkMode(all, width, mode);
  checkGif(all, width, Number($('targetMB').value), end - start);
  if (Number($('targetMB').value) && $('videoMotion').value !== 'none') {
    all.lines.push('참고: 카메라 모션은 모든 픽셀이 바뀌어 GIF 용량이 커지므로, 목표 용량을 넘으면 색상 → FPS 순으로 낮아집니다.');
  }
  if (Number($('fps').value) >= 30) all.add('warn', HIGH_FPS_NOTE);
  if (all.level === 'ok') all.lines.unshift('이 PC 에서 무리 없이 만들 수 있는 설정입니다.');
  showVerdict($('sizeCompat'), all);

  if (typeof updateMotionCompat === 'function') updateMotionCompat();
}
for (const id of ['size', 'wmMode', 'targetMB', 'fps']) $(id).addEventListener('change', updateCompat);
const showBoomerangHint = () => { $('boomerangHint').hidden = !$('boomerang').checked; };
$('boomerang').addEventListener('change', showBoomerangHint);
showBoomerangHint(); // 새로고침 시 브라우저가 체크 상태를 복원해도 안내를 맞춤

function describeSystem() {
  const gpu = system.gpu
    ? `${system.gpu.name.replace(/^NVIDIA (GeForce )?/, '')} (VRAM ${system.gpu.vramGB}GB)`
    : 'NVIDIA GPU 없음';
  const ai = !system.lamaAvailable ? 'LaMa 미설치' : system.cudaAvailable ? 'AI 복원 GPU 사용' : 'AI 복원 CPU 실행';
  return `감지된 사양: ${gpu} · RAM ${Math.round(system.ramGB)}GB · CPU ${system.cpuCores}코어 · ${ai}`;
}

fetch('/api/health')
  .then((r) => r.json())
  .then((data) => {
    system = data;
    $('systemInfo').textContent = describeSystem();
    if (data.remoteEnabled === true) showRemoteInfo(data);
    $('openBrowserBtn').hidden = data.localClient !== true;
    if (data.lamaAvailable === false) {
      const option = $('wmMode').querySelector('option[value="lama"]');
      option.disabled = true;
      option.textContent += ' — 사용 불가';
      if ($('wmMode').value === 'lama') $('wmMode').value = 'telea';
    }
    updateCompat();
  })
  .catch(() => { $('systemInfo').textContent = 'PC 사양을 확인하지 못했습니다.'; });

// ---------- 모바일 / 원격 접속 ----------
// 다른 기기에서 접속 중이면 PC 의 폴더를 여는 버튼은 숨김 (다운로드 버튼 사용)
if (!['localhost', '127.0.0.1'].includes(location.hostname)) {
  for (const id of ['openFolderBtn']) $(id).hidden = true;
}

// http://IP 주소에서는 navigator.clipboard 를 쓸 수 없어 예전 방식으로도 시도
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* 아래 방식으로 다시 시도 */ }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy');
  area.remove();
  return ok;
}

function showRemoteInfo({ lanUrls = [], tailscaleUrls = [] }) {
  const title = document.createElement('strong');
  title.textContent = '📱 모바일 접속 주소 (집 와이파이 / Tailscale)';
  const entries = [...lanUrls.map((url) => ['집 와이파이', url]), ...tailscaleUrls.map((url) => ['Tailscale', url])];
  const rows = entries.map(([label, url]) => {
    const row = document.createElement('div');
    row.className = 'remote-row';
    const name = document.createElement('span');
    name.textContent = label;
    const code = document.createElement('code');
    code.textContent = url;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '복사';
    button.addEventListener('click', async () => {
      button.textContent = (await copyText(url)) ? '✅ 복사됨' : '길게 눌러 복사';
      setTimeout(() => { button.textContent = '복사'; }, 2000);
    });
    // 휴대폰 카메라로 스캔할 수 있는 QR (외부 서비스 없이 브라우저에서 생성)
    const qrButton = document.createElement('button');
    qrButton.type = 'button';
    qrButton.textContent = 'QR 보기';
    qrButton.setAttribute('aria-expanded', 'false');
    const qr = document.createElement('div');
    qr.className = 'qr';
    qr.hidden = true;
    qrButton.addEventListener('click', () => {
      if (!qr.firstChild) qr.appendChild(qrSvg(url));
      qr.hidden = !qr.hidden;
      qrButton.textContent = qr.hidden ? 'QR 보기' : 'QR 닫기';
      qrButton.setAttribute('aria-expanded', String(!qr.hidden));
    });
    row.append(name, code, button, qrButton, qr);
    return row;
  });
  if (!entries.length) {
    const none = document.createElement('div');
    none.textContent = '접속 주소를 찾지 못했습니다. PC 의 와이파이 / Tailscale 연결을 확인하세요.';
    rows.push(none);
  }
  $('remoteInfo').replaceChildren(title, ...rows);
  $('remoteInfo').hidden = false;
}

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

const toMs = (sec) => Math.round(sec * 1000);
// 0.1초보다 짧은 GIF 는 전체 길이가 최소 구간 (server.js 와 같은 식)
const minLengthMs = () => Math.min(100, Math.max(10, Math.round(meta.duration * 1000)));
function setStart(value) {
  const maxMs = toMs(meta.duration);
  const minMs = minLengthMs();
  let sMs = clamp(toMs(value), 0, Math.max(0, maxMs - minMs));
  let eMs = toMs(end);
  if (eMs < sMs + minMs) eMs = Math.min(maxMs, sMs + minMs);
  start = sMs / 1000;
  end = eMs / 1000;
  renderTime();
}
function setEnd(value) {
  const maxMs = toMs(meta.duration);
  const minMs = minLengthMs();
  let eMs = clamp(toMs(value), Math.min(minMs, maxMs), maxMs);
  let sMs = toMs(start);
  if (sMs > eMs - minMs) sMs = Math.max(0, eMs - minMs);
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
  updateCompat();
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

// ---------- 영상 연출 (모션 · 이펙트) ----------
const videoFxValues = () => ({
  motion: $('videoMotion').value,
  motionStrength: Number($('videoMotionStrength').value),
  effects: checkedEffects($('videoEffects')),
  intensity: $('videoIntensity').value,
  effectStrengths: effectStrengthValues($('videoEffects')),
  effectRegion: videoRegion.value(),
  effectRegions: videoFxRegions.value(),
});

// ---------- 변환 ----------
function setBusy(value) {
  busy = value;
  $('convertBtn').disabled = value || !meta;
  $('fileInput').disabled = value;
  $('motionBtn').disabled = value || !imgMeta;
  $('imageInput').disabled = value;
  $('endImageInput').disabled = value;
  $('endImageRemove').disabled = value;
  $('logoInput').disabled = value;
  $('logoRemove').disabled = value;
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
  const mode = wms.length ? $('wmMode').value : 'none';
  const ai = mode === 'lama' || mode === 'telea';
  const showElapsed = () => {
    const sec = Math.round((Date.now() - began) / 1000);
    status.textContent = ai ? `⏳ AI 워터마크 복원 및 GIF 생성 중… (${sec}초)` : `⏳ GIF 만드는 중… ${sec}초`;
  };
  showElapsed();
  const timer = setInterval(showElapsed, 1000);

  try {
    // 전/후 비교용: 워터마크를 지우기 전 화면을 미리 저장
    const beforeDataUrl = mode === 'none' ? null : await captureBefore();
    const res = await fetch('/api/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: meta.id,
        startTime: start,
        endTime: end,
        crop,
        watermarks: wms.map(({ x, y, w, h }) => ({ x, y, w, h })),
        watermarkMode: mode,
        size: $('size').value,
        fps: Number($('fps').value),
        colors: Number($('colors').value),
        dither: $('dither').value,
        targetMB: Number($('targetMB').value),
        boomerang: $('boomerang').checked,
        ...videoFxValues(),
        ...styleOptions(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    status.textContent = '✅ 완료';
    showResult(data, beforeDataUrl);
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  } finally {
    clearInterval(timer);
    setBusy(false);
  }
});

const WM_LABELS = { lama: 'LaMa AI 복원', telea: 'OpenCV 빠른 복원', delogo: 'delogo 흐림' };

function fillMeta(list, rows) {
  list.replaceChildren(...rows.flatMap(([key, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = key;
    dd.textContent = value;
    return [dt, dd];
  }));
}

function compressionText(data) {
  if (data.retries) return `적용 (${data.retries}회 재변환, 처음 ${data.requested.fps}FPS · ${data.requested.colors}색)`;
  return data.targetMB ? '불필요 (첫 변환이 목표 이하)' : '사용 안 함';
}

function showResult(data, beforeDataUrl) {
  const s = data.settings;
  const rows = [
    ['용량', formatBytes(data.bytes)],
    ['해상도', `${data.width}×${data.height}`],
    ['구간', `${data.startTime.toFixed(2)} ~ ${data.endTime.toFixed(2)}초`],
    ['설정', `${s.fps}FPS · ${s.colors}색 · 디더링 ${s.dither}`],
    ['루프', data.boomerang ? '왕복(부메랑) 루프' : '일반 반복'],
    ...(data.motion !== 'none' ? [['모션', motionSummary(data)]] : []),
    ...(data.effects.length ? [['효과', effectSummary(data)]] : []),
    ['자동 압축', compressionText(data)],
    ['워터마크', data.watermarkCount
      ? `${WM_LABELS[data.watermarkMode]} · ${data.watermarkCount}개`
      : '적용 안 함'],
    ['꾸미기', decorationText(data)],
    ['파일명', data.filename],
  ];
  openViewer({
    ...data,
    rows,
    before: data.watermarkCount ? beforeDataUrl : null,
    warn: data.targetMet ? '' : `⚠ 목표 ${data.targetMB}MB 이하로 줄이지 못했습니다. 구간을 짧게 하거나 해상도를 낮춰 보세요.`,
  });
  loadHistory();
}

async function openOutputFolder(status) {
  try {
    const res = await fetch('/api/open-output', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) {
    status.textContent = `⚠ 폴더를 열 수 없습니다: ${err.message}`;
  }
}
$('openFolderBtn').addEventListener('click', () => openOutputFolder($('convertStatus')));

$('openBrowserBtn').addEventListener('click', async () => {
  const button = $('openBrowserBtn');
  button.disabled = true;
  try {
    const res = await fetch('/api/open-browser', { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
  } catch (err) {
    showUpdateStatus(`⚠ ${err.message}`); // studio.js
  } finally {
    button.disabled = false;
  }
});
