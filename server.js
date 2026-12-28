// 노벨피아 GIF 메이커 - 로컬 서버
// 영상 업로드 → ffprobe 정보 조회 → FFmpeg 2-pass 로 GIF 생성
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 3456;
const HOST = '127.0.0.1'; // 내 PC 에서만 접속 가능
const ROOT = __dirname;
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const OUTPUT_DIR = path.join(ROOT, 'output');
const TEMP_DIR = path.join(ROOT, 'temp');
const MAX_UPLOAD = 200 * 1024 * 1024;
const ALLOWED_EXT = ['.mp4', '.webm', '.mov'];
const ID_RE = /^[0-9a-f-]{36}$/;
const GIF_RE = /^[A-Za-z0-9_-]+\.gif$/;

const FPS_LIST = [10, 12, 15, 20, 24];
const COLOR_LIST = [64, 128, 256];
const DITHER_LIST = ['sierra2_4a', 'bayer', 'none'];
const SIZE_LIST = ['200x300', '400x600', '600x900', '800x1200'];
const TARGET_LIST = [0, 5, 10]; // MB (0 = 제한 없음)
const MAX_RETRY = 3;

for (const dir of [UPLOAD_DIR, OUTPUT_DIR, TEMP_DIR]) fs.mkdirSync(dir, { recursive: true });

// 하루 지난 업로드/임시 파일 정리 (output 폴더는 건드리지 않음)
function cleanOldFiles(dir, maxAgeMs = 24 * 60 * 60 * 1000) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > maxAgeMs) fs.unlinkSync(file);
    } catch { /* 사용 중인 파일은 건너뜀 */ }
  }
}
cleanOldFiles(UPLOAD_DIR);
cleanOldFiles(TEMP_DIR);

// ---------- FFmpeg 도우미 ----------
function ffprobe(file) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(new Error('ffprobe 로 영상 정보를 읽지 못했습니다.'));
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
      }
    );
  });
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', () => reject(new Error('FFmpeg 를 실행할 수 없습니다. 설치 및 PATH 설정을 확인하세요.')));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('FFmpeg 처리 실패: ' + stderr.trim()));
    });
  });
}

// 길이 정보가 없는 영상(일부 WebM)은 지정한 영상 트랙의 패킷 시간으로 계산
function probeDurationByPackets(file, streamIndex) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', String(streamIndex), '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file],
      { maxBuffer: 50 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(0);
        let max = 0;
        for (const line of stdout.split('\n')) {
          const t = parseFloat(line);
          if (t > max) max = t;
        }
        resolve(max);
      }
    );
  });
}

function parseRate(rate) {
  const [a, b] = String(rate || '').split('/').map(Number);
  return a > 0 && b > 0 ? a / b : 0;
}

async function getMeta(file) {
  const info = await ffprobe(file);
  const videoStreams = (info.streams || []).filter((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const v = videoStreams.find((s) => s.disposition?.default) || videoStreams[0];
  if (!v || !v.width || !v.height) throw new Error('영상 트랙이 없는 파일입니다.');

  let { width, height } = v;
  // 휴대폰 영상 등의 회전 정보: FFmpeg 는 자동 회전하므로 가로/세로를 맞춰 줌
  const side = (v.side_data_list || []).find((s) => s.rotation !== undefined);
  const rotation = Number(side?.rotation ?? v.tags?.rotate ?? 0);
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];

  // 영상 트랙 길이를 컨테이너 길이보다 우선 사용 (오디오가 더 긴 MP4 대응)
  let duration = parseFloat(v.duration) || 0;
  if (!duration) duration = await probeDurationByPackets(file, v.index);
  if (!duration) duration = parseFloat(info.format?.duration) || 0;
  const fps = parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate);

  return {
    streamIndex: v.index,
    videoCount: videoStreams.length,
    width,
    height,
    duration: Math.round(duration * 1000) / 1000,
    fps: Math.round(fps * 100) / 100,
    codec: v.codec_name,
    pixFmt: v.pix_fmt,
  };
}

function findUpload(id) {
  if (!ID_RE.test(String(id))) return null;
  const name = ALLOWED_EXT.map((ext) => id + ext).find((n) => fs.existsSync(path.join(UPLOAD_DIR, n)));
  return name ? path.join(UPLOAD_DIR, name) : null;
}

