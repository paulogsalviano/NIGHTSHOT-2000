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
const btnPhoto = document.getElementById('btn-photo');
const btnRec = document.getElementById('btn-rec');
const btnDownload = document.getElementById('btn-download');

// Sliders & Readouts
const fisheyeSlider = document.getElementById('fisheye-slider');
const caSlider = document.getElementById('ca-slider');
const grainSlider = document.getElementById('grain-slider');
const nightSlider = document.getElementById('night-slider');

const valFisheye = document.getElementById('val-fisheye');
const valCa = document.getElementById('val-ca');
const valGrain = document.getElementById('val-grain');
const valNight = document.getElementById('val-night');

// HUD
const recIndicator = document.getElementById('rec-indicator');
const timecodeEl = document.getElementById('timecode');
const hudResLabel = document.getElementById('hud-res-label');
const hudFlashState = document.getElementById('hud-flash-state');
const hudFisheyeVal = document.getElementById('hud-fisheye-val');
const hudCaVal = document.getElementById('hud-ca-val');
const hudGrainVal = document.getElementById('hud-grain-val');
const hudDate = document.getElementById('hud-date');

let currentStream = null;
let facingMode = 'environment'; // 'environment' (traseira) ou 'user' (frontal)
let torchOn = false;
let mediaRecorder = null;
let recordedChunks = [];
let isRecording = false;
let recStartTime = 0;
let startTime = performance.now();
let lastDownloadUrl = null;

// Tabela de Resoluções Verticais 9:16 (de 360p até 4K)
const RESOLUTIONS = {
  '360':  { width: 360,  height: 640,  label: '360P',   bitrate: 1800000 },
  '480':  { width: 480,  height: 854,  label: '480P',   bitrate: 3000000 },
  '720':  { width: 720,  height: 1280, label: '720P',   bitrate: 5500000 },
  '1080': { width: 1080, height: 1920, label: '1080P',  bitrate: 10000000 },
  '2160': { width: 2160, height: 3840, label: '4K UHD', bitrate: 22000000 }
};

let currentResKey = '720';

// Estado dos parâmetros ópticos e do sensor
const params = {
  fisheye: parseFloat(fisheyeSlider.value),
  chromatic: parseFloat(caSlider.value),
  grain: parseFloat(grainSlider.value),
  nightLevel: parseFloat(nightSlider.value),
  mirror: 0.0
};

// Inicialização WebGL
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

// Geometria fullscreen quad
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

// Textura do vídeo
const texture = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, texture);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

// Uniforms
const uResolution = gl.getUniformLocation(program, 'u_resolution');
const uVideoRes = gl.getUniformLocation(program, 'u_videoRes');
const uTime = gl.getUniformLocation(program, 'u_time');
const uFisheye = gl.getUniformLocation(program, 'u_fisheye');
const uChromatic = gl.getUniformLocation(program, 'u_chromatic');
const uGrain = gl.getUniformLocation(program, 'u_grain');
const uNightLevel = gl.getUniformLocation(program, 'u_nightLevel');
const uMirror = gl.getUniformLocation(program, 'u_mirror');

// Controle de Lanterna / Flash IR (Torch API)
async function setTorch(enabled) {
  if (!currentStream) return false;
  const videoTrack = currentStream.getVideoTracks()[0];
  if (!videoTrack) return false;

  const capabilities = videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
  if (!capabilities.torch) {
    return false;
  }

  try {
    await videoTrack.applyConstraints({
      advanced: [{ torch: enabled }]
    });
    return true;
  } catch (err) {
    console.warn('Torch constraint error:', err);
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

// Inicia Câmera + Áudio na resolução vertical 9:16 selecionada
async function startCamera() {
  if (currentStream) {
    currentStream.getTracks().forEach(track => track.stop());
  }

  const target = RESOLUTIONS[currentResKey];
  canvas.width = target.width;
  canvas.height = target.height;
  hudResLabel.textContent = `${target.label} 9:16`;

  // No iOS Safari em retrato, solicitar o lado maior como ideal e aspectRatio 9/16 melhora a nitidez nativa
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

// Desenha um frame atual no WebGL
function drawFrame() {
  if (video.readyState >= video.HAVE_CURRENT_DATA) {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uResolution, canvas.width, canvas.height);
    gl.uniform2f(uVideoRes, video.videoWidth || canvas.width, video.videoHeight || canvas.height);
    gl.uniform1f(uTime, (performance.now() - startTime) * 0.001);
    gl.uniform1f(uFisheye, params.fisheye);
    gl.uniform1f(uChromatic, params.chromatic);
    gl.uniform1f(uGrain, params.grain);
    gl.uniform1f(uNightLevel, params.nightLevel);
    gl.uniform1f(uMirror, params.mirror);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}

// Loop de renderização WebGL
function render() {
  drawFrame();
  updateTimecode();
  requestAnimationFrame(render);
}

// Formata Timecode MiniDV (HH:MM:SS:FF)
function updateTimecode() {
  const elapsed = isRecording ? (performance.now() - recStartTime) : 0;
  const totalSeconds = Math.floor(elapsed / 1000);
  const hrs = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const mins = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const secs = String(totalSeconds % 60).padStart(2, '0');
  const frames = String(Math.floor((elapsed % 1000) / (1000 / 30))).padStart(2, '0');
  timecodeEl.textContent = `${hrs}:${mins}:${secs}:${frames}`;
}

// Efeito sonoro sintetizado de obturador retrô (Web Audio API)
function playShutterSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(950, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(180, ctx.currentTime + 0.06);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.07);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.075);
  } catch (e) {}
}

