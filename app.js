const canvas = document.getElementById('gl-canvas');
const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, alpha: false });
const video = document.getElementById('camera-feed');

// Controles UI
const startOverlay = document.getElementById('start-overlay');
const shutterFlash = document.getElementById('shutter-flash');
const btnPower = document.getElementById('btn-power');
const btnFlash = document.getElementById('btn-flash');
const resSelect = document.getElementById('res-select');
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

// HUD
const recIndicator = document.getElementById('rec-indicator');
const timecodeEl = document.getElementById('timecode');
const hudIrTag = document.getElementById('hud-ir-tag');
const hudResLabel = document.getElementById('hud-res-label');
const hudWakeStatus = document.getElementById('hud-wake-status');
const hudFlashState = document.getElementById('hud-flash-state');
const hudFisheyeVal = document.getElementById('hud-fisheye-val');
const hudZoomVal = document.getElementById('hud-zoom-val');
const hudGrainVal = document.getElementById('hud-grain-val');
const hudBloomVal = document.getElementById('hud-bloom-val');
const hudDate = document.getElementById('hud-date');

let currentStream = null;
let facingMode = 'environment';
let torchOn = false;
let mediaRecorder = null;
let recordedChunks = [];
let isRecording = false;
let recStartTime = 0;
let startTime = performance.now();
let renderLoopRunning = false;
let wakeLock = null;
let sharedAudioCtx = null;

// Modos de captura:
// 'std'  -> Standard 30 FPS NightShot
// 'step' -> Step-Printing 12 FPS + Quadros Fantasmas
// 'err'  -> Drop-Out / Static Bursts frequentes + "LOW SIGNAL" queimado no vídeo
// 'trm'  -> Visão Térmica Roxo / Rosa / Vermelho
const CAPTURE_MODES = ['std', 'step', 'err', 'trm'];
let lastStepDrawMs = 0;

// Buffer de quadros fantasmas para o modo STEP (filme queimado)
const ghostSnapCanvas = document.createElement('canvas');
const ghostSnapCtx = ghostSnapCanvas.getContext('2d', { willReadFrequently: true });
let hasGhost1 = false;
let hasGhost2 = false;

// Canvas OSD para queimar "LOW SIGNAL" direto no vídeo/foto quando o static burst ficar intenso
const osdCanvas = document.createElement('canvas');
osdCanvas.width = 720;
osdCanvas.height = 1280;
const osdCtx = osdCanvas.getContext('2d');
let lastOsdDrawnState = 'off';

// Armazenamento de mídias capturadas na sessão
const capturedItems = []; // { id, type, filename, blob, url, dateStr, timeStr, sizeStr }

const RESOLUTIONS = {
  '360':  { width: 360,  height: 640,  label: '360P',   bitrate: 1800000 },
  '480':  { width: 480,  height: 854,  label: '480P',   bitrate: 3000000 },
  '720':  { width: 720,  height: 1280, label: '720P',   bitrate: 5500000 },
  '1080': { width: 1080, height: 1920, label: '1080P',  bitrate: 10000000 },
  '2160': { width: 2160, height: 3840, label: '4K UHD', bitrate: 22000000 }
};

// ==========================================
// 1. PERSISTÊNCIA DOS AJUSTES (localStorage)
// ==========================================
const SETTINGS_STORAGE_KEY = 'nightshot_2000_settings_v5';

const DEFAULT_SETTINGS = {
  nightLevel: 0.85,
  grain: 0.45,
  bloom: 0.60,
  glitchAmount: 0.40,
  fisheye: 0.65,
  zoom: 1.0,
  resKey: '720',
  captureMode: 'std'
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
      captureMode: modeVal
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
      captureMode: currentMode
    }));
  } catch (e) {}
}

const savedSettings = loadSavedSettings();
let currentResKey = savedSettings.resKey;
let currentMode = savedSettings.captureMode;

const params = {
  nightLevel: savedSettings.nightLevel,
  grain: savedSettings.grain,
  bloom: savedSettings.bloom,
  glitchAmount: savedSettings.glitchAmount,
  fisheye: savedSettings.fisheye,
  zoom: savedSettings.zoom,
  mirror: 0.0
};

function resetGhostFrames() {
  hasGhost1 = false;
  hasGhost2 = false;
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, ghostTex1);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, ghostTex2);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
  gl.activeTexture(gl.TEXTURE0);
}

