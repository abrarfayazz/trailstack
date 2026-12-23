import { readPhotoMeta, formatTimeShort, formatExposure } from './exif.js';
import { decodeImageFile, drawSourceToCanvas, createThumbnailAndStats } from './heic.js';
import { stackFrames, applyAdjustments } from './stacker.js';
import { generateDemoFrames } from './demo.js';

const $ = (id) => document.getElementById(id);

// App state
const state = {
  frames: [], // { id, file, convertedBlob?, name, width, height, thumbUrl, timestamp, exposureSec, iso, meanLum, brightFrac, enabled, outlier }
  selectedFrameId: null,
  sortMode: 'time', // 'time' | 'name'
  showCompare: false,
  comparePct: 50,
  singleView: false,
  placingPole: false,
  workW: 0,
  workH: 0,
  rawStackFloat: null, // Float32Array RGB (0..255) for instant non-destructive adjust
  stackJobId: 0,
  stackTimer: null,
  settings: {
    blendMode: 'lighten',
    blendStrength: 0.65,
    cometEnabled: false,
    cometFade: 0.78,
    cometCurve: 1.4,
    cometDirection: 'forward',
    workRes: 1280,
    hotPixelEnabled: false,
    gapBridgeEnabled: false,
    gapBridgeRadius: 8,
    gapBridgeThreshold: 26,
    gapBridgeStrength: 0.95,
    gapArcEnabled: false,
    gapArcAuto: true,
    gapArcAngle: 1.6,
    gapArcDir: 'ccw',
    gapArcThreshold: 34,
    gapArcFade: 0.9,
    poleX: 0.5,
    poleY: 0.34,
  },
  adj: {
    exposure: 0,
    black: 0,
    contrast: 0,
    highlights: 0,
    saturation: 0,
    warmth: 0,
  },
};

let toastTimer = null;
let frameIdSeq = 1;

// DOM refs
const el = {
  fileInput: $('fileInput'),
  statusSub: $('statusSub'),
  framePill: $('framePill'),
  btnAddMore: $('btnAddMore'),
  btnExportOpen: $('btnExportOpen'),
  btnChooseFiles: $('btnChooseFiles'),
  btnLoadDemo: $('btnLoadDemo'),
  emptyState: $('emptyState'),
  viewer: $('viewer'),
  stage: $('stage'),
  canvasWrap: $('canvasWrap'),
  resultCanvas: $('resultCanvas'),
  compareLayer: $('compareLayer'),
  compareCanvas: $('compareCanvas'),
  compareDivider: $('compareDivider'),
  compareLabelLeft: $('compareLabelLeft'),
  poleMarker: $('poleMarker'),
  btnCompare: $('btnCompare'),
  btnSingleView: $('btnSingleView'),
  singleViewLabel: $('singleViewLabel'),
  btnPlacePole: $('btnPlacePole'),
  btnPlacePolePanel: $('btnPlacePolePanel'),
  poleCoordsText: $('poleCoordsText'),
  stageMeta: $('stageMeta'),
  progressOverlay: $('progressOverlay'),
  progressText: $('progressText'),
  progressFill: $('progressFill'),
  dropScrim: $('dropScrim'),
  filmstripBar: $('filmstripBar'),
  filmstrip: $('filmstrip'),
  filmstripCount: $('filmstripCount'),
  btnEnableAll: $('btnEnableAll'),
  btnFlagOutliers: $('btnFlagOutliers'),
  btnSortFrames: $('btnSortFrames'),
  framesList: $('framesList'),
  framesSummary: $('framesSummary'),
  btnAddFramesTab: $('btnAddFramesTab'),
  btnReverseFrames: $('btnReverseFrames'),
  btnClearFrames: $('btnClearFrames'),
  exportModal: $('exportModal'),
  btnExportClose: $('btnExportClose'),
  btnExportCancel: $('btnExportCancel'),
  btnExportConfirm: $('btnExportConfirm'),
  exportFormat: $('exportFormat'),
  exportQualityGroup: $('exportQualityGroup'),
  exportQuality: $('exportQuality'),
  valExportQuality: $('valExportQuality'),
  exportRes: $('exportRes'),
  toast: $('toast'),
};

function showToast(msg, duration = 2600) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), duration);
}

