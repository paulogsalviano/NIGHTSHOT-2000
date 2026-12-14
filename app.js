const canvas = document.getElementById('gl-canvas');
const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, alpha: false });
const video = document.getElementById('camera-feed');

// Controles UI
const startOverlay = document.getElementById('start-overlay');
const shutterFlash = document.getElementById('shutter-flash');
const btnPower = document.getElementById('btn-power');
const btnFlash = document.getElementById('btn-flash');
const resSelect = document.getElementById('res-select');
const btnHudOrient = document.getElementById('btn-hud-orient');
const btnFlip = document.getElementById('btn-flip');
const btnMode = document.getElementById('btn-mode');
const btnPhoto = document.getElementById('btn-photo');
const btnRec = document.getElementById('btn-rec');
const btnRecLabel = document.getElementById('btn-rec-label');
const btnSaveOpen = document.getElementById('btn-save-open');

// Modal da Lista de Mídias
const mediaModal = document.getElementById('media-modal');
const mediaModalTitle = document.getElementById('media-modal-title');
const mediaListEl = document.getElementById('media-list');
const btnCloseModal = document.getElementById('btn-close-modal');
const btnClearAll = document.getElementById('btn-clear-all');

// Modal de Pré-visualização
const previewModal = document.getElementById('preview-modal');
const previewModalTitle = document.getElementById('preview-modal-title');
const previewStage = document.getElementById('preview-stage');
const previewInfo = document.getElementById('preview-info');
const btnPreviewSave = document.getElementById('btn-preview-save');
const btnPreviewDel = document.getElementById('btn-preview-del');
const btnClosePreview = document.getElementById('btn-close-preview');

// Sliders & Readouts (ordem: 1 Night mode, 2 Film grain, 3 CCD bloom, 4 Glitch, 5 Fisheye, 6 Zoom)
const nightSlider = document.getElementById('night-slider');
const grainSlider = document.getElementById('grain-slider');
const bloomSlider = document.getElementById('bloom-slider');
const glitchSlider = document.getElementById('glitch-slider');
const fisheyeSlider = document.getElementById('fisheye-slider');
const zoomSlider = document.getElementById('zoom-slider');

const valNight = document.getElementById('val-night');
const valGrain = document.getElementById('val-grain');
const valBloom = document.getElementById('val-bloom');
const valGlitch = document.getElementById('val-glitch');
const valFisheye = document.getElementById('val-fisheye');
const valZoom = document.getElementById('val-zoom');

// HUD 9:16 (Vertical)
const hudOverlay = document.getElementById('hud-overlay');
const recIndicator = document.getElementById('rec-indicator');
const timecodeEl = document.getElementById('timecode');
const hudIrTag = document.getElementById('hud-ir-tag');
const hudResLabel = document.getElementById('hud-res-label');
const hudFlashState = document.getElementById('hud-flash-state');
const hudFisheyeVal = document.getElementById('hud-fisheye-val');
const hudZoomVal = document.getElementById('hud-zoom-val');
const hudGrainVal = document.getElementById('hud-grain-val');
const hudBloomVal = document.getElementById('hud-bloom-val');
const hudDate = document.getElementById('hud-date');

// HUD 16:9 (Horizontal)
const hudLandscape16x9 = document.getElementById('hud-landscape-16x9');
const l16RecIndicator = document.getElementById('l16-rec-indicator');
const l16Timecode = document.getElementById('l16-timecode');
const l16IrTag = document.getElementById('l16-ir-tag');
const l16ResLabel = document.getElementById('l16-res-label');
const l16Telemetry = document.getElementById('l16-telemetry');
const l16Date = document.getElementById('l16-date');

let currentStream = null;
let facingMode = 'environment';
let torchOn = false;
let irFlareStartMs = 0;
const IR_FLARE_DURATION_MS = 850;
let smoothedNearProx = 0.0;
let lastProxSampleMs = 0;
const proxSampleCanvas = document.createElement('canvas');
proxSampleCanvas.width = 48;
proxSampleCanvas.height = 84;
const proxSampleCtx = proxSampleCanvas.getContext('2d', { willReadFrequently: true });

// Controle errático de flash / strobo no modo ERR (apenas quando algum efeito visual está ativo)
const errFlashCtrl = {
  nextHwToggleMs: 0,
  hwDesiredOn: false,
  hwBusy: false,
  lastAppliedHw: null,
  strobePulse: 0.0,
  nextStrobeStepMs: 0,
  strobeBurstRemaining: 0
};
let mediaRecorder = null;
let recordedChunks = [];
let isRecording = false;
let recStartTime = 0;
let lastRecDurationMs = 0;
let startTime = performance.now();
let renderLoopRunning = false;
let wakeLock = null;
let sharedAudioCtx = null;
let activePreviewId = null;

// ==========================================
// BLOQUEIO DE ZOOM DE TELA (PINÇA / 2 TOQUES)
// O zoom óptico/digital da câmera no slider ZOOM continua normal
// ==========================================
(function lockPageZoom() {
  let lastTouchEnd = 0;

  document.addEventListener('gesturestart', (e) => {
    e.preventDefault();
  }, { passive: false });

  document.addEventListener('gesturechange', (e) => {
    e.preventDefault();
  }, { passive: false });

  document.addEventListener('gestureend', (e) => {
    e.preventDefault();
  }, { passive: false });

  document.addEventListener('touchstart', (e) => {
    if (e.touches && e.touches.length > 1) {
      e.preventDefault();
    }
  }, { passive: false });

  document.addEventListener('touchmove', (e) => {
    if (e.touches && e.touches.length > 1) {
      e.preventDefault();
    }
  }, { passive: false });

  document.addEventListener('touchend', (e) => {
    const now = Date.now();
    if (now - lastTouchEnd <= 320) {
      e.preventDefault();
    }
    lastTouchEnd = now;
  }, { passive: false });

  document.addEventListener('dblclick', (e) => {
    e.preventDefault();
  }, { passive: false });
})();

// Modos de captura:
// 'std'  -> Standard 30 FPS NightShot
// 'step' -> Step-Printing 12 FPS + Quadros Fantasmas
// 'err'  -> Jitter (0.1s a 4s) com looping ping-pong + bad tracking + CRT scanlines; e NO SIGNAL (0.1s a 4s) com queda brusca de frames; além do HUD burn-in piscando + aviso "error" vermelho discreto
// 'trm'  -> Visão Térmica Roxo / Rosa / Vermelho
const CAPTURE_MODES = ['std', 'step', 'err', 'trm'];
let lastStepDrawMs = 0;
let lastErrFrameDropMs = 0;

// Buffer de quadros fantasmas para STEP e LOOP ping-pong do JITTER
const ghostSnapCanvas = document.createElement('canvas');
const ghostSnapCtx = ghostSnapCanvas.getContext('2d', { willReadFrequently: true });
let hasGhost1 = false;
let hasGhost2 = false;
let lastLoopSnapMs = 0;

// Canvas OSD para queimar "NO SIGNAL" e o burn-in de HUD + aviso "error" vermelho no modo ERR
const osdCanvas = document.createElement('canvas');
osdCanvas.width = 720;
osdCanvas.height = 1280;
const osdCtx = osdCanvas.getContext('2d');
let lastOsdSignature = '';

// Armazenamento de mídias capturadas na sessão
const capturedItems = []; // { id, type, filename, blob, url, thumbUrl, dateStr, timeStr, sizeStr }

const RESOLUTIONS = {
  '360':  { width: 360,  height: 640,  label: '360P',  bitrate: 1800000 },
  '480':  { width: 480,  height: 854,  label: '480P',  bitrate: 3000000 },
  '720':  { width: 720,  height: 1280, label: '720P',  bitrate: 5500000 },
  '1080': { width: 1080, height: 1920, label: '1080P', bitrate: 10000000 }
};

function randomDurationMs(minSec = 0.1, maxSec = 4.0) {
  return (minSec + Math.random() * (maxSec - minSec)) * 1000;
}

// ==========================================
// 1. PERSISTÊNCIA DOS AJUSTES (localStorage)
// ==========================================
const SETTINGS_STORAGE_KEY = 'nightshot_2000_settings_v11';

const DEFAULT_SETTINGS = {
  nightLevel: 0.85,
  grain: 0.45,
  bloom: 0.60,
  glitchAmount: 0.40,
  fisheye: 0.65,
  zoom: 1.0,
  resKey: '720',
  captureMode: 'std',
  landscapeHud: false // false = vertical (9:16), true = horizontal (16:9)
};

function loadSavedSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    const modeVal = CAPTURE_MODES.includes(parsed.captureMode) ? parsed.captureMode : 'std';
    return {
      nightLevel: typeof parsed.nightLevel === 'number' ? parsed.nightLevel : DEFAULT_SETTINGS.nightLevel,
      grain: typeof parsed.grain === 'number' ? parsed.grain : DEFAULT_SETTINGS.grain,
      bloom: typeof parsed.bloom === 'number' ? parsed.bloom : DEFAULT_SETTINGS.bloom,
      glitchAmount: typeof parsed.glitchAmount === 'number' ? parsed.glitchAmount : DEFAULT_SETTINGS.glitchAmount,
      fisheye: typeof parsed.fisheye === 'number' ? parsed.fisheye : DEFAULT_SETTINGS.fisheye,
      zoom: typeof parsed.zoom === 'number' ? Math.min(8.0, Math.max(1.0, parsed.zoom)) : DEFAULT_SETTINGS.zoom,
      resKey: parsed.resKey && RESOLUTIONS[parsed.resKey] ? parsed.resKey : DEFAULT_SETTINGS.resKey,
      captureMode: modeVal,
      landscapeHud: typeof parsed.landscapeHud === 'boolean' ? parsed.landscapeHud : DEFAULT_SETTINGS.landscapeHud
    };
  } catch (e) {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({
      nightLevel: params.nightLevel,
      grain: params.grain,
      bloom: params.bloom,
      glitchAmount: params.glitchAmount,
      fisheye: params.fisheye,
      zoom: params.zoom,
      resKey: currentResKey,
      captureMode: currentMode,
      landscapeHud: isLandscapeHud
    }));
  } catch (e) {}
}

