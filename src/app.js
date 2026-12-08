import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  FountainDecoder,
  FountainEncoder,
  parseFountainPacket,
  parseFrameSelection,
} from './fountain.js';

const LEGACY_PROTOCOL = 'TXTQR1';
const LEGACY_COMPRESSED_PROTOCOL = 'TXTQR2';
const CODEC_RAW = 'raw';
const CODEC_GZIP = 'gz';
const PREVIEW_LIMIT = 200000;
const PREVIEW_SLICE = 12000;

const DENSITY_PRESETS = {
  safe: { maxVersion: 14, ecc: 'M', label: 'V14·M' },
  balanced: { maxVersion: 18, ecc: 'L', label: 'V18·L' },
  dense: { maxVersion: 22, ecc: 'L', label: 'V22·L' },
};

function isMobileDevice() {
  return window.matchMedia('(max-width: 1024px)').matches
    || (navigator.maxTouchPoints > 0 && /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent));
}

const state = {
  loadedText: null,
  loadedFileName: '',
  sender: null, // { mode, ecc, compression, packets?, encoder?, k?, seq, subset, subsetPos, currentText }
  autoTimer: null,
  isFullscreen: false,
  stream: null,
  scanTimer: null,
  scanInFlight: false,
  cachedDetector: null,
  lastScanValue: '',
  scanSession: null, // { kind: 'fountain' | 'legacy', ... }
  receivedText: '',
};

const els = {
  modeButtons: Array.from(document.querySelectorAll('[data-mode]')),
  panels: Array.from(document.querySelectorAll('[data-panel]')),
  textInput: document.getElementById('text-input'),
  charCount: document.getElementById('char-count'),
  byteCount: document.getElementById('byte-count'),
  loadedFilePill: document.getElementById('loaded-file-pill'),
  protocolSelect: document.getElementById('protocol-select'),
  densitySelect: document.getElementById('density-select'),
  speedSelect: document.getElementById('speed-select'),
  generateButton: document.getElementById('generate-button'),
  importFileButton: document.getElementById('import-file-button'),
  textFileInput: document.getElementById('text-file-input'),
  clearInputButton: document.getElementById('clear-input-button'),
  qrCanvas: document.getElementById('qr-canvas'),
  packetMeta: document.getElementById('packet-meta'),
  packetHint: document.getElementById('packet-hint'),
  sendSessionInfo: document.getElementById('session-info'),
  sendProgress: document.getElementById('send-progress'),
  prevButton: document.getElementById('prev-button'),
  nextButton: document.getElementById('next-button'),
  autoButton: document.getElementById('auto-button'),
  restartButton: document.getElementById('restart-button'),
  fullscreenButton: document.getElementById('fullscreen-button'),
  copyPacketButton: document.getElementById('copy-packet-button'),
  resendBox: document.getElementById('resend-box'),
  resendInput: document.getElementById('resend-input'),
  applyResendButton: document.getElementById('apply-resend-button'),
  clearResendButton: document.getElementById('clear-resend-button'),
  fullscreenOverlay: document.getElementById('fullscreen-overlay'),
  fullscreenCanvas: document.getElementById('fullscreen-canvas'),
  fullscreenMeta: document.getElementById('fullscreen-meta'),
  fullscreenAutoButton: document.getElementById('fullscreen-auto-button'),
  fullscreenCloseButton: document.getElementById('fullscreen-close-button'),
  receiveSessionInfo: document.getElementById('session-info-receive'),
  receiveProgress: document.getElementById('receive-progress'),
  missingBox: document.getElementById('missing-box'),
  missingTitle: document.getElementById('missing-title'),
  missingList: document.getElementById('missing-list'),
  copyMissingButton: document.getElementById('copy-missing-button'),
  resultMeta: document.getElementById('result-meta'),
  resultOutput: document.getElementById('result-output'),
  copyResultButton: document.getElementById('copy-result-button'),
  downloadResultButton: document.getElementById('download-result-button'),
  clearReceiveButton: document.getElementById('clear-receive-button'),
  startCameraButton: document.getElementById('start-camera-button'),
  stopCameraButton: document.getElementById('stop-camera-button'),
  imageInput: document.getElementById('image-input'),
  imageDecodeButton: document.getElementById('image-decode-button'),
  cameraStatus: document.getElementById('camera-status'),
  video: document.getElementById('camera-video'),
  captureCanvas: document.getElementById('capture-canvas'),
  toast: document.getElementById('toast'),
};

