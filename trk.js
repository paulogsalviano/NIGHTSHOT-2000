// ==========================================
// MÓDULO DE RECONHECIMENTO E TRACKING HUMANO (MODE: TRK)
// ==========================================
(function initHumanTrackerModule() {
  const trackerState = {
    engine: 'idle', // 'idle' | 'loading' | 'mediapipe' | 'coco' | 'optical'
    detector: null,
    initPromise: null,
    lastInferMs: 0,
    inferIntervalMs: 95,
    isInferring: false,
    tracks: [], // { id, x, y, w, h, tx, ty, tw, th, score, label, lastSeenMs, lockFrames }
    nextTrackId: 1,
    prevFrameGray: null,
    optCanvas: document.createElement('canvas'),
    optCtx: null
  };

  trackerState.optCanvas.width = 96;
  trackerState.optCanvas.height = 160;
  trackerState.optCtx = trackerState.optCanvas.getContext('2d', { willReadFrequently: true });

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-trk-src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve(true);
        existing.addEventListener('load', () => resolve(true), { once: true });
        existing.addEventListener('error', () => reject(new Error('Falha script')), { once: true });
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
      s.onerror = () => reject(new Error('Falha ao carregar ' + src));
      document.head.appendChild(s);
    });
  }

  async function tryInitMediaPipe() {
    const mpUrl = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.js';
    await loadScriptOnce(mpUrl);
    const visionNS = window.vision || window.mpVision || self;
    if (!visionNS || !visionNS.FilesetResolver || !visionNS.ObjectDetector) {
      throw new Error('MediaPipe vision namespace indisponível');
    }
    const fileset = await visionNS.FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
    );
    const detector = await visionNS.ObjectDetector.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite',
        delegate: 'GPU'
      },
      scoreThreshold: 0.42,
      maxResults: 6,
      categoryAllowlist: ['person'],
      runningMode: 'VIDEO'
    });
    trackerState.detector = detector;
    trackerState.engine = 'mediapipe';
  }

  async function tryInitCocoSsd() {
    await loadScriptOnce('https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.20.0/dist/tf.min.js');
    await loadScriptOnce('https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js');
    if (!window.cocoSsd) {
      throw new Error('cocoSsd indisponível');
    }
    const model = await window.cocoSsd.load({ base: 'lite_mobilenet_v2' });
    trackerState.detector = model;
    trackerState.engine = 'coco';
  }

  async function ensureHumanDetectorReady() {
    if (trackerState.engine === 'mediapipe' || trackerState.engine === 'coco' || trackerState.engine === 'optical') {
      return trackerState.engine;
    }
    if (trackerState.initPromise) {
      return trackerState.initPromise;
    }

    trackerState.engine = 'loading';
    trackerState.initPromise = (async () => {
      try {
        await tryInitMediaPipe();
        return 'mediapipe';
      } catch (e1) {
        try {
          await tryInitCocoSsd();
          return 'coco';
        } catch (e2) {
          trackerState.engine = 'optical';
          return 'optical';
        }
      }
    })();

    return trackerState.initPromise;
  }

  // Fallback óptico nativo (caso offline ou sem acesso à CDN): detecta silhueta humana vertical em movimento/contraste
  function detectOpticalFallback(videoEl) {
    const w = trackerState.optCanvas.width;
    const h = trackerState.optCanvas.height;
    const ctx = trackerState.optCtx;
    ctx.drawImage(videoEl, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h).data;
    const curGray = new Float32Array(w * h);

    for (let i = 0, p = 0; i < img.length; i += 4, p++) {
      curGray[p] = (img[i] * 0.299 + img[i + 1] * 0.587 + img[i + 2] * 0.114) / 255;
    }

    if (!trackerState.prevFrameGray) {
      trackerState.prevFrameGray = curGray;
      return [];
    }

    const prev = trackerState.prevFrameGray;
    let minX = w, minY = h, maxX = 0, maxY = 0, activeCount = 0;

    for (let y = 4; y < h - 4; y++) {
      for (let x = 4; x < w - 4; x++) {
        const idx = y * w + x;
        const diff = Math.abs(curGray[idx] - prev[idx]);
        const edge = Math.abs(curGray[idx + 1] - curGray[idx - 1]) + Math.abs(curGray[idx + w] - curGray[idx - w]);
        if (diff > 0.085 || (diff > 0.045 && edge > 0.16)) {
          activeCount++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    // Suaviza referência temporal
    for (let i = 0; i < curGray.length; i++) {
      prev[i] = prev[i] * 0.72 + curGray[i] * 0.28;
    }

    if (activeCount < 28 || maxX <= minX + 6 || maxY <= minY + 12) {
      return [];
    }

    // Expande verticalmente para enquadrar silhueta humana típica
    const boxW = Math.min(w, (maxX - minX) * 1.25);
    const boxH = Math.min(h, Math.max((maxY - minY) * 1.35, boxW * 1.65));
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;

    const nx = Math.max(0, (cx - boxW * 0.5) / w);
    const ny = Math.max(0, (cy - boxH * 0.5) / h);
    const nw = Math.min(1 - nx, boxW / w);
    const nh = Math.min(1 - ny, boxH / h);

    const conf = Math.min(0.89, 0.52 + (activeCount / (w * h)) * 2.4);
    return [{ nx, ny, nw, nh, score: conf, source: 'OPT' }];
  }

  // Mapeia coordenadas normalizadas do vídeo (0..1) para o canvas final respeitando aspect-ratio, espelhamento, zoom e bulge fisheye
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

    let cx = nx;
    if (params.mirror > 0.5) {
      cx = 1.0 - cx;
    }
    let cy = ny;

    // Inverso de getAspectCorrectedUV
    const zoomedX = (cx - 0.5) / scaleX + 0.5;
    const zoomedY = (cy - 0.5) / scaleY + 0.5;
    const finalX = (zoomedX - 0.5) * Math.max(1.0, params.zoom) + 0.5;
    const finalY = (zoomedY - 0.5) * Math.max(1.0, params.zoom) + 0.5;

    // Aproximação da distorção convexa da lente fisheye para alinhar a hitbox ao sujeito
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
        // Inverso aproximado de warpedU = u * (1 - bulge * (1 - u^2))
        const invU = Math.min(1.0, u / Math.max(0.35, (1.0 - bulge * (1.0 - u * u)) * fillScale));
        const ratio = invU / u;
        outX = (normX * ratio) * 0.5 + 0.5;
        outY = (normY * ratio * canvasAspect) * 0.5 + 0.5;
      }
    }

    return {
      x: outX * canvasW,
      y: outY * canvasH
    };
  }

  function updateTrackList(rawDetections, nowMs, canvasW, canvasH, videoW, videoH, params) {
    const mapped = rawDetections.map(d => {
      const p1 = mapVideoNormToCanvas(d.nx, d.ny, canvasW, canvasH, videoW, videoH, params);
      const p2 = mapVideoNormToCanvas(d.nx + d.nw, d.ny + d.nh, canvasW, canvasH, videoW, videoH, params);
      const left = Math.max(6, Math.min(p1.x, p2.x));
      const right = Math.min(canvasW - 6, Math.max(p1.x, p2.x));
      const top = Math.max(6, Math.min(p1.y, p2.y));
      const bottom = Math.min(canvasH - 6, Math.max(p1.y, p2.y));
      return {
        tx: left,
        ty: top,
        tw: Math.max(24, right - left),
        th: Math.max(36, bottom - top),
        score: d.score,
        source: d.source || 'AI'
      };
    }).filter(b => b.tw > 20 && b.th > 30);

    const usedExisting = new Set();

    mapped.forEach(det => {
      const detCx = det.tx + det.tw * 0.5;
      const detCy = det.ty + det.th * 0.5;
      let bestIdx = -1;
      let bestDist = Infinity;

      for (let i = 0; i < trackerState.tracks.length; i++) {
        if (usedExisting.has(i)) continue;
        const tr = trackerState.tracks[i];
        const trCx = tr.tx + tr.tw * 0.5;
        const trCy = tr.ty + tr.th * 0.5;
        const dist = Math.hypot(detCx - trCx, detCy - trCy);
        const maxMatchDist = Math.max(tr.tw, tr.th, det.tw, det.th) * 0.85;
        if (dist < maxMatchDist && dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }

      if (bestIdx !== -1) {
        usedExisting.add(bestIdx);
        const tr = trackerState.tracks[bestIdx];
        tr.tx = det.tx;
        tr.ty = det.ty;
        tr.tw = det.tw;
        tr.th = det.th;
        tr.score = det.score;
        tr.source = det.source;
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
          source: det.source,
          lastSeenMs: nowMs,
          lockFrames: 1
        });
      }
    });

    // Mantém persistência curta (260ms) para evitar piscar entre frames e interpola suavemente
    trackerState.tracks = trackerState.tracks.filter(tr => (nowMs - tr.lastSeenMs) <= 260);
    if (trackerState.tracks.length === 0) {
      trackerState.nextTrackId = 1;
    }

    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];
      const lerp = 0.36;
      tr.x += (tr.tx - tr.x) * lerp;
      tr.y += (tr.ty - tr.y) * lerp;
      tr.w += (tr.tw - tr.w) * lerp;
      tr.h += (tr.th - tr.h) * lerp;
    }
  }

  async function runDetectionPass(videoEl, nowMs, canvasW, canvasH, params) {
    if (trackerState.isInferring) return;
    if (nowMs - trackerState.lastInferMs < trackerState.inferIntervalMs) return;
    if (!videoEl || videoEl.readyState < videoEl.HAVE_CURRENT_DATA) return;

    trackerState.lastInferMs = nowMs;
    trackerState.isInferring = true;

    try {
      const eng = await ensureHumanDetectorReady();
      const vw = videoEl.videoWidth || canvasW;
      const vh = videoEl.videoHeight || canvasH;
      let detections = [];

      if (eng === 'mediapipe' && trackerState.detector) {
        const res = trackerState.detector.detectForVideo(videoEl, nowMs);
        const list = (res && res.detections) ? res.detections : [];
        for (let i = 0; i < list.length; i++) {
          const d = list[i];
          const bb = d.boundingBox;
          const cat = d.categories && d.categories[0];
          if (bb && (!cat || cat.categoryName === 'person')) {
            detections.push({
              nx: bb.originX / vw,
              ny: bb.originY / vh,
              nw: bb.width / vw,
              nh: bb.height / vh,
              score: cat ? cat.score : 0.85,
              source: 'MP'
            });
          }
        }
      } else if (eng === 'coco' && trackerState.detector) {
        const preds = await trackerState.detector.detect(videoEl, 6, 0.42);
        for (let i = 0; i < preds.length; i++) {
          const p = preds[i];
          if (p.class === 'person' && Array.isArray(p.bbox)) {
            detections.push({
              nx: p.bbox[0] / vw,
              ny: p.bbox[1] / vh,
              nw: p.bbox[2] / vw,
              nh: p.bbox[3] / vh,
              score: p.score || 0.8,
              source: 'TF'
            });
          }
        }
      } else {
        detections = detectOpticalFallback(videoEl);
      }

      updateTrackList(detections, nowMs, canvasW, canvasH, vw, vh, params);
    } catch (err) {
      trackerState.engine = 'optical';
    } finally {
      trackerState.isInferring = false;
    }
  }

  function renderHumanHitboxes(ctx, w, h, nowMs, landscape) {
    ctx.clearRect(0, 0, w, h);

    // Status discreto no canto superior esquerdo abaixo do STBY/REC
    ctx.save();
    const statusFont = Math.max(12, Math.round(w * 0.019));
    ctx.font = `bold ${statusFont}px "Courier New", Courier, monospace`;
    ctx.shadowColor = 'rgba(77, 255, 115, 0.75)';
    ctx.shadowBlur = 8;

    let statusText = '';
    if (trackerState.engine === 'loading' || trackerState.engine === 'idle') {
      statusText = 'TRK: INIT SENSOR...';
      ctx.fillStyle = 'rgba(255, 210, 90, 0.9)';
    } else if (trackerState.tracks.length === 0) {
      const scanDots = '.'.repeat((Math.floor(nowMs / 350) % 3) + 1);
      statusText = `TRK: SCANNING${scanDots}`;
      ctx.fillStyle = 'rgba(77, 255, 115, 0.78)';
    } else {
      statusText = `TRK: ${trackerState.tracks.length} SUBJ LOCKED`;
      ctx.fillStyle = 'rgba(77, 255, 115, 0.95)';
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

    // Desenha hitboxes táticas ao redor de cada humano detectado
    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];
      const isLocked = tr.lockFrames >= 4;
      const primaryColor = isLocked ? 'rgba(77, 255, 115, 0.95)' : 'rgba(255, 205, 75, 0.92)';
      const fillTint = isLocked ? 'rgba(77, 255, 115, 0.06)' : 'rgba(255, 205, 75, 0.05)';

      const x = Math.round(tr.x);
      const y = Math.round(tr.y);
      const bw = Math.round(tr.w);
      const bh = Math.round(tr.h);

      // Preenchimento translúcido sutil dentro da hitbox
      ctx.fillStyle = fillTint;
      ctx.fillRect(x, y, bw, bh);

      // Borda tracejada fina conectando a caixa
      ctx.strokeStyle = isLocked ? 'rgba(77, 255, 115, 0.34)' : 'rgba(255, 205, 75, 0.32)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 6]);
      ctx.strokeRect(x, y, bw, bh);
      ctx.setLineDash([]);

      // Cantoneiras táticas sólidas nos 4 cantos
      const cornerLen = Math.max(14, Math.round(Math.min(bw, bh) * 0.18));
      ctx.strokeStyle = primaryColor;
      ctx.lineWidth = Math.max(2.5, Math.round(w * 0.0042));

      // Canto Superior Esquerdo
      ctx.beginPath();
      ctx.moveTo(x, y + cornerLen);
      ctx.lineTo(x, y);
      ctx.lineTo(x + cornerLen, y);
      ctx.stroke();

      // Canto Superior Direito
      ctx.beginPath();
      ctx.moveTo(x + bw - cornerLen, y);
      ctx.lineTo(x + bw, y);
      ctx.lineTo(x + bw, y + cornerLen);
      ctx.stroke();

      // Canto Inferior Esquerdo
      ctx.beginPath();
      ctx.moveTo(x, y + bh - cornerLen);
      ctx.lineTo(x, y + bh);
      ctx.lineTo(x + cornerLen, y + bh);
      ctx.stroke();

      // Canto Inferior Direito
      ctx.beginPath();
      ctx.moveTo(x + bw - cornerLen, y + bh);
      ctx.lineTo(x + bw, y + bh);
      ctx.lineTo(x + bw, y + bh - cornerLen);
      ctx.stroke();

      // Linha horizontal de varredura interna na hitbox
      const scanRatio = ((nowMs * 0.0014 + i * 0.37) % 1.0);
      const scanY = y + Math.round(bh * scanRatio);
      ctx.strokeStyle = isLocked ? 'rgba(77, 255, 115, 0.28)' : 'rgba(255, 205, 75, 0.25)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x + 3, scanY);
      ctx.lineTo(x + bw - 3, scanY);
      ctx.stroke();

      // Retículo central no tronco do alvo
      const cx = Math.round(x + bw * 0.5);
      const cy = Math.round(y + bh * 0.42);
      const crossR = Math.max(6, Math.round(Math.min(bw, bh) * 0.06));
      ctx.strokeStyle = primaryColor;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - crossR, cy);
      ctx.lineTo(cx + crossR, cy);
      ctx.moveTo(cx, cy - crossR);
      ctx.lineTo(cx, cy + crossR);
      ctx.stroke();

      // Etiqueta superior da hitbox: ID + HUMAN + %
      const pct = Math.round((tr.score || 0.8) * 100);
      const idStr = String(tr.id).padStart(2, '0');
      const tagLabel = `ID:${idStr} HUMAN ${pct}%`;
      const tagFont = Math.max(12, Math.round(w * 0.019));
      ctx.font = `bold ${tagFont}px "Courier New", Courier, monospace`;
      const textMetrics = ctx.measureText(tagLabel);
      const padH = 6;
      const boxW = Math.ceil(textMetrics.width + padH * 2);
      const boxH = tagFont + 6;
      const tagX = Math.min(w - boxW - 4, Math.max(4, x));
      const tagY = y - boxH - 3 >= 4 ? (y - boxH - 3) : (y + 4);

      ctx.fillStyle = 'rgba(0, 12, 4, 0.82)';
      ctx.fillRect(tagX, tagY, boxW, boxH);
      ctx.strokeStyle = primaryColor;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(tagX, tagY, boxW, boxH);

      ctx.fillStyle = primaryColor;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(tagLabel, tagX + padH, tagY + boxH * 0.5 + 0.5);
    }

    ctx.restore();
  }

  window.HumanTracker = {
    warmup: ensureHumanDetectorReady,
    reset: () => {
      trackerState.tracks = [];
      trackerState.nextTrackId = 1;
      trackerState.prevFrameGray = null;
    },
    updateAndRender: (videoEl, osdCanvas, osdCtx, uploadFn, nowMs, params, isLandscape) => {
      runDetectionPass(videoEl, nowMs, osdCanvas.width, osdCanvas.height, params);
      renderHumanHitboxes(osdCtx, osdCanvas.width, osdCanvas.height, nowMs, isLandscape);
      uploadFn();
    }
  };
})();
