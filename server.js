// 노벨피아 GIF 메이커 - 로컬 서버
// 영상 업로드 → ffprobe 정보 조회 → (AI 워터마크 복원) → FFmpeg 2-pass 로 GIF 생성
const express = require('express');
const multer = require('multer');
const os = require('os');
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
const MAX_IMAGE_UPLOAD = 30 * 1024 * 1024;
const ALLOWED_EXT = ['.mp4', '.webm', '.mov'];
const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp'];
const ID_RE = /^[0-9a-f-]{36}$/;
const OUTPUT_RE = /^[A-Za-z0-9_-]+\.(gif|mp4)$/;

const FPS_LIST = [10, 12, 15, 20, 24];
const COLOR_LIST = [64, 128, 256];
const DITHER_LIST = ['sierra2_4a', 'bayer', 'none'];
const SIZE_LIST = ['400x600', '480x720', '720x1080', '1080x1620'];
const TARGET_LIST = [0, 5, 10]; // MB (0 = 제한 없음)
const MAX_RETRY = 3;
const WM_MODES = ['lama', 'telea', 'delogo', 'none'];
const MAX_WATERMARKS = 10;
const MOTIONS = ['none', 'zoomin', 'zoomout', 'breath', 'pan'];
const EFFECTS = ['sparkle', 'snow', 'petals', 'embers', 'sweep'];
const INTENSITIES = ['low', 'medium', 'high'];
const TRANSITIONS = ['crossfade', 'dissolve_hold'];
// 부메랑은 역재생을 위해 전체 프레임을 메모리에 올리므로 상한을 둠 (비압축 RGB 기준)
const MAX_BOOMERANG_BYTES = 2 * 1024 ** 3;
const MP4_FPS = 30;
const PYTHON = process.env.PYTHON || 'python';
const INPAINT_SCRIPT = path.join(ROOT, 'inpaint.py');
const MOTION_SCRIPT = path.join(ROOT, 'motion.py');
const PYTHON_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8' };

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
const JOB_TIMEOUT_MS = 10 * 60 * 1000; // 작업당 최대 10분

function ffprobe(file) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-print_format', 'json', '-show_format', '-show_streams', file],
      { maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 60000 },
      (err, stdout) => {
        if (err) return reject(new Error('ffprobe 로 영상 정보를 읽지 못했습니다.'));
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
      }
    );
  });
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-y', ...args], { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('FFmpeg 작업 시간이 초과되었습니다.'));
    }, JOB_TIMEOUT_MS);
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Error('FFmpeg 를 실행할 수 없습니다. 설치 및 PATH 설정을 확인하세요.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('FFmpeg 처리 실패: ' + stderr.trim()));
    });
  });
}

// ---------- Python (AI 복원) 도우미 ----------
// 서버 시작 시 1회만 확인
const pythonInfo = new Promise((resolve) => {
  const code = 'import cv2, numpy, torch, PIL, simple_lama_inpainting; print("CUDA" if torch.cuda.is_available() else "CPU")';
  execFile(PYTHON, ['-c', code], { windowsHide: true, timeout: 120000 }, (err, stdout) => {
    resolve({ lamaAvailable: !err, cudaAvailable: !err && /CUDA\s*$/.test(stdout) });
  });
});

// NVIDIA GPU 가 없거나 nvidia-smi 가 없으면 null. 여러 개면 VRAM 이 가장 큰 것
const gpuInfo = new Promise((resolve) => {
  execFile('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
    { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err) return resolve(null);
      const gpus = stdout.trim().split(/\r?\n/).map((line) => {
        const cut = line.lastIndexOf(',');
        const vramMB = Number(line.slice(cut + 1));
        return { name: line.slice(0, cut).trim(), vramMB, vramGB: Math.round(vramMB / 1024) };
      }).filter((g) => g.name && g.vramMB > 0);
      resolve(gpus.sort((a, b) => b.vramMB - a.vramMB)[0] || null);
    });
});