function clearOsdTexture() {
  if (lastOsdDrawnState === 'off') return;
  lastOsdDrawnState = 'off';
  osdCtx.clearRect(0, 0, osdCanvas.width, osdCanvas.height);
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, osdTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, osdCanvas);
  gl.activeTexture(gl.TEXTURE0);
}

function drawLowSignalOsd(intensity, nowMs) {
  // Pisca de forma irregular no meio da tela durante rajadas intensas de static burst
  const blinkPhase = Math.floor(nowMs / 110) % 2 === 0;
  const jitterX = (Math.random() - 0.5) * 14 * intensity;
  const jitterY = (Math.random() - 0.5) * 8 * intensity;

  osdCtx.clearRect(0, 0, osdCanvas.width, osdCanvas.height);

  if (blinkPhase || intensity > 0.78) {
    const cx = osdCanvas.width * 0.5 + jitterX;
    const cy = osdCanvas.height * 0.5 + jitterY;

    osdCtx.save();
    osdCtx.fillStyle = 'rgba(0, 0, 0, 0.72)';
    osdCtx.fillRect(cx - 210, cy - 38, 420, 76);

    osdCtx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    osdCtx.lineWidth = 3;
    osdCtx.strokeRect(cx - 210, cy - 38, 420, 76);

    osdCtx.font = 'bold 42px "Courier New", Courier, monospace';
    osdCtx.textAlign = 'center';
    osdCtx.textBaseline = 'middle';

    // Sombra preta sólida estilo OSD de videocassete / TV de tubo
    osdCtx.fillStyle = '#000000';
    osdCtx.fillText('LOW SIGNAL', cx + 3, cy + 3);

    osdCtx.fillStyle = '#ffffff';
    osdCtx.fillText('LOW SIGNAL', cx, cy);
    osdCtx.restore();
  }

  lastOsdDrawnState = 'on';
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, osdTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, osdCanvas);
  gl.activeTexture(gl.TEXTURE0);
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
    hudIrTag.textContent = 'TAPE ERR [BURST]';
    resetGhostFrames();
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
}

// ==========================================
// 2. MOTOR DE GLITCH & STATIC BURSTS (MODE: ERR)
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

// Rajadas frequentes e aleatórias de Drop-Out / Static Bursts no MODE: ERR
const errStaticState = {
  isBursting: false,
  burstEndTime: 0,
  nextBurstTime: performance.now() + 500,
  currentIntensity: 0.0
};