const savedSettings = loadSavedSettings();
let currentResKey = savedSettings.resKey;
let currentMode = savedSettings.captureMode;
let isLandscapeHud = savedSettings.landscapeHud;

const params = {
  nightLevel: savedSettings.nightLevel,
  grain: savedSettings.grain,
  bloom: savedSettings.bloom,
  glitchAmount: savedSettings.glitchAmount,
  fisheye: savedSettings.fisheye,
  zoom: savedSettings.zoom,
  mirror: 0.0
};

function syncLandscapeHudTexts() {
  l16RecIndicator.textContent = recIndicator.textContent;
  l16RecIndicator.className = recIndicator.className;
  l16Timecode.textContent = timecodeEl.textContent;
  l16IrTag.textContent = hudIrTag.textContent;
  l16ResLabel.textContent = `${RESOLUTIONS[currentResKey].label} 16:9`;
  l16Telemetry.textContent = `${hudFlashState.textContent} ${hudFisheyeVal.textContent} ${hudZoomVal.textContent} ${hudGrainVal.textContent} ${hudBloomVal.textContent}`;
  l16Date.textContent = hudDate.textContent;
}

function resetGhostFrames() {
  hasGhost1 = false;
  hasGhost2 = false;
  lastLoopSnapMs = 0;
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, ghostTex1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, ghostTex2);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
  gl.activeTexture(gl.TEXTURE0);
}

function uploadOsdCanvas() {
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, osdTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, osdCanvas);
  gl.activeTexture(gl.TEXTURE0);
}

function clearOsdTexture() {
  if (lastOsdSignature === 'off') return;
  lastOsdSignature = 'off';
  osdCtx.clearRect(0, 0, osdCanvas.width, osdCanvas.height);
  uploadOsdCanvas();
}

function renderBurnedHudAndError(ctx, w, h, landscape, blinkHudOn, showRedError) {
  const recText = recIndicator.textContent || 'STBY';
  const tcText = timecodeEl.textContent || '00:00:00:00';
  const tagText = hudIrTag.textContent || 'SYS ERR [AUTO]';
  const resText = `${RESOLUTIONS[currentResKey].label} ${landscape ? '16:9' : '9:16'}`;
  const teleText = `${hudFlashState.textContent} ${hudFisheyeVal.textContent} ${hudZoomVal.textContent} ${hudGrainVal.textContent} ${hudBloomVal.textContent}`;
  const dateText = hudDate.textContent || '12 DEC 2000';

  if (blinkHudOn) {
    ctx.save();
    ctx.shadowColor = 'rgba(77, 255, 115, 0.72)';
    ctx.shadowBlur = 10;
    ctx.fillStyle = 'rgba(77, 255, 115, 0.76)';
    ctx.strokeStyle = 'rgba(77, 255, 115, 0.76)';

    if (landscape) {
      // HUD 16:9 rotacionado horizontalmente para leitura deitada dentro do visor
      const hudW = h * 0.92;
      const hudH = hudW * (9 / 16);
      const padX = Math.round(hudW * 0.035);
      const padY = Math.round(hudH * 0.055);
      const fontTop = Math.max(14, Math.round(hudW * 0.022));
      const fontBot = Math.max(12, Math.round(hudW * 0.019));

      ctx.translate(w * 0.5, h * 0.5);
      ctx.rotate(Math.PI / 2);

      ctx.font = `bold ${fontTop}px "Courier New", Courier, monospace`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(`${recText} ${tcText}`, -hudW * 0.5 + padX, -hudH * 0.5 + padY);

      ctx.textAlign = 'center';
      ctx.fillText(tagText, 0, -hudH * 0.5 + padY);

      ctx.textAlign = 'right';
      ctx.fillText(resText, hudW * 0.5 - padX, -hudH * 0.5 + padY);

      ctx.textBaseline = 'bottom';
      ctx.font = `bold ${fontBot}px "Courier New", Courier, monospace`;
      ctx.textAlign = 'left';
      ctx.fillText(teleText, -hudW * 0.5 + padX, hudH * 0.5 - padY);

      ctx.textAlign = 'right';
      ctx.fillText(dateText, hudW * 0.5 - padX, hudH * 0.5 - padY);

      const boxSize = Math.round(hudH * 0.09);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(-boxSize * 0.5, -boxSize * 0.5, boxSize, boxSize);
    } else {
      const padX = Math.round(w * 0.032);
      const padY = Math.round(h * 0.024);
      const fontTop = Math.max(18, Math.round(w * 0.028));
      const fontBot = Math.max(15, Math.round(w * 0.023));

      ctx.font = `bold ${fontTop}px "Courier New", Courier, monospace`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(`${recText} ${tcText}`, padX, padY);

      ctx.textAlign = 'center';
      ctx.fillText(tagText, w * 0.5, padY);

      ctx.textAlign = 'right';
      ctx.fillText(resText, w - padX, padY);

      ctx.textBaseline = 'bottom';
      ctx.font = `bold ${fontBot}px "Courier New", Courier, monospace`;
      ctx.textAlign = 'left';
      ctx.fillText(teleText, padX, h - padY);

      ctx.textAlign = 'right';
      ctx.fillText(dateText, w - padX, h - padY);

      const boxSize = Math.round(Math.min(w, h) * 0.036);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(w * 0.5 - boxSize * 0.5, h * 0.5 - boxSize * 0.5, boxSize, boxSize);
    }

    ctx.restore();
  }

  // Aviso "error" vermelho em lugar discreto da tela
  if (showRedError) {
    ctx.save();
    const jx = (Math.random() - 0.5) * 3;
    const jy = (Math.random() - 0.5) * 2;

    if (landscape) {
      const hudW = h * 0.92;
      const hudH = hudW * (9 / 16);
      const errFont = Math.max(13, Math.round(hudW * 0.021));
      ctx.translate(w * 0.5, h * 0.5);
      ctx.rotate(Math.PI / 2);
      ctx.font = `bold ${errFont}px "Courier New", Courier, monospace`;
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';

      const ex = -hudW * 0.5 + Math.round(hudW * 0.035) + jx;
      const ey = hudH * 0.5 - Math.round(hudH * 0.055) - errFont - 6 + jy;

      ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.fillText('error', ex + 1, ey + 1);
      ctx.fillStyle = 'rgba(255, 42, 42, 0.92)';
      ctx.fillText('error', ex, ey);
    } else {
      const errFont = Math.max(14, Math.round(w * 0.021));
      ctx.font = `bold ${errFont}px "Courier New", Courier, monospace`;
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';

      const ex = Math.round(w * 0.032) + jx;
      const ey = Math.round(h - h * 0.024 - errFont - 8) + jy;

      ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.fillText('error', ex + 1, ey + 1);
      ctx.fillStyle = 'rgba(255, 42, 42, 0.92)';
      ctx.fillText('error', ex, ey);
    }
    ctx.restore();
  }
}

function updateErrBurnInOsd(nowMs, errState, landscape = isLandscapeHud) {
  if (currentMode !== 'err') {
    clearOsdTexture();
    return;
  }

  const isNoSignal = errState && errState.staticBurst > 0.001;
  // HUD burn-in pisca intermitentemente no modo ERR
  const blinkPhase = Math.floor(nowMs / 240);
  const blinkHudOn = (blinkPhase % 3) !== 0;
  const showRedError = Math.floor(nowMs / 190) % 2 === 0;
  const noSignalBlink = isNoSignal && (Math.floor(nowMs / 120) % 2 === 0 || errState.staticBurst > 0.75);

  const sig = `${landscape ? 'L' : 'P'}|${blinkHudOn ? 1 : 0}|${showRedError ? 1 : 0}|${noSignalBlink ? 1 : 0}|${Math.floor(nowMs / 90)}`;
  if (sig === lastOsdSignature) return;
  lastOsdSignature = sig;

  const w = osdCanvas.width;
  const h = osdCanvas.height;
  osdCtx.clearRect(0, 0, w, h);

  renderBurnedHudAndError(osdCtx, w, h, landscape, blinkHudOn, showRedError);

  if (noSignalBlink) {
    const intensity = errState.staticBurst || 0.8;
    const jitterX = (Math.random() - 0.5) * 14 * intensity;
    const jitterY = (Math.random() - 0.5) * 8 * intensity;

    osdCtx.save();
    const cx = w * 0.5 + jitterX;
    const cy = h * 0.5 + jitterY;

    osdCtx.translate(cx, cy);
    if (landscape) {
      // Rotacionado para ficar na horizontal quando o visor é lido em 16:9
      osdCtx.rotate(Math.PI / 2);
    }

    const boxW = landscape ? 310 : 410;
    const boxH = landscape ? 58 : 76;
    const fontPx = landscape ? 32 : 42;

    osdCtx.fillStyle = 'rgba(0, 0, 0, 0.78)';
    osdCtx.fillRect(-boxW * 0.5, -boxH * 0.5, boxW, boxH);

    osdCtx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
    osdCtx.lineWidth = 3;
    osdCtx.strokeRect(-boxW * 0.5, -boxH * 0.5, boxW, boxH);

    osdCtx.font = `bold ${fontPx}px "Courier New", Courier, monospace`;
    osdCtx.textAlign = 'center';
    osdCtx.textBaseline = 'middle';

    osdCtx.fillStyle = '#000000';
    osdCtx.fillText('NO SIGNAL', 2.5, 2.5);

    osdCtx.fillStyle = '#ffffff';
    osdCtx.fillText('NO SIGNAL', 0, 0);
    osdCtx.restore();
  }

  uploadOsdCanvas();
}