// ---------- 좌표 보정 ----------
const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
const num = (v, fallback) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : fallback);

// 2:3 크롭 영역을 영상 안쪽의 짝수 좌표로 보정 (너비를 4의 배수로 하면 높이도 짝수 2:3)
function safeCrop(crop, W, H) {
  const maxW = Math.floor(Math.min(W, (H * 2) / 3) / 4) * 4;
  if (maxW < 4) throw new Error('영상이 너무 작아 크롭할 수 없습니다.');
  const w = clamp(Math.round(num(crop?.w, maxW) / 4) * 4, 4, maxW);
  const h = (w / 2) * 3;
  const x = clamp(Math.round(num(crop?.x, (W - w) / 2) / 2) * 2, 0, Math.floor((W - w) / 2) * 2);
  const y = clamp(Math.round(num(crop?.y, (H - h) / 2) / 2) * 2, 0, Math.floor((H - h) / 2) * 2);
  return { x, y, w, h };
}

// delogo 영역은 영상 가장자리에서 최소 1px 안쪽이어야 FFmpeg 가 실패하지 않음
function safeDelogo(box, W, H) {
  if (!box || W < 4 || H < 4) return null;
  const rx = num(box.x, NaN);
  const ry = num(box.y, NaN);
  const rw = num(box.w, NaN);
  const rh = num(box.h, NaN);
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) return null;
  const x = clamp(Math.round(rx), 1, W - 3);
  const y = clamp(Math.round(ry), 1, H - 3);
  const w = clamp(Math.round(rx + rw) - x, 1, W - 1 - x);
  const h = clamp(Math.round(ry + rh) - y, 1, H - 1 - y);
  return { x, y, w, h };
}

// ---------- GIF 변환 ----------
async function makeGif({ input, streamIndex, output, start, length, delogo, crop, outW, outH, fps, colors, dither }) {
  const filters = ['format=yuv444p'];
  if (delogo) filters.push(`delogo=x=${delogo.x}:y=${delogo.y}:w=${delogo.w}:h=${delogo.h}`);
  filters.push(
    `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1`,
    `fps=${fps}`,
    `scale=${outW}:${outH}:flags=lanczos`,
    'setsar=1'
  );
  const chain = filters.join(',');
  const palette = path.join(TEMP_DIR, `${crypto.randomUUID()}.png`);
  const tmpGif = path.join(TEMP_DIR, `${crypto.randomUUID()}.gif`);
  const seek = ['-ss', String(start), '-t', String(length), '-i', input];
  const ditherOpt = dither === 'bayer' ? 'bayer:bayer_scale=3' : dither;
  const vSel = `0:${streamIndex}`;

  try {
    // 1단계: 최적 팔레트 생성 (선택된 영상 트랙 고정)
    await ffmpeg([...seek, '-map', vSel, '-vf', `${chain},palettegen=max_colors=${colors}:stats_mode=diff`,
      '-frames:v', '1', '-update', '1', palette]);
    // 2단계: 팔레트를 적용해 임시 GIF 생성 후 성공 시에만 최종 위치로 이동
    await ffmpeg([...seek, '-i', palette,
      '-lavfi', `[${vSel}]${chain}[x];[x][1:v]paletteuse=dither=${ditherOpt}:diff_mode=rectangle`,
      '-an', '-loop', '0', tmpGif]);
    const size = fs.statSync(tmpGif).size;
    fs.renameSync(tmpGif, output);
    return size;
  } finally {
    fs.rmSync(palette, { force: true });
    fs.rmSync(tmpGif, { force: true });
  }
}