function updateErrStaticState(nowMs) {
  if (currentMode !== 'err') {
    errStaticState.isBursting = false;
    errStaticState.currentIntensity = 0.0;
    clearOsdTexture();
    return 0.0;
  }

  if (errStaticState.isBursting) {
    if (nowMs >= errStaticState.burstEndTime) {
      errStaticState.isBursting = false;
      errStaticState.currentIntensity = 0.0;
      // Pausas curtas entre rajadas (320ms a 1450ms) para ser frequente e imprevisível
      errStaticState.nextBurstTime = nowMs + 320 + Math.random() * 1130;
      clearOsdTexture();
      return 0.0;
    }
    // Oscila levemente dentro da própria rajada
    const pulse = Math.min(1.0, Math.max(0.25, errStaticState.currentIntensity + (Math.random() - 0.5) * 0.22));
    if (pulse >= 0.56) {
      drawLowSignalOsd(pulse, nowMs);
    } else {
      clearOsdTexture();
    }
    return pulse;
  } else {
    if (nowMs >= errStaticState.nextBurstTime) {
      errStaticState.isBursting = true;
      // Intensidade aleatória (0.30 leve até 1.0 pesadão que dispara "LOW SIGNAL")
      const roll = Math.random();
      errStaticState.currentIntensity = roll < 0.42
        ? (0.32 + Math.random() * 0.24)
        : (0.60 + Math.random() * 0.40);
      const duration = 180 + Math.random() * (340 + errStaticState.currentIntensity * 420);
      errStaticState.burstEndTime = nowMs + duration;

      if (errStaticState.currentIntensity >= 0.56) {
        drawLowSignalOsd(errStaticState.currentIntensity, nowMs);
      } else {
        clearOsdTexture();
      }
      return errStaticState.currentIntensity;
    }
    clearOsdTexture();
    return 0.0;
  }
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
// 4. LISTA DE MÍDIAS & BOTÃO SAVE (N)
// ==========================================
function updateSaveButtonCounter() {
  const count = capturedItems.length;
  btnSaveOpen.textContent = `SAVE (${count})`;
  mediaModalTitle.textContent = `CAPTURED MEDIA (${count})`;
  if (count > 0) {
    btnSaveOpen.classList.remove('hidden');
  } else {
    btnSaveOpen.classList.add('hidden');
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

    if (item.type === 'photo') {
      const img = document.createElement('img');
      img.className = 'media-thumb';
      img.src = item.url;
      img.alt = item.filename;
      thumbWrap.appendChild(img);
    } else {
      const vid = document.createElement('video');
      vid.className = 'media-thumb';
      vid.src = item.url;
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'metadata';
      thumbWrap.appendChild(vid);
    }

    const meta = document.createElement('div');
    meta.className = 'media-meta';

    const kind = document.createElement('span');
    kind.className = `media-kind ${item.type === 'video' ? 'video' : ''}`;
    kind.textContent = item.type === 'photo' ? '[FOTO 9:16]' : '[VÍDEO 9:16]';

    const dt = document.createElement('span');
    dt.className = 'media-datetime';
    dt.textContent = `${item.dateStr} • ${item.timeStr}`;

    const sz = document.createElement('span');
    sz.className = 'media-size';
    sz.textContent = `TAM: ${item.sizeStr}`;

    meta.appendChild(kind);
    meta.appendChild(dt);
    meta.appendChild(sz);

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'hw-btn media-save-btn';
    saveBtn.textContent = 'SAVE';
    saveBtn.addEventListener('click', () => triggerSingleDownload(item));

    row.appendChild(thumbWrap);
    row.appendChild(meta);
    row.appendChild(saveBtn);

    mediaListEl.appendChild(row);
  }
}

function openMediaModal() {
  renderMediaList();
  mediaModal.classList.remove('hidden');
}

function closeMediaModal() {
  mediaModal.classList.add('hidden');
  ensureVideoPlaying();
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

function addCapturedMedia(type, blob, filename) {
  if (!blob) return;
  const nowDate = new Date();
  const { dateStr, timeStr } = formatDateAndTime(nowDate);
  const sizeStr = formatFileSize(blob.size);
  const url = URL.createObjectURL(blob);

  capturedItems.push({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type,
    filename,
    blob,
    url,
    dateStr,
    timeStr,
    sizeStr
  });

  updateSaveButtonCounter();
  if (!mediaModal.classList.contains('hidden')) {
    renderMediaList();
  }
}

function clearAllCapturedMedia() {
  while (capturedItems.length > 0) {
    const item = capturedItems.pop();
    if (item.url) URL.revokeObjectURL(item.url);
  }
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
      hudWakeStatus.textContent = 'LCD:ON';
      wakeLock.addEventListener('release', () => {
        hudWakeStatus.textContent = 'LCD';
      });
    } catch (err) {
      hudWakeStatus.textContent = 'LCD';
    }
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    await requestScreenWakeLock();
    if (currentStream && video.paused) {
      video.play().catch(() => {});
    }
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
const uThermalMode = gl.getUniformLocation(program, 'u_thermalMode');
const uMirror = gl.getUniformLocation(program, 'u_mirror');

gl.uniform1i(uImage, 0);
gl.uniform1i(uGhost1, 1);
gl.uniform1i(uGhost2, 2);
gl.uniform1i(uOsdTex, 3);

syncControlsFromParams();

// ==========================================
// 7. CÂMERA & RECUPERAÇÃO ANTI-CONGELAMENTO
// ==========================================
async function ensureVideoPlaying() {
  if (!currentStream) return;
  const vTrack = currentStream.getVideoTracks()[0];
  if (!vTrack || vTrack.readyState === 'ended') {
    await startCamera();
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
    btnFlash.textContent = facingMode === 'user' ? 'IR FLASH: N/A' : 'IR FLASH: OFF';
    btnFlash.classList.remove('flash-active');
    hudFlashState.textContent = 'IR:OFF';
    return;
  }

  btnFlash.textContent = torchOn ? 'IR FLASH: ON' : 'IR FLASH: OFF';
  btnFlash.classList.toggle('flash-active', torchOn);
  hudFlashState.textContent = torchOn ? 'IR:ON' : 'IR:OFF';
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
  hudResLabel.textContent = `${target.label} 9:16`;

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

function drawFrame(nowMs = performance.now()) {
  if (video.readyState >= video.HAVE_CURRENT_DATA) {
    const activeGlitch = updateGlitchState(nowMs);
    const activeStatic = updateErrStaticState(nowMs);
    const isStep = currentMode === 'step';
    const isThermal = currentMode === 'trm' ? 1.0 : 0.0;
    const mix1 = isStep && hasGhost1 ? 0.34 : 0.0;
    const mix2 = isStep && hasGhost2 ? 0.18 : 0.0;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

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
    gl.uniform1f(uStaticBurst, activeStatic);
    gl.uniform1f(uThermalMode, isThermal);
    gl.uniform1f(uMirror, params.mirror);
    gl.uniform1f(uGhostMix1, mix1);
    gl.uniform1f(uGhostMix2, mix2);

    gl.drawArrays(gl.TRIANGLES, 0, 6);

    if (isStep) {
      pushGhostFrameFromCanvas();
    }
  }
}

function render(nowMs = performance.now()) {
  if (currentStream && video.paused && !video.ended) {
    video.play().catch(() => {});
  }

  if (currentMode === 'step') {
    const stepIntervalMs = 1000 / 12; // ~83.33 ms (12 FPS)
    if (nowMs - lastStepDrawMs >= stepIntervalMs) {
      lastStepDrawMs = nowMs;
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
function capturePhoto() {
  if (video.readyState < video.HAVE_CURRENT_DATA) return;

  drawFrame(performance.now());
  playShutterSound();

  shutterFlash.classList.add('active');
  setTimeout(() => shutterFlash.classList.remove('active'), 140);

  const target = RESOLUTIONS[currentResKey];

  canvas.toBlob(async (blob) => {
    if (!blob) return;
    const filename = `NIGHTSHOT_2000_PHOTO_${target.label}_${Date.now()}.jpg`;
    addCapturedMedia('photo', blob, filename);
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

      const ext = selectedMime.includes('mp4') ? 'mp4' : 'webm';
      const blob = new Blob(recordedChunks, { type: selectedMime || 'video/mp4' });
      const filename = `NIGHTSHOT_2000_VIDEO_${target.label}_${Date.now()}.${ext}`;
      addCapturedMedia('video', blob, filename);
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
  } else {
    mediaRecorder.stop();
    isRecording = false;
    recIndicator.textContent = 'STBY';
    recIndicator.className = 'status-badge standby';
    btnRec.classList.remove('active');
    btnRecLabel.textContent = 'REC';
  }
}

// ==========================================
// 9. EVENTOS DOS CONTROLES (COM AUTO-SAVE)
// ==========================================
btnPower.addEventListener('click', async () => {
  await startCamera();
  await requestScreenWakeLock();
  startOverlay.style.display = 'none';
  if (!renderLoopRunning) {
    renderLoopRunning = true;
    render(performance.now());
  }
});

btnFlash.addEventListener('click', async () => {
  if (facingMode === 'user') return;
  const desiredState = !torchOn;
  const ok = await setTorch(desiredState);
  if (ok) {
    torchOn = desiredState;
    updateFlashUI(true);
  } else {
    btnFlash.textContent = 'IR FLASH: N/A';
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

mediaModal.addEventListener('click', (e) => {
  if (e.target === mediaModal) {
    closeMediaModal();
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
  saveSettings();
});

bloomSlider.addEventListener('input', (e) => {
  params.bloom = parseFloat(e.target.value);
  valBloom.textContent = `${Math.round(params.bloom * 100)}%`;
  hudBloomVal.textContent = `BLM:${params.bloom.toFixed(2)}`;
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
  saveSettings();
});

zoomSlider.addEventListener('input', (e) => {
  params.zoom = parseFloat(e.target.value);
  valZoom.textContent = `${params.zoom.toFixed(1)}x`;
  hudZoomVal.textContent = `Z:${params.zoom.toFixed(1)}x`;
  saveSettings();
});

const now = new Date();
const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
hudDate.textContent = `${String(now.getDate()).padStart(2, '0')} ${months[now.getMonth()]} 2000`;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