function syncErrHardwareTorch(desiredOn, nowMs) {
  if (facingMode !== 'environment' || !currentStream) return;
  if (errFlashCtrl.hwBusy) return;
  if (errFlashCtrl.lastAppliedHw === desiredOn && (nowMs - errFlashCtrl.lastHwApplyMs < 55)) return;

  errFlashCtrl.hwBusy = true;
  errFlashCtrl.lastHwApplyMs = nowMs;
  setTorch(desiredOn).then((ok) => {
    errFlashCtrl.hwBusy = false;
    if (ok) {
      errFlashCtrl.lastAppliedHw = desiredOn;
      torchOn = desiredOn;
      updateFlashUI(true);
    }
  }).catch(() => {
    errFlashCtrl.hwBusy = false;
  });
}

function updateErrFlashAndStrobe(nowMs, anyEffectActive, effectStrength) {
  if (currentMode !== 'err' || !anyEffectActive) {
    errFlashCtrl.strobePulse = 0.0;
    errFlashCtrl.strobeBurstRemaining = 0;
    if (errFlashCtrl.lastAppliedHw !== null && facingMode === 'environment' && currentStream) {
      const restoreState = false;
      errFlashCtrl.lastAppliedHw = null;
      if (torchOn !== restoreState) {
        torchOn = restoreState;
        updateFlashUI(true);
        setTorch(restoreState).catch(() => {});
      }
    }
    return 0.0;
  }

  // Padrão nunca fixo: alterna entre strobo rápido, desligar seco e ligar forte de forma não-determinística
  if (nowMs >= errFlashCtrl.nextStrobeStepMs) {
    if (errFlashCtrl.strobeBurstRemaining > 0) {
      errFlashCtrl.strobeBurstRemaining -= 1;
      const onChance = 0.25 + Math.random() * 0.72;
      const isSpike = Math.random() < onChance;
      errFlashCtrl.strobePulse = isSpike ? (0.45 + Math.random() * 0.55) * Math.min(1.0, 0.55 + effectStrength * 0.65) : 0.0;
      errFlashCtrl.nextStrobeStepMs = nowMs + (38 + Math.random() * 145);
    } else {
      const roll = Math.random();
      if (roll < 0.45) {
        // Rajada caótica de strobo (2 a 7 pulsos irregulares)
        errFlashCtrl.strobeBurstRemaining = 2 + Math.floor(Math.random() * 6);
        errFlashCtrl.strobePulse = 0.6 + Math.random() * 0.4;
        errFlashCtrl.nextStrobeStepMs = nowMs + (40 + Math.random() * 110);
      } else if (roll < 0.75) {
        // Corte brusco (desliga completamente)
        errFlashCtrl.strobePulse = 0.0;
        errFlashCtrl.nextStrobeStepMs = nowMs + (55 + Math.random() * 240);
      } else {
        // Flash estourado súbito
        errFlashCtrl.strobePulse = 0.82 + Math.random() * 0.18;
        errFlashCtrl.nextStrobeStepMs = nowMs + (65 + Math.random() * 210);
      }
    }
  }

  // Acionamento errático do LED/torch real da câmera enquanto o efeito roda (nunca segue ritmo fixo)
  if (nowMs >= errFlashCtrl.nextHwToggleMs) {
    const rHw = Math.random();
    if (rHw < 0.42) {
      errFlashCtrl.hwDesiredOn = true;
      errFlashCtrl.nextHwToggleMs = nowMs + (55 + Math.random() * 230);
    } else {
      errFlashCtrl.hwDesiredOn = false;
      errFlashCtrl.nextHwToggleMs = nowMs + (45 + Math.random() * 260);
    }
    syncErrHardwareTorch(errFlashCtrl.hwDesiredOn, nowMs);
  }

  return errFlashCtrl.strobePulse;
}

function resetErrDirector(nowMs = performance.now()) {
  errDirector.activeEffect = null;
  errDirector.effectEndTime = 0;
  errDirector.effectStartTime = 0;
  errDirector.intensity = 0.0;
  errDirector.nextEventTime = nowMs + 1400 + Math.random() * 2200;
  errDirector.lastType = null;
  errFlashCtrl.strobePulse = 0.0;
  errFlashCtrl.strobeBurstRemaining = 0;
  errFlashCtrl.nextHwToggleMs = 0;
  errFlashCtrl.hwDesiredOn = false;
  lastErrFrameDropMs = 0;
  lastOsdSignature = '';
}

function updateOrientationUI() {
  const ratioLabel = isLandscapeHud ? '16:9' : '9:16';
  const target = RESOLUTIONS[currentResKey];
  hudResLabel.textContent = `${target.label} 9:16`;

  if (isLandscapeHud) {
    hudOverlay.classList.add('hidden');
    hudLandscape16x9.classList.remove('hidden');
    btnHudOrient.textContent = '16:9';
    btnHudOrient.classList.add('landscape-active');
    syncLandscapeHudTexts();
  } else {
    hudLandscape16x9.classList.add('hidden');
    hudOverlay.classList.remove('hidden');
    btnHudOrient.textContent = '9:16';
    btnHudOrient.classList.remove('landscape-active');
  }

  if (currentMode === 'err') {
    lastOsdSignature = '';
    updateErrBurnInOsd(performance.now(), { staticBurst: errDirector.activeEffect === 'nosignal' ? (errDirector.intensity || 0.8) : 0.0 }, isLandscapeHud);
  }
}

function updateModeUI() {
  btnMode.classList.remove('mode-step', 'mode-err', 'mode-trm');
  if (currentMode === 'step') {
    btnMode.textContent = 'MODE: STEP';
    btnMode.classList.add('mode-step');
    hudIrTag.textContent = 'STEP-PRINT [12F]';
    clearOsdTexture();
  } else if (currentMode === 'err') {
    btnMode.textContent = 'MODE: ERR';
    btnMode.classList.add('mode-err');
    hudIrTag.textContent = 'SYS ERR [AUTO]';
    resetGhostFrames();
    resetErrDirector(performance.now());
  } else if (currentMode === 'trm') {
    btnMode.textContent = 'MODE: TRM';
    btnMode.classList.add('mode-trm');
    hudIrTag.textContent = 'THERMAL [IR-PRV]';
    resetGhostFrames();
    clearOsdTexture();
  } else {
    btnMode.textContent = 'MODE: STD';
    hudIrTag.textContent = 'NIGHTSHOT [IR]';
    resetGhostFrames();
    clearOsdTexture();
  }
  syncLandscapeHudTexts();
  btnPhoto.textContent = '[◎] PHOTO';
}

function syncControlsFromParams() {
  nightSlider.value = params.nightLevel;
  grainSlider.value = params.grain;
  bloomSlider.value = params.bloom;
  glitchSlider.value = params.glitchAmount;
  fisheyeSlider.value = params.fisheye;
  zoomSlider.value = params.zoom;
  resSelect.value = currentResKey;

  valNight.textContent = `${Math.round(params.nightLevel * 100)}%`;
  valGrain.textContent = `${Math.round(params.grain * 100)}%`;
  valBloom.textContent = `${Math.round(params.bloom * 100)}%`;
  valGlitch.textContent = `${Math.round(params.glitchAmount * 100)}%`;
  valFisheye.textContent = `${Math.round(params.fisheye * 100)}%`;
  valZoom.textContent = `${params.zoom.toFixed(1)}x`;

  hudFisheyeVal.textContent = `LENS:${params.fisheye.toFixed(2)}`;
  hudZoomVal.textContent = `Z:${params.zoom.toFixed(1)}x`;
  hudGrainVal.textContent = `GRN:${params.grain.toFixed(2)}`;
  hudBloomVal.textContent = `BLM:${params.bloom.toFixed(2)}`;
  updateModeUI();
  updateOrientationUI();
}

// ==========================================
// 2. MOTOR DE GLITCH & DIRETOR DE FALHAS (MODE: ERR)
// ==========================================
const glitchState = {
  isBursting: false,
  burstEndTime: 0,
  nextBurstTime: performance.now() + 2600,
  seed: Math.random() * 100
};

function updateGlitchState(nowMs) {
  if (params.glitchAmount <= 0.01) {
    glitchState.isBursting = false;
    return 0.0;
  }

  if (glitchState.isBursting) {
    if (nowMs >= glitchState.burstEndTime) {
      glitchState.isBursting = false;
      const minGap = 1400 + (1.0 - params.glitchAmount) * 2600;
      const randomGap = Math.random() * (2800 + (1.0 - params.glitchAmount) * 4200);
      glitchState.nextBurstTime = nowMs + minGap + randomGap;
      return 0.0;
    }
    return params.glitchAmount;
  } else {
    if (nowMs >= glitchState.nextBurstTime) {
      glitchState.isBursting = true;
      glitchState.seed = Math.random() * 100.0;
      const burstDuration = 120 + Math.random() * (180 + params.glitchAmount * 160);
      glitchState.burstEndTime = nowMs + burstDuration;
      return params.glitchAmount;
    }
    return 0.0;
  }
}

