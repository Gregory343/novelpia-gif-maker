// 노벨GIF - 로컬 서버
// 영상 업로드 → ffprobe 정보 조회 → (AI 워터마크 복원) → FFmpeg 2-pass 로 GIF 생성
const express = require('express');
const multer = require('multer');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const net = require('net');
const { spawn, execFile } = require('child_process');

const CURRENT_VERSION = require('./package.json').version;
const PORT = Number(process.env.PORT) || 3456;
// 기본은 내 PC 에서만 접속 가능. ALLOW_REMOTE=1 이면 같은 사설망 / Tailscale 기기도 접속 가능
const ALLOW_REMOTE = process.env.ALLOW_REMOTE === '1';
const HOST = ALLOW_REMOTE ? '0.0.0.0' : '127.0.0.1';
const ROOT = __dirname;
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const DEFAULT_OUTPUT_DIR = path.join(ROOT, 'output');
const TEMP_DIR = path.join(ROOT, 'temp');
const CONFIG_PATH = path.join(ROOT, 'config.local.json');

function loadLocalConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
  } catch { /* 손상된 설정은 기본값 사용 */ }
  return {};
}

function saveLocalConfig(patch) {
  const next = { ...loadLocalConfig(), ...patch };
  const tmp = `${CONFIG_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return next;
}

function getOutputDir() {
  const custom = loadLocalConfig().outputDir;
  if (custom && typeof custom === 'string') {
    const resolved = path.resolve(custom);
    try {
      fs.mkdirSync(resolved, { recursive: true });
      fs.accessSync(resolved, fs.constants.W_OK);
      return resolved;
    } catch { /* 쓰기 불가면 기본 폴더로 폴백 */ }
  }
  fs.mkdirSync(DEFAULT_OUTPUT_DIR, { recursive: true });
  return DEFAULT_OUTPUT_DIR;
}

// 다른 드라이브(예: G: → C:)로 이동할 때 EXDEV 오류를 안전하게 처리 (대상 드라이브에 임시 복사 후 원자적 교체)
function moveFileSync(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dest);
    } catch (copyErr) {
      fs.rmSync(tmp, { force: true });
      throw copyErr;
    }
    try {
      fs.rmSync(src, { force: true });
    } catch (rmErr) {
      console.error(`임시 원본 정리 실패 (무시): ${rmErr.message}`);
    }
  }
}
const MAX_UPLOAD = 200 * 1024 * 1024;
const MAX_IMAGE_UPLOAD = 30 * 1024 * 1024;
const ALLOWED_EXT = ['.mp4', '.webm', '.mov', '.gif'];
const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp'];
const ID_RE = /^[0-9a-f-]{36}$/;
// 앱이 생성한 파일명 형식만 히스토리 조회·다운로드·삭제 대상으로 허용 (지정 폴더의 기존 파일 보호)
const OUTPUT_RE = /^novelpia_\d{8}_\d{6}_[0-9a-f]{6}\.(gif|mp4)$/;

const FPS_LIST = [10, 12, 15, 20, 24, 30, 50]; // 50 = GIF 최대(2cs 간격)
const COLOR_LIST = [64, 128, 256];
const DITHER_LIST = ['sierra2_4a', 'bayer', 'none'];
const SIZE_LIST = ['400x600', '480x720', '720x1080', '1080x1620', 'original'];
// 'original'(크롭 크기 그대로)의 안전 상한: 2160×3240 (메모리 폭주 방지)
const MAX_ORIGINAL_W = 2160;
const TARGET_LIST = [0, 5, 20]; // MB (0 = 제한 없음)
const MAX_RETRY = 5;
// 용량을 줄일 때 FPS 를 내려가는 단계
const FPS_STEPS = [50, 30, 24, 20, 15, 12, 10, 8];
const WM_MODES = ['lama', 'telea', 'delogo', 'none'];
const MAX_WATERMARKS = 10;
const MOTIONS = ['none', 'zoomin', 'zoomout', 'breath', 'pan', 'float', 'tilt', 'orbit', 'sway', 'shake', 'heartbeat'];
const EFFECTS = ['sparkle', 'snow', 'petals', 'embers', 'sweep', 'rain', 'lightning', 'mist', 'aura', 'glow', 'bokeh', 'droplets',
  'fireflies', 'feathers', 'leaves', 'starlight', 'lensflare', 'slash', 'blood', 'glitch'];
// 효과별 개별 강도 범위
const STRENGTH_MIN = 0.2;
const STRENGTH_MAX = 2;
const INTENSITIES = ['low', 'medium', 'high'];
const TRANSITIONS = ['crossfade', 'dissolve_hold'];
// 부메랑은 역재생을 위해 전체 프레임을 메모리에 올리므로 상한을 둠 (비압축 RGB 기준)
const MAX_BOOMERANG_BYTES = 2 * 1024 ** 3;
const MP4_FPS = 30;
const PYTHON = process.env.PYTHON || 'python';
const INPAINT_SCRIPT = path.join(ROOT, 'inpaint.py');
const MOTION_SCRIPT = path.join(ROOT, 'motion.py');
const OVERLAY_SCRIPT = path.join(ROOT, 'overlay.py');
const POSITIONS = ['top', 'middle', 'bottom', 'custom']; // custom = 제목 자유 위치 (titleX · titleY)
const LOGO_POSITIONS = POSITIONS.slice(0, 3);
const MAX_TITLE = 60;
const HISTORY_LIMIT = 20;
// 색감 보정: [기본값, 최소, 최대]
const COLOR_RANGES = {
  brightness: [0, -0.25, 0.25],
  contrast: [1, 0.7, 1.4],
  saturation: [1, 0.5, 1.6],
  sharpen: [0, 0, 1.5],
};
const PYTHON_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8' };

for (const dir of [UPLOAD_DIR, DEFAULT_OUTPUT_DIR, TEMP_DIR]) fs.mkdirSync(dir, { recursive: true });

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

function ffprobe(file, extraArgs = []) {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-protocol_whitelist', 'file,pipe', ...extraArgs, '-print_format', 'json', '-show_format', '-show_streams', file],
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
  const fps = parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate);
  // GIF 는 헤더 길이가 없거나 부정확할 수 있어 프레임별 시간(PTS + 지연)을 우선 사용
  const gif = v.codec_name === 'gif';
  let duration = gif ? await probeDurationByPackets(file, v.index) : parseFloat(v.duration) || 0;
  if (!duration && gif && Number(v.nb_frames) > 0 && fps) duration = Number(v.nb_frames) / fps;
  if (!duration) duration = parseFloat(v.duration) || 0;
  if (!duration) duration = await probeDurationByPackets(file, v.index);
  if (!duration) duration = parseFloat(info.format?.duration) || 0;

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

// GIF 의 투명 픽셀은 검정 배경에 합성 (이미지 탭과 동일)
const GIF_FLATTEN = ['format=gbrap', 'premultiply=inplace=1'];

// GIF 는 -ss 탐색이 부정확하므로 처음부터 디코딩한 뒤 필터(trim)로 구간을 자름
const seekArgs = ({ input, start, length, gif }) => (gif
  ? ['-i', input]
  : ['-ss', String(start), '-t', String(length), '-i', input]);

// 색감 보정 값을 허용 범위로 정리. 모두 기본값이면 null
function parseColor(input) {
  const color = {};
  let changed = false;
  for (const [key, [fallback, min, max]] of Object.entries(COLOR_RANGES)) {
    color[key] = Math.round(clamp(num(input?.[key], fallback), min, max) * 1000) / 1000;
    if (color[key] !== fallback) changed = true;
  }
  return changed ? color : null;
}

function colorFilters(color) {
  if (!color) return [];
  const { brightness, contrast, saturation, sharpen } = color;
  const filters = [];
  if (brightness !== 0 || contrast !== 1 || saturation !== 1) {
    filters.push(`eq=brightness=${brightness}:contrast=${contrast}:saturation=${saturation}`);
  }
  if (sharpen > 0) filters.push(`unsharp=5:5:${sharpen}:5:5:0`);
  return filters;
}

// 원본 → (delogo) → 크롭 → (GIF 구간 자르기) → FPS → 크기 → (색감 보정)
function sourceFilters({ gif, start, end, delogos = [], crop, outW, outH, fps, color }) {
  return [
    ...(gif ? GIF_FLATTEN : []),
    'format=yuv444p',
    ...delogos.map((d) => `delogo=x=${d.x}:y=${d.y}:w=${d.w}:h=${d.h}`),
    cropFilter(crop),
    // GIF 지연은 10ms 단위라 100FPS 로 펼치면 시간 손실 없이, 시작 시점에 표시 중인 프레임부터 자를 수 있음.
    // 그 뒤 round=up 으로 FPS 를 맞추면 각 시각에 실제 표시 중인 프레임이 뽑히고, 짧은 구간도 1프레임 이상 남음
    ...(gif ? [
      'fps=100',
      `trim=start=${Math.floor(Math.round(start * 1000) / 10) / 100}:end=${end}`,
      'setpts=PTS-STARTPTS',
      `fps=${fps}:round=up`,
    ] : [`fps=${fps}`]),
    scaleFilter(outW, outH),
    ...colorFilters(color),
    'setsar=1',
  ];
}

// AI 복원 / 영상 연출용 중간 영상: 구간·(delogo)·크롭·FPS·크기·색감을 미리 적용 (색 변환 오차가 없도록 무손실 RGB)
async function makeStage(job) {
  const { streamIndex, output } = job;
  const chain = sourceFilters(job).join(',');
  await ffmpeg([...seekArgs(job), '-map', `0:${streamIndex}`,
    '-vf', chain, '-an', '-c:v', 'libx264rgb', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'bgr24', output]);
}

// prepared=true 이면 input 은 구간·크롭·크기가 이미 적용된 clean.mp4 (FPS 만 다시 적용)
async function makeGif(job) {
  const { input, streamIndex, output, prepared, gif, boomerang, fps, colors, dither, overlay } = job;
  const fpsFilter = gif ? `fps=${fps}:round=up` : `fps=${fps}`;
  const chain = (prepared ? ['format=yuv444p', fpsFilter, 'setsar=1'] : sourceFilters(job)).join(',');
  const palette = path.join(TEMP_DIR, `${crypto.randomUUID()}.png`);
  const tmpGif = path.join(TEMP_DIR, `${crypto.randomUUID()}.gif`);
  const seek = prepared ? ['-i', input] : seekArgs(job);
  const ditherOpt = dither === 'bayer' ? 'bayer:bayer_scale=3' : dither;
  const vSel = prepared ? '0:0' : `0:${streamIndex}`;
  // 제목/로고 PNG 는 색이 변하지 않도록 RGB 에서 합성 (PNG 1장이 끝까지 반복됨)
  const overlayArgs = overlay ? ['-i', overlay] : [];
  const base = overlay
    ? `[${vSel}]${chain},format=rgb24[pre];[pre][1:v]overlay=format=rgb`
    : `[${vSel}]${chain}`;
  // diff 모드는 움직이는 부분 위주라 고정된 제목/로고의 색이 빠질 수 있어 full 사용
  const statsMode = job.gif || overlay || job.staticOverlay ? 'full' : 'diff';
  // 정재생 + 역재생. 반환점과 루프 연결부에서 같은 프레임이 두 번 나오지 않도록 역재생의 양 끝을 뺌
  // (프레임이 2개 이하면 역재생 구간이 비어 정재생만 남음)
  const graph = boomerang
    ? `${base},split[fwd][rev];[rev]trim=start_frame=1,reverse,trim=start_frame=1,setpts=PTS-STARTPTS[rev2];`
      + '[fwd][rev2]concat=n=2:v=1:a=0[x]'
    : `${base}[x]`;

  try {
    // 1단계: 최적 팔레트 생성 (선택된 영상 트랙 고정)
    // GIF 입력은 장면이 뚝 바뀌는 경우가 많아, diff 모드에서 마지막 장면의 색이 빠지지 않도록 full 사용
    await ffmpeg([...seek, ...overlayArgs, '-filter_complex', `${base},palettegen=max_colors=${colors}:stats_mode=${statsMode}`,
      '-frames:v', '1', '-update', '1', palette]);
    // 2단계: 팔레트를 적용해 임시 GIF 생성 후 성공 시에만 최종 위치로 이동
    await ffmpeg([...seek, ...overlayArgs, '-i', palette,
      '-lavfi', `${graph};[x][${overlay ? 2 : 1}:v]paletteuse=dither=${ditherOpt}:diff_mode=rectangle`,
      '-an', '-loop', '0', tmpGif]);
    const size = fs.statSync(tmpGif).size;
    fs.renameSync(tmpGif, output);
    return size;
  } finally {
    removeFiles([palette, tmpGif]);
  }
}

// 화질·움직임을 덜 해치는 순서의 압축 단계 (0 = 요청한 설정)
// 1) FPS 를 유지한 채 디더링(bayer)·색상 수를 낮추고  2) 그래도 크면 FPS 를 한 단계씩 낮춤
function compressionLadder(initial) {
  const dither = initial.dither === 'none' ? 'none' : 'bayer';
  const ladder = [initial];
  for (const colors of [256, 128, 64]) {
    if (colors > initial.colors || (colors === initial.colors && dither === initial.dither)) continue;
    ladder.push({ fps: initial.fps, colors, dither });
  }
  const { colors } = ladder[ladder.length - 1];
  for (const fps of FPS_STEPS) {
    if (fps < initial.fps) ladder.push({ fps, colors, dither });
  }
  return ladder;
}

// 설정별 상대 용량 추정치 (FPS·색상 수에 대략 비례, bayer 는 조금 더 작음)
function sizeWeight({ fps, colors, dither }) {
  const colorWeight = { 64: 0.7, 128: 0.85, 256: 1 };
  return Math.pow(fps, 0.9) * colorWeight[colors] * (dither === 'sierra2_4a' ? 1 : 0.85);
}

// 다음에 시도할 단계를 고름. over: 용량을 넘은 가장 강한 단계, fit: 목표를 만족한 가장 약한 단계(없으면 -1)
function nextSettings(ladder, over, overBytes, fit, targetBytes, retry) {
  const last = ladder.length - 1;
  if (fit >= 0) {
    // 맞춘 단계와 넘친 단계 사이를 다시 확인해, 필요 이상으로 낮추지 않음
    return fit - over > 1 ? Math.floor((over + fit) / 2) : -1;
  }
  if (over >= last) return -1; // 더 줄일 수 없음
  if (retry === MAX_RETRY) return last;
  const goal = (sizeWeight(ladder[over]) * targetBytes) / overBytes;
  let index = over + 1;
  while (index < last && sizeWeight(ladder[index]) > goal) index += 1;
  return index;
}

// 목표 용량을 넘으면 설정을 낮춰 다시 변환 (모든 시도를 임시 파일에 두고 최선의 결과만 최종 위치로 이동)
async function makeGifWithinTarget(job, initial, targetBytes) {
  const finalOutput = job.output;
  const temps = [];
  const ladder = compressionLadder(initial);
  const encode = async (index) => {
    const output = path.join(TEMP_DIR, `${crypto.randomUUID()}.gif`);
    temps.push(output);
    const bytes = await makeGif({ ...job, output, ...ladder[index] });
    return { index, path: output, bytes, settings: ladder[index] };
  };
  try {
    let smallest = await encode(0);
    let over = smallest; // 용량을 넘은 가장 강한 단계
    let fit = !targetBytes || smallest.bytes <= targetBytes ? smallest : null;
    let retries = 0;

    while (targetBytes && retries < MAX_RETRY) {
      // 목표의 85% 이상을 채웠으면 더 좋은 설정을 찾지 않음
      if (fit && fit.bytes >= targetBytes * 0.85) break;
      const index = fit && fit.index === 0 ? -1
        : nextSettings(ladder, over.index, over.bytes, fit ? fit.index : -1, targetBytes, retries + 1);
      if (index < 0) break;
      retries += 1;
      let result;
      try {
        result = await encode(index);
      } catch (err) {
        // 재압축이 실패해도 앞서 성공한 최선의 결과는 살림
        console.error(`재압축 ${retries}회차 실패, 이전 결과를 사용합니다: ${err.message}`);
        break;
      }
      if (result.bytes < smallest.bytes) smallest = result;
      if (result.bytes <= targetBytes) fit = result;
      else over = result;
    }

    const best = fit || smallest;
    moveFileSync(best.path, finalOutput);
    return { bytes: best.bytes, settings: best.settings, retries };
  } finally {
    removeFiles(temps);
  }
}

// 출력 크기. 'original' 은 보정된 크롭 크기 그대로 (safeCrop 의 너비는 4의 배수라 높이도 짝수)
function outputSize(size, crop) {
  if (size !== 'original') return size.split('x').map(Number);
  const w = Math.min(crop.w, MAX_ORIGINAL_W);
  return [w, (w / 2) * 3];
}

// 카메라 모션 강도 (0.2~2.0, 기본 1.0)
const parseMotionStrength = (value) => clamp(num(value, 1), STRENGTH_MIN, STRENGTH_MAX);

const invalidOption = (message) => Object.assign(new Error(message), { status: 400 });
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// 효과 영역 {x,y,w,h}: 크롭 영역 대비 비율(0~1). 밖으로 나간 부분은 잘라냄. 형식이 잘못되면 400
function parseEffectRegion(region) {
  if (!isObject(region) || !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(region[k]))) {
    throw invalidOption('효과 영역 설정이 올바르지 않습니다.');
  }
  const round = (v) => Math.round(clamp(v, 0, 1) * 10000) / 10000;
  const x = round(region.x);
  const y = round(region.y);
  const w = round(round(region.x + region.w) - x);
  const h = round(round(region.y + region.h) - y);
  if (w < 0.01 || h < 0.01) throw invalidOption('효과 영역이 크롭 영역 밖이거나 너무 작습니다.');
  return { x, y, w, h };
}

// 효과별 강도 · 효과 영역 검사. 형식이 잘못되면 400
function parseFxOptions(body, effects) {
  const rawStrengths = body.effectStrengths ?? {};
  if (!isObject(rawStrengths)) throw invalidOption('효과별 강도 설정이 올바르지 않습니다.');
  const effectStrengths = {};
  for (const name of effects) {
    const value = rawStrengths[name];
    if (Number.isFinite(value)) effectStrengths[name] = clamp(value, STRENGTH_MIN, STRENGTH_MAX);
  }

  // 공통 영역. null 이면 전체 적용
  const region = body.effectRegion ?? null;
  const effectRegion = region === null ? null : parseEffectRegion(region);

  // 효과별 개별 영역. 알 수 없는 효과 이름은 거부하고, 선택하지 않은 효과의 영역은 버림
  const rawRegions = body.effectRegions ?? {};
  if (!isObject(rawRegions)) throw invalidOption('효과별 영역 설정이 올바르지 않습니다.');
  const effectRegions = {};
  for (const [name, value] of Object.entries(rawRegions)) {
    if (!EFFECTS.includes(name)) throw invalidOption('효과별 영역 설정이 올바르지 않습니다.');
    const parsed = parseEffectRegion(value);
    if (effects.includes(name)) effectRegions[name] = parsed;
  }
  return { effectStrengths, effectRegion, effectRegions };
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

// ---------- 제목 / 로고 오버레이 ----------
// 요청의 overlay 설정을 검사. 제목도 로고도 없으면 null
function parseOverlay(input) {
  const text = Array.from(String(input?.text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim())
    .slice(0, MAX_TITLE).join('');
  const logoId = input?.logoId || null;
  const logo = logoId ? findImage(logoId) : null;
  if (logoId && !logo) {
    const err = new Error('로고 이미지를 찾을 수 없습니다. 다시 업로드해 주세요.');
    err.status = 404;
    throw err;
  }
  if (!text && !logo) return null;
  const hex = (value, fallback) => (/^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback);
  // textPosition 은 v1.10 까지 쓰던 이름
  const titlePosition = pick(input.titlePosition ?? input.textPosition, POSITIONS, 'bottom');
  return {
    logo,
    params: {
      text,
      titlePosition,
      // 제목 중심 좌표 (출력 너비·높이 대비 0~1)
      ...(titlePosition === 'custom' ? {
        titleX: clamp(num(input.titleX, 0.5), 0, 1),
        titleY: clamp(num(input.titleY, 0.85), 0, 1),
      } : {}),
      fontSize: Math.round(clamp(num(input.fontSize, 36), 20, 72)),
      textColor: hex(input.textColor, '#ffffff'),
      strokeColor: hex(input.strokeColor, '#000000'),
      logoPosition: pick(input.logoPosition, LOGO_POSITIONS, 'top'),
      logoWidth: Math.round(clamp(num(input.logoWidth, 70), 20, 95)),
    },
  };
}

// 출력 해상도의 투명 PNG 1장을 만듦. 파일은 호출한 쪽이 tempFiles 로 정리
async function renderOverlay(overlay, width, height, tempFiles) {
  if (!overlay) return null;
  const output = path.join(TEMP_DIR, `${crypto.randomUUID()}_overlay.png`);
  tempFiles.push(output);
  await python(OVERLAY_SCRIPT, ['--output', output, '--width', String(width), '--height', String(height),
    '--params', JSON.stringify(overlay.params), ...(overlay.logo ? ['--logo', overlay.logo] : [])], '제목/로고 합성 실패');
  return output;
}

// ---------- 네트워크 ----------
const isTailscaleIp = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  return net.isIPv4(ip) && a === 100 && b >= 64 && b <= 127;
};
const isLanIp = (ip) => {
  const [a, b] = ip.split('.').map(Number);
  return net.isIPv4(ip) && (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31));
};
const VIRTUAL_ADAPTER_RE = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|docker/i;

// 휴대폰에서 접속할 주소. 원격 모드가 아니면 접속할 수 없으므로 비움
function remoteUrls() {
  const lanUrls = [];
  const tailscaleUrls = [];
  if (ALLOW_REMOTE) {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const { address, family, internal } of list || []) {
        if (internal || (family !== 'IPv4' && family !== 4)) continue;
        const url = `http://${address}:${PORT}`;
        if (isTailscaleIp(address)) tailscaleUrls.push(url);
        else if (isLanIp(address) && !VIRTUAL_ADAPTER_RE.test(name)) lanUrls.push(url);
      }
    }
  }
  return { lanUrls, tailscaleUrls };
}