function setProgress(active, fraction = 0, text = 'Processing…') {
  if (!active) {
    el.progressOverlay.classList.add('hidden');
    return;
  }
  el.progressOverlay.classList.remove('hidden');
  el.progressText.textContent = text;
  el.progressFill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

function getEnabledFrames() {
  return state.frames.filter((f) => f.enabled);
}

function getSelectedFrame() {
  if (!state.frames.length) return null;
  return state.frames.find((f) => f.id === state.selectedFrameId) || getEnabledFrames()[0] || state.frames[0];
}

function updateHeaderCounts() {
  const total = state.frames.length;
  const enabled = getEnabledFrames().length;
  if (total === 0) {
    el.framePill.classList.add('hidden');
    el.btnAddMore.classList.add('hidden');
    el.btnExportOpen.disabled = true;
    el.emptyState.classList.remove('hidden');
    el.viewer.classList.add('hidden');
    el.filmstripBar.classList.add('hidden');
    el.statusSub.textContent = 'Local · Private · HEIC Ready';
    el.framesSummary.textContent = 'No frames loaded yet.';
    return;
  }

  el.framePill.classList.remove('hidden');
  el.framePill.textContent = `${enabled} / ${total}`;
  el.btnAddMore.classList.remove('hidden');
  el.btnExportOpen.disabled = enabled === 0;
  el.emptyState.classList.add('hidden');
  el.viewer.classList.remove('hidden');
  el.filmstripBar.classList.remove('hidden');
  el.filmstripCount.textContent = `· ${enabled}/${total} active`;

  const totalExpSec = getEnabledFrames().reduce((s, f) => s + (f.exposureSec || 0), 0);
  const expText = totalExpSec > 0
    ? totalExpSec >= 60
      ? ` · ${(totalExpSec / 60).toFixed(1)}m total`
      : ` · ${Math.round(totalExpSec)}s total`
    : '';
  const ref = state.frames[0];
  el.statusSub.textContent = `${ref.width}×${ref.height}${expText}`;
  el.framesSummary.textContent = `${enabled} of ${total} frames included. Tap the eye icon to exclude a frame with headlights or airplane trails.`;
}

function computeTargetDimensions(refW, refH, maxEdge) {
  if (!maxEdge || maxEdge <= 0) return { width: refW, height: refH };
  const longest = Math.max(refW, refH);
  if (longest <= maxEdge) return { width: refW, height: refH };
  const scale = maxEdge / longest;
  return {
    width: Math.max(2, Math.round(refW * scale)),
    height: Math.max(2, Math.round(refH * scale)),
  };
}

async function loadFramePixels(frame, width, height) {
  // Reuse cached converted JPEG blob for HEIC on Chrome/Firefox so we never re-run libheif twice
  const srcBlob = frame.convertedBlob || frame.file;
  const decoded = await decodeImageFile(srcBlob);
  if (decoded.convertedBlob && !frame.convertedBlob) {
    frame.convertedBlob = decoded.convertedBlob;
  }
  const c = drawSourceToCanvas(decoded, width, height);
  decoded.cleanup?.();
  const ctx = c.getContext('2d', { willReadFrequently: true });
  return ctx.getImageData(0, 0, width, height).data;
}

async function renderSingleFrameToCanvas(canvas, frame, width, height) {
  if (!frame) return;
  const data = await loadFramePixels(frame, width, height);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(new ImageData(data, width, height), 0, 0);
}

function fitCanvasWrap() {
  if (!state.workW || !state.workH) return;
  const viewerRect = el.viewer.getBoundingClientRect();
  if (viewerRect.width <= 0 || viewerRect.height <= 0) return;
  const ratio = state.workW / state.workH;
  let w = viewerRect.width;
  let h = w / ratio;
  if (h > viewerRect.height) {
    h = viewerRect.height;
    w = h * ratio;
  }
  el.canvasWrap.style.width = `${Math.floor(w)}px`;
  el.canvasWrap.style.height = `${Math.floor(h)}px`;
}

function paintAdjustedResult() {
  if (!state.rawStackFloat || state.workW <= 0 || state.workH <= 0) return;
  const canvas = el.resultCanvas;
  if (canvas.width !== state.workW || canvas.height !== state.workH) {
    canvas.width = state.workW;
    canvas.height = state.workH;
  }
  fitCanvasWrap();
  const ctx = canvas.getContext('2d');
  const imgData = ctx.createImageData(state.workW, state.workH);
  applyAdjustments(state.rawStackFloat, imgData.data, state.adj);
  ctx.putImageData(imgData, 0, 0);
}

async function updateCompareCanvas() {
  if (!state.showCompare && !state.singleView) return;
  const frame = getSelectedFrame();
  if (!frame || state.workW <= 0 || state.workH <= 0) return;
  const idx = state.frames.indexOf(frame) + 1;
  el.compareLabelLeft.textContent = `Frame #${idx}`;
  await renderSingleFrameToCanvas(el.compareCanvas, frame, state.workW, state.workH);
}

function syncViewerOverlays() {
  const compareActive = state.showCompare && !state.singleView;
  el.btnCompare.classList.toggle('active', state.showCompare);
  el.btnSingleView.classList.toggle('active', state.singleView);
  el.singleViewLabel.textContent = state.singleView ? 'Single' : 'Stack';

  if (state.singleView) {
    el.compareLayer.classList.remove('hidden');
    el.compareLayer.style.clipPath = 'inset(0 0% 0 0)';
    el.compareDivider.classList.add('hidden');
  } else if (compareActive) {
    el.compareLayer.classList.remove('hidden');
    el.compareDivider.classList.remove('hidden');
    const rightInset = 100 - state.comparePct;
    el.compareLayer.style.clipPath = `inset(0 ${rightInset}% 0 0)`;
    el.compareDivider.style.left = `${state.comparePct}%`;
    el.compareDivider.setAttribute('aria-valuenow', String(Math.round(state.comparePct)));
  } else {
    el.compareLayer.classList.add('hidden');
    el.compareDivider.classList.add('hidden');
  }

  const showPole = state.placingPole || state.settings.gapArcEnabled;
  el.poleMarker.classList.toggle('hidden', !showPole || state.frames.length === 0);
  el.poleMarker.style.left = `${(state.settings.poleX * 100).toFixed(2)}%`;
  el.poleMarker.style.top = `${(state.settings.poleY * 100).toFixed(2)}%`;
  el.btnPlacePole.classList.toggle('active', state.placingPole);
  el.poleCoordsText.textContent = `Position Pole (${Math.round(state.settings.poleX * 100)}%, ${Math.round(state.settings.poleY * 100)}%)`;
}

function scheduleStack(delayMs = 110) {
  clearTimeout(state.stackTimer);
  state.stackTimer = setTimeout(() => {
    runStack();
  }, delayMs);
}

async function runStack() {
  const enabled = getEnabledFrames();
  updateHeaderCounts();
  if (enabled.length === 0) {
    state.rawStackFloat = null;
    const ctx = el.resultCanvas.getContext('2d');
    ctx.clearRect(0, 0, el.resultCanvas.width, el.resultCanvas.height);
    el.stageMeta.textContent = 'No active frames';
    return;
  }

  const jobId = ++state.stackJobId;
  const isCancelled = () => jobId !== state.stackJobId;

  const ref = enabled[0];
  const { width, height } = computeTargetDimensions(ref.width, ref.height, state.settings.workRes);
  state.workW = width;
  state.workH = height;

  const t0 = performance.now();
  setProgress(true, 0.02, `Preparing ${enabled.length} frames…`);

  try {
    const result = await stackFrames({
      frames: enabled,
      loadFrameData: loadFramePixels,
      width,
      height,
      settings: state.settings,
      onProgress: (frac, msg) => {
        if (!isCancelled()) setProgress(true, frac, msg);
      },
      isCancelled,
    });

    if (isCancelled() || !result) return;

    state.rawStackFloat = result;
    paintAdjustedResult();
    requestAnimationFrame(() => {
      fitCanvasWrap();
      syncViewerOverlays();
    });
    if (state.showCompare || state.singleView) {
      await updateCompareCanvas();
    }
    syncViewerOverlays();

    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    const modeLabel = {
      lighten: state.settings.cometEnabled ? 'Comet' : 'Lighten',
      average: 'Average',
      screen: 'Screen',
      additive: 'Additive',
    }[state.settings.blendMode];
    const gapLabel = [
      state.settings.gapBridgeEnabled ? 'Bridge' : '',
      state.settings.gapArcEnabled ? 'Arc' : '',
    ].filter(Boolean).join('+');
    el.stageMeta.textContent = `${width}×${height} · ${modeLabel}${gapLabel ? ' · ' + gapLabel : ''} · ${elapsed}s`;
  } catch (err) {
    console.error(err);
    showToast(`Stack error: ${err.message || 'Could not process image'}`);
  } finally {
    if (!isCancelled()) setProgress(false);
  }
}

// Frame list rendering
function renderFramesUI() {
  updateHeaderCounts();
  el.filmstrip.innerHTML = '';
  el.framesList.innerHTML = '';

  state.frames.forEach((f, idx) => {
    // Filmstrip thumb
    const thumb = document.createElement('div');
    thumb.className = 'thumb'
      + (f.id === state.selectedFrameId ? ' selected' : '')
      + (!f.enabled ? ' excluded' : '')
      + (f.outlier ? ' outlier' : '');
    thumb.setAttribute('role', 'listitem');
    thumb.title = `${f.name}${f.outlier ? ' (Outlier detected)' : ''}`;

    const img = document.createElement('img');
    img.src = f.thumbUrl;
    img.alt = f.name;
    img.draggable = false;
    thumb.appendChild(img);

    const num = document.createElement('span');
    num.className = 'thumb-idx';
    num.textContent = String(idx + 1);
    thumb.appendChild(num);

    const tog = document.createElement('button');
    tog.type = 'button';
    tog.className = 'thumb-toggle';
    tog.textContent = f.enabled ? '✓' : '×';
    tog.title = f.enabled ? 'Exclude this frame' : 'Include this frame';
    tog.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFrameEnabled(f.id);
    });
    thumb.appendChild(tog);

    thumb.addEventListener('click', async () => {
      state.selectedFrameId = f.id;
      renderFramesUI();
      if (state.showCompare || state.singleView) {
        await updateCompareCanvas();
        syncViewerOverlays();
      }
    });

    el.filmstrip.appendChild(thumb);

    // Frames tab row
    const row = document.createElement('div');
    row.className = 'frame-row' + (!f.enabled ? ' excluded' : '') + (f.outlier ? ' outlier' : '');

    const rImg = document.createElement('img');
    rImg.className = 'frame-row-thumb';
    rImg.src = f.thumbUrl;
    rImg.alt = f.name;
    rImg.addEventListener('click', async () => {
      state.selectedFrameId = f.id;
      state.singleView = true;
      await updateCompareCanvas();
      syncViewerOverlays();
      renderFramesUI();
    });
    row.appendChild(rImg);

    const info = document.createElement('div');
    info.className = 'frame-row-info';
    const name = document.createElement('div');
    name.className = 'frame-row-name';
    name.textContent = `${idx + 1}. ${f.name}`;
    const meta = document.createElement('div');
    meta.className = 'frame-row-meta';
    const parts = [`${f.width}×${f.height}`];
    const tStr = formatTimeShort(f.timestamp);
    if (tStr) parts.push(tStr);
    const eStr = formatExposure(f.exposureSec);
    if (eStr) parts.push(eStr);
    if (f.outlier) parts.push('OUTLIER');
    meta.textContent = parts.join(' · ');
    info.appendChild(name);
    info.appendChild(meta);
    row.appendChild(info);

    const btns = document.createElement('div');
    btns.className = 'frame-row-btns';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'mini-btn';
    upBtn.title = 'Move earlier';
    upBtn.disabled = idx === 0;
    upBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="18 15 12 9 6 15"/></svg>';
    upBtn.addEventListener('click', () => moveFrame(idx, -1));

    const dnBtn = document.createElement('button');
    dnBtn.type = 'button';
    dnBtn.className = 'mini-btn';
    dnBtn.title = 'Move later';
    dnBtn.disabled = idx === state.frames.length - 1;
    dnBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"/></svg>';
    dnBtn.addEventListener('click', () => moveFrame(idx, 1));

    const eyeBtn = document.createElement('button');
    eyeBtn.type = 'button';
    eyeBtn.className = 'mini-btn ' + (f.enabled ? 'on' : 'off');
    eyeBtn.title = f.enabled ? 'Exclude frame' : 'Include frame';
    eyeBtn.innerHTML = f.enabled
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.8 21.8 0 0 1 5.06-5.94M9.9 4.24A10.9 10.9 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-3.17 4.35"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
    eyeBtn.addEventListener('click', () => toggleFrameEnabled(f.id));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'mini-btn';
    delBtn.title = 'Remove frame';
    delBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
    delBtn.addEventListener('click', () => removeFrame(f.id));

    btns.appendChild(upBtn);
    btns.appendChild(dnBtn);
    btns.appendChild(eyeBtn);
    btns.appendChild(delBtn);
    row.appendChild(btns);
    el.framesList.appendChild(row);
  });
}