const errDirector = {
  activeEffect: null,
  effectStartTime: 0,
  effectEndTime: 0,
  nextEventTime: performance.now() + 2000,
  intensity: 0.0,
  lastType: null
};

function updateErrDirector(nowMs) {
  if (currentMode !== 'err') {
    if (errDirector.activeEffect !== null) {
      errDirector.activeEffect = null;
      errDirector.intensity = 0.0;
    }
    clearOsdTexture();
    return { staticBurst: 0.0, jitter: 0.0, loopPhase: 0.0, frameDropActive: false };
  }

  let stateOut = { staticBurst: 0.0, jitter: 0.0, loopPhase: 0.0, frameDropActive: false };

  if (errDirector.activeEffect !== null) {
    if (nowMs >= errDirector.effectEndTime) {
      errDirector.activeEffect = null;
      errDirector.intensity = 0.0;
      errDirector.nextEventTime = nowMs + 1600 + Math.random() * 3400;
    } else if (errDirector.activeEffect === 'nosignal') {
      const pulse = Math.min(
        1.0,
        Math.max(0.55, errDirector.intensity + (Math.random() - 0.5) * 0.22)
      );
      stateOut = { staticBurst: pulse, jitter: 0.0, loopPhase: 0.0, frameDropActive: true };
    } else if (errDirector.activeEffect === 'jitter') {
      const elapsedInJitter = Math.max(0, (nowMs - errDirector.effectStartTime) * 0.001);
      const loopPhase = 0.5 + 0.5 * Math.sin(elapsedInJitter * 14.0);
      stateOut = { staticBurst: 0.0, jitter: errDirector.intensity, loopPhase, frameDropActive: false };
    }
  } else if (nowMs >= errDirector.nextEventTime) {
    const candidates = ['nosignal', 'jitter'].filter(t => t !== errDirector.lastType);
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    errDirector.activeEffect = chosen;
    errDirector.lastType = chosen;
    errDirector.effectStartTime = nowMs;

    const randomDurMs = randomDurationMs(0.1, 4.0);
    errDirector.effectEndTime = nowMs + randomDurMs;

    if (chosen === 'nosignal') {
      errDirector.intensity = 0.72 + Math.random() * 0.28;
      stateOut = { staticBurst: errDirector.intensity, jitter: 0.0, loopPhase: 0.0, frameDropActive: true };
    } else if (chosen === 'jitter') {
      errDirector.intensity = 0.65 + Math.random() * 0.35;
      lastLoopSnapMs = 0;
      stateOut = { staticBurst: 0.0, jitter: errDirector.intensity, loopPhase: 0.5, frameDropActive: false };
    }
  }

  updateErrBurnInOsd(nowMs, stateOut, isLandscapeHud);
  return stateOut;
}

// ==========================================
// 3. FORMATAÇÃO DE DATA, HORA E TAMANHO
// ==========================================
function formatDateAndTime(dateObj) {
  const day = String(dateObj.getDate()).padStart(2, '0');
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const year = dateObj.getFullYear();

  const hours = String(dateObj.getHours()).padStart(2, '0');
  const minutes = String(dateObj.getMinutes()).padStart(2, '0');
  const seconds = String(dateObj.getSeconds()).padStart(2, '0');

  return {
    dateStr: `${day}/${month}/${year}`,
    timeStr: `${hours}:${minutes}:${seconds}`
  };
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

// ==========================================
// 4. LISTA DE MÍDIAS, INDEXEDDB & ESTATÍSTICAS
// ==========================================
const storageUsedLabel = document.getElementById('storage-used-label');
const storageQuotaLabel = document.getElementById('storage-quota-label');
const storageBarFill = document.getElementById('storage-bar-fill');
const storageStatusLabel = document.getElementById('storage-status-label');
const storageWarnLabel = document.getElementById('storage-warn-label');

let idbAvailable = true;

function getGalleryTotalBytes() {
  let total = 0;
  for (let i = 0; i < capturedItems.length; i++) {
    const bSize = capturedItems[i].blob && typeof capturedItems[i].blob.size === 'number'
      ? capturedItems[i].blob.size
      : (capturedItems[i].sizeBytes || 0);
    total += bSize;
  }
  return total;
}

async function refreshStorageStatsUI() {
  if (!storageUsedLabel || !storageQuotaLabel || !storageBarFill || !storageWarnLabel) return;

  const galleryBytes = getGalleryTotalBytes();
  const est = await getStorageEstimateStats(galleryBytes);

  const effectiveUsed = est.browserUsageBytes !== null
    ? Math.max(galleryBytes, est.browserUsageBytes)
    : galleryBytes;

  storageUsedLabel.textContent = `GAL: ${formatFileSize(galleryBytes)} (${capturedItems.length})`;

  storageBarFill.classList.remove('warn', 'critical');
  storageWarnLabel.classList.remove('critical', 'hidden');
  if (storageStatusLabel) {
    storageStatusLabel.classList.remove('warn', 'critical');
  }

  if (est.quotaBytes && est.quotaBytes > 0) {
    const pct = Math.min(100, Math.max(0, (effectiveUsed / est.quotaBytes) * 100));
    const freeBytes = Math.max(0, est.quotaBytes - effectiveUsed);
    storageQuotaLabel.textContent = `LIVRE: ${formatFileSize(freeBytes)} / ${formatFileSize(est.quotaBytes)} (${pct.toFixed(1)}%)`;
    storageBarFill.style.width = `${pct.toFixed(1)}%`;

    if (pct >= 85) {
      storageBarFill.classList.add('critical');
      storageWarnLabel.classList.add('critical');
      if (storageStatusLabel) {
        storageStatusLabel.classList.add('critical');
        storageStatusLabel.textContent = 'STATUS: CRÍTICO';
      }
      storageWarnLabel.textContent = 'LIMITE CRÍTICO: SALVE E APAGUE ITENS ANTIGOS (DEL / CLR ALL)';
    } else if (pct >= 65) {
      storageBarFill.classList.add('warn');
      if (storageStatusLabel) {
        storageStatusLabel.classList.add('warn');
        storageStatusLabel.textContent = 'STATUS: PRÓXIMO DO LIMITE';
      }
      storageWarnLabel.textContent = 'ATENÇÃO: ARMAZENAMENTO PRÓXIMO DO LIMITE';
    } else if (!idbAvailable) {
      if (storageStatusLabel) {
        storageStatusLabel.classList.add('warn');
        storageStatusLabel.textContent = 'STATUS: SESSÃO';
      }
      storageWarnLabel.textContent = 'MODO SESSÃO: INDEXEDDB INDISPONÍVEL NESTE NAVEGADOR';
    } else {
      if (storageStatusLabel) {
        storageStatusLabel.textContent = 'STATUS: NORMAL';
      }
      storageWarnLabel.classList.add('hidden');
      storageWarnLabel.textContent = '';
    }
  } else {
    storageQuotaLabel.textContent = 'COTA: N/D';
    const softCapBytes = 250 * 1024 * 1024;
    const pctSoft = Math.min(100, Math.max(2, (galleryBytes / softCapBytes) * 100));
    storageBarFill.style.width = `${galleryBytes > 0 ? pctSoft.toFixed(1) : 0}%`;
    if (galleryBytes >= softCapBytes * 0.85) {
      storageBarFill.classList.add('critical');
      storageWarnLabel.classList.add('critical');
      if (storageStatusLabel) {
        storageStatusLabel.classList.add('critical');
        storageStatusLabel.textContent = 'STATUS: CRÍTICO';
      }
      storageWarnLabel.textContent = 'GALERIA PESADA: RECOMENDADO SALVAR E LIMPAR ITENS';
    } else if (galleryBytes >= softCapBytes * 0.65) {
      storageBarFill.classList.add('warn');
      if (storageStatusLabel) {
        storageStatusLabel.classList.add('warn');
        storageStatusLabel.textContent = 'STATUS: PRÓXIMO DO LIMITE';
      }
      storageWarnLabel.textContent = 'GALERIA SUBINDO: ACOMPANHE O ESPAÇO EM SAVE';
    } else if (!idbAvailable) {
      if (storageStatusLabel) {
        storageStatusLabel.classList.add('warn');
        storageStatusLabel.textContent = 'STATUS: SESSÃO';
      }
      storageWarnLabel.textContent = 'MODO SESSÃO: INDEXEDDB INDISPONÍVEL NESTE NAVEGADOR';
    } else {
      if (storageStatusLabel) {
        storageStatusLabel.textContent = 'STATUS: NORMAL';
      }
      storageWarnLabel.classList.add('hidden');
      storageWarnLabel.textContent = '';
    }
  }
}

function updateSaveButtonCounter() {
  const count = capturedItems.length;
  btnSaveOpen.textContent = `SAVE (${count})`;
  mediaModalTitle.textContent = `CAPTURED MEDIA (${count})`;
  if (count > 0) {
    btnSaveOpen.classList.remove('hidden');
  } else {
    btnSaveOpen.classList.add('hidden');
  }
  refreshStorageStatsUI();
}

function findMediaItemById(id) {
  return capturedItems.find(item => item.id === id) || null;
}

function createVideoThumbnailUrl(videoUrl) {
  return new Promise((resolve) => {
    try {
      const tempVid = document.createElement('video');
      tempVid.src = videoUrl;
      tempVid.muted = true;
      tempVid.playsInline = true;
      tempVid.preload = 'metadata';

      let resolved = false;
      const finish = (urlOut) => {
        if (resolved) return;
        resolved = true;
        resolve(urlOut || videoUrl);
      };

      const snap = () => {
        try {
          const thumbCanvas = document.createElement('canvas');
          thumbCanvas.width = 180;
          thumbCanvas.height = 320;
          const ctx = thumbCanvas.getContext('2d');
          ctx.drawImage(tempVid, 0, 0, thumbCanvas.width, thumbCanvas.height);
          thumbCanvas.toBlob((b) => {
            if (b) {
              finish(URL.createObjectURL(b));
            } else {
              finish(videoUrl);
            }
          }, 'image/jpeg', 0.8);
        } catch (e) {
          finish(videoUrl);
        }
      };

      tempVid.addEventListener('loadeddata', () => {
        if (tempVid.duration && isFinite(tempVid.duration) && tempVid.duration > 0.15) {
          tempVid.currentTime = Math.min(0.25, tempVid.duration * 0.2);
          tempVid.addEventListener('seeked', snap, { once: true });
        } else {
          snap();
        }
      }, { once: true });

      tempVid.addEventListener('error', () => finish(videoUrl), { once: true });
      setTimeout(() => finish(videoUrl), 1200);
    } catch (e) {
      resolve(videoUrl);
    }
  });
}

function openPreviewModal(itemId) {
  const item = findMediaItemById(itemId);
  if (!item) return;

  activePreviewId = item.id;
  previewModalTitle.textContent = item.type === 'photo' ? 'PREVIEW [FOTO]' : 'PREVIEW [VÍDEO]';
  previewStage.innerHTML = '';

  if (item.type === 'photo') {
    const img = document.createElement('img');
    img.className = 'preview-media-el';
    img.src = item.url;
    img.alt = item.filename;
    previewStage.appendChild(img);
  } else {
    const vid = document.createElement('video');
    vid.className = 'preview-media-el';
    vid.src = item.url;
    vid.controls = true;
    vid.autoplay = true;
    vid.loop = true;
    vid.playsInline = true;
    if (item.durationSec) {
      attachSafeDurationGuard(vid, item.durationSec);
    }
    previewStage.appendChild(vid);
    vid.play().catch(() => {});
  }

  previewInfo.innerHTML = `
    <span>${item.dateStr} • ${item.timeStr}</span>
    <span>TAM: ${item.sizeStr}</span>
  `;

  previewModal.classList.remove('hidden');
}

function closePreviewModal() {
  const activeVid = previewStage.querySelector('video');
  if (activeVid) {
    activeVid.pause();
    activeVid.removeAttribute('src');
    activeVid.load();
  }
  previewStage.innerHTML = '';
  activePreviewId = null;
  previewModal.classList.add('hidden');
  checkCameraAfterMediaOrReturn();
}

async function deleteMediaItemById(itemId) {
  const idx = capturedItems.findIndex(item => item.id === itemId);
  if (idx === -1) return;

  const [removed] = capturedItems.splice(idx, 1);
  if (removed.url) URL.revokeObjectURL(removed.url);
  if (removed.thumbUrl && removed.thumbUrl !== removed.url) {
    URL.revokeObjectURL(removed.thumbUrl);
  }

  try {
    await idbDeleteMediaRecord(itemId);
  } catch (e) {}

  updateSaveButtonCounter();
  renderMediaList();

  if (activePreviewId === itemId) {
    closePreviewModal();
  }
}

function renderMediaList() {
  mediaListEl.innerHTML = '';

  if (capturedItems.length === 0) {
    const emptyDiv = document.createElement('div');
    emptyDiv.className = 'media-empty';
    emptyDiv.textContent = 'NENHUMA MÍDIA CAPTURADA AINDA.';
    mediaListEl.appendChild(emptyDiv);
    return;
  }

  for (let i = capturedItems.length - 1; i >= 0; i--) {
    const item = capturedItems[i];

    const row = document.createElement('div');
    row.className = 'media-item';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'media-thumb-wrap';
    thumbWrap.title = 'Toque para pré-visualizar';

    const img = document.createElement('img');
    img.className = 'media-thumb';
    img.src = item.type === 'photo' ? item.url : (item.thumbUrl || item.url);
    img.alt = item.filename;
    thumbWrap.appendChild(img);

    const badge = document.createElement('span');
    badge.className = 'media-thumb-badge';
    badge.textContent = item.type === 'photo' ? 'IMG' : 'VID';
    thumbWrap.appendChild(badge);

    thumbWrap.addEventListener('click', () => openPreviewModal(item.id));

    const meta = document.createElement('div');
    meta.className = 'media-meta';
    meta.title = 'Toque para pré-visualizar';

    const kind = document.createElement('span');
    kind.className = `media-kind ${item.type === 'video' ? 'video' : ''}`;
    kind.textContent = item.type === 'photo' ? '[FOTO]' : '[VÍDEO]';

    const dt = document.createElement('span');
    dt.className = 'media-datetime';
    dt.textContent = `${item.dateStr} • ${item.timeStr}`;

    const sz = document.createElement('span');
    sz.className = 'media-size';
    sz.textContent = `TAM: ${item.sizeStr}`;

    meta.appendChild(kind);
    meta.appendChild(dt);
    meta.appendChild(sz);
    meta.addEventListener('click', () => openPreviewModal(item.id));

    const actionsBox = document.createElement('div');
    actionsBox.className = 'media-item-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'hw-btn media-save-btn';
    saveBtn.textContent = 'SAVE';
    saveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerSingleDownload(item);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'hw-btn del-btn';
    delBtn.textContent = 'DEL';
    delBtn.title = 'Apagar esta captura';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteMediaItemById(item.id);
    });

    actionsBox.appendChild(saveBtn);
    actionsBox.appendChild(delBtn);

    row.appendChild(thumbWrap);
    row.appendChild(meta);
    row.appendChild(actionsBox);

    mediaListEl.appendChild(row);
  }
}