// ---------- 웹 서버 ----------
const app = express();

// 다른 웹사이트가 이 로컬 서버를 몰래 호출하지 못하도록 차단
const LOCAL_HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
function isAllowedHost(host) {
  if (LOCAL_HOSTS.includes(host)) return true;
  if (!ALLOW_REMOTE || typeof host !== 'string' || !host.endsWith(`:${PORT}`)) return false;
  const name = host.slice(0, -`:${PORT}`.length).toLowerCase();
  return isLanIp(name) || isTailscaleIp(name) || /^([a-z0-9-]+\.)+ts\.net$/.test(name);
}
// Host 헤더는 꾸밀 수 있으므로, 원격 모드에서는 접속한 쪽의 IP 도 사설망 / Tailscale 인지 확인
function isAllowedClient(address = '') {
  const ip = address.replace(/^::ffff:/, '');
  return ip === '::1' || ip.startsWith('127.') || isLanIp(ip) || isTailscaleIp(ip);
}
app.use((req, res, next) => {
  const { origin, host } = req.headers;
  // Origin 은 접속한 주소와 같아야 함 (localhost ↔ 127.0.0.1 은 서로 허용)
  const originOk = !origin || origin === `http://${host}`
    || (LOCAL_HOSTS.includes(host) && LOCAL_HOSTS.some((h) => origin === `http://${h}`));
  if (!isAllowedClient(req.socket.remoteAddress) || !isAllowedHost(host) || !originOk) {
    return res.status(403).json({ error: '허용되지 않은 접근입니다.' });
  }
  next();
});