// 목표 용량 초과 시 다음에 시도할 FPS/색상 수를 고름 (용량은 대략 FPS 와 색상 수에 비례)
function nextSettings(current, size, targetBytes, retry) {
  const colorWeight = { 64: 0.7, 128: 0.85, 256: 1 };
  const weight = (s) => Math.pow(s.fps, 0.9) * colorWeight[s.colors];

  // 마지막 시도는 가장 강한 압축
  if (retry === MAX_RETRY) {
    return { fps: 8, colors: 64, dither: current.dither === 'none' ? 'none' : 'bayer' };
  }

  const candidates = [];
  for (const fps of [8, ...FPS_LIST]) {
    for (const colors of COLOR_LIST) {
      if (fps > current.fps || colors > current.colors) continue;
      if (fps === current.fps && colors === current.colors) continue;
      candidates.push({ fps, colors, dither: current.dither });
    }
  }
  if (!candidates.length) {
    if (current.dither === 'sierra2_4a') return { ...current, dither: 'bayer' };
    return null; // 더 줄일 수 없음
  }
  candidates.sort((a, b) => weight(b) - weight(a));
  const goal = (weight(current) * targetBytes * 0.92) / size;
  return candidates.find((c) => weight(c) <= goal) || candidates[candidates.length - 1];
}

// ---------- 웹 서버 ----------
const app = express();

// 다른 웹사이트가 이 로컬 서버를 몰래 호출하지 못하도록 차단
const LOCAL_HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!LOCAL_HOSTS.includes(req.headers.host) || (origin && !LOCAL_HOSTS.some((h) => origin === `http://${h}`))) {
    return res.status(403).json({ error: '허용되지 않은 접근입니다.' });
  }
  next();
});

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(ROOT, 'public')));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    // 한글 파일명 문제를 피하려고 UUID 로 저장
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: MAX_UPLOAD, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('MP4, WebM, MOV 파일만 업로드할 수 있습니다.'), ok);
  },
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'novelpia-gif-maker' });
});

app.post('/api/upload', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '업로드된 파일이 없습니다.' });
  const id = path.parse(req.file.filename).name;
  const previewTmp = path.join(TEMP_DIR, `${id}_preview.tmp.mp4`);
  const previewFinal = path.join(TEMP_DIR, `${id}_preview.mp4`);
  try {
    const meta = await getMeta(req.file.path);

    // 브라우저가 재생하지 못하는 형식이거나 멀티 영상 트랙이면 미리보기용 단일 트랙 MP4 생성
    const playable = meta.videoCount === 1
      && ['h264', 'vp8', 'vp9', 'av1'].includes(meta.codec)
      && ['yuv420p', 'yuvj420p'].includes(meta.pixFmt);
    if (!playable) {
      await ffmpeg(['-i', req.file.path, '-map', `0:${meta.streamIndex}`,
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-an', '-movflags', '+faststart',
        previewTmp]);
      fs.renameSync(previewTmp, previewFinal);
    }

    res.json({
      id,
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      fps: meta.fps,
      size: req.file.size,
      previewUrl: `/api/video/${id}`,
    });
  } catch (err) {
    fs.rmSync(previewTmp, { force: true });
    fs.rmSync(previewFinal, { force: true });
    fs.rmSync(req.file.path, { force: true });
    res.status(400).json({ error: err.message });
  }
});

// sendFile 은 Range 요청(탐색 재생)을 지원함
app.get('/api/video/:id', (req, res) => {
  const original = findUpload(req.params.id);
  if (!original) return res.status(404).json({ error: '영상을 찾을 수 없습니다.' });
  const preview = path.join(TEMP_DIR, `${req.params.id}_preview.mp4`);
  const file = fs.existsSync(preview) ? preview : original;
  if (path.extname(file) === '.mov') res.type('video/mp4');
  res.sendFile(file, { dotfiles: 'allow' });
});