function openMediaModal() {
  renderMediaList();
  refreshStorageStatsUI();
  mediaModal.classList.remove('hidden');
}

async function checkCameraAfterMediaOrReturn() {
  if (!currentStream) {
    await ensureVideoPlaying();
    return;
  }
  const vTrack = currentStream.getVideoTracks()[0];
  if (!vTrack || vTrack.readyState === 'ended' || video.paused || video.ended) {
    try {
      await startCamera();
    } catch (e) {}
  }
}

function closeMediaModal() {
  if (!previewModal.classList.contains('hidden')) {
    closePreviewModal();
  }
  mediaModal.classList.add('hidden');
  checkCameraAfterMediaOrReturn();
}

function triggerSingleDownload(item) {
  if (!item || !item.url) return;
  const link = document.createElement('a');
  link.href = item.url;
  link.download = item.filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  setTimeout(() => {
    ensureVideoPlaying();
  }, 350);
}

async function buildMediaEntryFromRecord(rec) {
  if (!rec || !rec.blob) return null;
  const url = URL.createObjectURL(rec.blob);
  const thumbUrl = rec.type === 'video' ? await createVideoThumbnailUrl(url) : url;
  return {
    id: rec.id,
    type: rec.type,
    filename: rec.filename,
    blob: rec.blob,
    sizeBytes: rec.blob.size || 0,
    url,
    thumbUrl,
    dateStr: rec.dateStr,
    timeStr: rec.timeStr,
    sizeStr: rec.sizeStr || formatFileSize(rec.blob.size || 0),
    durationSec: rec.durationSec || null,
    createdAt: rec.createdAt || Date.now()
  };
}

async function restorePersistedMedia() {
  try {
    const records = await idbGetAllMediaRecords();
    idbAvailable = true;
    for (let i = 0; i < records.length; i++) {
      const entry = await buildMediaEntryFromRecord(records[i]);
      if (entry && !findMediaItemById(entry.id)) {
        capturedItems.push(entry);
      }
    }
    updateSaveButtonCounter();
    if (!mediaModal.classList.contains('hidden')) {
      renderMediaList();
    }
  } catch (e) {
    idbAvailable = false;
    refreshStorageStatsUI();
  }
}

async function addCapturedMedia(type, blob, filename) {
  if (!blob) return;
  const nowDate = new Date();
  const { dateStr, timeStr } = formatDateAndTime(nowDate);
  const sizeStr = formatFileSize(blob.size);
  const createdAt = Date.now();
  const id = `${createdAt}_${Math.random().toString(36).slice(2, 7)}`;

  const durationSec = type === 'video' && lastRecDurationMs > 0
    ? Math.max(0.1, Number((lastRecDurationMs / 1000).toFixed(1)))
    : null;

  const record = {
    id,
    type,
    filename,
    blob,
    dateStr,
    timeStr,
    sizeStr,
    durationSec,
    createdAt
  };

  try {
    await idbSaveMediaRecord(record);
    idbAvailable = true;
  } catch (e) {
    idbAvailable = false;
  }

  const entry = await buildMediaEntryFromRecord(record);
  if (entry) {
    capturedItems.push(entry);
  }

  updateSaveButtonCounter();
  if (!mediaModal.classList.contains('hidden')) {
    renderMediaList();
  }
}

async function clearAllCapturedMedia() {
  if (!previewModal.classList.contains('hidden')) {
    closePreviewModal();
  }
  while (capturedItems.length > 0) {
    const item = capturedItems.pop();
    if (item.url) URL.revokeObjectURL(item.url);
    if (item.thumbUrl && item.thumbUrl !== item.url) {
      URL.revokeObjectURL(item.thumbUrl);
    }
  }

  try {
    await idbClearAllMediaRecords();
  } catch (e) {}

  updateSaveButtonCounter();
  renderMediaList();
}

// ==========================================
// 5. SCREEN WAKE LOCK
// ==========================================
async function requestScreenWakeLock() {
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {});
    } catch (err) {}
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    await requestScreenWakeLock();
    if (startOverlay.style.display !== 'none') return;
    await checkCameraAfterMediaOrReturn();
  }
});