app.use(express.json({ limit: '100kb' }));
// 업데이트 후 브라우저가 구버전 화면/스크립트를 캐시에서 꺼내지 않도록 캐시 차단
app.use(express.static(path.join(ROOT, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => { res.setHeader('Cache-Control', 'no-store'); },
}));

// 변환 중에는 업데이트(재시작)를 막고, 업데이트 중에는 새 변환을 거절
let activeJobs = 0;
app.use(['/api/convert', '/api/motion'], (req, res, next) => {
  if (updating) return res.status(503).json({ error: '업데이트가 진행 중입니다. 잠시 후 다시 시도해 주세요.' });
  activeJobs++;
  let done = false;
  const release = () => {
    if (!done) {
      done = true;
      activeJobs = Math.max(0, activeJobs - 1);
    }
  };
  res.once('finish', release);
  res.once('close', release);
  next();
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    // 한글 파일명 문제를 피하려고 UUID 로 저장
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: MAX_UPLOAD, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = ALLOWED_EXT.includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('MP4, WebM, MOV, GIF 파일만 업로드할 수 있습니다.'), ok);
  },
});

// 재시작 대기 폴링용 초경량 즉시 응답 (Python 환경 검사 대기 없이 즉시 반환)
app.get('/api/ping', (req, res) => {
  res.json({ ok: true, app: 'novelpia-gif-maker', version: CURRENT_VERSION });
});