function toggleFrameEnabled(id) {
  const f = state.frames.find((x) => x.id === id);
  if (!f) return;
  f.enabled = !f.enabled;
  renderFramesUI();
  scheduleStack(40);
}

function removeFrame(id) {
  state.frames = state.frames.filter((x) => x.id !== id);
  if (state.selectedFrameId === id) {
    state.selectedFrameId = state.frames[0]?.id ?? null;
  }
  renderFramesUI();
  scheduleStack(40);
}

function moveFrame(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.frames.length) return;
  const [item] = state.frames.splice(index, 1);
  state.frames.splice(target, 0, item);
  renderFramesUI();
  scheduleStack(60);
}

function sortFrames() {
  state.sortMode = state.sortMode === 'time' ? 'name' : 'time';
  if (state.sortMode === 'time') {
    state.frames.sort((a, b) => a.timestamp - b.timestamp || a.name.localeCompare(b.name));
    showToast('Sorted by capture time');
  } else {
    state.frames.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    showToast('Sorted by filename');
  }
  renderFramesUI();
  scheduleStack(60);
}

function flagOutliers() {
  if (state.frames.length < 3) {
    showToast('Need at least 3 frames to detect outliers');
    return;
  }
  const lums = state.frames.map((f) => f.meanLum).sort((a, b) => a - b);
  const brights = state.frames.map((f) => f.brightFrac).sort((a, b) => a - b);
  const medLum = lums[Math.floor(lums.length / 2)];
  const medBright = brights[Math.floor(brights.length / 2)];

  const madLum = Math.max(
    1.2,
    state.frames.map((f) => Math.abs(f.meanLum - medLum)).sort((a, b) => a - b)[Math.floor(lums.length / 2)]
  );
  const madBright = Math.max(
    0.002,
    state.frames.map((f) => Math.abs(f.brightFrac - medBright)).sort((a, b) => a - b)[Math.floor(brights.length / 2)]
  );

  let flagged = 0;
  for (const f of state.frames) {
    const lumZ = (f.meanLum - medLum) / madLum;
    const brightZ = (f.brightFrac - medBright) / madBright;
    const isOutlier = lumZ > 3.2 || brightZ > 4.0;
    f.outlier = isOutlier;
    if (isOutlier) flagged++;
  }

  renderFramesUI();
  if (flagged > 0) {
    showToast(`Flagged ${flagged} bright outlier frame${flagged > 1 ? 's' : ''} (tap ✓ to exclude)`);
  } else {
    showToast('All frames look consistent — no outliers found');
  }
}