// ==========================================
// 6. INICIALIZAÇÃO WEBGL
// ==========================================
function createShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.error(gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

const vertexShader = createShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
const fragmentShader = createShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE);
const program = gl.createProgram();
gl.attachShader(program, vertexShader);
gl.attachShader(program, fragmentShader);
gl.linkProgram(program);
gl.useProgram(program);

const positionBuffer = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
  -1, -1,  1, -1, -1,  1,
  -1,  1,  1, -1,  1,  1
]), gl.STATIC_DRAW);

const posLoc = gl.getAttribLocation(program, 'a_position');
gl.enableVertexAttribArray(posLoc);
gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

const texCoordBuffer = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, texCoordBuffer);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
  0, 1,  1, 1,  0, 0,
  0, 0,  1, 1,  1, 0
]), gl.STATIC_DRAW);

const texLoc = gl.getAttribLocation(program, 'a_texCoord');
gl.enableVertexAttribArray(texLoc);
gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, 0, 0);

function createAuxTexture(unitEnum, transparent = false) {
  const tex = gl.createTexture();
  gl.activeTexture(unitEnum);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const alpha = transparent ? 0 : 255;
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([
    0, 0, 0, alpha, 0, 0, 0, alpha,
    0, 0, 0, alpha, 0, 0, 0, alpha
  ]));
  return tex;
}

const ghostTex1 = createAuxTexture(gl.TEXTURE1, false);
const ghostTex2 = createAuxTexture(gl.TEXTURE2, false);
const osdTex = createAuxTexture(gl.TEXTURE3, true);

const texture = gl.createTexture();
gl.activeTexture(gl.TEXTURE0);
gl.bindTexture(gl.TEXTURE_2D, texture);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

const uImage = gl.getUniformLocation(program, 'u_image');
const uGhost1 = gl.getUniformLocation(program, 'u_ghost1');
const uGhost2 = gl.getUniformLocation(program, 'u_ghost2');
const uOsdTex = gl.getUniformLocation(program, 'u_osdTex');
const uGhostMix1 = gl.getUniformLocation(program, 'u_ghostMix1');
const uGhostMix2 = gl.getUniformLocation(program, 'u_ghostMix2');
const uResolution = gl.getUniformLocation(program, 'u_resolution');
const uVideoRes = gl.getUniformLocation(program, 'u_videoRes');
const uTime = gl.getUniformLocation(program, 'u_time');
const uFisheye = gl.getUniformLocation(program, 'u_fisheye');
const uZoom = gl.getUniformLocation(program, 'u_zoom');
const uGrain = gl.getUniformLocation(program, 'u_grain');
const uNightLevel = gl.getUniformLocation(program, 'u_nightLevel');
const uBloom = gl.getUniformLocation(program, 'u_bloom');
const uGlitchActive = gl.getUniformLocation(program, 'u_glitchActive');
const uGlitchSeed = gl.getUniformLocation(program, 'u_glitchSeed');
const uStaticBurst = gl.getUniformLocation(program, 'u_staticBurst');
const uJitterAmount = gl.getUniformLocation(program, 'u_jitterAmount');
const uThermalMode = gl.getUniformLocation(program, 'u_thermalMode');
const uMirror = gl.getUniformLocation(program, 'u_mirror');
const uEffectOrient = gl.getUniformLocation(program, 'u_effectOrient');
const uTorchActive = gl.getUniformLocation(program, 'u_torchActive');
const uIrFlare = gl.getUniformLocation(program, 'u_irFlare');
const uNearProx = gl.getUniformLocation(program, 'u_nearProx');
const uErrFlashStrobe = gl.getUniformLocation(program, 'u_errFlashStrobe');

gl.uniform1i(uImage, 0);
gl.uniform1i(uGhost1, 1);
gl.uniform1i(uGhost2, 2);
gl.uniform1i(uOsdTex, 3);

syncControlsFromParams();

// ==========================================
// 7. CÂMERA & RECUPERAÇÃO ANTI-CONGELAMENTO
// ==========================================
function showPowerOnRecoveryOverlay() {
  startOverlay.style.display = 'flex';
}

async function ensureVideoPlaying() {
  if (!currentStream) {
    try {
      await startCamera();
    } catch (e) {}
    return;
  }

  const vTrack = currentStream.getVideoTracks()[0];
  if (!vTrack || vTrack.readyState === 'ended') {
    try {
      await startCamera();
    } catch (e) {}
    return;
  }

  if (video.paused || video.ended) {
    try {
      await video.play();
    } catch (e) {}
  }
}

async function setTorch(enabled) {
  if (!currentStream) return false;
  const videoTrack = currentStream.getVideoTracks()[0];
  if (!videoTrack) return false;

  const capabilities = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
  if (!capabilities.torch) return false;

  try {
    await videoTrack.applyConstraints({
      advanced: [{ torch: enabled }]
    });
    return true;
  } catch (err) {
    return false;
  }
}

function updateFlashUI(supported = true) {
  if (!supported || facingMode === 'user') {
    torchOn = false;
    btnFlash.textContent = facingMode === 'user' ? 'IR: N/A' : 'IR: OFF';
    btnFlash.classList.remove('flash-active');
    hudFlashState.textContent = 'IR:OFF';
    syncLandscapeHudTexts();
    return;
  }

  btnFlash.textContent = torchOn ? 'IR: ON' : 'IR: OFF';
  btnFlash.classList.toggle('flash-active', torchOn);
  hudFlashState.textContent = torchOn ? 'IR:ON' : 'IR:OFF';
  syncLandscapeHudTexts();
}

async function startCamera() {
  if (currentStream) {
    currentStream.getTracks().forEach(track => track.stop());
  }

  const target = RESOLUTIONS[currentResKey];
  canvas.width = target.width;
  canvas.height = target.height;
  ghostSnapCanvas.width = Math.max(180, Math.round(target.width * 0.5));
  ghostSnapCanvas.height = Math.max(320, Math.round(target.height * 0.5));
  resetGhostFrames();
  updateOrientationUI();

  const constraints = {
    video: {
      facingMode: { ideal: facingMode },
      width: { ideal: target.height },
      height: { ideal: target.width },
      aspectRatio: { ideal: 9 / 16 }
    },
    audio: true
  };

  try {
    currentStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    try {
      currentStream = await navigator.mediaDevices.getUserMedia({
        video: constraints.video,
        audio: false
      });
    } catch (fallbackErr) {
      currentStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facingMode } },
        audio: false
      });
    }
  }

  params.mirror = facingMode === 'user' ? 1.0 : 0.0;
  video.srcObject = currentStream;
  await video.play();

  if (facingMode === 'environment' && torchOn) {
    const ok = await setTorch(true);
    if (!ok) torchOn = false;
  } else {
    torchOn = false;
  }
  updateFlashUI(true);
}

function pushGhostFrameFromCanvas() {
  if (!ghostSnapCtx || canvas.width === 0 || canvas.height === 0) return;
  ghostSnapCtx.drawImage(canvas, 0, 0, ghostSnapCanvas.width, ghostSnapCanvas.height);

  if (hasGhost1) {
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, ghostTex2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ghostSnapCanvas);
    hasGhost2 = true;
  }

  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, ghostTex1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ghostSnapCanvas);
  hasGhost1 = true;

  gl.activeTexture(gl.TEXTURE0);
}