function setActiveMode(mode) {
  els.modeButtons.forEach((button) => {
    button.classList.toggle('is-active', button.dataset.mode === mode);
  });
  els.panels.forEach((panel) => {
    panel.hidden = panel.dataset.panel !== mode;
  });
}

function getSourceText() {
  return state.loadedText !== null ? state.loadedText : els.textInput.value;
}

function updateInputMetrics() {
  const text = getSourceText();
  const bytes = new TextEncoder().encode(text).length;
  els.charCount.textContent = text.length.toLocaleString();
  els.byteCount.textContent = formatBytes(bytes);
  if (state.loadedText !== null && state.loadedFileName) {
    els.loadedFilePill.hidden = false;
    els.loadedFilePill.textContent = `文件: ${state.loadedFileName}`;
  } else {
    els.loadedFilePill.hidden = true;
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function toBase64Url(bytes) {
  let binary = '';
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + padding);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function streamBytes(bytes, streamCtor, format) {
  const stream = new Blob([bytes]).stream().pipeThrough(new streamCtor(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gzipBytes(bytes) {
  if (!('CompressionStream' in window)) {
    return null;
  }
  try {
    return await streamBytes(bytes, window.CompressionStream, 'gzip');
  } catch (error) {
    console.warn('Compression failed', error);
    return null;
  }
}

async function gunzipBytes(bytes) {
  if (!('DecompressionStream' in window)) {
    throw new Error('当前浏览器不支持解压缩，请换用新版 Chrome、Edge 或 Safari 后重试。');
  }
  return streamBytes(bytes, window.DecompressionStream, 'gzip');
}

function createTransferId() {
  return `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase();
}

function tryCreateQr(value, level, maxVersion) {
  try {
    const qr = QRCode.create(value, { errorCorrectionLevel: level, margin: 1 });
    return qr.version <= maxVersion ? qr : null;
  } catch (error) {
    return null;
  }
}

function base45Length(byteCount) {
  return Math.floor(byteCount / 2) * 3 + (byteCount % 2 === 1 ? 2 : 0);
}

function findMaxFountainBlockSize(transferId, byteLen, maxVersion, ecc) {
  const worstHeader = `TXTF1:${transferId}:99999:9999:${byteLen}:FFFFFFFF:G:`;
  let low = 16;
  let high = 1600;
  let best = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const probe = worstHeader + 'A'.repeat(base45Length(mid));
    if (tryCreateQr(probe, ecc, maxVersion)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function parseLegacyPacket(raw) {
  const parts = raw.split('|');
  if (parts.length !== 5 && parts.length !== 6) {
    return null;
  }
  if (parts[0] !== LEGACY_PROTOCOL && parts[0] !== LEGACY_COMPRESSED_PROTOCOL) {
    return null;
  }
  const isCompressedProtocol = parts[0] === LEGACY_COMPRESSED_PROTOCOL;
  if ((isCompressedProtocol && parts.length !== 6) || (!isCompressedProtocol && parts.length !== 5)) {
    return null;
  }
  const index = Number.parseInt(parts[2], 10);
  const total = Number.parseInt(parts[3], 10);
  const codec = isCompressedProtocol ? parts[4] : CODEC_RAW;
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1 || index > total) {
    return null;
  }
  if (isCompressedProtocol && codec !== CODEC_RAW && codec !== CODEC_GZIP) {
    return null;
  }
  return {
    protocol: parts[0],
    transferId: parts[1],
    index,
    total,
    codec,
    payload: isCompressedProtocol ? parts[5] : parts[4],
  };
}

function createLegacyPacketContent(protocol, transferId, index, total, codec, payload) {
  if (protocol === LEGACY_COMPRESSED_PROTOCOL) {
    return `${protocol}|${transferId}|${index}|${total}|${codec}|${payload}`;
  }
  return `${protocol}|${transferId}|${index}|${total}|${payload}`;
}

function createLegacyPacketSet({ encoded, protocol, codec, transferId, compression, maxVersion, ecc }) {
  let total = 1;
  let chunkSize = 0;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    let low = 1;
    let high = encoded.length;
    let best = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const probe = createLegacyPacketContent(protocol, transferId, total, total, codec, encoded.slice(0, mid));
      if (tryCreateQr(probe, ecc, maxVersion)) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (!best) {
      return null;
    }
    chunkSize = best;
    const nextTotal = Math.ceil(encoded.length / chunkSize);
    if (nextTotal === total) {
      break;
    }
    total = nextTotal;
  }

  total = Math.ceil(encoded.length / chunkSize);
  const packets = [];
  for (let index = 1; index <= total; index += 1) {
    const start = (index - 1) * chunkSize;
    const payload = encoded.slice(start, start + chunkSize);
    const text = createLegacyPacketContent(protocol, transferId, index, total, codec, payload);
    packets.push({ text, index, total, ecc });
  }
  return {
    mode: 'legacy',
    ecc,
    packets,
    k: total,
    seq: 0,
    subset: null,
    subsetPos: 0,
    compression,
  };
}

async function buildSenderState(text) {
  const preset = DENSITY_PRESETS[els.densitySelect.value] || DENSITY_PRESETS.balanced;
  const protocolMode = els.protocolSelect.value;

  // Short text direct single QR (only if fits cleanly in safe single QR)
  if (text.length <= 600 && tryCreateQr(text, 'M', preset.maxVersion)) {
    return {
      mode: 'single',
      ecc: 'M',
      packets: [{ text, index: 1, total: 1, ecc: 'M' }],
      k: 1,
      seq: 0,
      subset: null,
      subsetPos: 0,
      compression: null,
    };
  }

  const rawBytes = new TextEncoder().encode(text);
  const compressedBytes = await gzipBytes(rawBytes);
  const useGzip = Boolean(compressedBytes && compressedBytes.length < rawBytes.length);
  const payloadBytes = useGzip ? compressedBytes : rawBytes;
  const transferId = createTransferId();
  const compression = {
    enabled: useGzip,
    originalBytes: rawBytes.length,
    transferBytes: payloadBytes.length,
  };

  if (protocolMode === 'fountain') {
    const blockSize = findMaxFountainBlockSize(transferId, payloadBytes.length, preset.maxVersion, preset.ecc);
    if (!blockSize) {
      throw new Error('当前密度下无法生成有效喷泉分片，请尝试更高密度。');
    }
    const encoder = new FountainEncoder(payloadBytes, blockSize, transferId, useGzip ? 'G' : 'R');
    return {
      mode: 'fountain',
      ecc: preset.ecc,
      presetLabel: preset.label,
      blockSize,
      encoder,
      k: encoder.k,
      seq: 0,
      subset: null,
      subsetPos: 0,
      compression,
    };
  }

  const encoded = toBase64Url(payloadBytes);
  const legacy = createLegacyPacketSet({
    encoded,
    protocol: useGzip ? LEGACY_COMPRESSED_PROTOCOL : LEGACY_PROTOCOL,
    codec: useGzip ? CODEC_GZIP : CODEC_RAW,
    transferId,
    compression,
    maxVersion: preset.maxVersion,
    ecc: preset.ecc,
  });
  if (!legacy) {
    throw new Error('文本过长，超出兼容模式分片上限，请切换到喷泉模式。');
  }
  legacy.presetLabel = preset.label;
  return legacy;
}

function getCurrentFrameInfo(sender) {
  if (!sender) {
    return null;
  }
  if (sender.mode === 'single') {
    return {
      text: sender.packets[0].text,
      meta: '单码直传 · 系统相机可直接识别',
      hint: '短文本模式：手机扫这一张就能直接看到内容。',
      progress: 100,
    };
  }

  if (sender.subset && sender.subset.length > 0) {
    const frameNo = sender.subset[sender.subsetPos];
    const seq = frameNo - 1;
    const text = sender.mode === 'fountain'
      ? sender.encoder.encodePacket(seq).text
      : sender.packets[seq].text;
    return {
      text,
      meta: `补发模式 ${sender.subsetPos + 1}/${sender.subset.length}（第 ${frameNo} 帧）`,
      hint: `仅循环播发指定的 ${sender.subset.length} 个分片，扫完后可点「恢复全量播发」。`,
      progress: ((sender.subsetPos + 1) / sender.subset.length) * 100,
    };
  }

  if (sender.mode === 'fountain') {
    const pkt = sender.encoder.encodePacket(sender.seq);
    const isRepair = pkt.isRepair;
    const repairNo = sender.seq - sender.k + 1;
    const meta = isRepair
      ? `喷泉修复帧 #${repairNo}（原始共 ${sender.k} 帧）`
      : `喷泉原始帧 ${sender.seq + 1} / ${sender.k}`;
    const hint = isRepair
      ? '已进入自动修复阶段：手机如果前面漏扫了几张，直接继续扫修复帧即可自动补齐，无需回第1张！'
      : '喷泉模式：播完原始帧后会自动续播修复帧，漏扫几张也没关系。';
    const progress = isRepair ? 100 : ((sender.seq + 1) / sender.k) * 100;
    return { text: pkt.text, meta, hint, progress };
  }

  const pkt = sender.packets[sender.seq];
  return {
    text: pkt.text,
    meta: `分片 ${pkt.index} / ${pkt.total}`,
    hint: '兼容模式：接收端会展示缺失分片编号，漏扫时可在下方输入框只补发缺失帧。',
    progress: (pkt.index / pkt.total) * 100,
  };
}

async function renderCurrentFrame() {
  const sender = state.sender;
  if (!sender) {
    return;
  }
  const frame = getCurrentFrameInfo(sender);
  if (!frame) {
    return;
  }
  sender.currentText = frame.text;
  const qrOpts = {
    errorCorrectionLevel: sender.ecc || 'L',
    margin: 2,
    width: 440,
    color: { dark: '#000000', light: '#ffffff' },
  };
  await QRCode.toCanvas(els.qrCanvas, frame.text, qrOpts);
  if (state.isFullscreen) {
    await QRCode.toCanvas(els.fullscreenCanvas, frame.text, { ...qrOpts, width: 640 });
    els.fullscreenMeta.textContent = frame.meta;
  }
  els.packetMeta.textContent = frame.meta;
  els.packetHint.textContent = frame.hint;
  els.sendProgress.style.width = `${Math.min(100, Math.max(0, frame.progress))}%`;
  updateSendButtons();
}

function updateSendButtons() {
  const sender = state.sender;
  const hasSender = Boolean(sender);
  const canStep = hasSender && sender.mode !== 'single';
  const hasSubset = Boolean(sender?.subset && sender.subset.length > 0);
  const isPlaying = Boolean(state.autoTimer);

  els.autoButton.disabled = !canStep;
  els.autoButton.textContent = isPlaying ? '停止轮播' : '自动轮播';
  els.fullscreenAutoButton.textContent = isPlaying ? '停止轮播' : '继续轮播';
  els.prevButton.disabled = !canStep || (!hasSubset && sender.seq === 0);
  els.nextButton.disabled = !canStep || (!hasSubset && sender.mode === 'legacy' && sender.seq >= sender.k - 1);
  els.restartButton.disabled = !canStep;
  els.fullscreenButton.disabled = !hasSender;
  els.copyPacketButton.disabled = !hasSender;
  els.resendBox.hidden = !canStep;
  els.clearResendButton.hidden = !hasSubset;
}

function stepForward() {
  const sender = state.sender;
  if (!sender || sender.mode === 'single') {
    return;
  }
  if (sender.subset && sender.subset.length > 0) {
    sender.subsetPos = (sender.subsetPos + 1) % sender.subset.length;
  } else if (sender.mode === 'fountain') {
    sender.seq += 1;
  } else {
    sender.seq = (sender.seq + 1) % sender.k;
  }
  renderCurrentFrame();
}

function stepBackward() {
  const sender = state.sender;
  if (!sender || sender.mode === 'single') {
    return;
  }
  if (sender.subset && sender.subset.length > 0) {
    sender.subsetPos = (sender.subsetPos - 1 + sender.subset.length) % sender.subset.length;
  } else if (sender.seq > 0) {
    sender.seq -= 1;
  }
  renderCurrentFrame();
}

function stopAutoAdvance() {
  if (state.autoTimer) {
    window.clearInterval(state.autoTimer);
    state.autoTimer = null;
  }
  updateSendButtons();
}

function startAutoAdvance() {
  stopAutoAdvance();
  if (!state.sender || state.sender.mode === 'single') {
    return;
  }
  const intervalMs = Math.max(120, Number.parseInt(els.speedSelect.value, 10) || 260);
  state.autoTimer = window.setInterval(stepForward, intervalMs);
  updateSendButtons();
}

function setToast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  window.clearTimeout(setToast.timer);
  setToast.timer = window.setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, 2400);
}

async function copyText(value, successMessage) {
  await navigator.clipboard.writeText(value);
  setToast(successMessage);
}

async function handleGenerate() {
  const text = getSourceText();
  if (!text.trim()) {
    setToast('先输入文本或导入文件。');
    return;
  }
  stopAutoAdvance();
  try {
    els.generateButton.disabled = true;
    els.generateButton.textContent = '生成中...';
    const sender = await buildSenderState(text);
    state.sender = sender;
    els.resendInput.value = '';
    await renderCurrentFrame();

    const comp = sender.compression?.enabled
      ? ` · gzip ${formatBytes(sender.compression.originalBytes)}→${formatBytes(sender.compression.transferBytes)}`
      : '';
    if (sender.mode === 'single') {
      els.sendSessionInfo.textContent = '单码直传 · 1 张';
    } else if (sender.mode === 'fountain') {
      const estSec = Math.ceil((sender.k * (Number.parseInt(els.speedSelect.value, 10) || 260)) / 1000);
      els.sendSessionInfo.textContent = `喷泉流 · 原始 ${sender.k} 帧 · ${sender.presetLabel} · 约 ${estSec}s${comp}`;
    } else {
      els.sendSessionInfo.textContent = `兼容分片 · 共 ${sender.k} 帧 · ${sender.presetLabel}${comp}`;
    }
    updateSendButtons();
    setToast(sender.mode === 'single' ? '已生成单码。' : `已就绪：原始 ${sender.k} 帧（点「自动轮播」开始）。`);
  } catch (error) {
    console.error(error);
    state.sender = null;
    updateSendButtons();
    setToast(error.message || '生成失败，请重试。');
  } finally {
    els.generateButton.disabled = false;
    els.generateButton.textContent = '生成二维码';
  }
}

async function handleImportFile(event) {
  const [file] = event.target.files || [];
  if (!file) {
    return;
  }
  const text = await file.text();
  state.loadedText = text;
  state.loadedFileName = file.name;
  if (text.length > PREVIEW_LIMIT) {
    els.textInput.value = `${text.slice(0, PREVIEW_SLICE)}\n\n... [已完整加载文件 ${file.name}，共 ${text.length.toLocaleString()} 字符，文本框仅显示前 ${PREVIEW_SLICE} 字符以防卡顿；直接点击「生成二维码」即可传输完整内容]`;
  } else {
    els.textInput.value = text;
  }
  updateInputMetrics();
  setToast(`已导入 ${file.name}（${formatBytes(new TextEncoder().encode(text).length)}）`);
  event.target.value = '';
}

function formatCompactRanges(nums) {
  if (!nums.length) {
    return '';
  }
  const ranges = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] === prev + 1) {
      prev = nums[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = nums[i];
      prev = nums[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}

function setReceivedOutput(decoded, suffixNote) {
  state.receivedText = decoded;
  const byteLen = new TextEncoder().encode(decoded).length;
  if (decoded.length > PREVIEW_LIMIT) {
    els.resultOutput.value = `${decoded.slice(0, PREVIEW_SLICE)}\n\n... [已完整接收 ${decoded.length.toLocaleString()} 字符（${formatBytes(byteLen)}），为避免手机卡顿仅显示预览，请点击下方「导出文件」或「复制结果」获取 100% 完整内容]`;
  } else {
    els.resultOutput.value = decoded;
  }
  els.resultMeta.textContent = `${suffixNote} · ${decoded.length.toLocaleString()} 字符 · ${formatBytes(byteLen)}`;
}

function resetReceiveState() {
  state.scanSession = null;
  state.lastScanValue = '';
  state.receivedText = '';
  els.resultOutput.value = '';
  els.resultMeta.textContent = '暂无接收结果';
  els.receiveSessionInfo.textContent = '等待扫码';
  els.receiveSessionInfo.classList.remove('is-ok', 'is-pulse');
  els.receiveProgress.style.width = '0%';
  els.missingBox.hidden = true;
}

function pulseReceiveBadge() {
  els.receiveSessionInfo.classList.add('is-pulse');
  window.clearTimeout(pulseReceiveBadge.timer);
  pulseReceiveBadge.timer = window.setTimeout(() => {
    els.receiveSessionInfo.classList.remove('is-pulse');
  }, 180);
}

function updateReceiveSessionUi() {
  const session = state.scanSession;
  if (!session) {
    els.receiveSessionInfo.textContent = '等待扫码';
    els.receiveProgress.style.width = '0%';
    els.missingBox.hidden = true;
    return;
  }

  if (session.kind === 'fountain') {
    const dec = session.decoder;
    const rank = dec.rank;
    const pct = Math.min(100, (rank / dec.k) * 100);
    els.receiveProgress.style.width = `${pct}%`;
    const remain = Math.max(0, dec.k - rank);
    els.receiveSessionInfo.classList.toggle('is-ok', dec.isDone());
    els.receiveSessionInfo.textContent = dec.isDone()
      ? `喷泉完成 · ${dec.k}/${dec.k}（共扫 ${dec.receivedCount} 帧）`
      : `有效进度 ${rank}/${dec.k}（已解 ${dec.decodedCount} + 校验 ${dec.pendingCount}，约还需 ${remain} 帧）`;

    const missing = dec.missingIndices();
    if (!dec.isDone() && missing.length > 0 && dec.receivedCount >= Math.min(dec.k, 5)) {
      const compact = formatCompactRanges(missing);
      els.missingBox.hidden = false;
      els.missingTitle.textContent = `未解出原始块 ${missing.length} 个（继续扫约 ${remain} 张修复帧即可自动补齐，也可手动补发）`;
      els.missingList.textContent = compact.length > 240 ? `${compact.slice(0, 240)}...` : compact;
      els.missingList.dataset.full = compact;
    } else {
      els.missingBox.hidden = true;
    }
    return;
  }

  const received = session.parts.filter(Boolean).length;
  const pct = Math.min(100, (received / session.total) * 100);
  els.receiveProgress.style.width = `${pct}%`;
  els.receiveSessionInfo.classList.toggle('is-ok', received === session.total);
  els.receiveSessionInfo.textContent = `会话 ${session.transferId} · 已收 ${received}/${session.total}`;

  const missing = [];
  for (let i = 0; i < session.total; i += 1) {
    if (!session.parts[i]) {
      missing.push(i + 1);
    }
  }
  if (missing.length > 0 && received > 0) {
    const compact = formatCompactRanges(missing);
    els.missingBox.hidden = false;
    els.missingTitle.textContent = `缺失 ${missing.length} 个分片（可复制到发送端只补发这些）`;
    els.missingList.textContent = compact.length > 240 ? `${compact.slice(0, 240)}...` : compact;
    els.missingList.dataset.full = compact;
  } else {
    els.missingBox.hidden = true;
  }
}

async function finishFountainSession(session) {
  try {
    const rawBytes = session.decoder.assemble();
    const finalBytes = session.decoder.codec === 'G' ? await gunzipBytes(rawBytes) : rawBytes;
    const decoded = new TextDecoder().decode(finalBytes);
    setReceivedOutput(decoded, '喷泉解码完成');
    updateReceiveSessionUi();
    setToast(`喷泉解码完成（共扫 ${session.decoder.receivedCount} 帧，其中修复帧 ${session.decoder.repairCount} 张）。`);
    if (state.stream) {
      stopCamera();
    }
  } catch (error) {
    console.error(error);
    setToast(error.message || '喷泉解码失败，请清空后重扫。');
  }
}

async function finishLegacySession(session) {
  const joined = session.parts.join('');
  try {
    const bytes = fromBase64Url(joined);
    const finalBytes = session.codec === CODEC_GZIP ? await gunzipBytes(bytes) : bytes;
    const decoded = new TextDecoder().decode(finalBytes);
    setReceivedOutput(decoded, '拼接完成');
    updateReceiveSessionUi();
    setToast(session.codec === CODEC_GZIP ? '已收齐并解压。' : '已收齐全部分片。');
    if (state.stream) {
      stopCamera();
    }
  } catch (error) {
    console.error(error);
    setToast(error.message || '解码失败，请重新扫描。');
  }
}

async function consumeDecodedText(raw) {
  if (!raw || raw === state.lastScanValue) {
    return;
  }
  state.lastScanValue = raw;
  window.setTimeout(() => {
    if (state.lastScanValue === raw) {
      state.lastScanValue = '';
    }
  }, 450);

  // 1. Fountain protocol (TXTF1)
  const fPacket = parseFountainPacket(raw);
  if (fPacket) {
    if (
      !state.scanSession
      || state.scanSession.kind !== 'fountain'
      || state.scanSession.transferId !== fPacket.transferId
    ) {
      state.scanSession = {
        kind: 'fountain',
        transferId: fPacket.transferId,
        decoder: new FountainDecoder(fPacket),
      };
    }
    const res = state.scanSession.decoder.addPacket(fPacket);
    if (res.added) {
      pulseReceiveBadge();
      updateReceiveSessionUi();
    }
    if (res.done) {
      await finishFountainSession(state.scanSession);
    }
    return;
  }

  // 2. Legacy chunk protocol (TXTQR1 / TXTQR2)
  const packet = parseLegacyPacket(raw);
  if (packet) {
    if (
      !state.scanSession
      || state.scanSession.kind !== 'legacy'
      || state.scanSession.transferId !== packet.transferId
      || state.scanSession.total !== packet.total
      || state.scanSession.codec !== packet.codec
    ) {
      state.scanSession = {
        kind: 'legacy',
        transferId: packet.transferId,
        total: packet.total,
        codec: packet.codec,
        parts: new Array(packet.total).fill(''),
      };
    }
    const isNew = !state.scanSession.parts[packet.index - 1];
    state.scanSession.parts[packet.index - 1] = packet.payload;
    if (isNew) {
      pulseReceiveBadge();
    }
    updateReceiveSessionUi();
    if (!state.scanSession.parts.some((p) => !p)) {
      await finishLegacySession(state.scanSession);
    }
    return;
  }

  // 3. Plain single QR
  setReceivedOutput(raw, '单码文本');
  els.receiveSessionInfo.textContent = '已收到单码文本';
  els.receiveSessionInfo.classList.add('is-ok');
  els.receiveProgress.style.width = '100%';
  els.missingBox.hidden = true;
  setToast('收到单码文本。');
  if (state.stream) {
    stopCamera();
  }
}

function getBarcodeDetector() {
  if (!('BarcodeDetector' in window)) {
    return null;
  }
  if (!state.cachedDetector) {
    state.cachedDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
  }
  return state.cachedDetector;
}

async function decodeFromCanvas(canvas) {
  const detector = getBarcodeDetector();
  if (detector) {
    try {
      const result = await detector.detect(canvas);
      if (result[0]?.rawValue) {
        return result[0].rawValue;
      }
    } catch (error) {
      console.warn('BarcodeDetector failed', error);
    }
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const code = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'dontInvert',
  });
  return code?.data || null;
}

async function scanVideoFrame() {
  if (state.scanInFlight || !state.stream) {
    return;
  }
  const { video, captureCanvas } = els;
  if (!video.videoWidth || !video.videoHeight) {
    return;
  }
  state.scanInFlight = true;
  try {
    const ctx = captureCanvas.getContext('2d', { willReadFrequently: true });
    captureCanvas.width = video.videoWidth;
    captureCanvas.height = video.videoHeight;
    ctx.drawImage(video, 0, 0, captureCanvas.width, captureCanvas.height);
    const value = await decodeFromCanvas(captureCanvas);
    if (value) {
      await consumeDecodedText(value);
    }
  } finally {
    state.scanInFlight = false;
    if (state.stream) {
      state.scanTimer = window.setTimeout(scanVideoFrame, 80);
    }
  }
}

async function startCamera() {
  if (state.stream) {
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    state.stream = stream;
    els.video.srcObject = stream;
    await els.video.play();
    els.cameraStatus.textContent = '摄像头已启动（高速连续扫描中）';
    els.stopCameraButton.disabled = false;
    els.startCameraButton.disabled = true;
    scanVideoFrame();
  } catch (error) {
    console.error(error);
    els.cameraStatus.textContent = '无法打开摄像头，请检查浏览器权限，或改用图片识别。';
  }
}

function stopCamera() {
  if (state.scanTimer) {
    window.clearTimeout(state.scanTimer);
    state.scanTimer = null;
  }
  state.scanInFlight = false;
  if (state.stream) {
    state.stream.getTracks().forEach((track) => track.stop());
    state.stream = null;
  }
  els.video.srcObject = null;
  els.cameraStatus.textContent = '摄像头未启动';
  els.stopCameraButton.disabled = true;
  els.startCameraButton.disabled = false;
}

async function decodeImageFiles() {
  const files = Array.from(els.imageInput.files || []);
  if (!files.length) {
    setToast('先选择一张或多张二维码图片。');
    return;
  }
  let okCount = 0;
  for (const file of files) {
    const bitmap = await createImageBitmap(file);
    const canvas = els.captureCanvas;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    ctx.drawImage(bitmap, 0, 0);
    const value = await decodeFromCanvas(canvas);
    if (value) {
      okCount += 1;
      await consumeDecodedText(value);
    }
  }
  setToast(okCount ? `成功识别 ${okCount}/${files.length} 张图片。` : '所选图片中未识别到二维码。');
}

function downloadResult() {
  const text = state.receivedText || els.resultOutput.value;
  if (!text) {
    setToast('当前没有可导出的文本。');
    return;
  }
  const isJson = text.trimStart().startsWith('{') || text.trimStart().startsWith('[');
  const blob = new Blob([text], { type: isJson ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = isJson ? 'received-data.json' : 'received-text.txt';
  link.click();
  URL.revokeObjectURL(url);
}

function openFullscreen() {
  if (!state.sender) {
    return;
  }
  state.isFullscreen = true;
  els.fullscreenOverlay.hidden = false;
  renderCurrentFrame();
}

function closeFullscreen() {
  state.isFullscreen = false;
  els.fullscreenOverlay.hidden = true;
}

function bindEvents() {
  els.modeButtons.forEach((button) => {
    button.addEventListener('click', () => setActiveMode(button.dataset.mode));
  });

  els.textInput.addEventListener('input', () => {
    state.loadedText = null;
    state.loadedFileName = '';
    updateInputMetrics();
  });

  els.importFileButton.addEventListener('click', () => els.textFileInput.click());
  els.textFileInput.addEventListener('change', handleImportFile);
  els.generateButton.addEventListener('click', handleGenerate);

  els.clearInputButton.addEventListener('click', () => {
    state.loadedText = null;
    state.loadedFileName = '';
    els.textInput.value = '';
    updateInputMetrics();
    state.sender = null;
    stopAutoAdvance();
    els.qrCanvas.getContext('2d').clearRect(0, 0, els.qrCanvas.width, els.qrCanvas.height);
    els.packetMeta.textContent = '等待生成';
    els.sendSessionInfo.textContent = '等待生成';
    els.sendProgress.style.width = '0%';
    els.resendInput.value = '';
    updateSendButtons();
  });

  els.speedSelect.addEventListener('change', () => {
    if (state.autoTimer) {
      startAutoAdvance();
      setToast(`轮播速度已切换为 ${els.speedSelect.value}ms`);
    }
  });

  els.prevButton.addEventListener('click', stepBackward);
  els.nextButton.addEventListener('click', stepForward);
  els.restartButton.addEventListener('click', () => {
    if (!state.sender) {
      return;
    }
    state.sender.seq = 0;
    state.sender.subsetPos = 0;
    renderCurrentFrame();
  });

  els.autoButton.addEventListener('click', () => {
    if (state.autoTimer) {
      stopAutoAdvance();
    } else {
      startAutoAdvance();
    }
  });
  els.fullscreenAutoButton.addEventListener('click', () => {
    if (state.autoTimer) {
      stopAutoAdvance();
    } else {
      startAutoAdvance();
    }
  });

  els.fullscreenButton.addEventListener('click', openFullscreen);
  els.fullscreenCloseButton.addEventListener('click', closeFullscreen);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.isFullscreen) {
      closeFullscreen();
    }
  });

  els.copyPacketButton.addEventListener('click', async () => {
    if (state.sender?.currentText) {
      await copyText(state.sender.currentText, '当前二维码帧内容已复制。');
    }
  });

  els.applyResendButton.addEventListener('click', () => {
    if (!state.sender) {
      return;
    }
    const list = parseFrameSelection(els.resendInput.value, state.sender.k);
    if (!list.length) {
      setToast(`未解析到有效分片号（范围 1-${state.sender.k}）。`);
      return;
    }
    state.sender.subset = list;
    state.sender.subsetPos = 0;
    renderCurrentFrame();
    setToast(`已切换到补发模式：仅播发 ${list.length} 个分片。`);
  });

  els.clearResendButton.addEventListener('click', () => {
    if (!state.sender) {
      return;
    }
    state.sender.subset = null;
    state.sender.subsetPos = 0;
    renderCurrentFrame();
    setToast('已恢复全量播发。');
  });

  els.copyMissingButton.addEventListener('click', async () => {
    const full = els.missingList.dataset.full || els.missingList.textContent;
    if (full) {
      await copyText(full, '缺失分片编号已复制。');
    }
  });

  els.startCameraButton.addEventListener('click', startCamera);
  els.stopCameraButton.addEventListener('click', stopCamera);
  els.imageDecodeButton.addEventListener('click', decodeImageFiles);
  els.clearReceiveButton.addEventListener('click', resetReceiveState);
  els.copyResultButton.addEventListener('click', async () => {
    const text = state.receivedText || els.resultOutput.value;
    if (!text) {
      setToast('当前没有可复制的文本。');
      return;
    }
    await copyText(text, '完整结果已复制。');
  });
  els.downloadResultButton.addEventListener('click', downloadResult);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopAutoAdvance();
    }
  });
}

function init() {
  bindEvents();
  updateInputMetrics();
  updateSendButtons();
  resetReceiveState();
  setActiveMode(isMobileDevice() ? 'receive' : 'send');
}

init();
