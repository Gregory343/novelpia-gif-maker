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

const decorationText = (data) => [data.colorAdjusted && '색감 보정', data.overlayApplied && '제목/로고']
  .filter(Boolean).join(' · ') || '없음';

// ---------- 결과 미리보기 ----------
function setWorkTitle(section) {
  section.querySelector('.work-title').textContent = $('titleText').value.trim() || '달빛 서점의 마지막 손님';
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
    Object.assign(media, { muted: true, loop: true, playsInline: true, controls: true, preload: 'metadata' });
  } else {
    media.loading = 'lazy';
    media.alt = item.filename;
  }
  media.src = item.url;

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
    await loadHistory();
  } catch (err) {
    status.textContent = `⚠ ${err.message}`;
  }
});

loadOutputDir();
loadHistory();
