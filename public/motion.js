// 탭 전환 + "이미지 → 모션 표지" 화면. app.js 의 $, clamp, largestCrop, makeDraggable 등을 함께 사용합니다.
const imageStage = $('imageStage');
const sourceImage = $('sourceImage');
let endImage = null; // 업로드한 끝 이미지 정보 (선택)

// ---------- 탭 ----------
function showTab(name) {
  for (const [tab, panel, key] of [['tabVideo', 'videoTab', 'video'], ['tabImage', 'imageTab', 'image']]) {
    $(tab).setAttribute('aria-selected', String(key === name));
    $(panel).hidden = key !== name;
  }
  // 색감 · 제목 패널은 하나를 두 탭이 함께 씀
  $(name === 'video' ? 'videoToolsSlot' : 'imageToolsSlot').appendChild($('styleTools'));
  if (name === 'video') fitStage();
  else {
    video.pause();
    fitImageStage();
  }
}
$('tabVideo').addEventListener('click', () => showTab('video'));
$('tabImage').addEventListener('click', () => showTab('image'));

// ---------- 업로드 ----------
// 끌어다 놓기 + 파일 선택을 업로드 함수에 연결
function bindImageDrop(zone, input, upload) {
  ['dragenter', 'dragover'].forEach((type) => zone.addEventListener(type, (e) => {
    e.preventDefault();
    zone.classList.add('over');
  }));
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    if (e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]);
  });
  input.addEventListener('change', (e) => {
    if (e.target.files[0]) upload(e.target.files[0]);
    e.target.value = '';
  });
}
bindImageDrop($('imageDropzone'), $('imageInput'), uploadImage);
bindImageDrop($('endImageDropzone'), $('endImageInput'), uploadEndImage);