app.get('/api/health', async (req, res) => {
  const [py, gpu] = await Promise.all([pythonInfo, gpuInfo]);
  res.json({
    ok: true,
    app: 'novelpia-gif-maker',
    version: CURRENT_VERSION,
    cpuCores: os.cpus().length,
    ramGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    gpu,
    ...py,
    localClient: isLocalClient(req),
    remoteEnabled: ALLOW_REMOTE,
    ...remoteUrls(),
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
    // GIF 는 <video> 로 탐색할 수 없으므로 항상 생성
    const gif = meta.codec === 'gif' || path.extname(req.file.filename) === '.gif';
    const playable = !gif && meta.videoCount === 1
      && ['h264', 'vp8', 'vp9', 'av1'].includes(meta.codec)
      && ['yuv420p', 'yuvj420p'].includes(meta.pixFmt);
    if (!playable) {
      await ffmpeg(['-i', req.file.path, '-map', `0:${meta.streamIndex}`,
        '-vf', [...(gif ? [...GIF_FLATTEN, 'fps=50'] : []), 'scale=trunc(iw/2)*2:trunc(ih/2)*2', 'format=yuv420p'].join(','),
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
    // 0.1초보다 짧은 GIF 는 전체 길이를 최소 구간으로 인정
    const minMs = Math.min(100, Math.max(10, Math.round(duration * 1000)));
    if (!Number.isFinite(endMs) || endMs - startMs < minMs) {
      return res.status(400).json({ error: `구간이 올바르지 않습니다. 끝 시간은 시작 시간보다 ${minMs / 1000}초 이상 뒤여야 합니다.` });
    }
    const start = startMs / 1000;
    const end = endMs / 1000;

    const { targetMB, settings: requested } = gifOptions(body);
    const crop = safeCrop(body.crop, meta.width, meta.height);
    const [outW, outH] = outputSize(pick(body.size, SIZE_LIST, '400x600'), crop);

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

    // 영상 연출 (선택). 아무것도 고르지 않으면 기존 변환 경로를 그대로 사용
    const motion = body.motion ?? 'none';
    const rawEffects = body.effects ?? [];
    const intensity = body.intensity ?? 'medium';
    if (!MOTIONS.includes(motion) || !Array.isArray(rawEffects) || !rawEffects.every((e) => EFFECTS.includes(e))
      || !INTENSITIES.includes(intensity)) {
      return res.status(400).json({ error: '모션 설정이 올바르지 않습니다.' });
    }
    const effects = [...new Set(rawEffects)];
    const { effectStrengths, effectRegion, effectRegions } = parseFxOptions(body, effects);
    const motionStrength = parseMotionStrength(body.motionStrength);
    const hasVideoFx = motion !== 'none' || effects.length > 0;

    const color = parseColor(body.color);
    const overlayOptions = parseOverlay(body.overlay);
    const boomerang = body.boomerang === true;
    const length = (endMs - startMs) / 1000;
    if (boomerang && length * requested.fps * outW * outH * 3 > MAX_BOOMERANG_BYTES) {
      return res.status(400).json({ error: '왕복 루프로 만들기에는 구간이 너무 깁니다. 구간·해상도·FPS 를 낮춰 주세요.' });
    }

    const filename = outputName('gif');
    const output = path.join(getOutputDir(), filename);
    const targetBytes = targetMB * 1024 * 1024;
    const gif = meta.codec === 'gif';
    const overlay = await renderOverlay(overlayOptions, outW, outH, tempFiles);
    let job = { input, gif, streamIndex: meta.streamIndex, output, start, end, length, delogos, crop, outW, outH, boomerang, color, overlay };

    // AI 복원은 한 번만 하고, 재압축은 복원된 clean.mp4 를 재사용
    if (aiBoxes.length) {
      const stage = path.join(TEMP_DIR, `${crypto.randomUUID()}_stage1.mp4`);
      const clean = path.join(TEMP_DIR, `${crypto.randomUUID()}_clean.mp4`);
      tempFiles.push(stage, clean);
      await makeStage({ ...job, output: stage, fps: requested.fps });
      await inpaint(stage, clean, mode, aiBoxes);
      removeFiles([stage]); // 이미 소비한 중간 파일 즉시 정리
      job = { ...job, input: clean, prepared: true };
    }
    // 카메라 모션·효과도 한 번만 합성하고, 재압축은 fx.mp4 를 재사용
    if (hasVideoFx) {
      let source = job.input;
      if (!job.prepared) {
        source = path.join(TEMP_DIR, `${crypto.randomUUID()}_stage.mp4`);
        tempFiles.push(source);
        await makeStage({ ...job, output: source, fps: requested.fps });
      }
      const fx = path.join(TEMP_DIR, `${crypto.randomUUID()}_fx.mp4`);
      tempFiles.push(fx);
      await python(MOTION_SCRIPT, ['apply-video', '--input', source, '--output', fx,
        '--params', JSON.stringify({ motion, motionStrength, effects, intensity, effectStrengths, effectRegion, effectRegions })], '영상 연출 실패');
      removeFiles([source]); // 이미 소비한 입력 중간 파일 즉시 정리
      job = { ...job, input: fx, prepared: true };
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
      motion,
      motionStrength,
      effects,
      intensity,
      effectStrengths,
      effectRegion,
      effectRegions,
      colorAdjusted: Boolean(color),
      overlayApplied: Boolean(overlay),
    });
  } catch (err) {
    console.error(err.message);
    res.status(err.status || 500).json({ error: err.message });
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
    // 회전 정보 적용 + PNG 로 통일 (화면 좌표와 처리 좌표를 일치시킴). 타이틀 로고는 투명도 유지
    const out = await python(MOTION_SCRIPT, ['normalize', '--input', req.file.path, '--output', imagePath(id),
      ...(req.query.purpose === 'logo' ? ['--keep-alpha'] : [])], '이미지 처리 실패');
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
    const uniqueEffects = [...new Set(effects)];
    const { effectStrengths, effectRegion, effectRegions } = parseFxOptions(body, uniqueEffects);
    const motionStrength = parseMotionStrength(body.motionStrength);
    const { targetMB, settings: requested } = gifOptions(body);

    // PNG 헤더(IHDR)에서 원본 크기를 읽어 크롭을 보정
    const header = Buffer.alloc(24);
    const fd = fs.openSync(input, 'r');
    try { fs.readSync(fd, header, 0, 24, 0); } finally { fs.closeSync(fd); }
    const crop = safeCrop(body.crop, header.readUInt32BE(16), header.readUInt32BE(20));
    const [width, height] = outputSize(pick(body.size, SIZE_LIST, '400x600'), crop);

    const color = parseColor(body.color);
    const overlayOptions = parseOverlay(body.overlay);

    const filename = outputName(format);
    const output = path.join(getOutputDir(), filename);
    const fps = format === 'mp4' ? Math.max(MP4_FPS, requested.fps) : requested.fps;
    const rendered = path.join(TEMP_DIR, `${crypto.randomUUID()}_motion.mp4`);
    tempFiles.push(rendered);
    const params = { crop, width, height, fps, duration, motion, motionStrength, effects: uniqueEffects, intensity, effectStrengths, effectRegion, effectRegions, color };
    const overlay = await renderOverlay(overlayOptions, width, height, tempFiles);
    await python(MOTION_SCRIPT, ['render', '--input', input, '--output', rendered,
      '--params', JSON.stringify(params), ...(format === 'gif' ? ['--lossless'] : []),
      ...(endInput ? ['--end-input', endInput, '--transition', transition] : []),
      ...(overlay ? ['--overlay', overlay] : [])], '모션 생성 실패');

    const result = {
      filename,
      url: `/api/output/${filename}`,
      downloadUrl: `/api/download/${filename}`,
      format,
      width,
      height,
      duration,
      motion,
      motionStrength,
      effects: params.effects,
      intensity,
      effectStrengths,
      effectRegion,
      effectRegions,
      crop,
      transition: endInput ? transition : null,
      colorAdjusted: Boolean(color),
      overlayApplied: Boolean(overlay),
    };
    if (format === 'mp4') {
      moveFileSync(rendered, output);
      return res.json({ ...result, fps, bytes: fs.statSync(output).size });
    }
    const targetBytes = targetMB * 1024 * 1024;
    const { bytes, settings, retries } = await makeGifWithinTarget(
      { input: rendered, output, prepared: true, staticOverlay: Boolean(overlay) }, requested, targetBytes);
    res.json({ ...result, bytes, requested, settings, retries, targetMB, targetMet: !targetBytes || bytes <= targetBytes });
  } catch (err) {
    console.error(err.message);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    removeFiles(tempFiles);
  }
});

// ---------- 저장 폴더 설정 (로컬 PC 접속 전용) ----------
function isLocalClient(req) {
  const ip = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1';
}

app.get('/api/settings/output-dir', (req, res) => {
  const outputDir = getOutputDir();
  res.json({
    outputDir,
    defaultOutputDir: DEFAULT_OUTPUT_DIR,
    isDefault: path.resolve(outputDir) === path.resolve(DEFAULT_OUTPUT_DIR),
    canChange: isLocalClient(req) && process.platform === 'win32',
  });
});

app.post('/api/settings/output-dir', (req, res) => {
  if (!isLocalClient(req)) return res.status(403).json({ error: '저장 폴더 변경은 PC 에서 직접 접속했을 때만 가능합니다.' });
  const body = req.body || {};
  if (body.reset) {
    saveLocalConfig({ outputDir: null });
    return res.json({ outputDir: getOutputDir(), isDefault: true });
  }
  const raw = typeof body.path === 'string' ? body.path.trim() : '';
  if (!raw) return res.status(400).json({ error: '폴더 경로를 입력해 주세요.' });
  const resolved = path.resolve(raw);
  try {
    fs.mkdirSync(resolved, { recursive: true });
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch {
    return res.status(400).json({ error: '해당 폴더에 저장할 수 없습니다. 경로와 권한을 확인해 주세요.' });
  }
  try {
    saveLocalConfig({ outputDir: resolved });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ error: '설정을 저장할 수 없습니다.' });
  }
  res.json({ outputDir: resolved, isDefault: resolved === path.resolve(DEFAULT_OUTPUT_DIR) });
});

app.post('/api/settings/pick-output-dir', (req, res) => {
  if (!isLocalClient(req)) return res.status(403).json({ error: '폴더 선택은 PC 에서 직접 접속했을 때만 가능합니다.' });
  if (process.platform !== 'win32') return res.status(400).json({ error: 'Windows 에서만 지원합니다.' });
  // 경로에 특수문자/따옴표가 있어도 안전하도록 환경변수로 전달
  const psScript = 'Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = "노벨GIF 저장 폴더를 선택하세요"; if ($env:INIT_DIR) { $f.SelectedPath = $env:INIT_DIR }; $f.ShowNewFolderButton = $true; if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $f.SelectedPath }';
  execFile('powershell', ['-NoProfile', '-STA', '-Command', psScript],
    { windowsHide: false, timeout: 120000, env: { ...process.env, INIT_DIR: getOutputDir() } },
    (err, stdout) => {
      if (err) return res.status(500).json({ error: '폴더 선택 창을 열지 못했습니다.' });
      const picked = stdout.trim();
      if (!picked) return res.json({ cancelled: true, outputDir: getOutputDir() });
      const resolved = path.resolve(picked);
      try {
        fs.mkdirSync(resolved, { recursive: true });
        fs.accessSync(resolved, fs.constants.W_OK);
        saveLocalConfig({ outputDir: resolved });
      } catch (saveErr) {
        console.error(saveErr.message);
        return res.status(400).json({ error: '선택한 폴더에 저장할 수 없습니다.' });
      }
      res.json({ cancelled: false, outputDir: resolved, isDefault: resolved === path.resolve(DEFAULT_OUTPUT_DIR) });
    });
});

// ---------- 최근 만든 표지 ----------
app.get('/api/history', (req, res) => {
  const dir = getOutputDir();
  const items = [];
  for (const filename of fs.readdirSync(dir)) {
    if (!OUTPUT_RE.test(filename)) continue;
    try {
      const stat = fs.statSync(path.join(dir, filename));
      if (!stat.isFile()) continue;
      items.push({
        filename,
        url: `/api/output/${filename}`,
        downloadUrl: `/api/download/${filename}`,
        bytes: stat.size,
        mtimeMs: stat.mtimeMs,
        type: path.extname(filename).slice(1),
      });
    } catch { /* 방금 지워진 파일은 건너뜀 */ }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  res.json({ items: items.slice(0, HISTORY_LIMIT), outputDir: dir });
});

// 저장된 표지 1개의 상세 정보 (상단 결과 뷰어용)
app.get('/api/output-info/:filename', async (req, res) => {
  const { filename } = req.params;
  if (!OUTPUT_RE.test(filename)) return res.status(404).json({ error: '파일이 없습니다.' });
  const file = path.join(getOutputDir(), filename);
  let stat;
  try { stat = fs.statSync(file); } catch { return res.status(404).json({ error: '파일이 없습니다.' }); }
  if (!stat.isFile()) return res.status(404).json({ error: '파일이 없습니다.' });
  try {
    const info = await ffprobe(file, ['-count_packets']);
    const v = (info.streams || []).find((s) => s.codec_type === 'video');
    if (!v) throw new Error('영상 정보를 읽지 못했습니다.');
    const frames = Number(v.nb_read_packets) || Number(v.nb_frames) || 0;
    const duration = parseFloat(v.duration) || parseFloat(info.format?.duration) || 0;
    const fps = duration && frames ? frames / duration : parseRate(v.avg_frame_rate);
    res.json({
      filename,
      url: `/api/output/${filename}`,
      downloadUrl: `/api/download/${filename}`,
      type: path.extname(filename).slice(1),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      width: v.width,
      height: v.height,
      duration: Math.round(duration * 1000) / 1000,
      fps: Math.round(fps * 100) / 100,
      frames,
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/output/:filename', (req, res) => {
  if (!isLocalClient(req)) return res.status(403).json({ error: '파일 삭제는 PC 에서 직접 접속했을 때만 가능합니다.' });
  const { filename } = req.params;
  if (!OUTPUT_RE.test(filename)) return res.status(404).json({ error: '파일이 없습니다.' });
  try {
    fs.unlinkSync(path.join(getOutputDir(), filename));
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: '파일이 없습니다.' });
    console.error(err.message);
    return res.status(500).json({ error: '파일을 삭제할 수 없습니다. 다른 프로그램에서 사용 중인지 확인하세요.' });
  }
  res.json({ ok: true });
});

function sendOutput(req, res, download) {
  const { filename } = req.params;
  const file = path.join(getOutputDir(), filename);
  if (!OUTPUT_RE.test(filename) || !fs.existsSync(file)) return res.status(404).json({ error: '파일이 없습니다.' });
  if (download) res.download(file, filename, { dotfiles: 'allow' });
  else res.sendFile(file, { dotfiles: 'allow' });
}
app.get('/api/output/:filename', (req, res) => sendOutput(req, res, false));
app.get('/api/download/:filename', (req, res) => sendOutput(req, res, true));

// 앱 창에서 일반 웹 브라우저로도 열 수 있게 (PC 화면에 창이 뜨므로 로컬 접속 전용)
app.post('/api/open-browser', (req, res) => {
  if (!isLocalClient(req)) return res.status(403).json({ error: '브라우저 열기는 PC 에서 직접 접속했을 때만 가능합니다.' });
  if (process.platform !== 'win32') return res.status(400).json({ error: 'Windows 에서만 지원합니다.' });
  openDefaultBrowser((err) => {
    if (err) return res.status(500).json({ error: '웹 브라우저를 열 수 없습니다.' });
    res.json({ ok: true });
  });
});

app.post('/api/open-output', (req, res) => {
  if (process.platform !== 'win32') return res.status(400).json({ error: 'Windows 에서만 지원합니다.' });
  const child = spawn('explorer', [getOutputDir()], { detached: true, stdio: 'ignore' });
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

// ---------- 자동 업데이트 ----------
const GITHUB_REPO = 'Gregory343/novelpia-gif-maker';
const RAW_BASE = `https://raw.githubusercontent.com/${GITHUB_REPO}/main`;
const ZIP_URL = `https://github.com/${GITHUB_REPO}/archive/refs/heads/main.zip`;
const ZIP_HOSTS = ['github.com', 'codeload.github.com', 'objects.githubusercontent.com'];
const MAX_ZIP = 50 * 1024 * 1024;
const CHECK_CACHE_MS = 10 * 60 * 1000;
const RESTART_EXIT_CODE = 75; // 실행하기.bat 이 이 코드를 받으면 이전 창을 조용히 닫음
const UPDATER_SCRIPT = path.join(ROOT, 'updater.py');
let checkCache = null; // { time, latest, changelog }
let updating = false;

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v));
  return m ? m.slice(1).map(Number) : null;
}

// a 가 b 보다 새로우면 양수
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// CHANGELOG 에서 현재 버전보다 새로운 섹션들(없으면 최신 버전 섹션)만 추림
function extractNotes(changelog, latest) {
  const sections = changelog.replace(/\r\n/g, '\n').split(/^(?=## )/m)
    .map((text) => ({ version: /^## +v?(\d+\.\d+\.\d+)/.exec(text)?.[1], text: text.trim() }))
    .filter((s) => s.version && compareVersions(s.version, latest) <= 0);
  let picked = sections.filter((s) => compareVersions(s.version, CURRENT_VERSION) > 0);
  if (!picked.length) picked = sections.filter((s) => s.version === latest);
  return picked.map((s) => s.text).join('\n\n').slice(0, 20000);
}

const MAX_RAW_TEXT = 2 * 1024 * 1024;
async function fetchRaw(name) {
  const res = await fetch(`${RAW_BASE}/${name}`, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_RAW_TEXT) throw new Error(`${name}: 응답 크기 초과`);
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RAW_TEXT) throw new Error(`${name}: 응답 크기 초과`);
  return text;
}

app.get('/api/update/check', async (req, res) => {
  const isLocal = isLocalClient(req);
  const base = { currentVersion: CURRENT_VERSION, canUpdate: isLocal };
  try {
    // 원격 클라이언트는 캐시 강제 우회(?force=1) 불가
    const force = isLocal && req.query.force === '1';
    if (force || !checkCache || Date.now() - checkCache.time > CHECK_CACHE_MS) {
      const latest = JSON.parse((await fetchRaw('package.json')).replace(/^\uFEFF/, '')).version;
      if (!parseVersion(latest)) throw new Error('원격 버전 형식 오류');
      checkCache = { time: Date.now(), latest, changelog: null };
    }
    const cache = checkCache;
    const hasUpdate = compareVersions(cache.latest, CURRENT_VERSION) > 0;
    let notes = '';
    if (hasUpdate || req.query.notes === '1') {
      // 변경 내역을 못 받아도 새 버전 알림은 유지
      cache.changelog ??= await fetchRaw('CHANGELOG.md').catch(() => null);
      if (cache.changelog) notes = extractNotes(cache.changelog, cache.latest);
    }
    res.json({ ...base, checked: true, latestVersion: cache.latest, hasUpdate, notes });
  } catch (err) {
    console.error(`업데이트 확인 실패: ${err.message}`);
    res.json({ ...base, checked: false, hasUpdate: false, error: '업데이트 서버에 연결할 수 없습니다.' });
  }
});

// 사용자에게 그대로 보여줄 수 있는 업데이트 오류
const updateError = (message, status = 500) => Object.assign(new Error(message), { status, expose: true });

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd: ROOT, windowsHide: true, timeout: 120000, maxBuffer: 10 * 1024 * 1024, ...options },
      (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout.trim())));
  });
}
const git = (...args) => run('git', args, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

async function downloadZip(dest) {
  const signal = AbortSignal.timeout(120000);
  let url = ZIP_URL;
  let response;
  for (let hop = 0; ; hop++) {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' || !ZIP_HOSTS.includes(hostname)) throw updateError('신뢰할 수 없는 다운로드 주소라 중단했습니다.');
    response = await fetch(url, { redirect: 'manual', signal });
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get('location');
    if (!location || hop >= 4) throw updateError('다운로드 주소를 따라갈 수 없습니다.');
    url = new URL(location, url).href;
  }
  if (!response.ok) throw updateError(`다운로드에 실패했습니다. (HTTP ${response.status})`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_ZIP) throw updateError('업데이트 파일이 50MB 를 넘어 중단했습니다.');
    chunks.push(chunk);
  }
  fs.writeFileSync(dest, Buffer.concat(chunks));
}

async function checkSyntax(dir) {
  const publicDir = path.join(dir, 'public');
  const files = [path.join(dir, 'server.js'),
    ...fs.readdirSync(publicDir).filter((f) => f.endsWith('.js')).map((f) => path.join(publicDir, f))];
  try {
    for (const file of files) await run(process.execPath, ['--check', file]);
  } catch (err) {
    console.error(err.stderr || err.message);
    throw updateError('새 버전 파일이 손상되어 적용하지 않았습니다.');
  }
}

function readPackage() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
}

