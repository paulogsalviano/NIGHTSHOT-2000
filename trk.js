// ==========================================
// MÓDULO DE RECONHECIMENTO E TRACKING HUMANO LEVE (MODE: TRK)
// ==========================================
(function initHumanTrackerModule() {
  const trackerState = {
    engine: 'fast-vision', // 'fast-vision' | 'native-face' | 'mediapipe'
    detector: null,
    initStarted: false,
    lastInferMs: 0,
    inferIntervalMs: 55, // ~18 Hz para resposta rápida
    isInferring: false,
    lastHudDrawMs: 0,
    hudDrawIntervalMs: 28, // Atualização fluida do overlay
    tracks: [],
    nextTrackId: 1,
    prevGray: null,
    scanCanvas: document.createElement('canvas'),
    scanCtx: null,
    glitchState: {
      active: false,
      untilMs: 0,
      nextMs: 0,
      shiftX: 0,
      shiftY: 0,
      scaleJit: 1.0,
      splitBoxes: false,
      labelCorrupt: false,
      dropoutHitbox: false
    }
  };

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

  function warmupDetectorBackground() {
    if (trackerState.initStarted) return;
    trackerState.initStarted = true;

    if ('FaceDetector' in window) {
      try {
        trackerState.detector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 4 });
        trackerState.engine = 'native-face';
        return;
      } catch (e) {}
    }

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
      } catch (e) {}
    }, 350);
  }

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

  // Estima distância relativa a partir do tamanho normalizado da caixa no frame
  function estimateDistanceFromNormBox(nw, nh, canvasW, canvasH) {
    const areaRatio = Math.max(0.004, nw * nh);
    const diagRatio = Math.hypot(nw, nh);
    // Próximo ~ 0.15m - 0.7m (prox ~ 1.0), longe ~ 3.5m+ (prox ~ 0.05)
    const rawProx = Math.min(1.0, Math.max(0.04, Math.pow(areaRatio / 0.22, 0.52) * 0.72 + (diagRatio / 0.95) * 0.35));
    const metersEst = Math.max(0.3, Math.min(6.0, 0.65 / Math.pow(rawProx, 0.75)));
    let zone = 'MID';
    if (rawProx >= 0.62) zone = 'NEAR';
    else if (rawProx <= 0.26) zone = 'FAR';
    return {
      prox: rawProx,
      meters: Number(metersEst.toFixed(1)),
      zone
    };
  }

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
    const maxScanY = Math.floor(h * 0.80);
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

        if (diff > 0.055 || (diff > 0.028 && edge > 0.12)) {
          const wt = diff * 2.4 + edge * 0.55;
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

    // Decaimento rápido do fundo para não deixar rastro fantasma
    for (let i = 0; i < gray.length; i++) {
      prev[i] = prev[i] * 0.52 + gray[i] * 0.48;
    }

    if (hits < 8 || weightSum <= 0.08) {
      return [];
    }

    const cx = sumX / weightSum;
    const rawTop = Math.max(4, minY - 5);
    const rawSpanW = Math.max(20, Math.min(w * 0.72, (maxX - minX) * 1.15));
    const upperH = Math.max(24, Math.min(h * 0.48, Math.max((maxY - rawTop) * 0.82, rawSpanW * 0.92)));

    const nx = Math.max(0.02, (cx - rawSpanW * 0.5) / w);
    const ny = Math.max(0.02, rawTop / h);
    const nw = Math.min(0.96 - nx, rawSpanW / w);
    const nh = Math.min(0.96 - ny, upperH / h);

    const score = Math.min(0.94, 0.62 + (hits / 220) * 0.32);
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
      const distInfo = estimateDistanceFromNormBox(b.nw, b.nh, canvasW, canvasH);
      return {
        tx: left,
        ty: top,
        tw: Math.max(32, right - left),
        th: Math.max(32, bottom - top),
        score: b.score,
        prox: distInfo.prox,
        meters: distInfo.meters,
        zone: distInfo.zone
      };
    }).filter(b => b.tw > 20 && b.th > 20);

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
        if (dist < Math.max(tr.tw, tr.th, det.tw, det.th) * 1.15 && dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }

      if (bestIdx !== -1) {
        used.add(bestIdx);
        const tr = trackerState.tracks[bestIdx];
        const prevTx = tr.tx;
        const prevTy = tr.ty;
        tr.vx = (det.tx - prevTx) * 0.65;
        tr.vy = (det.ty - prevTy) * 0.65;
        tr.tx = det.tx;
        tr.ty = det.ty;
        tr.tw = det.tw;
        tr.th = det.th;
        tr.score = det.score;
        tr.prox = det.prox;
        tr.meters = det.meters;
        tr.zone = det.zone;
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
          vx: 0,
          vy: 0,
          score: det.score,
          prox: det.prox,
          meters: det.meters,
          zone: det.zone,
          lastSeenMs: nowMs,
          lockFrames: 2
        });
      }
    });

    // Remove rápido quando não há mais detecção (evita hitbox fantasma parada na tela)
    trackerState.tracks = trackerState.tracks.filter(tr => (nowMs - tr.lastSeenMs) <= 165);
    if (trackerState.tracks.length === 0) {
      trackerState.nextTrackId = 1;
    }
  }

  function stepTrackPhysics(nowMs) {
    // Apaga imediatamente tracks vencidos mesmo entre ciclos de inferência
    trackerState.tracks = trackerState.tracks.filter(tr => (nowMs - tr.lastSeenMs) <= 165);
    if (trackerState.tracks.length === 0) {
      trackerState.nextTrackId = 1;
      return;
    }

    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];
      // Resposta rápida com antecipação leve de velocidade
      const predX = tr.tx + (tr.vx || 0) * 0.35;
      const predY = tr.ty + (tr.vy || 0) * 0.35;
      const lerpFactor = 0.78;
      tr.x += (predX - tr.x) * lerpFactor;
      tr.y += (predY - tr.y) * lerpFactor;
      tr.w += (tr.tw - tr.w) * 0.75;
      tr.h += (tr.th - tr.h) * 0.75;
      tr.vx *= 0.82;
      tr.vy *= 0.82;
    }
  }

  function updateTrackerGlitches(nowMs) {
    const g = trackerState.glitchState;
    if (g.nextMs === 0) {
      g.nextMs = nowMs + 750 + Math.random() * 1400;
    }

    if (g.active) {
      if (nowMs >= g.untilMs) {
        g.active = false;
        g.shiftX = 0;
        g.shiftY = 0;
        g.scaleJit = 1.0;
        g.splitBoxes = false;
        g.labelCorrupt = false;
        g.dropoutHitbox = false;
        g.nextMs = nowMs + 650 + Math.random() * 1650;
      } else {
        // Micro-tremor durante o glitch ativo
        g.shiftX = (Math.random() - 0.5) * 34;
        g.shiftY = (Math.random() - 0.5) * 18;
        g.scaleJit = 0.86 + Math.random() * 0.28;
      }
    } else if (nowMs >= g.nextMs) {
      g.active = true;
      g.untilMs = nowMs + 70 + Math.random() * 170;
      g.shiftX = (Math.random() - 0.5) * 36;
      g.shiftY = (Math.random() - 0.5) * 20;
      g.scaleJit = 0.85 + Math.random() * 0.30;
      const roll = Math.random();
      g.splitBoxes = roll < 0.35;
      g.labelCorrupt = roll >= 0.35 && roll < 0.70;
      g.dropoutHitbox = roll >= 0.70;
    }
    return g;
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
    stepTrackPhysics(nowMs);
    const glt = updateTrackerGlitches(nowMs);

    // Só exibe hitbox quando há alvo detectado (nunca fica fixa quando não há detecção)
    if (trackerState.tracks.length === 0) {
      return;
    }

    ctx.save();

    const statusFont = Math.max(13, Math.round(w * 0.021));
    ctx.font = `bold ${statusFont}px "Courier New", Courier, monospace`;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
    ctx.shadowBlur = 4;

    let statusText = glt.active && glt.labelCorrupt
      ? `TRK: ERR_SYNC//${trackerState.tracks.length}`
      : `TRK: ${trackerState.tracks.length} LOCKED`;
    ctx.fillStyle = glt.active ? '#ff9c42' : '#4dff73';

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

    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];

      // Falha intermitente pontual (flicker/dropout)
      if (glt.active && glt.dropoutHitbox && Math.random() < 0.65) {
        continue;
      }

      const isNear = tr.zone === 'NEAR';
      const isFar = tr.zone === 'FAR';
      const isLocked = tr.lockFrames >= 2;

      let mainColor = isLocked ? '#4dff73' : '#ffd24d';
      if (isNear) mainColor = '#66ff99';
      else if (isFar) mainColor = '#52d6ff';
      if (glt.active) mainColor = '#ff9c42';

      // Ajusta escala e espessura conforme distância (mais perto = mais grosso e detalhado; mais longe = mais fino)
      const distScale = 0.78 + (tr.prox || 0.5) * 0.44;
      const jitScale = glt.active ? glt.scaleJit : 1.0;
      const jx = glt.active ? glt.shiftX : 0;
      const jy = glt.active ? glt.shiftY : 0;

      const baseCx = tr.x + tr.w * 0.5 + jx;
      const baseCy = tr.y + tr.h * 0.5 + jy;
      const bw = Math.max(24, Math.round(tr.w * jitScale));
      const bh = Math.max(24, Math.round(tr.h * jitScale));
      const x = Math.round(baseCx - bw * 0.5);
      const y = Math.round(baseCy - bh * 0.5);

      const thickStroke = Math.max(3.5, Math.round(w * 0.0068 * distScale));
      const outlineStroke = thickStroke + 3.0;

      // Preenchimento e moldura ajustados à distância
      ctx.fillStyle = glt.active
        ? 'rgba(255, 156, 66, 0.14)'
        : (isNear ? 'rgba(77, 255, 115, 0.15)' : 'rgba(77, 255, 115, 0.08)');
      ctx.fillRect(x, y, bw, bh);

      ctx.lineJoin = 'miter';
      ctx.lineCap = 'square';
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
      ctx.lineWidth = Math.max(2.0, 3.6 * distScale);
      ctx.strokeRect(x, y, bw, bh);

      ctx.strokeStyle = mainColor;
      ctx.lineWidth = Math.max(1.5, 2.2 * distScale);
      ctx.strokeRect(x, y, bw, bh);

      // Marcadores de distância nas laterais quando perto ou médio
      if (!isFar) {
        const tickLen = Math.max(6, Math.round(Math.min(bw, bh) * 0.11));
        ctx.strokeStyle = mainColor;
        ctx.lineWidth = Math.max(2, thickStroke * 0.65);
        ctx.beginPath();
        ctx.moveTo(x - tickLen, y + bh * 0.5);
        ctx.lineTo(x, y + bh * 0.5);
        ctx.moveTo(x + bw, y + bh * 0.5);
        ctx.lineTo(x + bw + tickLen, y + bh * 0.5);
        ctx.stroke();
      }

      const cLen = Math.max(14, Math.round(Math.min(bw, bh) * (0.18 + (tr.prox || 0.5) * 0.10)));

      const drawCorners = (ox, oy, cw, ch) => {
        ctx.beginPath();
        ctx.moveTo(ox, oy + cLen);
        ctx.lineTo(ox, oy);
        ctx.lineTo(ox + cLen, oy);
        ctx.moveTo(ox + cw - cLen, oy);
        ctx.lineTo(ox + cw, oy);
        ctx.lineTo(ox + cw, oy + cLen);
        ctx.moveTo(ox, oy + ch - cLen);
        ctx.lineTo(ox, oy + ch);
        ctx.lineTo(ox + cLen, oy + ch);
        ctx.moveTo(ox + cw - cLen, oy + ch);
        ctx.lineTo(ox + cw, oy + ch);
        ctx.lineTo(ox + cw, oy + ch - cLen);
        ctx.stroke();
      };

      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.90)';
      ctx.lineWidth = outlineStroke;
      drawCorners(x, y, bw, bh);

      ctx.shadowColor = glt.active ? 'rgba(255, 156, 66, 0.85)' : 'rgba(77, 255, 115, 0.85)';
      ctx.shadowBlur = 8;
      ctx.strokeStyle = mainColor;
      ctx.lineWidth = thickStroke;
      drawCorners(x, y, bw, bh);

      // Glitch de caixa duplicada / desalinhada
      if (glt.active && glt.splitBoxes) {
        const gx = x + Math.round((Math.random() - 0.5) * 28);
        const gy = y + Math.round((Math.random() - 0.5) * 16);
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(255, 65, 95, 0.85)';
        ctx.lineWidth = Math.max(2, thickStroke * 0.7);
        drawCorners(gx, gy, bw, bh);
      }

      const cx = Math.round(x + bw * 0.5);
      const cy = Math.round(y + bh * 0.46);
      const crossR = Math.max(6, Math.round(Math.min(bw, bh) * (0.06 + (tr.prox || 0.5) * 0.05)));

      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
      ctx.lineWidth = Math.max(2.5, 4.0 * distScale);
      ctx.beginPath();
      ctx.moveTo(cx - crossR, cy);
      ctx.lineTo(cx + crossR, cy);
      ctx.moveTo(cx, cy - crossR);
      ctx.lineTo(cx, cy + crossR);
      ctx.stroke();

      ctx.strokeStyle = mainColor;
      ctx.lineWidth = Math.max(1.8, 2.4 * distScale);
      ctx.beginPath();
      ctx.moveTo(cx - crossR, cy);
      ctx.lineTo(cx + crossR, cy);
      ctx.moveTo(cx, cy - crossR);
      ctx.lineTo(cx, cy + crossR);
      ctx.stroke();

      const pct = Math.round((tr.score || 0.85) * 100);
      const idStr = String(tr.id).padStart(2, '0');
      const distTag = `${tr.meters.toFixed(1)}M[${tr.zone}]`;
      const label = (glt.active && glt.labelCorrupt)
        ? `ID:${idStr} ??% ${distTag}`
        : `ID:${idStr} ${pct}% ${distTag}`;

      const tagFont = Math.max(12, Math.round(w * 0.020 * (0.85 + (tr.prox || 0.5) * 0.25)));
      ctx.font = `bold ${tagFont}px "Courier New", Courier, monospace`;
      const metrics = ctx.measureText(label);
      const padH = 6;
      const boxW = Math.ceil(metrics.width + padH * 2);
      const boxH = tagFont + 6;
      const tagX = Math.min(w - boxW - 4, Math.max(4, x));
      const tagY = y - boxH - 4 >= 4 ? (y - boxH - 4) : (y + 4);

      ctx.fillStyle = 'rgba(0, 10, 3, 0.88)';
      ctx.fillRect(tagX, tagY, boxW, boxH);
      ctx.strokeStyle = mainColor;
      ctx.lineWidth = 1.8;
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
      trackerState.glitchState.active = false;
      trackerState.glitchState.nextMs = 0;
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