function drawFrame(nowMs = performance.now(), forceFreshFrame = false) {
  if (video.readyState >= video.HAVE_CURRENT_DATA) {
    const activeGlitch = updateGlitchState(nowMs);
    const errState = updateErrDirector(nowMs);
    const isStep = currentMode === 'step';
    const isJitterLoop = currentMode === 'err' && errState.jitter > 0.001;
    const isThermal = currentMode === 'trm' ? 1.0 : 0.0;

    let mix1 = 0.0;
    let mix2 = 0.0;

    if (isStep) {
      mix1 = hasGhost1 ? 0.34 : 0.0;
      mix2 = hasGhost2 ? 0.18 : 0.0;
    } else if (isJitterLoop && hasGhost1 && hasGhost2) {
      mix1 = errState.loopPhase * 0.72 * errState.jitter;
      mix2 = (1.0 - errState.loopPhase) * 0.72 * errState.jitter;
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    if (!errState.frameDropActive || forceFreshFrame) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uResolution, canvas.width, canvas.height);
    gl.uniform2f(uVideoRes, video.videoWidth || canvas.width, video.videoHeight || canvas.height);
    gl.uniform1f(uTime, (nowMs - startTime) * 0.001);
    gl.uniform1f(uFisheye, params.fisheye);
    gl.uniform1f(uZoom, params.zoom);
    gl.uniform1f(uGrain, params.grain);
    gl.uniform1f(uNightLevel, params.nightLevel);
    gl.uniform1f(uBloom, params.bloom);
    gl.uniform1f(uGlitchActive, activeGlitch);
    gl.uniform1f(uGlitchSeed, glitchState.seed);
    gl.uniform1f(uStaticBurst, errState.staticBurst);
    gl.uniform1f(uJitterAmount, errState.jitter);
    gl.uniform1f(uThermalMode, isThermal);
    let irFlareProgress = 0.0;
    if (irFlareStartMs > 0) {
      const elapsedFlare = nowMs - irFlareStartMs;
      if (elapsedFlare >= 0 && elapsedFlare <= IR_FLARE_DURATION_MS) {
        irFlareProgress = elapsedFlare / IR_FLARE_DURATION_MS;
      } else {
        irFlareStartMs = 0;
      }
    }

    gl.uniform1f(uMirror, params.mirror);
    gl.uniform1f(uEffectOrient, isLandscapeHud ? 1.0 : 0.0);
    if (torchOn && proxSampleCtx && (nowMs - lastProxSampleMs >= 65)) {
      lastProxSampleMs = nowMs;
      try {
        proxSampleCtx.drawImage(video, 0, 0, proxSampleCanvas.width, proxSampleCanvas.height);
        // Amostra região central (objeto próximo) vs bordas (ambiente/fundo)
        const cData = proxSampleCtx.getImageData(16, 28, 16, 28).data;
        const eData = proxSampleCtx.getImageData(2, 4, 44, 6).data;

        let centerLumSum = 0;
        let centerMax = 0;
        let centerCount = cData.length / 4;
        for (let i = 0; i < cData.length; i += 4) {
          const l = (cData[i] * 0.299 + cData[i + 1] * 0.587 + cData[i + 2] * 0.114) / 255;
          centerLumSum += l;
          if (l > centerMax) centerMax = l;
        }
        const centerAvg = centerLumSum / Math.max(1, centerCount);

        let edgeLumSum = 0;
        let edgeCount = eData.length / 4;
        for (let i = 0; i < eData.length; i += 4) {
          const l = (eData[i] * 0.299 + eData[i + 1] * 0.587 + eData[i + 2] * 0.114) / 255;
          edgeLumSum += l;
        }
        const edgeAvg = edgeLumSum / Math.max(1, edgeCount);

        // Quando há objeto próximo no centro, brilho/pico central sobe em relação às bordas
        const contrastRatio = Math.max(0, centerAvg - edgeAvg * 0.78);
        const rawProx = Math.min(1.0, Math.max(0.0,
          (centerAvg - 0.18) * 1.45 + contrastRatio * 1.85 + (centerMax - 0.55) * 0.65
        ));
        smoothedNearProx = smoothedNearProx * 0.72 + rawProx * 0.28;
      } catch (e) {}
    } else if (!torchOn) {
      smoothedNearProx *= 0.82;
    }

    const anyErrEffectActive = (currentMode === 'err') && (
      errState.staticBurst > 0.001 ||
      errState.jitter > 0.001 ||
      activeGlitch > 0.001
    );
    const errEffectStrength = Math.max(errState.staticBurst, Math.max(errState.jitter, activeGlitch));
    const errFlashStrobeVal = updateErrFlashAndStrobe(nowMs, anyErrEffectActive, errEffectStrength);

    gl.uniform1f(uTorchActive, (torchOn || errFlashStrobeVal > 0.12) ? 1.0 : 0.0);
    gl.uniform1f(uIrFlare, irFlareProgress);
    gl.uniform1f(uNearProx, smoothedNearProx);
    gl.uniform1f(uErrFlashStrobe, errFlashStrobeVal);
    gl.uniform1f(uGhostMix1, mix1);
    gl.uniform1f(uGhostMix2, mix2);

    gl.drawArrays(gl.TRIANGLES, 0, 6);

    if (isStep) {
      pushGhostFrameFromCanvas();
    } else if (isJitterLoop) {
      if (!hasGhost1 || !hasGhost2 || (nowMs - lastLoopSnapMs >= 95 && Math.random() < 0.45)) {
        lastLoopSnapMs = nowMs;
        pushGhostFrameFromCanvas();
      }
    }
  }
}

let lastFreezeCheckTime = -1;
let lastFreezeAdvanceMs = 0;

function render(nowMs = performance.now()) {
  if (startOverlay.style.display === 'none' && currentStream) {
    if (video.paused && !video.ended) {
      video.play().catch(() => {});
    }
    const curTime = video.currentTime;
    if (curTime !== lastFreezeCheckTime) {
      lastFreezeCheckTime = curTime;
      lastFreezeAdvanceMs = nowMs;
    } else if (lastFreezeAdvanceMs > 0 && (nowMs - lastFreezeAdvanceMs > 3000) && currentMode !== 'err') {
      showPowerOnRecoveryOverlay();
    }
  }

  if (currentMode === 'step') {
    const stepIntervalMs = 1000 / 12;
    if (nowMs - lastStepDrawMs >= stepIntervalMs) {
      lastStepDrawMs = nowMs;
      drawFrame(nowMs);
    }
  } else if (currentMode === 'err') {
    const errState = updateErrDirector(nowMs);
    if (errState.frameDropActive) {
      const dropIntervalMs = 175 + Math.random() * 95;
      if (nowMs - lastErrFrameDropMs >= dropIntervalMs) {
        lastErrFrameDropMs = nowMs;
        drawFrame(nowMs);
      }
    } else {
      drawFrame(nowMs);
    }
  } else {
    drawFrame(nowMs);
  }

  updateTimecode(nowMs);
  requestAnimationFrame(render);
}

function updateTimecode(nowMs = performance.now()) {
  const elapsed = isRecording ? (nowMs - recStartTime) : 0;
  const totalSeconds = Math.floor(elapsed / 1000);
  const hrs = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const mins = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const secs = String(totalSeconds % 60).padStart(2, '0');
  const frames = String(Math.floor((elapsed % 1000) / (1000 / 30))).padStart(2, '0');
  timecodeEl.textContent = `${hrs}:${mins}:${secs}:${frames}`;

  if (isRecording) {
    const recMins = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    btnRecLabel.textContent = `${recMins}:${secs}`;
  } else {
    btnRecLabel.textContent = 'REC';
  }

  if (isLandscapeHud) {
    l16Timecode.textContent = timecodeEl.textContent;
    l16RecIndicator.textContent = recIndicator.textContent;
    l16RecIndicator.className = recIndicator.className;
  }
}

function playShutterSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume();
    }
    const osc = sharedAudioCtx.createOscillator();
    const gain = sharedAudioCtx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(950, sharedAudioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(180, sharedAudioCtx.currentTime + 0.06);
    gain.gain.setValueAtTime(0.16, sharedAudioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, sharedAudioCtx.currentTime + 0.07);
    osc.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    osc.start();
    osc.stop(sharedAudioCtx.currentTime + 0.075);
  } catch (e) {}
}

// ==========================================
// 8. CAPTURA DE FOTO E VÍDEO
// ==========================================

// ==========================================
// 8B. CORREÇÃO DE METADADOS DE DURAÇÃO (WEBM / MP4)
// ==========================================
function writeDoubleBE(val) {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, val, false);
  return new Uint8Array(buf);
}

function patchWebmDuration(uint8, durationMs) {
  // Procura elemento Duration (ID 0x44 0x89) dentro do Info do Matroska/WebM
  for (let i = 0; i < uint8.length - 10; i++) {
    if (uint8[i] === 0x44 && uint8[i + 1] === 0x89) {
      const sizeByte = uint8[i + 2];
      // Float 64-bit tem sizeByte 0x88 (8 bytes)
      if (sizeByte === 0x88 && i + 10 < uint8.length) {
        const bytes = writeDoubleBE(Math.max(100, durationMs));
        for (let b = 0; b < 8; b++) {
          uint8[i + 3 + b] = bytes[b];
        }
        return true;
      }
      // Float 32-bit tem sizeByte 0x84 (4 bytes)
      if (sizeByte === 0x84 && i + 6 < uint8.length) {
        const f32 = new Float32Array([Math.max(100, durationMs)]);
        const fBytes = new Uint8Array(f32.buffer).slice().reverse();
        for (let b = 0; b < 4; b++) {
          uint8[i + 3 + b] = fBytes[b];
        }
        return true;
      }
    }
  }
  return false;
}

function patchMp4DurationBox(uint8, durationMs) {
  // Atualiza campos de duração (mvhd / tkhd) em boxes MP4 padrão quando presentes
  const textDecoder = new TextDecoder('latin1');
  const fullStr = textDecoder.decode(uint8);
  let updated = false;

  // Procura 'mvhd' (Movie Header Box)
  let idx = fullStr.indexOf('mvhd');
  while (idx !== -1 && idx + 32 < uint8.length) {
    const version = uint8[idx + 4];
    const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    if (version === 0 && idx + 24 <= uint8.length) {
      const timeScale = view.getUint32(idx + 16, false) || 1000;
      const durUnits = Math.max(1, Math.round((durationMs / 1000) * timeScale));
      view.setUint32(idx + 20, durUnits, false);
      updated = true;
    } else if (version === 1 && idx + 40 <= uint8.length) {
      const timeScale = view.getUint32(idx + 24, false) || 1000;
      const durUnits = BigInt(Math.max(1, Math.round((durationMs / 1000) * timeScale)));
      view.setBigUint64(idx + 28, durUnits, false);
      updated = true;
    }
    idx = fullStr.indexOf('mvhd', idx + 4);
  }

  // Procura 'tkhd' (Track Header Box)
  let tIdx = fullStr.indexOf('tkhd');
  while (tIdx !== -1 && tIdx + 36 < uint8.length) {
    const version = uint8[tIdx + 4];
    const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    if (version === 0 && tIdx + 28 <= uint8.length) {
      // Para achar timeScale no mesmo moov/trak, usa 1000 se não houver mvhd próximo
      const durUnits = Math.max(1, Math.round(durationMs));
      const curDur = view.getUint32(tIdx + 24, false);
      if (curDur > 0 && curDur < 0xffffffff) {
        view.setUint32(tIdx + 24, durUnits, false);
        updated = true;
      }
    } else if (version === 1 && tIdx + 44 <= uint8.length) {
      const curDur = view.getBigUint64(tIdx + 36, false);
      if (curDur > 0n) {
        view.setBigUint64(tIdx + 36, BigInt(Math.max(1, Math.round(durationMs))), false);
        updated = true;
      }
    }
    tIdx = fullStr.indexOf('tkhd', tIdx + 4);
  }

  return updated;
}