// 새 버전이 다른 패키지를 요구할 때만 설치
async function installDependencies(before) {
  if (JSON.stringify(before.dependencies) === JSON.stringify(readPackage().dependencies)) return;
  const args = ['install', '--no-save', '--omit=dev', '--no-audit', '--no-fund'];
  try {
    if (process.platform === 'win32') await run('cmd.exe', ['/d', '/c', 'npm', ...args], { timeout: 300000 });
    else await run('npm', args, { timeout: 300000 });
  } catch (err) {
    console.error(err.stderr || err.message);
    throw updateError('새 버전에 필요한 패키지를 설치하지 못해 이전 버전으로 되돌렸습니다. ZIP 을 새로 받아 설치해 주세요.');
  }
}

async function updateWithGit() {
  try {
    await git('--version');
  } catch {
    throw updateError('Git 으로 받은 폴더인데 git 명령을 찾을 수 없습니다. Git 을 설치한 뒤 다시 시도해 주세요.', 409);
  }
  if (await git('branch', '--show-current') !== 'main') {
    throw updateError('main 브랜치가 아니어서 자동 업데이트를 하지 않았습니다.', 409);
  }
  if (await git('status', '--porcelain')) {
    throw updateError('저장하지 않은(커밋하지 않은) 로컬 변경이 있어 덮어쓰지 않았습니다. 변경 내용을 커밋하거나 보관(git stash)한 뒤 다시 시도해 주세요.', 409);
  }
  const before = readPackage();
  const head = await git('rev-parse', 'HEAD');
  try {
    await git('pull', '--ff-only', 'origin', 'main');
  } catch (err) {
    console.error(err.stderr || err.message);
    throw updateError('git pull 에 실패했습니다. 인터넷 연결을 확인하거나 터미널에서 직접 실행해 주세요.');
  }
  try {
    await checkSyntax(ROOT);
    await installDependencies(before);
  } catch (err) {
    await git('reset', '--keep', head);
    throw err;
  }
  return await git('rev-parse', 'HEAD') !== head;
}

