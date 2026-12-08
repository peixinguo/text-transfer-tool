/**
 * Base45 (RFC 9285), CRC-32, and Systematic LT Fountain Code for QR streaming.
 * Uses only QR Alphanumeric characters so QR encoder stays in high-density Alphanumeric mode.
 */

const BASE45_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const BASE45_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE45_CHARSET.length; i += 1) {
  BASE45_DECODE[BASE45_CHARSET.charCodeAt(i)] = i;
}

export function encodeBase45(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      let x = (bytes[i] << 8) | bytes[i + 1];
      const c = x % 45;
      x = Math.floor(x / 45);
      const b = x % 45;
      const a = Math.floor(x / 45);
      out.push(BASE45_CHARSET[c], BASE45_CHARSET[b], BASE45_CHARSET[a]);
    } else {
      const x = bytes[i];
      const b = x % 45;
      const a = Math.floor(x / 45);
      out.push(BASE45_CHARSET[b], BASE45_CHARSET[a]);
    }
  }
  return out.join('');
}

export function decodeBase45(str) {
  const len = str.length;
  if (len % 3 === 1) {
    throw new Error('Base45 长度无效');
  }
  const out = new Uint8Array(Math.floor(len / 3) * 2 + (len % 3 === 2 ? 1 : 0));
  let outPos = 0;
  for (let i = 0; i < len; i += 3) {
    const c = str.charCodeAt(i) < 128 ? BASE45_DECODE[str.charCodeAt(i)] : -1;
    const b = str.charCodeAt(i + 1) < 128 ? BASE45_DECODE[str.charCodeAt(i + 1)] : -1;
    if (c < 0 || b < 0) {
      throw new Error('Base45 包含非法字符');
    }
    if (i + 2 < len) {
      const a = str.charCodeAt(i + 2) < 128 ? BASE45_DECODE[str.charCodeAt(i + 2)] : -1;
      if (a < 0) {
        throw new Error('Base45 包含非法字符');
      }
      const x = c + b * 45 + a * 45 * 45;
      if (x > 65535) {
        throw new Error('Base45 数值越界');
      }
      out[outPos] = (x >> 8) & 0xff;
      out[outPos + 1] = x & 0xff;
      outPos += 2;
    } else {
      const x = c + b * 45;
      if (x > 255) {
        throw new Error('Base45 尾字节越界');
      }
      out[outPos] = x;
      outPos += 1;
    }
  }
  return out;
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32Hex(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function hashSeed(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministically compute the source block indices XOR'd in packet `seq` (0-based).
 * - seq < k: systematic block [seq] (zero overhead when no frames are missed)
 * - seq >= k: random linear combination over GF(2) (p = 0.5 per block),
 *   which is information-theoretically optimal for our GF(2) Gaussian Elimination decoder:
 *   missing M frames (whether 1, 5, 30 burst, or 100) only needs ~M + 2 repair frames!
 */
export function packetBlockIndices(transferId, seq, k) {
  if (k <= 1) {
    return [0];
  }
  if (seq < k) {
    return [seq];
  }

  const baseSeed = hashSeed(`${transferId}:${k}:${seq}`);
  const rng = createRng(baseSeed);
  const picked = [];
  for (let i = 0; i < k; i += 1) {
    if (rng() < 0.5) {
      picked.push(i);
    }
  }
  if (picked.length === 0) {
    picked.push(seq % k);
  }
  return picked;
}

export function xorInto(target, source) {
  for (let i = 0; i < target.length; i += 1) {
    target[i] ^= source[i];
  }
}

export class FountainEncoder {
  constructor(bytes, blockSize, transferId, codec) {
    this.bytes = bytes;
    this.byteLen = bytes.length;
    this.blockSize = blockSize;
    this.k = Math.max(1, Math.ceil(bytes.length / blockSize));
    this.transferId = transferId;
    this.codec = codec; // 'G' or 'R'
    this.crc = crc32Hex(bytes);
    this.blocks = new Array(this.k);
    for (let i = 0; i < this.k; i += 1) {
      const block = new Uint8Array(blockSize);
      const start = i * blockSize;
      const slice = bytes.subarray(start, Math.min(start + blockSize, bytes.length));
      block.set(slice);
      this.blocks[i] = block;
    }
  }

  encodePacket(seq) {
    const indices = packetBlockIndices(this.transferId, seq, this.k);
    const buf = new Uint8Array(this.blockSize);
    for (let i = 0; i < indices.length; i += 1) {
      xorInto(buf, this.blocks[indices[i]]);
    }
    const payload = encodeBase45(buf);
    const text = `TXTF1:${this.transferId}:${seq}:${this.k}:${this.byteLen}:${this.crc}:${this.codec}:${payload}`;
    return {
      seq,
      indices,
      text,
      isRepair: seq >= this.k,
    };
  }
}

export function parseFountainPacket(raw) {
  if (!raw || !raw.startsWith('TXTF1:')) {
    return null;
  }
  // 7 header fields separated by ':', followed by base45 payload (which itself may contain ':')
  const fields = [];
  let cursor = 0;
  for (let i = 0; i < 7; i += 1) {
    const sep = raw.indexOf(':', cursor);
    if (sep < 0) {
      return null;
    }
    fields.push(raw.slice(cursor, sep));
    cursor = sep + 1;
  }
  const payload = raw.slice(cursor);
  const [protocol, transferId, seqStr, kStr, byteLenStr, crc, codec] = fields;
  const seq = Number.parseInt(seqStr, 10);
  const k = Number.parseInt(kStr, 10);
  const byteLen = Number.parseInt(byteLenStr, 10);
  if (
    protocol !== 'TXTF1'
    || !transferId
    || !Number.isInteger(seq) || seq < 0
    || !Number.isInteger(k) || k < 1
    || !Number.isInteger(byteLen) || byteLen < 1
    || (codec !== 'G' && codec !== 'R')
    || !payload
  ) {
    return null;
  }
  return { protocol, transferId, seq, k, byteLen, crc, codec, payload };
}

export class FountainDecoder {
  constructor({ transferId, k, byteLen, crc, codec }) {
    this.transferId = transferId;
    this.k = k;
    this.byteLen = byteLen;
    this.crc = crc;
    this.codec = codec;
    this.decoded = new Array(k).fill(null);
    this.decodedCount = 0;
    this.pivots = new Map(); // leadingBlockIdx -> { mask: BigInt, data: Uint8Array }
    this.seenSeqs = new Set();
    this.receivedCount = 0;
    this.repairCount = 0;
  }

  get pendingCount() {
    return this.pivots.size;
  }

  get rank() {
    return this.decodedCount + this.pivots.size;
  }

  _firstBit(mask) {
    // Return index of lowest set bit in a non-zero BigInt
    let idx = 0;
    let m = mask;
    while ((m & 0xffffffffn) === 0n) {
      m >>= 32n;
      idx += 32;
    }
    let low = Number(m & 0xffffffffn);
    while ((low & 1) === 0) {
      low >>>= 1;
      idx += 1;
    }
    return idx;
  }

  addPacket(packet) {
    if (this.seenSeqs.has(packet.seq)) {
      return { added: false, solvedNow: 0, done: this.isDone() };
    }
    const data = decodeBase45(packet.payload);
    this.seenSeqs.add(packet.seq);
    this.receivedCount += 1;
    if (packet.seq >= this.k) {
      this.repairCount += 1;
    }

    const indices = packetBlockIndices(this.transferId, packet.seq, this.k);
    let mask = 0n;
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i];
      if (this.decoded[idx]) {
        xorInto(data, this.decoded[idx]);
      } else {
        mask |= 1n << BigInt(idx);
      }
    }

    if (mask === 0n) {
      return { added: true, solvedNow: 0, done: this.isDone() };
    }

    // Reduce against existing GF(2) pivots
    while (mask !== 0n) {
      const lead = this._firstBit(mask);
      const pivot = this.pivots.get(lead);
      if (!pivot) {
        this.pivots.set(lead, { mask, data });
        break;
      }
      mask ^= pivot.mask;
      xorInto(data, pivot.data);
    }

    if (mask === 0n) {
      return { added: true, solvedNow: 0, done: this.isDone() };
    }

    // If this newly added pivot has weight 1, or total rank reached K, back-substitute!
    const beforeDecoded = this.decodedCount;
    if ((mask & (mask - 1n)) === 0n) {
      const onlyIdx = this._firstBit(mask);
      const row = this.pivots.get(onlyIdx);
      this.pivots.delete(onlyIdx);
      this.decoded[onlyIdx] = row.data;
      this.decodedCount += 1;
      this._reducePivotsWithDecoded(onlyIdx);
    }

    if (this.decodedCount + this.pivots.size === this.k && this.pivots.size > 0) {
      this._backSubstituteAll();
    }

    return { added: true, solvedNow: this.decodedCount - beforeDecoded, done: this.isDone() };
  }

  _reducePivotsWithDecoded(solvedIdx) {
    const queue = [solvedIdx];
    while (queue.length > 0 && this.pivots.size > 0) {
      const idx = queue.shift();
      const bit = 1n << BigInt(idx);
      const block = this.decoded[idx];
      const moved = [];
      for (const [lead, row] of this.pivots.entries()) {
        if ((row.mask & bit) !== 0n) {
          row.mask ^= bit;
          xorInto(row.data, block);
          if (row.mask === 0n) {
            this.pivots.delete(lead);
          } else if ((row.mask & (row.mask - 1n)) === 0n) {
            const solved = this._firstBit(row.mask);
            this.pivots.delete(lead);
            if (!this.decoded[solved]) {
              this.decoded[solved] = row.data;
              this.decodedCount += 1;
              queue.push(solved);
            }
          } else if (this._firstBit(row.mask) !== lead) {
            this.pivots.delete(lead);
            moved.push(row);
          }
        }
      }
      for (const row of moved) {
        let m = row.mask;
        const d = row.data;
        while (m !== 0n) {
          const lead = this._firstBit(m);
          const existing = this.pivots.get(lead);
          if (!existing) {
            this.pivots.set(lead, { mask: m, data: d });
            break;
          }
          m ^= existing.mask;
          xorInto(d, existing.data);
        }
      }
    }
  }

  _backSubstituteAll() {
    // Upper-triangular pivots keyed by lowest set bit: solve from largest lead down to smallest
    const leads = Array.from(this.pivots.keys()).sort((a, b) => b - a);
    for (const lead of leads) {
      const row = this.pivots.get(lead);
      let m = row.mask ^ (1n << BigInt(lead));
      while (m !== 0n) {
        const other = this._firstBit(m);
        if (this.decoded[other]) {
          xorInto(row.data, this.decoded[other]);
        }
        m ^= 1n << BigInt(other);
      }
      this.decoded[lead] = row.data;
      this.decodedCount += 1;
      this.pivots.delete(lead);
    }
  }

  isDone() {
    return this.decodedCount === this.k;
  }

  missingIndices() {
    const missing = [];
    for (let i = 0; i < this.k; i += 1) {
      if (!this.decoded[i]) {
        missing.push(i + 1); // 1-based for display / manual resend
      }
    }
    return missing;
  }

  assemble() {
    if (!this.isDone()) {
      throw new Error('数据块尚未收齐');
    }
    const blockSize = this.decoded[0].length;
    const out = new Uint8Array(this.byteLen);
    let offset = 0;
    for (let i = 0; i < this.k; i += 1) {
      const remaining = this.byteLen - offset;
      const take = Math.min(blockSize, remaining);
      out.set(this.decoded[i].subarray(0, take), offset);
      offset += take;
    }
    const actualCrc = crc32Hex(out);
    if (this.crc && actualCrc !== this.crc) {
      throw new Error(`CRC 校验失败 (${actualCrc} != ${this.crc})，请重新扫描。`);
    }
    return out;
  }
}

/**
 * Parse user-entered missing frame indices like "12, 45, 88-91" into sorted unique 1-based ints.
 */
export function parseFrameSelection(input, maxIndex) {
  if (!input || !input.trim()) {
    return [];
  }
  const picked = new Set();
  const tokens = input.split(/[\s,，;；、]+/).filter(Boolean);
  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*[-~—]\s*(\d+)$/);
    if (rangeMatch) {
      let a = Number.parseInt(rangeMatch[1], 10);
      let b = Number.parseInt(rangeMatch[2], 10);
      if (a > b) {
        [a, b] = [b, a];
      }
      for (let i = Math.max(1, a); i <= Math.min(maxIndex, b); i += 1) {
        picked.add(i);
      }
    } else if (/^\d+$/.test(token)) {
      const n = Number.parseInt(token, 10);
      if (n >= 1 && n <= maxIndex) {
        picked.add(n);
      }
    }
  }
  return Array.from(picked).sort((a, b) => a - b);
}