// 검사 후 서버에 올림. 실패하면 status 에 이유를 표시하고 null
async function sendImage(file, status) {
  if (busy) return null;
  if (!/\.(png|jpe?g|webp)$/i.test(file.name)) {
    status.textContent = '⚠ PNG, JPG, WebP 파일만 지원합니다.';
    return null;
  }
  if (file.size > 30 * 1024 * 1024) {
    status.textContent = '⚠ 이미지가 30MB 를 넘습니다.';
    return null;
  }
  setBusy(true);
  status.textContent = '업로드 중…';
  try {
    const form = new FormData();
    form.append('image', file);
    const res = await fetch('/api/upload-image', { method: 'POST', body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    status.textContent = `✅ ${file.name}`;
    return data;
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
    return null;
  } finally {
    setBusy(false);
  }
}

async function uploadImage(file) {
  const data = await sendImage(file, $('imageStatus'));
  if (!data) return;
  imgMeta = data;
  imgCrop = largestCrop(0, imgMeta);
  sourceImage.src = data.previewUrl;
  $('imageInputs').classList.add('compact');
  $('imageInfo').textContent = `원본 ${data.width}×${data.height} · ${formatBytes(data.size)}`;
  $('imageEditor').hidden = false;
  closeViewer();
  $('motionMessage').textContent = '';
  $('motionBtn').disabled = false;
  fitImageStage();
}

function setEndImage(data) {
  endImage = data;
  const thumb = $('endImageThumb');
  if (data) thumb.src = data.previewUrl;
  else thumb.removeAttribute('src');
  thumb.hidden = !data;
  $('endImageRemove').hidden = !data;
  $('transition').disabled = !data;
  closeViewer();
  $('motionMessage').textContent = '';
  updateMotionCompat();
}
async function uploadEndImage(file) {
  const data = await sendImage(file, $('endImageStatus'));
  if (data) setEndImage(data);
}
$('endImageRemove').addEventListener('click', () => {
  $('endImageStatus').textContent = '';
  setEndImage(null);
});

// ---------- 크롭 ----------
function renderImageCrop() {
  if (!imgMeta) return;
  const r = Math.round;
  drawBox($('imageCropBox'), imgCrop, imgMeta);
  imageRegion.render();
  imageFxRegions.render();
  $('imageCropInfo').textContent = `크롭: X ${r(imgCrop.x)}, Y ${r(imgCrop.y)}, 크기 ${r(imgCrop.w)}×${r(imgCrop.h)}`;
  updateMotionCompat(); // '원본 해상도' 안내는 크롭 크기에 따라 달라짐
}
function fitImageStage() {
  if (!imgMeta || $('imageTab').hidden) return;
  const maxW = $('imageStageWrap').clientWidth;
  const maxH = stageMaxHeight(340);
  const scale = Math.min(maxW / imgMeta.width, maxH / imgMeta.height);
  imageStage.style.width = `${imgMeta.width * scale}px`;
  imageStage.style.height = `${imgMeta.height * scale}px`;
  renderImageCrop();
}
window.addEventListener('resize', fitImageStage);
makeDraggable($('imageCropBox'), () => imgCrop, (b) => { imgCrop = b; }, 2 / 3,
  { media: () => imgMeta, stage: imageStage, render: renderImageCrop });
$('imageCenterBtn').addEventListener('click', () => {
  imgCrop = { ...imgCrop, x: (imgMeta.width - imgCrop.w) / 2, y: (imgMeta.height - imgCrop.h) / 2 };
  renderImageCrop();
});
$('imageMaxBtn').addEventListener('click', () => { imgCrop = largestCrop(0, imgMeta); renderImageCrop(); });

// ---------- 옵션 & 사양 안내 ----------
const selectedEffects = () => checkedEffects($('effects'));
const imageRegion = createFxRegion({
  toggle: $('imageFxRegion'), reset: $('imageFxRegionReset'), box: $('imageFxRegionBox'),
  getCrop: () => imgCrop, view: { media: () => imgMeta, stage: imageStage },
});
const imageFxRegions = createEffectRegions({
  fieldset: $('effects'), getCrop: () => imgCrop, view: { media: () => imgMeta, stage: imageStage },
});
const duration = () => Number($('durationNum').value);

// 결과 화면의 모션 이름: 강도를 바꿨으면 배율을 함께 표시
const motionSummary = ({ motion, motionStrength = 1 }) => (motion === 'none' || motionStrength === 1
  ? MOTION_LABELS[motion]
  : `${MOTION_LABELS[motion]} ${motionStrength.toFixed(1)}x`);

function updateMotionCompat() {
  syncMotionStrength('motionType', 'motionStrength');
  const gif = $('motionFormat').value === 'gif';
  const targetMB = Number($('motionTargetMB').value);
  $('motionTargetMB').disabled = !gif;
  const v = newVerdict();
  const width = describeSize(v, $('motionSize').value, imgCrop, imgMeta);
  checkHardware(v, width);
  if (gif) checkGif(v, width, targetMB, duration());
  // 모션 생성은 GPU 를 쓰지 않음
  if (width >= 1080 && selectedEffects().length >= 3) v.add('warn', '1080p 에서 효과를 3개 이상 겹치면 렌더링이 오래 걸립니다.');
  if (gif && Number($('motionFps').value) >= 30) v.add('warn', HIGH_FPS_NOTE);
  if (v.level === 'ok') v.lines.unshift('이 PC 에서 무리 없이 만들 수 있는 설정입니다.');
  if (gif && targetMB && endImage) {
    v.lines.push('참고: 두 이미지 전환은 GIF 용량이 커지므로, 목표 용량을 넘으면 색상 → FPS 순으로 낮아집니다.');
  }
  if (gif && targetMB && $('motionType').value !== 'none') {
    v.lines.push('참고: 카메라 모션은 모든 픽셀이 바뀌어 GIF 용량이 커지므로, 목표 용량을 넘으면 색상 → FPS 순으로 낮아집니다.');
  }
  showVerdict($('motionCompat'), v);
}
for (const id of ['motionSize', 'motionFps', 'motionFormat', 'motionTargetMB', 'motionType', 'effects']) $(id).addEventListener('change', updateMotionCompat);

$('durationRange').addEventListener('input', (e) => {
  $('durationNum').value = e.target.value;
  updateMotionCompat();
});
$('durationNum').addEventListener('change', (e) => {
  const value = clamp(Number(e.target.value) || 4, 2, 6);
  e.target.value = value;
  $('durationRange').value = value;
  updateMotionCompat();
});

// ---------- 생성 ----------
const MOTION_LABELS = {
  none: '없음', zoomin: '줌인', zoomout: '줌아웃', breath: '숨쉬기', pan: '좌우 패닝', float: '부유 / 살짝 흔들림',
  tilt: '상하 틸트', orbit: '원형 패닝', sway: '시네마틱 기울기', shake: '임팩트 진동', heartbeat: '심장 박동 줌',
};
const TRANSITION_LABELS = { crossfade: '부드러운 페이드', dissolve_hold: '유지 후 전환' };
const EFFECT_LABELS = { sparkle: '✨ 스파클', snow: '❄️ 눈', petals: '🌸 벚꽃', embers: '🔥 불씨', sweep: '🌟 빛줄기', rain: '🌧️ 비', lightning: '⚡ 번개', mist: '🌫️ 안개', aura: '🔮 마력 오라', glow: '✨ 글로우', bokeh: '🫧 보케', droplets: '💧 물방울', fireflies: '🪲 반딧불이', feathers: '🪶 깃털', leaves: '🍁 단풍·낙엽', starlight: '🌠 유성·별빛', lensflare: '☀️ 햇살·렌즈 플레어', slash: '⚔️ 검기 섬광', blood: '🩸 붉은 안개·혈기', glitch: '📺 글리치' };
// 결과 화면의 효과 목록: 개별 강도를 바꾼 효과는 배율을, 영역을 지정했으면 그 사실을 함께 표시
function effectSummary({ effects, effectStrengths = {}, effectRegion, effectRegions = {} }) {
  if (!effects.length) return '없음';
  const names = effects.map((e) => {
    const amount = effectStrengths[e] ?? 1;
    const label = amount === 1 ? EFFECT_LABELS[e] : `${EFFECT_LABELS[e]} ${amount.toFixed(1)}×`;
    return effectRegions[e] ? `${label} (개별 영역)` : label;
  });
  const common = effectRegion && effects.some((e) => !effectRegions[e]);
  return names.join(', ') + (common ? (Object.keys(effectRegions).length ? ' · 나머지는 공통 영역' : ' (지정 영역만)') : '');
}

$('motionBtn').addEventListener('click', async () => {
  if (!imgMeta || busy) return;
  setBusy(true);
  const status = $('motionMessage');
  const began = Date.now();
  const showElapsed = () => { status.textContent = `⏳ 모션 만드는 중… ${Math.round((Date.now() - began) / 1000)}초`; };
  showElapsed();
  const timer = setInterval(showElapsed, 1000);
  try {
    const res = await fetch('/api/motion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: imgMeta.id,
        crop: imgCrop,
        endImageId: endImage?.id,
        transition: $('transition').value,
        duration: duration(),
        motion: $('motionType').value,
        motionStrength: Number($('motionStrength').value),
        effects: selectedEffects(),
        intensity: $('intensity').value,
        effectStrengths: effectStrengthValues($('effects')),
        effectRegion: imageRegion.value(),
        effectRegions: imageFxRegions.value(),
        size: $('motionSize').value,
        format: $('motionFormat').value,
        fps: Number($('motionFps').value),
        colors: 256,
        dither: 'sierra2_4a',
        targetMB: Number($('motionTargetMB').value),
        ...styleOptions(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    status.textContent = '✅ 완료';
    showMotionResult(data);
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  } finally {
    clearInterval(timer);
    setBusy(false);
  }
});

function showMotionResult(data) {
  const isVideo = data.format === 'mp4';
  const rows = [
    ['용량', formatBytes(data.bytes)],
    ['해상도', `${data.width}×${data.height}`],
    ['길이', `${data.duration}초 (무한 반복용)`],
    ['모션', motionSummary(data)],
    ...(data.transition ? [['전환', `시작 ↔ 끝 · ${TRANSITION_LABELS[data.transition]}`]] : []),
    ['효과', effectSummary(data)],
    ['설정', isVideo ? `MP4 · ${data.fps}FPS` : `${data.settings.fps}FPS · ${data.settings.colors}색 · 디더링 ${data.settings.dither}`],
    ...(isVideo ? [] : [['자동 압축', compressionText(data)]]),
    ['꾸미기', decorationText(data)],
    ['파일명', data.filename],
  ];
  openViewer({
    ...data,
    isVideo,
    rows,
    warn: data.targetMet === false
      ? `⚠ 목표 ${data.targetMB}MB 이하로 줄이지 못했습니다. 길이·해상도를 낮추거나 카메라 모션을 끄세요.`
      : '',
  });
  loadHistory();
}

updateMotionCompat();