async function normalizeRecordedVideoBlob(rawBlob, mimeType, recordedDurationMs) {
  const safeDurationMs = Math.max(100, Math.round(recordedDurationMs || 0));
  if (!rawBlob || rawBlob.size === 0) return rawBlob;

  const effectiveType = (rawBlob.type || mimeType || '').toLowerCase();

  try {
    const ab = await rawBlob.arrayBuffer();
    const arr = new Uint8Array(ab);

    if (effectiveType.includes('webm')) {
      const patched = patchWebmDuration(arr, safeDurationMs);
      if (patched) {
        return new Blob([arr], { type: rawBlob.type || mimeType });
      }
    } else if (effectiveType.includes('mp4')) {
      const patchedMp4 = patchMp4DurationBox(arr, safeDurationMs);
      if (patchedMp4) {
        return new Blob([arr], { type: rawBlob.type || mimeType });
      }
    }
  } catch (e) {}

  return rawBlob;
}

function attachSafeDurationGuard(vidEl, expectedSeconds) {
  if (!vidEl || !expectedSeconds || expectedSeconds <= 0) return;
  const maxAllowedSec = expectedSeconds + 2.0;

  const enforceBounds = () => {
    try {
      const reportedInvalid = !isFinite(vidEl.duration) || vidEl.duration <= 0 || vidEl.duration > maxAllowedSec;
      if (reportedInvalid && vidEl.currentTime >= expectedSeconds) {
        if (vidEl.loop) {
          vidEl.currentTime = 0;
        } else {
          vidEl.pause();
          vidEl.currentTime = expectedSeconds;
        }
      }
    } catch (e) {}
  };

  vidEl.addEventListener('timeupdate', enforceBounds);
}

function capturePhoto() {
  if (video.readyState < video.HAVE_CURRENT_DATA) return;

  drawFrame(performance.now(), true);
  playShutterSound();

  shutterFlash.classList.add('active');
  setTimeout(() => shutterFlash.classList.remove('active'), 140);

  const target = RESOLUTIONS[currentResKey];

  canvas.toBlob(async (blob) => {
    if (!blob) return;
    const filename = `NIGHTSHOT_2000_PHOTO_${target.label}_${Date.now()}.jpg`;
    await addCapturedMedia('photo', blob, filename);
    await ensureVideoPlaying();
  }, 'image/jpeg', 0.94);
}

function toggleRecording() {
  if (!isRecording) {
    recordedChunks = [];
    resSelect.disabled = true;
    btnMode.disabled = true;

    const target = RESOLUTIONS[currentResKey];
    const fps = currentMode === 'step' ? 12 : 30;
    const canvasStream = canvas.captureStream(fps);

    const audioTracks = currentStream ? currentStream.getAudioTracks() : [];
    let clonedAudioTrack = null;
    if (audioTracks.length > 0 && audioTracks[0].readyState === 'live') {
      clonedAudioTrack = audioTracks[0].clone();
      canvasStream.addTrack(clonedAudioTrack);
    }

    const mimeTypes = [
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm'
    ];
    const selectedMime = mimeTypes.find(type => MediaRecorder.isTypeSupported(type)) || '';

    mediaRecorder = new MediaRecorder(canvasStream, selectedMime ? {
      mimeType: selectedMime,
      videoBitsPerSecond: target.bitrate
    } : {});

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) recordedChunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      canvasStream.getVideoTracks().forEach(t => t.stop());
      if (clonedAudioTrack) clonedAudioTrack.stop();

      const elapsedMs = Math.max(100, performance.now() - recStartTime);
      lastRecDurationMs = elapsedMs;

      const ext = selectedMime.includes('mp4') ? 'mp4' : 'webm';
      const rawBlob = new Blob(recordedChunks, { type: selectedMime || 'video/mp4' });
      const blob = await normalizeRecordedVideoBlob(rawBlob, selectedMime, elapsedMs);
      const filename = `NIGHTSHOT_2000_VIDEO_${target.label}_${Date.now()}.${ext}`;
      await addCapturedMedia('video', blob, filename);
      resSelect.disabled = false;
      btnMode.disabled = false;

      await ensureVideoPlaying();
    };

    mediaRecorder.start(250);
    isRecording = true;
    recStartTime = performance.now();
    recIndicator.textContent = '● REC';
    recIndicator.className = 'status-badge recording';
    btnRec.classList.add('active');
    btnRecLabel.textContent = '00:00';
    syncLandscapeHudTexts();
  } else {
    mediaRecorder.stop();
    isRecording = false;
    recIndicator.textContent = 'STBY';
    recIndicator.className = 'status-badge standby';
    btnRec.classList.remove('active');
    btnRecLabel.textContent = 'REC';
    syncLandscapeHudTexts();
  }
}

// ==========================================
// 9. EVENTOS DOS CONTROLES (COM AUTO-SAVE)
// ==========================================
btnPower.addEventListener('click', async () => {
  lastFreezeCheckTime = -1;
  lastFreezeAdvanceMs = performance.now();
  await startCamera();
  await requestScreenWakeLock();
  startOverlay.style.display = 'none';
  if (!renderLoopRunning) {
    renderLoopRunning = true;
    render(performance.now());
  }
});

btnHudOrient.addEventListener('click', (e) => {
  e.stopPropagation();
  isLandscapeHud = !isLandscapeHud;
  saveSettings();
  updateOrientationUI();
});

btnFlash.addEventListener('click', async () => {
  if (facingMode === 'user') return;
  const desiredState = !torchOn;
  const ok = await setTorch(desiredState);
  if (ok) {
    torchOn = desiredState;
    if (torchOn) {
      irFlareStartMs = performance.now();
    } else {
      irFlareStartMs = 0;
    }
    updateFlashUI(true);
  } else {
    torchOn = false;
    irFlareStartMs = 0;
    btnFlash.textContent = 'IR: N/A';
  }
});

resSelect.addEventListener('change', async (e) => {
  if (isRecording) return;
  currentResKey = e.target.value;
  saveSettings();
  await startCamera();
});

btnFlip.addEventListener('click', async () => {
  if (isRecording) return;
  facingMode = facingMode === 'environment' ? 'user' : 'environment';
  await startCamera();
});

btnMode.addEventListener('click', () => {
  if (isRecording) return;
  const idx = CAPTURE_MODES.indexOf(currentMode);
  currentMode = CAPTURE_MODES[(idx + 1) % CAPTURE_MODES.length];
  saveSettings();
  updateModeUI();
});

btnPhoto.addEventListener('click', capturePhoto);
btnRec.addEventListener('click', toggleRecording);
btnSaveOpen.addEventListener('click', openMediaModal);
btnCloseModal.addEventListener('click', closeMediaModal);
btnClearAll.addEventListener('click', clearAllCapturedMedia);

btnClosePreview.addEventListener('click', closePreviewModal);
btnPreviewSave.addEventListener('click', () => {
  const item = findMediaItemById(activePreviewId);
  if (item) triggerSingleDownload(item);
});
btnPreviewDel.addEventListener('click', () => {
  if (activePreviewId) deleteMediaItemById(activePreviewId);
});

mediaModal.addEventListener('click', (e) => {
  if (e.target === mediaModal) {
    closeMediaModal();
  }
});

previewModal.addEventListener('click', (e) => {
  if (e.target === previewModal) {
    closePreviewModal();
  }
});

nightSlider.addEventListener('input', (e) => {
  params.nightLevel = parseFloat(e.target.value);
  valNight.textContent = `${Math.round(params.nightLevel * 100)}%`;
  saveSettings();
});

grainSlider.addEventListener('input', (e) => {
  params.grain = parseFloat(e.target.value);
  valGrain.textContent = `${Math.round(params.grain * 100)}%`;
  hudGrainVal.textContent = `GRN:${params.grain.toFixed(2)}`;
  syncLandscapeHudTexts();
  saveSettings();
});

bloomSlider.addEventListener('input', (e) => {
  params.bloom = parseFloat(e.target.value);
  valBloom.textContent = `${Math.round(params.bloom * 100)}%`;
  hudBloomVal.textContent = `BLM:${params.bloom.toFixed(2)}`;
  syncLandscapeHudTexts();
  saveSettings();
});

glitchSlider.addEventListener('input', (e) => {
  params.glitchAmount = parseFloat(e.target.value);
  valGlitch.textContent = `${Math.round(params.glitchAmount * 100)}%`;
  saveSettings();
});

fisheyeSlider.addEventListener('input', (e) => {
  params.fisheye = parseFloat(e.target.value);
  valFisheye.textContent = `${Math.round(params.fisheye * 100)}%`;
  hudFisheyeVal.textContent = `LENS:${params.fisheye.toFixed(2)}`;
  syncLandscapeHudTexts();
  saveSettings();
});

zoomSlider.addEventListener('input', (e) => {
  params.zoom = parseFloat(e.target.value);
  valZoom.textContent = `${params.zoom.toFixed(1)}x`;
  hudZoomVal.textContent = `Z:${params.zoom.toFixed(1)}x`;
  syncLandscapeHudTexts();
  saveSettings();
});

const now = new Date();
const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
hudDate.textContent = `${String(now.getDate()).padStart(2, '0')} ${months[now.getMonth()]} 2000`;
syncLandscapeHudTexts();

restorePersistedMedia();
refreshStorageStatsUI();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
