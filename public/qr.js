// 작은 QR 코드 생성기 (바이트 모드, 오류 정정 M, 버전 1~10 = 최대 213바이트). 접속 주소 표시용
(() => {
  // 버전별 [블록당 정정 코드워드, 블록1 개수, 블록1 데이터, 블록2 개수, 블록2 데이터]
  const BLOCKS = [
    [10, 1, 16], [16, 1, 28], [26, 1, 44], [18, 2, 32], [24, 2, 43],
    [16, 4, 27], [18, 4, 31], [22, 2, 38, 2, 39], [22, 3, 36, 2, 37], [26, 4, 43, 1, 44],
  ];
  const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

  // GF(256) 곱셈 (원시 다항식 0x11D)
  const EXP = [];
  const LOG = [];
  for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

  // 리드-솔로몬 정정 코드워드
  function errorCodes(data, count) {
    let gen = [1];
    for (let i = 0; i < count; i++) {
      const next = [...gen, 0];
      gen.forEach((c, j) => { next[j + 1] ^= mul(c, EXP[i]); });
      gen = next;
    }
    const rem = new Array(count).fill(0);
    for (const byte of data) {
      const factor = byte ^ rem.shift();
      rem.push(0);
      for (let j = 0; j < count; j++) rem[j] ^= mul(gen[j + 1], factor);
    }
    return rem;
  }

  const dataCapacity = ([, n1, d1, n2 = 0, d2 = 0]) => n1 * d1 + n2 * d2;

  function codewords(bytes, version) {
    const spec = BLOCKS[version - 1];
    const [ec, n1, d1, n2 = 0, d2 = 0] = spec;
    const total = dataCapacity(spec);
    const bits = [];
    const push = (value, length) => {
      for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    };
    push(4, 4); // 바이트 모드
    push(bytes.length, version < 10 ? 8 : 16);
    bytes.forEach((b) => push(b, 8));
    push(0, Math.min(4, total * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
    for (let pad = 0xec; data.length < total; pad ^= 0xec ^ 0x11) data.push(pad);

    const blocks = [];
    let offset = 0;
    for (let i = 0; i < n1 + n2; i++) {
      const size = i < n1 ? d1 : d2;
      const chunk = data.slice(offset, offset + size);
      offset += size;
      blocks.push({ data: chunk, ec: errorCodes(chunk, ec) });
    }
    // 블록을 번갈아 배치
    const out = [];
    for (let i = 0; i < Math.max(d1, d2); i++) blocks.forEach((b) => { if (i < b.data.length) out.push(b.data[i]); });
    for (let i = 0; i < ec; i++) blocks.forEach((b) => out.push(b.ec[i]));
    return out;
  }

  // BCH 나머지 (형식 · 버전 정보)
  function bch(value, poly, degree) {
    let rem = value << degree;
    for (let i = 31 - Math.clz32(rem); i >= degree; i--) {
      if ((rem >>> i) & 1) rem ^= poly << (i - degree);
    }
    return (value << degree) | rem;
  }

  const MASKS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function penalty(m) {
    const n = m.length;
    let score = 0;
    let dark = 0;
    for (const lines of [m, m[0].map((_, c) => m.map((row) => row[c]))]) {
      for (const line of lines) {
        for (let i = 0, run = 1; i < n; i++, run++) {
          if (i === n - 1 || line[i + 1] !== line[i]) {
            if (run >= 5) score += run - 2;
            run = 0;
          }
        }
        const text = line.join('');
        for (const pattern of ['10111010000', '00001011101']) {
          for (let at = text.indexOf(pattern); at >= 0; at = text.indexOf(pattern, at + 1)) score += 40;
        }
      }
    }
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        dark += m[r][c];
        if (r < n - 1 && c < n - 1 && m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
      }
    }
    return score + Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  }

  // 문자열 → 0/1 2차원 배열
  function qrMatrix(text) {
    const bytes = [...new TextEncoder().encode(text)];
    const version = BLOCKS.findIndex((spec, i) => bytes.length <= dataCapacity(spec) - (i < 9 ? 2 : 3)) + 1;
    if (!version) throw new Error('QR 코드로 만들기에는 주소가 너무 깁니다.');
    const size = version * 4 + 17;
    const base = Array.from({ length: size }, () => new Array(size).fill(0));
    const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
    const set = (r, c, value) => {
      base[r][c] = value ? 1 : 0;
      reserved[r][c] = true;
    };

    // 위치 찾기 패턴 (+ 흰 테두리)
    for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          if (top + r < 0 || top + r >= size || left + c < 0 || left + c >= size) continue;
          const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
          set(top + r, left + c, ring !== 2 && ring !== 4);
        }
      }
    }
    // 정렬 패턴 (위치 찾기 패턴과 겹치는 곳 제외)
    for (const r of ALIGN[version - 1]) {
      for (const c of ALIGN[version - 1]) {
        if (reserved[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
    // 타이밍 패턴
    for (let i = 8; i < size - 8; i++) {
      if (!reserved[6][i]) set(6, i, i % 2 === 0);
      if (!reserved[i][6]) set(i, 6, i % 2 === 0);
    }

    // 형식 정보 자리 (마스크가 정해지면 다시 씀)
    const writeFormat = (put, mask) => {
      const bits = bch(mask, 0x537, 10) ^ 0x5412; // 오류 정정 M = 00
      const bit = (i) => (bits >>> i) & 1;
      for (let i = 0; i <= 5; i++) put(i, 8, bit(i));
      put(7, 8, bit(6));
      put(8, 8, bit(7));
      put(8, 7, bit(8));
      for (let i = 9; i < 15; i++) put(8, 14 - i, bit(i));
      for (let i = 0; i < 8; i++) put(8, size - 1 - i, bit(i));
      for (let i = 8; i < 15; i++) put(size - 15 + i, 8, bit(i));
      put(size - 8, 8, 1);
    };
    writeFormat(set, 0);
    if (version >= 7) {
      const bits = bch(version, 0x1f25, 12);
      for (let i = 0; i < 18; i++) {
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        set(a, b, (bits >>> i) & 1);
        set(b, a, (bits >>> i) & 1);
      }
    }

    // 데이터: 오른쪽 아래에서부터 두 열씩 지그재그
    const stream = codewords(bytes, version);
    let index = 0;
    let upward = true;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col -= 1;
      for (let i = 0; i < size; i++) {
        const r = upward ? size - 1 - i : i;
        for (const c of [col, col - 1]) {
          if (reserved[r][c]) continue;
          if (index < stream.length * 8) base[r][c] = (stream[index >> 3] >>> (7 - (index & 7))) & 1;
          index += 1;
        }
      }
      upward = !upward;
    }

    let best = null;
    let bestScore = Infinity;
    MASKS.forEach((test, mask) => {
      const m = base.map((row, r) => row.map((v, c) => (!reserved[r][c] && test(r, c) ? v ^ 1 : v)));
      writeFormat((r, c, value) => { m[r][c] = value; }, mask);
      const score = penalty(m);
      if (score < bestScore) {
        best = m;
        bestScore = score;
      }
    });
    return best;
  }

  // 흰 배경 + 여백 4칸의 SVG 요소
  function qrSvg(text) {
    const matrix = qrMatrix(text);
    const size = matrix.length + 8;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `${text} 접속 QR 코드`);
    const background = document.createElementNS(ns, 'rect');
    background.setAttribute('width', size);
    background.setAttribute('height', size);
    background.setAttribute('fill', '#fff');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', matrix.map((row, r) => row.map((v, c) => (v ? `M${c + 4} ${r + 4}h1v1h-1z` : '')).join('')).join(''));
    path.setAttribute('fill', '#000');
    svg.append(background, path);
    return svg;
  }

  globalThis.qrMatrix = qrMatrix;
  globalThis.qrSvg = qrSvg;
})();