// Ingest real files (including HEIC)
async function ingestFiles(fileList, presetMetas = null) {
  const files = Array.from(fileList).filter((f) => {
    const n = (f.name || '').toLowerCase();
    return f.type.startsWith('image/') || n.endsWith('.heic') || n.endsWith('.heif');
  });

  if (files.length === 0) {
    showToast('No supported image or HEIC files found');
    return;
  }

  // Reveal viewer immediately for progress feedback
  el.emptyState.classList.add('hidden');
  el.viewer.classList.remove('hidden');

  let added = 0;
  let failed = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    setProgress(true, i / files.length, `Importing ${i + 1}/${files.length}: ${file.name}`);
    await new Promise((r) => setTimeout(r, 0));
    try {
      const meta = presetMetas ? presetMetas[i] : await readPhotoMeta(file);
      const decoded = await decodeImageFile(file, (msg) => setProgress(true, i / files.length, msg));
      const info = createThumbnailAndStats(decoded, 180);
      decoded.cleanup?.();

      const item = {
        id: frameIdSeq++,
        file,
        convertedBlob: decoded.convertedBlob || null,
        name: file.name,
        width: info.width,
        height: info.height,
        thumbUrl: info.thumbUrl,
        timestamp: meta.timestamp || file.lastModified || Date.now(),
        exposureSec: meta.exposureSec || null,
        iso: meta.iso || null,
        meanLum: info.meanLum,
        brightFrac: info.brightFrac,
        enabled: true,
        outlier: false,
      };
      state.frames.push(item);
      if (!state.selectedFrameId) state.selectedFrameId = item.id;
      added++;
    } catch (err) {
      console.error('Failed to import', file.name, err);
      failed++;
    }
  }

  // Auto-sort by capture time
  state.frames.sort((a, b) => a.timestamp - b.timestamp || a.name.localeCompare(b.name, undefined, { numeric: true }));
  renderFramesUI();
  setProgress(false);

  if (added > 0) {
    showToast(`Added ${added} frame${added > 1 ? 's' : ''}${failed ? ` (${failed} failed)` : ''}`);
    await runStack();
  } else {
    updateHeaderCounts();
    showToast('Could not decode selected files. On desktop Chrome, ensure internet is on for HEIC decoding.', 4000);
  }
}

