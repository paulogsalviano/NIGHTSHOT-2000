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

// Modos de captura: 'std' | 'step' | 'wiggle'
const CAPTURE_MODES = ['std', 'step', 'wiggle'];
let isWiggleCapturing = false;
let lastStepDrawMs = 0;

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
const SETTINGS_STORAGE_KEY = 'nightshot_2000_settings_v4';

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
    return {
      nightLevel: typeof parsed.nightLevel === 'number' ? parsed.nightLevel : DEFAULT_SETTINGS.nightLevel,
      grain: typeof parsed.grain === 'number' ? parsed.grain : DEFAULT_SETTINGS.grain,
      bloom: typeof parsed.bloom === 'number' ? parsed.bloom : DEFAULT_SETTINGS.bloom,
      glitchAmount: typeof parsed.glitchAmount === 'number' ? parsed.glitchAmount : DEFAULT_SETTINGS.glitchAmount,
      fisheye: typeof parsed.fisheye === 'number' ? parsed.fisheye : DEFAULT_SETTINGS.fisheye,
      zoom: typeof parsed.zoom === 'number' ? Math.min(8.0, Math.max(1.0, parsed.zoom)) : DEFAULT_SETTINGS.zoom,
      resKey: parsed.resKey && RESOLUTIONS[parsed.resKey] ? parsed.resKey : DEFAULT_SETTINGS.resKey,
      captureMode: CAPTURE_MODES.includes(parsed.captureMode) ? parsed.captureMode : DEFAULT_SETTINGS.captureMode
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

function updateModeUI() {
  btnMode.classList.remove('mode-step', 'mode-wiggle');
  if (currentMode === 'step') {
    btnMode.textContent = 'MODE: STEP';
    btnMode.classList.add('mode-step');
    hudIrTag.textContent = 'STEP-PRINT [12F]';
    btnPhoto.textContent = '[◎] PHOTO';
  } else if (currentMode === 'wiggle') {
    btnMode.textContent = 'MODE: 3D';
    btnMode.classList.add('mode-wiggle');
    hudIrTag.textContent = 'WIGGLE 3D [NISHIKA]';
    btnPhoto.textContent = isWiggleCapturing ? '[3D] CAP...' : '[3D] WIGGLE';
  } else {
    btnMode.textContent = 'MODE: STD';
    hudIrTag.textContent = 'NIGHTSHOT [IR]';
    btnPhoto.textContent = '[◎] PHOTO';
  }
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

syncControlsFromParams();

// ==========================================
// 2. MOTOR DE GLITCH ALEATÓRIO INTERMITENTE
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

const texture = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, texture);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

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
const uMirror = gl.getUniformLocation(program, 'u_mirror');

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

function drawFrame(nowMs = performance.now()) {
  if (video.readyState >= video.HAVE_CURRENT_DATA) {
    const activeGlitch = updateGlitchState(nowMs);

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
    gl.uniform1f(uMirror, params.mirror);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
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

function playShutterSound(freqStart = 950, freqEnd = 180) {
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
    osc.frequency.setValueAtTime(freqStart, sharedAudioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(freqEnd, sharedAudioCtx.currentTime + 0.06);
    gain.gain.setValueAtTime(0.16, sharedAudioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, sharedAudioCtx.currentTime + 0.07);
    osc.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    osc.start();
    osc.stop(sharedAudioCtx.currentTime + 0.075);
  } catch (e) {}
}

function triggerFlashPulse(durationMs = 110) {
  shutterFlash.classList.add('active');
  setTimeout(() => shutterFlash.classList.remove('active'), durationMs);
}

// ==========================================
// 8. CAPTURA DE FOTO, WIGGLE 3D E VÍDEO
// ==========================================
function capturePhoto() {
  if (video.readyState < video.HAVE_CURRENT_DATA) return;

  drawFrame(performance.now());
  playShutterSound();
  triggerFlashPulse(140);

  const target = RESOLUTIONS[currentResKey];

  canvas.toBlob(async (blob) => {
    if (!blob) return;
    const filename = `NIGHTSHOT_2000_PHOTO_${target.label}_${Date.now()}.jpg`;
    addCapturedMedia('photo', blob, filename);
    await ensureVideoPlaying();
  }, 'image/jpeg', 0.94);
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function captureWiggle3D() {
  if (isWiggleCapturing || isRecording || video.readyState < video.HAVE_CURRENT_DATA) return;
  isWiggleCapturing = true;
  updateModeUI();

  const target = RESOLUTIONS[currentResKey];
  const frameCount = 4;
  const intervalMs = 200;
  const capturedCanvases = [];

  try {
    for (let i = 0; i < frameCount; i++) {
      drawFrame(performance.now());
      playShutterSound(780 + i * 95, 240);
      triggerFlashPulse(75);

      const snap = document.createElement('canvas');
      snap.width = canvas.width;
      snap.height = canvas.height;
      const sCtx = snap.getContext('2d');
      sCtx.drawImage(canvas, 0, 0);
      capturedCanvases.push(snap);

      if (i < frameCount - 1) {
        await waitMs(intervalMs);
      }
    }

    // Sequência vai-e-vem (Nishika / Nimslo wigglegram) repetida 3 vezes
    const baseLoop = [0, 1, 2, 3, 2, 1];
    const sequence = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      for (let k = 0; k < baseLoop.length; k++) {
        sequence.push(baseLoop[k]);
      }
    }

    const mimeTypes = [
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm'
    ];
    const selectedMime = mimeTypes.find(type => MediaRecorder.isTypeSupported(type)) || '';
    const stream = canvas.captureStream(18);
    const chunks = [];

    const recorder = new MediaRecorder(stream, selectedMime ? {
      mimeType: selectedMime,
      videoBitsPerSecond: target.bitrate
    } : {});

    const glCtx = canvas.getContext('2d') || null;
    const stopPromise = new Promise((resolve) => {
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        stream.getVideoTracks().forEach(t => t.stop());
        resolve();
      };
    });

    recorder.start();

    // Reproduz cada frame da sequência enviando ao stream
    const temp2d = document.createElement('canvas');
    temp2d.width = canvas.width;
    temp2d.height = canvas.height;
    const ctx2d = temp2d.getContext('2d');

    for (let idx = 0; idx < sequence.length; idx++) {
      const frameIdx = sequence[idx];
      ctx2d.clearRect(0, 0, temp2d.width, temp2d.height);
      ctx2d.drawImage(capturedCanvases[frameIdx], 0, 0);

      // Re-injeta no WebGL canvas via textura temporária para manter o stream unificado
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, temp2d);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uResolution, canvas.width, canvas.height);
      gl.uniform2f(uVideoRes, temp2d.width, temp2d.height);
      gl.uniform1f(uFisheye, 0.0);
      gl.uniform1f(uZoom, 1.0);
      gl.uniform1f(uGrain, 0.0);
      gl.uniform1f(uNightLevel, 0.0);
      gl.uniform1f(uBloom, 0.0);
      gl.uniform1f(uGlitchActive, 0.0);
      gl.uniform1f(uMirror, 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      await waitMs(75);
    }

    recorder.stop();
    await stopPromise;

    const ext = selectedMime.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: selectedMime || 'video/mp4' });
    const filename = `NIGHTSHOT_2000_WIGGLE3D_${target.label}_${Date.now()}.${ext}`;
    addCapturedMedia('video', blob, filename);
  } finally {
    isWiggleCapturing = false;
    updateModeUI();
    await ensureVideoPlaying();
  }
}

function handlePhotoAction() {
  if (currentMode === 'wiggle') {
    captureWiggle3D();
  } else {
    capturePhoto();
  }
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
  if (isRecording || isWiggleCapturing) return;
  const idx = CAPTURE_MODES.indexOf(currentMode);
  currentMode = CAPTURE_MODES[(idx + 1) % CAPTURE_MODES.length];
  saveSettings();
  updateModeUI();
});

btnPhoto.addEventListener('click', handlePhotoAction);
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