async function updateWithZip() {
  const work = fs.mkdtempSync(path.join(TEMP_DIR, 'update-'));
  const zip = path.join(work, 'main.zip');
  const stage = path.join(work, 'stage');
  const backup = path.join(work, 'backup');
  const helper = async (...args) => JSON.parse(await python(UPDATER_SCRIPT, args, '업데이트 적용 실패')
    .catch((err) => { throw updateError(err.message); }));
  let keepBackup = false;
  try {
    await downloadZip(zip);
    const { version } = await helper('extract', '--zip', zip, '--stage', stage);
    if (compareVersions(version, CURRENT_VERSION) <= 0) return false; // 같은 버전·구버전으로는 덮어쓰지 않음
    await checkSyntax(stage);
    const before = readPackage();
    keepBackup = true; // 파일 교체 시작 전부터 백업 보존 상태로 전환
    await helper('apply', '--stage', stage, '--dest', ROOT, '--backup', backup);
    try {
      await installDependencies(before);
    } catch (err) {
      await helper('rollback', '--dest', ROOT, '--backup', backup);
      keepBackup = false;
      throw err;
    }
    keepBackup = false;
    return true;
  } finally {
    if (!keepBackup) fs.rmSync(work, { recursive: true, force: true });
    else console.error(`업데이트 백업이 보존되었습니다: ${backup}`);
  }
}