// Export full-resolution stack
async function performExport() {
  const enabled = getEnabledFrames();
  if (enabled.length === 0) return;

  el.exportModal.classList.add('hidden');
  const format = el.exportFormat.value;
  const quality = Number(el.exportQuality.value);
  const resChoice = el.exportRes.value;
  const ref = enabled[0];

  let outW = state.workW;
  let outH = state.workH;
  let floatBuf = state.rawStackFloat;

  if (resChoice !== 'current') {
    const cap = Number(resChoice);
    const dims = computeTargetDimensions(ref.width, ref.height, cap);
    outW = dims.width;
    outH = dims.height;

    if (outW !== state.workW || outH !== state.workH || !floatBuf) {
      setProgress(true, 0.02, `Rendering export (${outW}×${outH})…`);
      floatBuf = await stackFrames({
        frames: enabled,
        loadFrameData: loadFramePixels,
        width: outW,
        height: outH,
        settings: state.settings,
        onProgress: (frac, msg) => setProgress(true, frac, `Export · ${msg}`),
      });
    }
  }

  if (!floatBuf) {
    setProgress(false);
    return;
  }

  setProgress(true, 0.96, 'Encoding final image…');
  await new Promise((r) => setTimeout(r, 0));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext('2d');
  const imgData = ctx.createImageData(outW, outH);
  applyAdjustments(floatBuf, imgData.data, state.adj);
  ctx.putImageData(imgData, 0, 0);

  const ext = format === 'image/png' ? 'png' : 'jpg';
  const filename = `trailstack-${state.settings.blendMode}-${Date.now()}.${ext}`;

  const blob = await new Promise((resolve) => outCanvas.toBlob(resolve, format, quality));
  setProgress(false);

  if (!blob) {
    showToast('Export failed — try a slightly lower resolution');
    return;
  }

  // On iOS Safari, Web Share saves straight to Photos smoothly when supported
  const exportFile = new File([blob], filename, { type: format });
  if (navigator.canShare && navigator.canShare({ files: [exportFile] }) && /iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    try {
      await navigator.share({ files: [exportFile], title: 'TrailStack Exposure' });
      showToast('Shared / saved!');
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  showToast(`Saved ${filename} (${outW}×${outH})`);
}

// Event bindings
function bindUI() {
  // Tabs
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab;
      document.querySelectorAll('.tab').forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('.tab-panel').forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${target}`);
      });
    });
  });

  // File pickers
  const triggerPick = () => el.fileInput.click();
  el.btnChooseFiles.addEventListener('click', triggerPick);
  el.btnAddMore.addEventListener('click', triggerPick);
  el.btnAddFramesTab.addEventListener('click', triggerPick);
  el.fileInput.addEventListener('change', (e) => {
    if (e.target.files?.length) {
      ingestFiles(e.target.files);
      e.target.value = '';
    }
  });

  // Demo loader
  el.btnLoadDemo.addEventListener('click', async () => {
    el.emptyState.classList.add('hidden');
    el.viewer.classList.remove('hidden');
    setProgress(true, 0.2, 'Generating 10 star-trail frames (with gaps & airplane outlier)…');
    await new Promise((r) => setTimeout(r, 20));
    const demos = await generateDemoFrames(10, 1280, 853);
    state.settings.poleX = 0.5;
    state.settings.poleY = 0.34;
    await ingestFiles(
      demos.map((d) => d.file),
      demos.map((d) => ({ timestamp: d.timestamp, exposureSec: d.exposureSec, iso: d.iso }))
    );
    showToast('Tip: Try "Flag Outliers", "Comet Trails", and "Gap Fill"!');
  });

  // Drag and drop on stage
  let dragDepth = 0;
  ['dragenter', 'dragover'].forEach((evt) => {
    el.stage.addEventListener(evt, (e) => {
      e.preventDefault();
      if (evt === 'dragenter') dragDepth++;
      el.dropScrim.classList.remove('hidden');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    el.stage.addEventListener(evt, (e) => {
      e.preventDefault();
      if (evt === 'dragleave') dragDepth = Math.max(0, dragDepth - 1);
      else dragDepth = 0;
      if (dragDepth === 0) el.dropScrim.classList.add('hidden');
    });
  });
  el.stage.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) {
      ingestFiles(e.dataTransfer.files);
    }
  });

  // Stage quick toolbar
  el.btnCompare.addEventListener('click', async () => {
    if (!state.frames.length) return;
    state.singleView = false;
    state.showCompare = !state.showCompare;
    if (state.showCompare) await updateCompareCanvas();
    syncViewerOverlays();
  });

  el.btnSingleView.addEventListener('click', async () => {
    if (!state.frames.length) return;
    state.singleView = !state.singleView;
    if (state.singleView) await updateCompareCanvas();
    syncViewerOverlays();
  });

  const togglePolePlacement = () => {
    if (!state.frames.length) return;
    state.placingPole = !state.placingPole;
    syncViewerOverlays();
    if (state.placingPole) showToast('Tap or drag the amber Pole ring onto the star center');
  };
  el.btnPlacePole.addEventListener('click', togglePolePlacement);
  el.btnPlacePolePanel.addEventListener('click', togglePolePlacement);

  // Compare divider dragging (mouse & touch)
  let draggingCompare = false;
  const setCompareFromClientX = (clientX) => {
    const rect = el.canvasWrap.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    state.comparePct = pct;
    syncViewerOverlays();
  };
  el.compareDivider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    draggingCompare = true;
    el.compareDivider.setPointerCapture(e.pointerId);
  });
  el.compareDivider.addEventListener('pointermove', (e) => {
    if (!draggingCompare) return;
    setCompareFromClientX(e.clientX);
  });
  el.compareDivider.addEventListener('pointerup', () => {
    draggingCompare = false;
  });

  // Pole dragging (mouse & touch)
  let draggingPole = false;
  const updatePoleFromClient = (clientX, clientY, commit) => {
    const rect = el.resultCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    state.settings.poleX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    state.settings.poleY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    syncViewerOverlays();
    if (commit && state.settings.gapArcEnabled) scheduleStack(140);
  };
  el.poleMarker.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    draggingPole = true;
    el.poleMarker.setPointerCapture(e.pointerId);
  });
  el.poleMarker.addEventListener('pointermove', (e) => {
    if (!draggingPole) return;
    updatePoleFromClient(e.clientX, e.clientY, false);
  });
  el.poleMarker.addEventListener('pointerup', (e) => {
    if (!draggingPole) return;
    draggingPole = false;
    updatePoleFromClient(e.clientX, e.clientY, true);
  });
  el.canvasWrap.addEventListener('pointerdown', (e) => {
    if (!state.placingPole || e.target === el.poleMarker || el.poleMarker.contains(e.target)) return;
    updatePoleFromClient(e.clientX, e.clientY, true);
  });

  // Filmstrip & Frames tab actions
  el.btnEnableAll.addEventListener('click', () => {
    state.frames.forEach((f) => { f.enabled = true; });
    renderFramesUI();
    scheduleStack(40);
  });
  el.btnFlagOutliers.addEventListener('click', flagOutliers);
  el.btnSortFrames.addEventListener('click', sortFrames);
  el.btnReverseFrames.addEventListener('click', () => {
    state.frames.reverse();
    renderFramesUI();
    scheduleStack(60);
  });
  el.btnClearFrames.addEventListener('click', () => {
    state.frames = [];
    state.selectedFrameId = null;
    state.rawStackFloat = null;
    state.showCompare = false;
    state.singleView = false;
    state.placingPole = false;
    renderFramesUI();
    syncViewerOverlays();
  });

  // Blend mode cards
  document.querySelectorAll('#blendModeGrid .mode-card').forEach((card) => {
    card.addEventListener('click', () => {
      document.querySelectorAll('#blendModeGrid .mode-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
      const mode = card.dataset.mode;
      state.settings.blendMode = mode;
      $('blendStrengthGroup').classList.toggle('hidden', mode !== 'screen' && mode !== 'additive');
      $('cometGroup').classList.toggle('hidden', mode === 'average' || mode === 'additive');
      scheduleStack(80);
    });
  });

  // Blend strength
  $('blendStrength').addEventListener('input', (e) => {
    state.settings.blendStrength = Number(e.target.value);
    $('valBlendStrength').textContent = state.settings.blendStrength.toFixed(2);
    scheduleStack(140);
  });

  // Comet controls
  $('cometEnabled').addEventListener('change', (e) => {
    state.settings.cometEnabled = e.target.checked;
    $('cometControls').classList.toggle('hidden', !e.target.checked);
    scheduleStack(80);
  });
  $('cometFade').addEventListener('input', (e) => {
    state.settings.cometFade = Number(e.target.value);
    $('valCometFade').textContent = `${Math.round(state.settings.cometFade * 100)}%`;
    scheduleStack(160);
  });
  $('cometCurve').addEventListener('input', (e) => {
    state.settings.cometCurve = Number(e.target.value);
    $('valCometCurve').textContent = state.settings.cometCurve.toFixed(1);
    scheduleStack(160);
  });
  document.querySelectorAll('#cometDirection .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#cometDirection .seg').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.settings.cometDirection = btn.dataset.dir;
      scheduleStack(80);
    });
  });

  // Working resolution & hot pixels
  $('workRes').addEventListener('change', (e) => {
    state.settings.workRes = Number(e.target.value);
    scheduleStack(60);
  });
  $('hotPixelEnabled').addEventListener('change', (e) => {
    state.settings.hotPixelEnabled = e.target.checked;
    scheduleStack(80);
  });

  // Gap Fill: Smart Bridge
  $('gapBridgeEnabled').addEventListener('change', (e) => {
    state.settings.gapBridgeEnabled = e.target.checked;
    $('gapBridgeControls').classList.toggle('hidden', !e.target.checked);
    scheduleStack(80);
  });
  $('gapBridgeRadius').addEventListener('input', (e) => {
    state.settings.gapBridgeRadius = Number(e.target.value);
    $('valGapBridgeRadius').textContent = `${state.settings.gapBridgeRadius} px`;
    scheduleStack(180);
  });
  $('gapBridgeThreshold').addEventListener('input', (e) => {
    state.settings.gapBridgeThreshold = Number(e.target.value);
    $('valGapBridgeThreshold').textContent = String(state.settings.gapBridgeThreshold);
    scheduleStack(180);
  });
  $('gapBridgeStrength').addEventListener('input', (e) => {
    state.settings.gapBridgeStrength = Number(e.target.value);
    $('valGapBridgeStrength').textContent = `${Math.round(state.settings.gapBridgeStrength * 100)}%`;
    scheduleStack(180);
  });

  // Gap Fill: Pole-Arc
  $('gapArcEnabled').addEventListener('change', (e) => {
    state.settings.gapArcEnabled = e.target.checked;
    $('gapArcControls').classList.toggle('hidden', !e.target.checked);
    syncViewerOverlays();
    scheduleStack(100);
  });
  $('gapArcAuto').addEventListener('change', (e) => {
    state.settings.gapArcAuto = e.target.checked;
    $('gapArcManualGroup').classList.toggle('hidden', e.target.checked);
    scheduleStack(100);
  });
  $('gapArcAngle').addEventListener('input', (e) => {
    const deg = Number(e.target.value);
    state.settings.gapArcAngle = deg;
    $('valGapArcAngle').textContent = `${deg.toFixed(1)}°`;
    $('arcTimeHint').textContent = `Earth rotates ~0.25°/min · ${deg.toFixed(1)}° ≈ ${(deg / 0.25).toFixed(1)} min total per step.`;
    scheduleStack(180);
  });
  document.querySelectorAll('#gapArcDir .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#gapArcDir .seg').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.settings.gapArcDir = btn.dataset.dir;
      scheduleStack(100);
    });
  });
  $('gapArcThreshold').addEventListener('input', (e) => {
    state.settings.gapArcThreshold = Number(e.target.value);
    $('valGapArcThreshold').textContent = String(state.settings.gapArcThreshold);
    scheduleStack(180);
  });
  $('gapArcFade').addEventListener('input', (e) => {
    state.settings.gapArcFade = Number(e.target.value);
    $('valGapArcFade').textContent = `${Math.round(state.settings.gapArcFade * 100)}%`;
    scheduleStack(180);
  });

  // Adjustments (instant non-destructive!)
  const bindAdj = (id, key, fmt) => {
    const input = $(id);
    const label = $('val' + id.charAt(0).toUpperCase() + id.slice(1));
    input.addEventListener('input', () => {
      state.adj[key] = Number(input.value);
      label.textContent = fmt(state.adj[key]);
      paintAdjustedResult();
    });
  };
  bindAdj('adjExposure', 'exposure', (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} EV`);
  bindAdj('adjBlack', 'black', (v) => `${Math.round(v * 100)}%`);
  bindAdj('adjContrast', 'contrast', (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`);
  bindAdj('adjHighlights', 'highlights', (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`);
  bindAdj('adjSaturation', 'saturation', (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`);
  bindAdj('adjWarmth', 'warmth', (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`);

  $('btnResetAdjust').addEventListener('click', () => {
    state.adj = { exposure: 0, black: 0, contrast: 0, highlights: 0, saturation: 0, warmth: 0 };
    $('adjExposure').value = 0; $('valAdjExposure').textContent = '0.00 EV';
    $('adjBlack').value = 0; $('valAdjBlack').textContent = '0%';
    $('adjContrast').value = 0; $('valAdjContrast').textContent = '0%';
    $('adjHighlights').value = 0; $('valAdjHighlights').textContent = '0%';
    $('adjSaturation').value = 0; $('valAdjSaturation').textContent = '0%';
    $('adjWarmth').value = 0; $('valAdjWarmth').textContent = '0';
    paintAdjustedResult();
  });

  // Export modal
  el.btnExportOpen.addEventListener('click', () => {
    el.exportModal.classList.remove('hidden');
  });
  const closeExport = () => el.exportModal.classList.add('hidden');
  el.btnExportClose.addEventListener('click', closeExport);
  el.btnExportCancel.addEventListener('click', closeExport);
  el.exportModal.addEventListener('click', (e) => {
    if (e.target === el.exportModal) closeExport();
  });
  el.exportFormat.addEventListener('change', () => {
    el.exportQualityGroup.classList.toggle('hidden', el.exportFormat.value === 'image/png');
  });
  el.exportQuality.addEventListener('input', (e) => {
    el.valExportQuality.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  el.btnExportConfirm.addEventListener('click', performExport);

  window.addEventListener('resize', () => {
    fitCanvasWrap();
    syncViewerOverlays();
  });
}

bindUI();
updateHeaderCounts();
syncViewerOverlays();