app.post('/api/convert', async (req, res) => {
  try {
    const body = req.body || {};
    const input = findUpload(body.id);
    if (!input) return res.status(404).json({ error: '영상을 찾을 수 없습니다. 다시 업로드해 주세요.' });

    const meta = await getMeta(input);
    const duration = meta.duration || Infinity;
    const startMs = Math.round(Math.max(0, num(body.startTime, 0)) * 1000);
    const endRaw = Math.min(duration, num(body.endTime, duration));
    const endMs = Number.isFinite(endRaw) ? Math.round(endRaw * 1000) : NaN;
    if (!Number.isFinite(endMs) || endMs - startMs < 100) {
      return res.status(400).json({ error: '구간이 올바르지 않습니다. 끝 시간은 시작 시간보다 0.1초 이상 뒤여야 합니다.' });
    }
    const start = startMs / 1000;
    const end = endMs / 1000;

    const pick = (value, list, fallback) => (list.includes(value) ? value : fallback);
    const size = pick(body.size, SIZE_LIST, '400x600');
    const [outW, outH] = size.split('x').map(Number);
    const targetMB = pick(Number(body.targetMB), TARGET_LIST, 5);
    let settings = {
      fps: pick(Number(body.fps), FPS_LIST, 15),
      colors: pick(Number(body.colors), COLOR_LIST, 256),
      dither: pick(body.dither, DITHER_LIST, 'sierra2_4a'),
    };
    const requested = { ...settings };
    const crop = safeCrop(body.crop, meta.width, meta.height);
    const delogo = body.watermarkMode === 'delogo' ? safeDelogo(body.watermark, meta.width, meta.height) : null;

    const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
      .toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
    const filename = `novelpia_${stamp}_${crypto.randomBytes(3).toString('hex')}.gif`;
    const output = path.join(OUTPUT_DIR, filename);
    const targetBytes = targetMB * 1024 * 1024;
    const job = { input, streamIndex: meta.streamIndex, output, start, length: (endMs - startMs) / 1000, delogo, crop, outW, outH };

    let bytes = await makeGif({ ...job, ...settings });
    let retries = 0;
    while (targetBytes && bytes > targetBytes && retries < MAX_RETRY) {
      const next = nextSettings(settings, bytes, targetBytes, retries + 1);
      if (!next) break;
      settings = next;
      retries += 1;
      bytes = await makeGif({ ...job, ...settings });
    }

    res.json({
      filename,
      url: `/api/output/${filename}`,
      downloadUrl: `/api/download/${filename}`,
      bytes,
      width: outW,
      height: outH,
      startTime: start,
      endTime: end,
      requested,
      settings,
      retries,
      targetMB,
      targetMet: !targetBytes || bytes <= targetBytes,
      crop,
      delogo,
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: err.message });
  }
});

function sendOutput(req, res, download) {
  const { filename } = req.params;
  const file = path.join(OUTPUT_DIR, filename);
  if (!GIF_RE.test(filename) || !fs.existsSync(file)) return res.status(404).json({ error: '파일이 없습니다.' });
  if (download) res.download(file, filename, { dotfiles: 'allow' });
  else res.sendFile(file, { dotfiles: 'allow' });
}
app.get('/api/output/:filename', (req, res) => sendOutput(req, res, false));
app.get('/api/download/:filename', (req, res) => sendOutput(req, res, true));

app.post('/api/open-output', (req, res) => {
  if (process.platform !== 'win32') return res.status(400).json({ error: 'Windows 에서만 지원합니다.' });
  const child = spawn('explorer', [OUTPUT_DIR], { detached: true, stdio: 'ignore' });
  let replied = false;
  child.once('spawn', () => {
    child.unref();
    if (!replied) {
      replied = true;
      res.json({ ok: true });
    }
  });
  child.once('error', (e) => {
    console.error(e.message);
    if (!replied) {
      replied = true;
      res.status(500).json({ error: '탐색기를 실행할 수 없습니다.' });
    }
  });
});

app.use('/api', (req, res) => res.status(404).json({ error: '없는 API 입니다.' }));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: '파일이 200MB 를 넘습니다.' });
  }
  const status = err.status || err.statusCode || 400;
  res.status(status).json({ error: err.message || '요청 처리 중 오류가 발생했습니다.' });
});

function openBrowser() {
  if (process.env.OPEN_BROWSER !== '1' || process.platform !== 'win32') return;
  spawn('cmd', ['/c', 'start', '', `http://localhost:${PORT}`], { detached: true, stdio: 'ignore' }).unref();
}

function checkExistingAppAndOpen() {
  fetch(`http://127.0.0.1:${PORT}/api/health`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data?.app === 'novelpia-gif-maker') openBrowser();
    })
    .catch(() => {});
}

app.listen(PORT, HOST, (err) => {
  if (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`포트 ${PORT} 가 이미 사용 중입니다. 이미 실행 중인 창이 있는지 확인하세요.`);
      checkExistingAppAndOpen();
    } else {
      console.error(err.message);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`노벨피아 GIF 메이커 실행 중: http://localhost:${PORT}`);
  console.log('종료하려면 이 창을 닫거나 Ctrl+C 를 누르세요.');
  openBrowser();
});