function python(script, args, failMessage) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [script, ...args], { windowsHide: true, env: PYTHON_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout = (stdout + d).slice(-4000); });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', () => reject(new Error('Python 을 실행할 수 없습니다. 설치 및 PATH 설정을 확인하세요.')));
    child.on('close', (code) => {
      if (code === 0) return resolve(stdout);
      console.error(stderr.trim());
      const last = stderr.trim().split(/\r?\n/).pop();
      reject(new Error(last || `${failMessage} (종료 코드 ${code})`));
    });
  });
}

const inpaint = (input, output, mode, boxes) => python(INPAINT_SCRIPT,
  ['--input', input, '--output', output, '--mode', mode, '--boxes', JSON.stringify(boxes)], '워터마크 복원 실패');

// 길이 정보가 없는 영상(일부 WebM)은 지정한 영상 트랙의 패킷 시간(PTS + duration)으로 계산
function probeDurationByPackets(file, streamIndex) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', String(streamIndex),
        '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file],
      { maxBuffer: 50 * 1024 * 1024, windowsHide: true, timeout: 60000 },
      (err, stdout) => {
        if (err) return resolve(0);
        let max = 0;
        let lastPts = 0;
        let lastDur = 0;
        for (const line of stdout.split('\n')) {
          const [ptsStr, durStr] = line.trim().split(',');
          const pts = parseFloat(ptsStr);
          const dur = parseFloat(durStr);
          if (!Number.isFinite(pts)) continue;
          const end = pts + (Number.isFinite(dur) && dur > 0 ? dur : 0);
          if (end > max) max = end;
          if (pts > lastPts) {
            if (lastPts > 0 && pts - lastPts > 0) lastDur = pts - lastPts;
            lastPts = pts;
          }
        }
        if (max === lastPts && lastDur > 0) max += lastDur;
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

// 요청의 워터마크 상자 중 영상 안에 걸치는 것만 원본 좌표로 정리
function parseWatermarks(list, W, H) {
  const boxes = [];
  for (const box of list) {
    const x = num(box?.x, NaN);
    const y = num(box?.y, NaN);
    const w = num(box?.w, NaN);
    const h = num(box?.h, NaN);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    const x0 = clamp(x, 0, W);
    const y0 = clamp(y, 0, H);
    const x1 = clamp(x + w, 0, W);
    const y1 = clamp(y + h, 0, H);
    if (x1 > x0 && y1 > y0) boxes.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return boxes;
}

// 원본 좌표 → 크롭과의 교집합 → 출력 해상도 좌표 (크롭 밖이면 null)
function toOutputBox(box, crop, outW, outH) {
  const x0 = Math.max(box.x, crop.x);
  const y0 = Math.max(box.y, crop.y);
  const x1 = Math.min(box.x + box.w, crop.x + crop.w);
  const y1 = Math.min(box.y + box.h, crop.y + crop.h);
  if (x1 <= x0 || y1 <= y0) return null;
  const sx = outW / crop.w;
  const sy = outH / crop.h;
  const x = Math.floor((x0 - crop.x) * sx);
  const y = Math.floor((y0 - crop.y) * sy);
  return {
    x,
    y,
    w: Math.min(outW, Math.ceil((x1 - crop.x) * sx)) - x,
    h: Math.min(outH, Math.ceil((y1 - crop.y) * sy)) - y,
  };
}

// ---------- GIF 변환 ----------
const cropFilter = (c) => `crop=${c.w}:${c.h}:${c.x}:${c.y}:exact=1`;
const scaleFilter = (w, h) => `scale=${w}:${h}:flags=lanczos`;

// AI 복원용 중간 영상: 구간·크롭·FPS·크기를 미리 적용 (색 변환 오차가 없도록 무손실 RGB)
async function makeStage({ input, streamIndex, output, start, length, crop, outW, outH, fps }) {
  const chain = ['format=yuv444p', cropFilter(crop), `fps=${fps}`, scaleFilter(outW, outH), 'setsar=1'].join(',');
  await ffmpeg(['-ss', String(start), '-t', String(length), '-i', input, '-map', `0:${streamIndex}`,
    '-vf', chain, '-an', '-c:v', 'libx264rgb', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'bgr24', output]);
}

// prepared=true 이면 input 은 구간·크롭·크기가 이미 적용된 clean.mp4 (FPS 만 다시 적용)
async function makeGif({ input, streamIndex, output, start, length, delogos, crop, outW, outH, prepared, boomerang, fps, colors, dither }) {
  const filters = ['format=yuv444p'];
  if (prepared) {
    filters.push(`fps=${fps}`, 'setsar=1');
  } else {
    for (const d of delogos) filters.push(`delogo=x=${d.x}:y=${d.y}:w=${d.w}:h=${d.h}`);
    filters.push(cropFilter(crop), `fps=${fps}`, scaleFilter(outW, outH), 'setsar=1');
  }
  const chain = filters.join(',');
  const palette = path.join(TEMP_DIR, `${crypto.randomUUID()}.png`);
  const tmpGif = path.join(TEMP_DIR, `${crypto.randomUUID()}.gif`);
  const seek = prepared ? ['-i', input] : ['-ss', String(start), '-t', String(length), '-i', input];
  const ditherOpt = dither === 'bayer' ? 'bayer:bayer_scale=3' : dither;
  const vSel = prepared ? '0:0' : `0:${streamIndex}`;
  // 정재생 + 역재생. 반환점과 루프 연결부에서 같은 프레임이 두 번 나오지 않도록 역재생의 양 끝을 뺌
  // (프레임이 2개 이하면 역재생 구간이 비어 정재생만 남음)
  const graph = boomerang
    ? `[${vSel}]${chain},split[fwd][rev];[rev]trim=start_frame=1,reverse,trim=start_frame=1,setpts=PTS-STARTPTS[rev2];`
      + '[fwd][rev2]concat=n=2:v=1:a=0[x]'
    : `[${vSel}]${chain}[x]`;

  try {
    // 1단계: 최적 팔레트 생성 (선택된 영상 트랙 고정)
    await ffmpeg([...seek, '-map', vSel, '-vf', `${chain},palettegen=max_colors=${colors}:stats_mode=diff`,
      '-frames:v', '1', '-update', '1', palette]);
    // 2단계: 팔레트를 적용해 임시 GIF 생성 후 성공 시에만 최종 위치로 이동
    await ffmpeg([...seek, '-i', palette,
      '-lavfi', `${graph};[x][1:v]paletteuse=dither=${ditherOpt}:diff_mode=rectangle`,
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

// 목표 용량을 넘으면 설정을 낮춰 다시 변환 (모든 시도를 임시 파일에 두고 최선의 결과만 최종 위치로 이동)
async function makeGifWithinTarget(job, initial, targetBytes) {
  const finalOutput = job.output;
  const temps = [];
  const nextTmp = () => {
    const p = path.join(TEMP_DIR, `${crypto.randomUUID()}.gif`);
    temps.push(p);
    return p;
  };
  try {
    let settings = initial;
    let bestPath = nextTmp();
    let bestBytes = await makeGif({ ...job, output: bestPath, ...settings });
    let bestSettings = settings;
    let retries = 0;

    while (targetBytes && bestBytes > targetBytes && retries < MAX_RETRY) {
      const next = nextSettings(settings, bestBytes, targetBytes, retries + 1);
      if (!next) break;
      settings = next;
      retries += 1;
      const candPath = nextTmp();
      const candBytes = await makeGif({ ...job, output: candPath, ...settings });
      if (candBytes < bestBytes) {
        bestPath = candPath;
        bestBytes = candBytes;
        bestSettings = settings;
      }
    }

    fs.renameSync(bestPath, finalOutput);
    return { bytes: bestBytes, settings: bestSettings, retries };
  } finally {
    for (const p of temps) fs.rmSync(p, { force: true });
  }
}

// GIF 옵션 (허용 목록 밖의 값은 기본값)
const pick = (value, list, fallback) => (list.includes(value) ? value : fallback);
function gifOptions(body) {
  return {
    targetMB: pick(Number(body.targetMB), TARGET_LIST, 5),
    settings: {
      fps: pick(Number(body.fps), FPS_LIST, 15),
      colors: pick(Number(body.colors), COLOR_LIST, 256),
      dither: pick(body.dither, DITHER_LIST, 'sierra2_4a'),
    },
  };
}

function outputName(ext) {
  const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
    .toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  return `novelpia_${stamp}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
}

function removeFiles(files) {
  for (const file of files) {
    try { fs.rmSync(file, { force: true }); } catch (e) { console.error(e.message); }
  }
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

app.get('/api/health', async (req, res) => {
  const [py, gpu] = await Promise.all([pythonInfo, gpuInfo]);
  res.json({
    ok: true,
    app: 'novelpia-gif-maker',
    cpuCores: os.cpus().length,
    ramGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    gpu,
    ...py,
  });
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
  const tempFiles = [];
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

    const size = pick(body.size, SIZE_LIST, '400x600');
    const [outW, outH] = size.split('x').map(Number);
    const { targetMB, settings: requested } = gifOptions(body);
    const crop = safeCrop(body.crop, meta.width, meta.height);

    const mode = body.watermarkMode ?? 'lama';
    if (!WM_MODES.includes(mode)) return res.status(400).json({ error: '알 수 없는 워터마크 제거 방식입니다.' });
    const rawBoxes = body.watermarks ?? (body.watermark ? [body.watermark] : []);
    if (!Array.isArray(rawBoxes) || rawBoxes.length > MAX_WATERMARKS) {
      return res.status(400).json({ error: `워터마크 영역은 최대 ${MAX_WATERMARKS}개까지 지정할 수 있습니다.` });
    }
    const boxes = mode === 'none' ? [] : parseWatermarks(rawBoxes, meta.width, meta.height);
    const delogos = mode === 'delogo' ? boxes.map((b) => safeDelogo(b, meta.width, meta.height)).filter(Boolean) : [];
    const aiBoxes = mode === 'lama' || mode === 'telea'
      ? boxes.map((b) => toOutputBox(b, crop, outW, outH)).filter(Boolean)
      : [];

    const boomerang = body.boomerang === true;
    const length = (endMs - startMs) / 1000;
    if (boomerang && length * requested.fps * outW * outH * 3 > MAX_BOOMERANG_BYTES) {
      return res.status(400).json({ error: '왕복 루프로 만들기에는 구간이 너무 깁니다. 구간·해상도·FPS 를 낮춰 주세요.' });
    }

    const filename = outputName('gif');
    const output = path.join(OUTPUT_DIR, filename);
    const targetBytes = targetMB * 1024 * 1024;
    let job = { input, streamIndex: meta.streamIndex, output, start, length, delogos, crop, outW, outH, boomerang };

    // AI 복원은 한 번만 하고, 재압축은 복원된 clean.mp4 를 재사용
    if (aiBoxes.length) {
      const stage = path.join(TEMP_DIR, `${crypto.randomUUID()}_stage1.mp4`);
      const clean = path.join(TEMP_DIR, `${crypto.randomUUID()}_clean.mp4`);
      tempFiles.push(stage, clean);
      await makeStage({ ...job, output: stage, fps: requested.fps });
      await inpaint(stage, clean, mode, aiBoxes);
      job = { ...job, input: clean, prepared: true };
    }
    const watermarkCount = aiBoxes.length || delogos.length;

    const { bytes, settings, retries } = await makeGifWithinTarget(job, requested, targetBytes);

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
      watermarkMode: watermarkCount ? mode : 'none',
      watermarkCount,
      boomerang,
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: err.message });
  } finally {
    removeFiles(tempFiles);
  }
});

// ---------- 이미지 → 모션 표지 ----------
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TEMP_DIR),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}_upload${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: MAX_IMAGE_UPLOAD, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = IMAGE_EXT.includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('PNG, JPG, WebP 파일만 업로드할 수 있습니다.'), ok);
  },
});
const imagePath = (id) => path.join(UPLOAD_DIR, `${id}.png`);
const findImage = (id) => (ID_RE.test(String(id)) && fs.existsSync(imagePath(id)) ? imagePath(id) : null);

const receiveImage = (req, res, next) => imageUpload.single('image')(req, res, (err) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '이미지가 30MB 를 넘습니다.' });
  next(err);
});

app.post('/api/upload-image', receiveImage, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '업로드된 파일이 없습니다.' });
  const id = crypto.randomUUID();
  try {
    // 회전 정보 적용 + PNG 로 통일 (화면 좌표와 처리 좌표를 일치시킴)
    const out = await python(MOTION_SCRIPT, ['normalize', '--input', req.file.path, '--output', imagePath(id)], '이미지 처리 실패');
    const { width, height } = JSON.parse(out);
    res.json({ id, width, height, size: req.file.size, previewUrl: `/api/image/${id}` });
  } catch (err) {
    fs.rmSync(imagePath(id), { force: true });
    res.status(400).json({ error: err.message });
  } finally {
    removeFiles([req.file.path]);
  }
});

app.get('/api/image/:id', (req, res) => {
  const file = findImage(req.params.id);
  if (!file) return res.status(404).json({ error: '이미지를 찾을 수 없습니다.' });
  res.sendFile(file, { dotfiles: 'allow' });
});

app.post('/api/motion', async (req, res) => {
  const tempFiles = [];
  try {
    const body = req.body || {};
    const input = findImage(body.id);
    if (!input) return res.status(404).json({ error: '이미지를 찾을 수 없습니다. 다시 업로드해 주세요.' });
    const endImageId = body.endImageId || null;
    const endInput = endImageId ? findImage(endImageId) : null;
    if (endImageId && !endInput) {
      return res.status(404).json({ error: '끝 이미지를 찾을 수 없습니다. 다시 업로드해 주세요.' });
    }
    const transition = body.transition ?? 'crossfade';
    const motion = body.motion ?? 'zoomin';
    const effects = body.effects ?? [];
    const intensity = body.intensity ?? 'medium';
    const format = body.format ?? 'gif';
    if (!MOTIONS.includes(motion) || !Array.isArray(effects) || !effects.every((e) => EFFECTS.includes(e))
      || !INTENSITIES.includes(intensity) || !['gif', 'mp4'].includes(format) || !TRANSITIONS.includes(transition)) {
      return res.status(400).json({ error: '모션 설정이 올바르지 않습니다.' });
    }
    const duration = Math.round(clamp(num(body.duration, 4), 2, 6) * 10) / 10;
    const [width, height] = pick(body.size, SIZE_LIST, '400x600').split('x').map(Number);
    const { targetMB, settings: requested } = gifOptions(body);

    // PNG 헤더(IHDR)에서 원본 크기를 읽어 크롭을 보정
    const header = Buffer.alloc(24);
    const fd = fs.openSync(input, 'r');
    try { fs.readSync(fd, header, 0, 24, 0); } finally { fs.closeSync(fd); }
    const crop = safeCrop(body.crop, header.readUInt32BE(16), header.readUInt32BE(20));

    const filename = outputName(format);
    const output = path.join(OUTPUT_DIR, filename);
    const fps = format === 'mp4' ? MP4_FPS : requested.fps;
    const rendered = path.join(TEMP_DIR, `${crypto.randomUUID()}_motion.mp4`);
    tempFiles.push(rendered);
    const params = { crop, width, height, fps, duration, motion, effects: [...new Set(effects)], intensity };
    await python(MOTION_SCRIPT, ['render', '--input', input, '--output', rendered,
      '--params', JSON.stringify(params), ...(format === 'gif' ? ['--lossless'] : []),
      ...(endInput ? ['--end-input', endInput, '--transition', transition] : [])], '모션 생성 실패');

    const result = {
      filename,
      url: `/api/output/${filename}`,
      downloadUrl: `/api/download/${filename}`,
      format,
      width,
      height,
      duration,
      motion,
      effects: params.effects,
      intensity,
      crop,
      transition: endInput ? transition : null,
    };
    if (format === 'mp4') {
      fs.renameSync(rendered, output);
      return res.json({ ...result, fps, bytes: fs.statSync(output).size });
    }
    const targetBytes = targetMB * 1024 * 1024;
    const { bytes, settings, retries } = await makeGifWithinTarget(
      { input: rendered, output, prepared: true }, requested, targetBytes);
    res.json({ ...result, bytes, requested, settings, retries, targetMB, targetMet: !targetBytes || bytes <= targetBytes });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: err.message });
  } finally {
    removeFiles(tempFiles);
  }
});

function sendOutput(req, res, download) {
  const { filename } = req.params;
  const file = path.join(OUTPUT_DIR, filename);
  if (!OUTPUT_RE.test(filename) || !fs.existsSync(file)) return res.status(404).json({ error: '파일이 없습니다.' });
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
