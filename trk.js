// ==========================================
// MÓDULO DE RECONHECIMENTO E TRACKING HUMANO LEVE (MODE: TRK)
// ==========================================
(function initHumanTrackerModule() {
  const trackerState = {
    engine: 'fast-vision', // 'fast-vision' | 'native-face' | 'mediapipe'
    detector: null,
    initStarted: false,
    lastInferMs: 0,
    inferIntervalMs: 120, // ~8.3 Hz assíncrono, deixando o render WebGL livre a 30 FPS
    isInferring: false,
    lastHudDrawMs: 0,
    hudDrawIntervalMs: 50, // Atualiza textura OSD a 20 FPS (evita upload pesado 720x1280 a todo frame)
    tracks: [],
    nextTrackId: 1,
    prevGray: null,
    scanCanvas: document.createElement('canvas'),
    scanCtx: null
  };

  // Canvas minúsculo (108x192) para leitura instantânea (< 0.4ms) sem travar 720p/1080p
  trackerState.scanCanvas.width = 108;
  trackerState.scanCanvas.height = 192;
  trackerState.scanCtx = trackerState.scanCanvas.getContext('2d', { willReadFrequently: true });

  function loadScriptAsync(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-trk-src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve(true);
        existing.addEventListener('load', () => resolve(true), { once: true });
        existing.addEventListener('error', () => reject(new Error('err')), { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.dataset.trkSrc = src;
      s.onload = () => {
        s.dataset.loaded = '1';
        resolve(true);
      };
      s.onerror = () => reject(new Error('err'));
      document.head.appendChild(s);
    });
  }

  // Inicialização em segundo plano sem congelar a câmera na troca de modo
  function warmupDetectorBackground() {
    if (trackerState.initStarted) return;
    trackerState.initStarted = true;

    // 1. Tenta FaceDetector nativo acelerado por hardware (Chrome/Android/macOS) — zero download e instantâneo
    if ('FaceDetector' in window) {
      try {
        trackerState.detector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 4 });
        trackerState.engine = 'native-face';
        return;
      } catch (e) {}
    }

    // 2. Carrega MediaPipe ObjectDetector após pequeno delay para nunca engasgar o clique no botão MODE
    setTimeout(async () => {
      try {
        const mpUrl = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.js';
        await loadScriptAsync(mpUrl);
        const visionNS = window.vision || window.mpVision || self;
        if (!visionNS || !visionNS.FilesetResolver || !visionNS.ObjectDetector) return;
        const fileset = await visionNS.FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
        );
        const det = await visionNS.ObjectDetector.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite',
            delegate: 'GPU'
          },
          scoreThreshold: 0.45,
          maxResults: 4,
          categoryAllowlist: ['person'],
          runningMode: 'VIDEO'
        });
        trackerState.detector = det;
        trackerState.engine = 'mediapipe';
      } catch (e) {
        // Mantém 'fast-vision' nativo ultraleve sem travar
      }
    }, 350);
  }

  // Converte caixa de corpo inteiro para SOMENTE DO PEITORAL PRA CIMA (cabeça + ombros + peitoral)
  function cropToUpperChest(nx, ny, nw, nh) {
    const aspect = nh / Math.max(0.01, nw);
    if (aspect > 1.45) {
      const chestH = nh * 0.42;
      const chestW = Math.min(1.0 - nx, nw * 0.92);
      const chestX = nx + (nw - chestW) * 0.5;
      return {
        nx: Math.max(0, chestX),
        ny: Math.max(0, ny),
        nw: Math.min(1.0, chestW),
        nh: Math.min(1.0 - ny, chestH)
      };
    }
    return {
      nx: Math.max(0, nx),
      ny: Math.max(0, ny),
      nw: Math.min(1.0 - nx, nw),
      nh: Math.min(1.0 - ny, nh * 0.85)
    };
  }

  // Expande caixa de rosto detectado pelo FaceDetector nativo para pegar cabeça + ombros + peitoral
  function expandFaceToUpperChest(nx, ny, nw, nh) {
    const newW = Math.min(1.0, nw * 2.15);
    const newH = Math.min(1.0, nh * 2.35);
    const cx = nx + nw * 0.5;
    const topY = Math.max(0, ny - nh * 0.28);
    const leftX = Math.max(0, cx - newW * 0.5);
    return {
      nx: leftX,
      ny: topY,
      nw: Math.min(1.0 - leftX, newW),
      nh: Math.min(1.0 - topY, newH)
    };
  }

  // Detector nativo ultraleve (108x192): localiza região superior (cabeça + peitoral) por movimento + contraste/silhueta
  function detectFastUpperBody(videoEl) {
    const w = trackerState.scanCanvas.width;
    const h = trackerState.scanCanvas.height;
    const ctx = trackerState.scanCtx;
    ctx.drawImage(videoEl, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const gray = new Float32Array(w * h);

    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      gray[p] = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255;
    }

    if (!trackerState.prevGray) {
      trackerState.prevGray = gray;
      return [];
    }

    const prev = trackerState.prevGray;
    const maxScanY = Math.floor(h * 0.78);
    let sumX = 0, sumY = 0, weightSum = 0;
    let minX = w, maxX = 0, minY = maxScanY, maxY = 0;
    let hits = 0;

    for (let y = 4; y < maxScanY; y += 2) {
      for (let x = 4; x < w - 4; x += 2) {
        const idx = y * w + x;
        const diff = Math.abs(gray[idx] - prev[idx]);
        const gx = Math.abs(gray[idx + 1] - gray[idx - 1]);
        const gy = Math.abs(gray[idx + w] - gray[idx - w]);
        const edge = gx + gy;

        if (diff > 0.065 || (diff > 0.032 && edge > 0.14)) {
          const wt = diff * 2.2 + edge * 0.5;
          sumX += x * wt;
          sumY += y * wt;
          weightSum += wt;
          hits++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    for (let i = 0; i < gray.length; i++) {
      prev[i] = prev[i] * 0.74 + gray[i] * 0.26;
    }

    if (hits < 12 || weightSum <= 0.1) {
      return [];
    }

    const cx = sumX / weightSum;
    const rawTop = Math.max(4, minY - 6);
    const rawSpanW = Math.max(22, Math.min(w * 0.68, (maxX - minX) * 1.15));
    const upperH = Math.max(26, Math.min(h * 0.46, Math.max((maxY - rawTop) * 0.82, rawSpanW * 0.92)));

    const nx = Math.max(0.02, (cx - rawSpanW * 0.5) / w);
    const ny = Math.max(0.02, rawTop / h);
    const nw = Math.min(0.96 - nx, rawSpanW / w);
    const nh = Math.min(0.96 - ny, upperH / h);

    const score = Math.min(0.92, 0.58 + (hits / 260) * 0.34);
    return [{ nx, ny, nw, nh, score }];
  }

  function mapVideoNormToCanvas(nx, ny, canvasW, canvasH, videoW, videoH, params) {
    const canvasAspect = canvasW / Math.max(1, canvasH);
    const videoAspect = videoW / Math.max(1, videoH);
    let scaleX = 1.0;
    let scaleY = 1.0;

    if (videoAspect > canvasAspect) {
      scaleX = canvasAspect / videoAspect;
    } else {
      scaleY = videoAspect / canvasAspect;
    }

    let cx = params.mirror > 0.5 ? (1.0 - nx) : nx;
    let cy = ny;

    const zoomedX = (cx - 0.5) / scaleX + 0.5;
    const zoomedY = (cy - 0.5) / scaleY + 0.5;
    const finalX = (zoomedX - 0.5) * Math.max(1.0, params.zoom) + 0.5;
    const finalY = (zoomedY - 0.5) * Math.max(1.0, params.zoom) + 0.5;

    let outX = finalX;
    let outY = finalY;
    if (params.fisheye > 0.02) {
      const normX = (finalX - 0.5) * 2.0;
      const normY = ((finalY - 0.5) * 2.0) / canvasAspect;
      const r = Math.hypot(normX, normY);
      const lensRadius = 2.4 + (0.96 - 2.4) * params.fisheye;
      if (r > 0.0001 && r < lensRadius) {
        const u = Math.min(1.0, r / lensRadius);
        const bulge = 0.56 * params.fisheye;
        const fillScale = 1.0 + (0.96 - 1.0) * params.fisheye;
        const invU = Math.min(1.0, u / Math.max(0.35, (1.0 - bulge * (1.0 - u * u)) * fillScale));
        const ratio = invU / u;
        outX = (normX * ratio) * 0.5 + 0.5;
        outY = (normY * ratio * canvasAspect) * 0.5 + 0.5;
      }
    }

    return { x: outX * canvasW, y: outY * canvasH };
  }

  function updateTracks(rawBoxes, nowMs, canvasW, canvasH, videoW, videoH, params) {
    const mapped = rawBoxes.map(b => {
      const p1 = mapVideoNormToCanvas(b.nx, b.ny, canvasW, canvasH, videoW, videoH, params);
      const p2 = mapVideoNormToCanvas(b.nx + b.nw, b.ny + b.nh, canvasW, canvasH, videoW, videoH, params);
      const left = Math.max(8, Math.min(p1.x, p2.x));
      const right = Math.min(canvasW - 8, Math.max(p1.x, p2.x));
      const top = Math.max(8, Math.min(p1.y, p2.y));
      const bottom = Math.min(canvasH - 8, Math.max(p1.y, p2.y));
      return {
        tx: left,
        ty: top,
        tw: Math.max(36, right - left),
        th: Math.max(36, bottom - top),
        score: b.score
      };
    }).filter(b => b.tw > 24 && b.th > 24);

    const used = new Set();
    mapped.forEach(det => {
      const dCx = det.tx + det.tw * 0.5;
      const dCy = det.ty + det.th * 0.5;
      let bestIdx = -1;
      let bestDist = Infinity;

      for (let i = 0; i < trackerState.tracks.length; i++) {
        if (used.has(i)) continue;
        const tr = trackerState.tracks[i];
        const tCx = tr.tx + tr.tw * 0.5;
        const tCy = tr.ty + tr.th * 0.5;
        const dist = Math.hypot(dCx - tCx, dCy - tCy);
        if (dist < Math.max(tr.tw, tr.th, det.tw, det.th) * 0.95 && dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }

      if (bestIdx !== -1) {
        used.add(bestIdx);
        const tr = trackerState.tracks[bestIdx];
        tr.tx = det.tx;
        tr.ty = det.ty;
        tr.tw = det.tw;
        tr.th = det.th;
        tr.score = det.score;
        tr.lastSeenMs = nowMs;
        tr.lockFrames = Math.min(60, tr.lockFrames + 1);
      } else {
        trackerState.tracks.push({
          id: trackerState.nextTrackId++,
          x: det.tx,
          y: det.ty,
          w: det.tw,
          h: det.th,
          tx: det.tx,
          ty: det.ty,
          tw: det.tw,
          th: det.th,
          score: det.score,
          lastSeenMs: nowMs,
          lockFrames: 2
        });
      }
    });

    trackerState.tracks = trackerState.tracks.filter(tr => (nowMs - tr.lastSeenMs) <= 320);
    if (trackerState.tracks.length === 0) {
      trackerState.nextTrackId = 1;
    }

    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];
      tr.x += (tr.tx - tr.x) * 0.42;
      tr.y += (tr.ty - tr.y) * 0.42;
      tr.w += (tr.tw - tr.w) * 0.42;
      tr.h += (tr.th - tr.h) * 0.42;
    }
  }

  async function runInferenceStep(videoEl, nowMs, canvasW, canvasH, params) {
    if (trackerState.isInferring) return;
    if (nowMs - trackerState.lastInferMs < trackerState.inferIntervalMs) return;
    if (!videoEl || videoEl.readyState < videoEl.HAVE_CURRENT_DATA) return;

    trackerState.lastInferMs = nowMs;
    trackerState.isInferring = true;

    try {
      const vw = videoEl.videoWidth || canvasW;
      const vh = videoEl.videoHeight || canvasH;
      let boxes = [];

      if (trackerState.engine === 'native-face' && trackerState.detector) {
        const faces = await trackerState.detector.detect(videoEl);
        for (let i = 0; i < faces.length; i++) {
          const bb = faces[i].boundingBox;
          if (bb) {
            boxes.push({
              ...expandFaceToUpperChest(bb.x / vw, bb.y / vh, bb.width / vw, bb.height / vh),
              score: 0.94
            });
          }
        }
      } else if (trackerState.engine === 'mediapipe' && trackerState.detector) {
        const sw = trackerState.scanCanvas.width;
        const sh = trackerState.scanCanvas.height;
        trackerState.scanCtx.drawImage(videoEl, 0, 0, sw, sh);
        const res = trackerState.detector.detectForVideo(trackerState.scanCanvas, nowMs);
        const list = (res && res.detections) ? res.detections : [];
        for (let i = 0; i < list.length; i++) {
          const d = list[i];
          const bb = d.boundingBox;
          const cat = d.categories && d.categories[0];
          if (bb && (!cat || cat.categoryName === 'person')) {
            const cropped = cropToUpperChest(bb.originX / sw, bb.originY / sh, bb.width / sw, bb.height / sh);
            boxes.push({ ...cropped, score: cat ? cat.score : 0.88 });
          }
        }
      } else {
        boxes = detectFastUpperBody(videoEl);
      }

      updateTracks(boxes, nowMs, canvasW, canvasH, vw, vh, params);
    } catch (e) {
      trackerState.engine = 'fast-vision';
    } finally {
      trackerState.isInferring = false;
    }
  }

  function renderHitboxesOverlay(ctx, w, h, nowMs, landscape) {
    ctx.clearRect(0, 0, w, h);
    ctx.save();

    const statusFont = Math.max(13, Math.round(w * 0.021));
    ctx.font = `bold ${statusFont}px "Courier New", Courier, monospace`;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
    ctx.shadowBlur = 4;

    let statusText = '';
    if (trackerState.tracks.length === 0) {
      const dots = '.'.repeat((Math.floor(nowMs / 320) % 3) + 1);
      statusText = `TRK: SCANNING${dots}`;
      ctx.fillStyle = '#6bff8f';
    } else {
      statusText = `TRK: ${trackerState.tracks.length} LOCKED`;
      ctx.fillStyle = '#4dff73';
    }

    if (landscape) {
      const hudW = h * 0.92;
      const hudH = hudW * (9 / 16);
      ctx.save();
      ctx.translate(w * 0.5, h * 0.5);
      ctx.rotate(Math.PI / 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(statusText, -hudW * 0.5 + Math.round(hudW * 0.035), -hudH * 0.5 + Math.round(hudH * 0.055) + statusFont + 6);
      ctx.restore();
    } else {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(statusText, Math.round(w * 0.032), Math.round(h * 0.024) + statusFont + 8);
    }

    const thickStroke = Math.max(5.5, Math.round(w * 0.0082));
    const outlineStroke = thickStroke + 3.5;

    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];
      const isLocked = tr.lockFrames >= 3;
      const mainColor = isLocked ? '#4dff73' : '#ffd24d';

      const x = Math.round(tr.x);
      const y = Math.round(tr.y);
      const bw = Math.round(tr.w);
      const bh = Math.round(tr.h);

      ctx.fillStyle = isLocked ? 'rgba(77, 255, 115, 0.11)' : 'rgba(255, 210, 77, 0.10)';
      ctx.fillRect(x, y, bw, bh);

      ctx.lineJoin = 'miter';
      ctx.lineCap = 'square';
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
      ctx.lineWidth = 4.0;
      ctx.strokeRect(x, y, bw, bh);

      ctx.strokeStyle = isLocked ? 'rgba(77, 255, 115, 0.72)' : 'rgba(255, 210, 77, 0.72)';
      ctx.lineWidth = 2.4;
      ctx.strokeRect(x, y, bw, bh);

      const cLen = Math.max(20, Math.round(Math.min(bw, bh) * 0.24));

      const drawCorners = () => {
        ctx.beginPath();
        ctx.moveTo(x, y + cLen);
        ctx.lineTo(x, y);
        ctx.lineTo(x + cLen, y);
        ctx.moveTo(x + bw - cLen, y);
        ctx.lineTo(x + bw, y);
        ctx.lineTo(x + bw, y + cLen);
        ctx.moveTo(x, y + bh - cLen);
        ctx.lineTo(x, y + bh);
        ctx.lineTo(x + cLen, y + bh);
        ctx.moveTo(x + bw - cLen, y + bh);
        ctx.lineTo(x + bw, y + bh);
        ctx.lineTo(x + bw, y + bh - cLen);
        ctx.stroke();
      };

      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.90)';
      ctx.lineWidth = outlineStroke;
      drawCorners();

      ctx.shadowColor = isLocked ? 'rgba(77, 255, 115, 0.85)' : 'rgba(255, 210, 77, 0.85)';
      ctx.shadowBlur = 10;
      ctx.strokeStyle = mainColor;
      ctx.lineWidth = thickStroke;
      drawCorners();

      const cx = Math.round(x + bw * 0.5);
      const cy = Math.round(y + bh * 0.46);
      const crossR = Math.max(9, Math.round(Math.min(bw, bh) * 0.09));

      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.moveTo(cx - crossR, cy);
      ctx.lineTo(cx + crossR, cy);
      ctx.moveTo(cx, cy - crossR);
      ctx.lineTo(cx, cy + crossR);
      ctx.stroke();

      ctx.strokeStyle = mainColor;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(cx - crossR, cy);
      ctx.lineTo(cx + crossR, cy);
      ctx.moveTo(cx, cy - crossR);
      ctx.lineTo(cx, cy + crossR);
      ctx.stroke();

      const pct = Math.round((tr.score || 0.85) * 100);
      const idStr = String(tr.id).padStart(2, '0');
      const label = `ID:${idStr} SUBJ ${pct}%`;
      const tagFont = Math.max(14, Math.round(w * 0.023));
      ctx.font = `bold ${tagFont}px "Courier New", Courier, monospace`;
      const metrics = ctx.measureText(label);
      const padH = 8;
      const boxW = Math.ceil(metrics.width + padH * 2);
      const boxH = tagFont + 8;
      const tagX = Math.min(w - boxW - 4, Math.max(4, x));
      const tagY = y - boxH - 4 >= 4 ? (y - boxH - 4) : (y + 4);

      ctx.fillStyle = 'rgba(0, 10, 3, 0.88)';
      ctx.fillRect(tagX, tagY, boxW, boxH);
      ctx.strokeStyle = mainColor;
      ctx.lineWidth = 2.2;
      ctx.strokeRect(tagX, tagY, boxW, boxH);

      ctx.fillStyle = mainColor;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tagX + padH, tagY + boxH * 0.5 + 0.5);
    }

    ctx.restore();
  }

  window.HumanTracker = {
    warmup: warmupDetectorBackground,
    reset: () => {
      trackerState.tracks = [];
      trackerState.nextTrackId = 1;
      trackerState.prevGray = null;
      trackerState.lastHudDrawMs = 0;
    },
    updateAndRender: (videoEl, osdCanvas, osdCtx, uploadFn, nowMs, params, isLandscape) => {
      runInferenceStep(videoEl, nowMs, osdCanvas.width, osdCanvas.height, params);
      if (nowMs - trackerState.lastHudDrawMs >= trackerState.hudDrawIntervalMs) {
        trackerState.lastHudDrawMs = nowMs;
        renderHitboxesOverlay(osdCtx, osdCanvas.width, osdCanvas.height, nowMs, isLandscape);
        uploadFn();
      }
    }
  };
})();