// 이 서버가 종료되면 같은 포트·설정으로 새 서버를 띄우는 분리 프로세스
const RESTART_HELPER = `
const { spawn } = require('child_process');
const net = require('net');
const port = Number(process.env.PORT);
let tries = 0;
function start() {
  const options = { cwd: process.env.NOVELGIF_ROOT, detached: true, stdio: 'ignore' };
  const child = process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/c', 'start', '노벨 GIF', process.execPath, 'server.js'], options)
    : spawn(process.execPath, ['server.js'], options);
  child.unref();
}
function waitForExit() {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('connect', () => { socket.destroy(); if (++tries < 50) setTimeout(waitForExit, 200); });
  socket.on('error', start);
}
setTimeout(waitForExit, 900);
`;

function restartServer() {
  spawn(process.execPath, ['-e', RESTART_HELPER], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PORT: String(PORT), ALLOW_REMOTE: ALLOW_REMOTE ? '1' : '0', OPEN_BROWSER: '0', NOVELGIF_ROOT: ROOT },
  }).unref();
  setTimeout(() => process.exit(RESTART_EXIT_CODE), 700);
}

app.post('/api/update/apply', async (req, res) => {
  if (!isLocalClient(req)) return res.status(403).json({ error: '업데이트는 PC 에서 직접 접속했을 때만 가능합니다.' });
  if (updating) return res.status(409).json({ error: '이미 업데이트 중입니다.' });
  if (activeJobs > 0) return res.status(409).json({ error: '변환 작업이 끝난 뒤 업데이트해 주세요.' });
  updating = true;
  let restarting = false;
  try {
    restarting = fs.existsSync(path.join(ROOT, '.git')) ? await updateWithGit() : await updateWithZip();
    checkCache = null;
    res.json({ ok: true, updatedTo: readPackage().version, restarting });
    if (restarting) restartServer();
  } catch (err) {
    console.error(`업데이트 실패: ${err.message}`);
    res.status(err.status || 500).json({ error: err.expose ? err.message : '업데이트에 실패했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.' });
  } finally {
    updating = restarting; // 재시작 대기 중에는 계속 잠금
  }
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

// 분리 프로세스로 실행. done 은 실행 성공(null) 또는 실패(Error)를 한 번 알림
function launch(command, args, done = () => {}) {
  let settled = false;
  const finish = (err) => {
    if (settled) return;
    settled = true;
    if (err) console.error(`실행 실패: ${err.message}`);
    done(err);
  };
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', finish);
    child.once('exit', (code) => {
      if (code && code !== 0) finish(new Error(`종료 코드 ${code}`));
      else finish(null);
    });
    child.once('spawn', () => {
      // 초기 즉시 오류(300ms 이내 비정상 종료)가 없으면 성공 처리
      setTimeout(() => finish(null), 300).unref();
    });
    child.unref();
  } catch (err) {
    finish(err);
  }
}

// 일반 기본 웹 브라우저로 열기 (cmd /c start 의 실제 종료 코드 확인)
function openDefaultBrowser(done = () => {}) {
  execFile('cmd', ['/c', 'start', '', `http://localhost:${PORT}`], { windowsHide: true, timeout: 10000 }, (err) => {
    if (err) console.error(`브라우저 열기 실패: ${err.message}`);
    done(err || null);
  });
}

// 앱 창 모드를 지원하는 Edge → Chrome 순으로 실행 파일을 찾음
function findAppBrowser() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  for (const relative of [['Microsoft', 'Edge', 'Application', 'msedge.exe'], ['Google', 'Chrome', 'Application', 'chrome.exe']]) {
    const found = roots.map((root) => path.join(root, ...relative)).find((file) => fs.existsSync(file));
    if (found) return found;
  }
  return null;
}

