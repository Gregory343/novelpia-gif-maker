// 탭 3: AI 프롬프트 → 영상 생성. app.js / studio.js / motion.js 의 $, sendImage, openViewer, loadVideo 등을 함께 사용합니다.
(() => {
  const AI_MODEL_OPTIONS = {
    fal: [
      ['fal-ai/kling-video/v3/standard/image-to-video', 'Kling v3 Standard (추천)'],
      ['wan/v2.6/image-to-video', 'Wan 2.6'],
      ['fal-ai/minimax/video-01/image-to-video', 'Hailuo (MiniMax Video-01 · 부정 프롬프트 미지원)'],
    ],
    local: [['ltx', 'LTX-Video (VRAM 12GB 최적화 · 추천)']],
  };

  let aiImage = null; // 업로드한 시작 이미지
  let status = null; // /api/ai/status
  let running = false;

  const engine = () => $('aiEngine').value;
  const updateButton = () => { $('aiBtn').disabled = running || !aiImage; };

  // ---------- 시작 이미지 ----------
  bindImageDrop($('aiDropzone'), $('aiImageInput'), async (file) => {
    const data = await sendImage(file, $('aiImageStatus'));
    if (!data) return;
    aiImage = data;
    $('aiSourceImage').src = data.previewUrl;
    $('aiImageInfo').textContent = `원본 ${data.width}×${data.height} · ${formatBytes(data.size)}`;
    $('aiPreview').hidden = false;
    $('aiDropzone').classList.add('compact');
    updateButton();
  });

  // ---------- 설정 & 호환성 안내 (팝업 없음) ----------
  function fillModels() {
    $('aiModel').replaceChildren(...AI_MODEL_OPTIONS[engine()].map(([value, label]) => new Option(label, value)));
  }

  function updateAiCompat() {
    const v = newVerdict();
    const resolution = Number($('aiResolution').value);
    if (engine() === 'fal') {
      v.add('ok', '클라우드 GPU에서 처리하므로 PC 사양과 무관하게 720p/1080p 고화질 생성이 가능합니다.');
      if (resolution === 1080) v.lines.push('1080p 는 모델이 만든 영상(최대 720p 안팎)을 이 PC 에서 업스케일해 저장합니다.');
      v.lines.push('생성할 때마다 fal.ai 계정에 요금이 청구됩니다. 시작 이미지와 프롬프트가 fal.ai 로 전송됩니다.');
      if (status && !status.canConfigureKey) {
        v.add('bad', '외부 유료 API(fal.ai) 생성은 과금 보호를 위해 PC 에서 직접 접속했을 때만 사용할 수 있습니다.');
      } else if (status && !status.falKeyConfigured) {
        v.add('warn', '아래 "외부 API 키 설정"에 fal.ai 키를 먼저 저장해 주세요.');
      }
    } else if (!status) {
      v.add('warn', '로컬 AI 상태를 확인하는 중입니다…');
    } else if (!status.local.installed) {
      v.add('bad', '로컬 AI 패키지가 설치되어 있지 않습니다. 프로그램 폴더의 로컬AI_설치하기.bat 을 실행해 주세요.');
    } else if (!status.cudaAvailable) {
      v.add('bad', 'CUDA 를 쓸 수 없습니다. NVIDIA GPU 와 CUDA 버전 PyTorch 가 필요합니다.');
    } else {
      const vram = status.gpu?.vramGB;
      v.lines.push(`감지된 GPU: ${status.gpu ? `${status.gpu.name} (VRAM ${vram}GB)` : 'CUDA 사용 가능'}`);
      if (vram && vram < 12) v.add('warn', `VRAM ${vram}GB: 12GB 미만에서는 느리거나 메모리가 부족할 수 있습니다.`);
      if (resolution === 480) v.lines.push('480p (480×704): 원활하게 생성할 수 있습니다.');
      if (resolution === 720) v.add('warn', '720p (720×1080): 2~4분 정도 걸릴 수 있습니다.');
      if (resolution === 1080) v.add('warn', '1080p: 720p 급으로 생성한 뒤 고화질 업스케일을 적용합니다.');
      v.lines.push('첫 생성 때는 AI 모델 약 30GB 를 내려받습니다 (RAM 32GB 권장).');
    }
    showVerdict($('aiCompat'), v);
  }

  $('aiEngine').addEventListener('change', () => { fillModels(); updateAiCompat(); });
  $('aiResolution').addEventListener('change', updateAiCompat);
  $('aiPresets').addEventListener('click', (e) => {
    const prompt = e.target.dataset.prompt;
    if (!prompt) return;
    // 여러 프리셋을 눌러 조합할 수 있게 뒤에 덧붙임
    const current = $('aiPrompt').value.trim();
    if (!current.includes(prompt)) $('aiPrompt').value = current ? `${current}, ${prompt}` : prompt;
  });

  // ---------- 상태 & API 키 ----------
  async function loadStatus() {
    try {
      const res = await fetch('/api/ai/status');
      if (!res.ok) throw new Error();
      status = await res.json();
    } catch {
      return;
    }
    $('aiKeyBox').hidden = !status.canConfigureKey;
    $('aiKeyState').textContent = status.falKeyConfigured
      ? `✅ 저장됨: ${status.falKeyMasked ?? ''}`
      : '저장된 키가 없습니다.';
    $('aiKeyClear').disabled = !status.falKeyConfigured;
    updateAiCompat();
  }

  async function saveKey(body, done) {
    const message = $('aiKeyMessage');
    try {
      const res = await fetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      $('aiKeyInput').value = '';
      message.textContent = done;
      await loadStatus();
    } catch (err) {
      message.textContent = `⚠ ${err.message}`;
    }
  }
  $('aiKeySave').addEventListener('click', () => saveKey({ falApiKey: $('aiKeyInput').value }, '✅ 키를 저장했습니다.'));
  $('aiKeyClear').addEventListener('click', () => saveKey({ clearFalKey: true }, '키를 삭제했습니다.'));
  // 탭을 열 때마다 다시 확인 (로컬 AI 를 방금 설치한 경우 반영)
  $('tabAi').addEventListener('click', loadStatus);

  // ---------- 생성 ----------
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitForJob(jobId, onUpdate) {
    let failures = 0;
    for (;;) {
      await wait(2000);
      let res;
      let job;
      try {
        res = await fetch(`/api/ai/job/${jobId}`, { signal: AbortSignal.timeout(15000) });
        job = await res.json();
      } catch {
        if (++failures >= 30) throw new Error('서버와 연결이 끊겼습니다. 서버가 켜져 있는지 확인하세요.');
        continue;
      }
      failures = 0;
      if (!res.ok) throw new Error(job.error);
      if (job.status === 'error') throw new Error(job.message);
      if (job.status === 'done') return job;
      onUpdate(job);
    }
  }

  function showAiResult(job, label) {
    openViewer({
      ...job,
      heading: 'AI 영상 완성!',
      isVideo: true,
      videoMeta: job.videoMeta,
      rows: [
        ['용량', formatBytes(job.bytes)],
        ['해상도', `${job.width}×${job.height}`],
        ['길이', `${job.duration.toFixed(2)}초`],
        ['모델', label],
        ['파일명', job.filename],
      ],
    });
    loadHistory();
  }

  $('aiBtn').addEventListener('click', async () => {
    if (!aiImage || running) return;
    const message = $('aiMessage');
    if (!$('aiPrompt').value.trim()) {
      message.textContent = '⚠ 움직임 프롬프트를 입력하거나 프리셋 버튼을 눌러 주세요.';
      return;
    }
    running = true;
    updateButton();
    const bar = $('aiProgress');
    const label = $('aiModel').selectedOptions[0].textContent;
    const began = Date.now();
    let text = '요청 중…';
    const show = () => { message.textContent = `⏳ ${text} (${Math.round((Date.now() - began) / 1000)}초)`; };
    bar.value = 0;
    bar.hidden = false;
    show();
    const timer = setInterval(show, 1000);
    try {
      const res = await fetch('/api/ai/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({
          imageId: aiImage.id,
          engine: engine(),
          model: $('aiModel').value,
          prompt: $('aiPrompt').value,
          negativePrompt: $('aiNegative').value,
          duration: Number($('aiDuration').value),
          resolution: Number($('aiResolution').value),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const job = await waitForJob(data.jobId, (j) => {
        text = j.message;
        bar.value = j.progress;
        show();
      });
      clearInterval(timer);
      message.textContent = '✅ 완료';
      showAiResult(job, label);
    } catch (err) {
      clearInterval(timer);
      message.textContent = `⚠ ${err.message}`;
    } finally {
      bar.hidden = true;
      running = false;
      updateButton();
    }
  });

  // ---------- 만든 영상을 탭 1 로 넘기기 ----------
  $('useVideoBtn').addEventListener('click', () => {
    const meta = viewerVideoMeta;
    if (!meta) return;
    if (busy) {
      $('resultWarn').textContent = '⚠ 다른 작업이 진행 중입니다. 끝난 뒤 다시 눌러 주세요.';
      $('resultWarn').hidden = false;
      return;
    }
    showTab('video');
    $('preset').value = 'none'; // 직접 만든 영상에는 워터마크가 없음
    $('uploadStatus').textContent = '✅ AI 생성 영상';
    loadVideo(meta);
    $('videoTab').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  fillModels();
  updateAiCompat();
  loadStatus();
})();