// Captura de Foto Instantânea 9:16 (PNG/JPG processado pela GPU)
function capturePhoto() {
  if (video.readyState < video.HAVE_CURRENT_DATA) return;

  // Garante frame atualizado no buffer WebGL
  drawFrame();

  // Feedback visual e sonoro de obturador
  playShutterSound();
  shutterFlash.classList.add('active');
  setTimeout(() => shutterFlash.classList.remove('active'), 140);

  const target = RESOLUTIONS[currentResKey];
  canvas.toBlob((blob) => {
    if (!blob) return;
    if (lastDownloadUrl) URL.revokeObjectURL(lastDownloadUrl);
    lastDownloadUrl = URL.createObjectURL(blob);

    const filename = `NIGHTSHOT_2000_PHOTO_${target.label}_${Date.now()}.jpg`;
    btnDownload.href = lastDownloadUrl;
    btnDownload.download = filename;
    btnDownload.textContent = 'SAVE PHOTO';
    btnDownload.classList.remove('hidden');

    // Dispara download automático e também mantém o botão SAVE PHOTO visível para o iOS Safari
    const tempLink = document.createElement('a');
    tempLink.href = lastDownloadUrl;
    tempLink.download = filename;
    document.body.appendChild(tempLink);
    tempLink.click();
    document.body.removeChild(tempLink);
  }, 'image/jpeg', 0.94);
}

// Gravação do Canvas Processado 9:16 + Áudio do Microfone
function toggleRecording() {
  if (!isRecording) {
    recordedChunks = [];
    btnDownload.classList.add('hidden');
    resSelect.disabled = true;

    const target = RESOLUTIONS[currentResKey];
    const canvasStream = canvas.captureStream(30);

    const audioTracks = currentStream ? currentStream.getAudioTracks() : [];
    if (audioTracks.length > 0) {
      canvasStream.addTrack(audioTracks[0]);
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

    mediaRecorder.onstop = () => {
      const ext = selectedMime.includes('mp4') ? 'mp4' : 'webm';
      const blob = new Blob(recordedChunks, { type: selectedMime || 'video/mp4' });
      if (lastDownloadUrl) URL.revokeObjectURL(lastDownloadUrl);
      lastDownloadUrl = URL.createObjectURL(blob);

      btnDownload.href = lastDownloadUrl;
      btnDownload.download = `NIGHTSHOT_2000_VIDEO_${target.label}_${Date.now()}.${ext}`;
      btnDownload.textContent = 'SAVE TAPE';
      btnDownload.classList.remove('hidden');
      resSelect.disabled = false;
    };

    mediaRecorder.start(200);
    isRecording = true;
    recStartTime = performance.now();
    recIndicator.textContent = '● REC';
    recIndicator.className = 'status-badge recording';
    btnRec.classList.add('active');
  } else {
    mediaRecorder.stop();
    isRecording = false;
    recIndicator.textContent = 'STBY';
    recIndicator.className = 'status-badge standby';
    btnRec.classList.remove('active');
  }
}

// Eventos dos Botões
btnPower.addEventListener('click', async () => {
  await startCamera();
  startOverlay.style.display = 'none';
  render();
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
  await startCamera();
});

btnFlip.addEventListener('click', async () => {
  if (isRecording) return;
  facingMode = facingMode === 'environment' ? 'user' : 'environment';
  await startCamera();
});

btnPhoto.addEventListener('click', capturePhoto);
btnRec.addEventListener('click', toggleRecording);

// Eventos dos Sliders
fisheyeSlider.addEventListener('input', (e) => {
  params.fisheye = parseFloat(e.target.value);
  valFisheye.textContent = `${Math.round(params.fisheye * 100)}%`;
  hudFisheyeVal.textContent = `LENS:${params.fisheye.toFixed(2)}`;
});

caSlider.addEventListener('input', (e) => {
  params.chromatic = parseFloat(e.target.value);
  valCa.textContent = `${Math.round(params.chromatic * 100)}%`;
  hudCaVal.textContent = `CA:${params.chromatic.toFixed(2)}`;
});

grainSlider.addEventListener('input', (e) => {
  params.grain = parseFloat(e.target.value);
  valGrain.textContent = `${Math.round(params.grain * 100)}%`;
  hudGrainVal.textContent = `GRN:${params.grain.toFixed(2)}`;
});

nightSlider.addEventListener('input', (e) => {
  params.nightLevel = parseFloat(e.target.value);
  valNight.textContent = `${Math.round(params.nightLevel * 100)}%`;
});

// Data estilo Handycam
const now = new Date();
const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
hudDate.textContent = `${String(now.getDate()).padStart(2, '0')} ${months[now.getMonth()]} 2000`;

// Registro PWA
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