// 주소창·탭이 없는 전용 창으로 열기. Edge/Chrome 이 없거나 실행에 실패하면 일반 브라우저
function openAppWindow() {
  if (process.env.OPEN_BROWSER !== '1' || process.platform !== 'win32') return;
  const exe = findAppBrowser();
  if (!exe) return openDefaultBrowser();
  launch(exe, [`--app=http://localhost:${PORT}`, '--window-size=1360,900'], (err) => { if (err) openDefaultBrowser(); });
}

// 서버 콘솔에서 Enter 를 누르면 일반 브라우저로 열기
function listenForEnter() {
  if (!process.stdin.isTTY || process.platform !== 'win32') return false;
  process.stdin.on('data', (data) => {
    if (/[\r\n]/.test(String(data))) openDefaultBrowser();
  });
  process.stdin.on('error', () => { /* 콘솔이 닫히는 경우는 무시 */ });
  return true;
}

function checkExistingAppAndOpen() {
  fetch(`http://127.0.0.1:${PORT}/api/health`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data?.app === 'novelpia-gif-maker') openAppWindow();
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
  console.log(`노벨GIF 실행 중: http://localhost:${PORT}`);
  if (ALLOW_REMOTE) {
    const { lanUrls, tailscaleUrls } = remoteUrls();
    console.log('\n======== 📱 모바일 접속 주소 ========');
    console.log(`  집 와이파이 : ${lanUrls.join('  ') || '(찾지 못함)'}`);
    console.log(`  Tailscale   : ${tailscaleUrls.join('  ') || '(찾지 못함 - Tailscale 설치·로그인 후 다시 실행)'}`);
    console.log('  ※ 비밀번호가 없습니다. 공용 와이파이에서는 원격 모드를 켜지 마세요.');
    console.log('=====================================\n');
  }
  console.log(listenForEnter()
    ? '엔터(Enter)를 누르면 웹 브라우저로 엽니다. 종료하려면 창을 닫거나 Ctrl+C 를 누르세요.'
    : '종료하려면 이 창을 닫거나 Ctrl+C 를 누르세요.');
  openAppWindow();
});
