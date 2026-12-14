// ==========================================
// MÓDULO DE RECONHECIMENTO E TRACKING HUMANO LEVE (MODE: TRK)
// ==========================================
(function initHumanTrackerModule() {
  const trackerState = {
    engine: 'human-vision', // 'mediapipe' | 'native-face' | 'human-vision'
    detector: null,
    initStarted: false,
    lastInferMs: 0,
    inferIntervalMs: 55,
    isInferring: false,
    lastHudDrawMs: 0,
    hudDrawIntervalMs: 28,
    tracks: [],
    nextTrackId: 1,
    prevGray: null,
    scanCanvas: document.createElement('canvas'),
    scanCtx: null,
    skinCanvas: document.createElement('canvas'),
    skinCtx: null
  };

  trackerState.scanCanvas.width = 112;
  trackerState.scanCanvas.height = 168;
  trackerState.scanCtx = trackerState.scanCanvas.getContext('2d', { willReadFrequently: true });

  trackerState.skinCanvas.width = 112;
  trackerState.skinCanvas.height = 140;
  trackerState.skinCtx = trackerState.skinCanvas.getContext('2d', { willReadFrequently: true });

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

  function estimateDistanceFromNormBox(nw, nh) {
    const areaRatio = Math.max(0.004, nw * nh);
    const diagRatio = Math.hypot(nw, nh);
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

  // Combina tons de pele (diversos tons, iluminação variada) + contornos/busto humano
  function detectHumanBalancedFallback(videoEl) {
    const w = trackerState.skinCanvas.width;
    const h = trackerState.skinCanvas.height;
    const ctx = trackerState.skinCtx;
    ctx.drawImage(videoEl, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    const cols = 16;
    const rows = 16;
    const cellW = w / cols;
    const cellH = h / rows;
    const cellHits = new Uint16Array(cols * rows);

    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];

        // Faixa ampla o suficiente para peles claras, pardas, negras e diferentes iluminações,
        // mas ainda filtrando cinzas neutros, azuis e verdes
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const rg = r - g;
        const rb = r - b;

        const isHumanTone =
          r > 42 && g > 24 && b > 14 &&
          (maxC - minC) > 8 &&
          rg >= 3 && rg <= 95 &&
          rb >= 12 && rb <= 150 &&
          r >= g * 0.95 && g >= b * 0.72;

        if (isHumanTone) {
          const cx = Math.min(cols - 1, Math.floor(x / cellW));
          const cy = Math.min(rows - 1, Math.floor(y / cellH));
          cellHits[cy * cols + cx]++;
        }
      }
    }

    const minHitsPerCell = Math.max(5, Math.floor((cellW * cellH) * 0.14));
    const activeCells = [];

    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        if (cellHits[cy * cols + cx] >= minHitsPerCell) {
          let neighbors = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = cx + dx;
              const ny = cy + dy;
              if (nx >= 0 && nx < cols && ny >= 0 && ny < rows) {
                if (cellHits[ny * cols + nx] >= minHitsPerCell) neighbors++;
              }
            }
          }
          if (neighbors >= 2) {
            activeCells.push({ cx, cy, hits: cellHits[cy * cols + cx] });
          }
        }
      }
    }

    // Se houver cluster humano claro, usa ele com estabilização
    if (activeCells.length >= 4) {
      let minCx = cols, maxCx = -1, minCy = rows, maxCy = -1;
      let sumX = 0, sumY = 0, wSum = 0;

      for (let i = 0; i < activeCells.length; i++) {
        const c = activeCells[i];
        if (c.cx < minCx) minCx = c.cx;
        if (c.cx > maxCx) maxCx = c.cx;
        if (c.cy < minCy) minCy = c.cy;
        if (c.cy > maxCy) maxCy = c.cy;
        sumX += (c.cx + 0.5) * c.hits;
        sumY += (c.cy + 0.5) * c.hits;
        wSum += c.hits;
      }

      const spanCols = maxCx - minCx + 1;
      const spanRows = maxCy - minCy + 1;
      if (spanCols >= 2 && spanRows >= 2 && spanCols <= 15 && spanRows <= 15) {
        const aspect = spanRows / Math.max(1, spanCols);
        if (aspect >= 0.42 && aspect <= 2.6) {
          const qCx = Math.round((sumX / Math.max(1, wSum)) * 2) / 2;
          const qCols = Math.max(2, Math.round(spanCols / 2) * 2);
          const qRows = Math.max(2, Math.round(spanRows / 2) * 2);
          const qTop = Math.max(0, Math.round(minCy / 2) * 2);

          const boxW = Math.min(0.72, Math.max(0.15, (qCols / cols) * 1.45));
          const boxH = Math.min(0.58, Math.max(0.15, (qRows / rows) * 1.35));
          const nx = Math.max(0.02, Math.min(0.98 - boxW, (qCx / cols) - boxW * 0.5));
          const ny = Math.max(0.02, Math.min(0.98 - boxH, (qTop / rows) - boxH * 0.10));
          const score = Math.min(0.92, 0.62 + (activeCells.length / 28) * 0.30);
          return [{ nx, ny, nw: boxW, nh: boxH, score }];
        }
      }
    }

    // Fallback secundário para pessoa de costas / rosto coberto / baixa luz usando silhueta/contorno em movimento
    const sw = trackerState.scanCanvas.width;
    const sh = trackerState.scanCanvas.height;
    const sCtx = trackerState.scanCtx;
    sCtx.drawImage(videoEl, 0, 0, sw, sh);
    const sData = sCtx.getImageData(0, 0, sw, sh).data;
    const gray = new Float32Array(sw * sh);
    for (let i = 0, p = 0; i < sData.length; i += 4, p++) {
      gray[p] = (sData[i] * 0.299 + sData[i + 1] * 0.587 + sData[i + 2] * 0.114) / 255;
    }

    if (!trackerState.prevGray) {
      trackerState.prevGray = gray;
      return [];
    }

    const prev = trackerState.prevGray;
    const maxY = Math.floor(sh * 0.80);
    let sumMX = 0, sumMY = 0, mWeight = 0;
    let mMinX = sw, mMaxX = 0, mMinY = maxY, mMaxY = 0;
    let mHits = 0;

    for (let y = 6; y < maxY; y += 2) {
      for (let x = 6; x < sw - 6; x += 2) {
        const idx = y * sw + x;
        const diff = Math.abs(gray[idx] - prev[idx]);
        const edge = Math.abs(gray[idx + 1] - gray[idx - 1]) + Math.abs(gray[idx + sw] - gray[idx - sw]);
        if (diff > 0.075 && edge > 0.09) {
          const wt = diff * 2.0 + edge * 0.4;
          sumMX += x * wt;
          sumMY += y * wt;
          mWeight += wt;
          mHits++;
          if (x < mMinX) mMinX = x;
          if (x > mMaxX) mMaxX = x;
          if (y < mMinY) mMinY = y;
          if (y > mMaxY) mMaxY = y;
        }
      }
    }

    for (let i = 0; i < gray.length; i++) {
      prev[i] = prev[i] * 0.55 + gray[i] * 0.45;
    }

    const mW = mMaxX - mMinX;
    const mH = mMaxY - mMinY;
    if (mHits < 18 || mWeight <= 0.3 || mW < 16 || mH < 18 || mW > sw * 0.85) {
      return [];
    }

    const mAspect = mH / Math.max(1, mW);
    if (mAspect < 0.40 || mAspect > 2.8) {
      return [];
    }

    const cx = sumMX / Math.max(1, mWeight);
    const boxW = Math.min(0.68, Math.max(0.16, (mW / sw) * 1.15));
    const boxH = Math.min(0.55, Math.max(0.16, Math.min(mH * 0.82, mW * 0.95) / sh));
    const nx = Math.max(0.02, Math.min(0.98 - boxW, (cx / sw) - boxW * 0.5));
    const ny = Math.max(0.02, Math.min(0.98 - boxH, (mMinY / sh) - 0.02));
    const score = Math.min(0.86, 0.55 + (mHits / 280) * 0.31);
    return [{ nx, ny, nw: boxW, nh: boxH, score }];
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
    if (!rawBoxes || rawBoxes.length === 0) {
      trackerState.tracks = [];
      trackerState.nextTrackId = 1;
      return;
    }

    const mapped = rawBoxes.map(b => {
      const p1 = mapVideoNormToCanvas(b.nx, b.ny, canvasW, canvasH, videoW, videoH, params);
      const p2 = mapVideoNormToCanvas(b.nx + b.nw, b.ny + b.nh, canvasW, canvasH, videoW, videoH, params);
      const left = Math.max(8, Math.min(p1.x, p2.x));
      const right = Math.min(canvasW - 8, Math.max(p1.x, p2.x));
      const top = Math.max(8, Math.min(p1.y, p2.y));
      const bottom = Math.min(canvasH - 8, Math.max(p1.y, p2.y));
      const distInfo = estimateDistanceFromNormBox(b.nw, b.nh);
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
    }).filter(b => b.tw > 22 && b.th > 22);

    if (mapped.length === 0) {
      trackerState.tracks = [];
      trackerState.nextTrackId = 1;
      return;
    }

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
        const moveDelta = Math.hypot(det.tx - tr.tx, det.ty - tr.ty);
        const sizeDelta = Math.hypot(det.tw - tr.tw, det.th - tr.th);

        if (moveDelta > 6) {
          tr.vx = (det.tx - tr.tx) * 0.58;
          tr.vy = (det.ty - tr.ty) * 0.58;
          tr.tx = det.tx;
          tr.ty = det.ty;
        } else {
          tr.vx *= 0.4;
          tr.vy *= 0.4;
        }

        if (sizeDelta > 9) {
          tr.tw = det.tw;
          tr.th = det.th;
          tr.prox = det.prox;
          tr.meters = det.meters;
          tr.zone = det.zone;
        }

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

    trackerState.tracks = trackerState.tracks.filter(tr => (nowMs - tr.lastSeenMs) <= 115);
    if (trackerState.tracks.length === 0) {
      trackerState.nextTrackId = 1;
    }
  }

  function stepTrackPhysics(nowMs) {
    trackerState.tracks = trackerState.tracks.filter(tr => (nowMs - tr.lastSeenMs) <= 115);
    if (trackerState.tracks.length === 0) {
      trackerState.nextTrackId = 1;
      return;
    }

    for (let i = 0; i < trackerState.tracks.length; i++) {
      const tr = trackerState.tracks[i];
      const errX = tr.tx - tr.x;
      const errY = tr.ty - tr.y;
      const errW = tr.tw - tr.w;
      const errH = tr.th - tr.h;

      if (Math.abs(errX) > 1.5) {
        tr.x += (tr.tx + (tr.vx || 0) * 0.25 - tr.x) * 0.75;
      } else {
        tr.x = tr.tx;
      }

      if (Math.abs(errY) > 1.5) {
        tr.y += (tr.ty + (tr.vy || 0) * 0.25 - tr.y) * 0.75;
      } else {
        tr.y = tr.ty;
      }

      if (Math.abs(errW) > 2.0) {
        tr.w += errW * 0.68;
      } else {
        tr.w = tr.tw;
      }

      if (Math.abs(errH) > 2.0) {
        tr.h += errH * 0.68;
      } else {
        tr.h = tr.th;
      }

      tr.vx *= 0.76;
      tr.vy *= 0.76;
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
          if (bb && bb.width > 8 && bb.height > 8) {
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
          if (bb && (!cat || cat.categoryName === 'person') && (cat ? cat.score >= 0.45 : true)) {
            const cropped = cropToUpperChest(bb.originX / sw, bb.originY / sh, bb.width / sw, bb.height / sh);
            boxes.push({ ...cropped, score: cat ? cat.score : 0.88 });
          }
        }
      } else {
        boxes = detectHumanBalancedFallback(videoEl);
      }

      updateTracks(boxes, nowMs, canvasW, canvasH, vw, vh, params);
    } catch (e) {
      trackerState.engine = 'human-vision';
      trackerState.tracks = [];
    } finally {
      trackerState.isInferring = false;
    }
  }

  function renderHitboxesOverlay(ctx, w, h, nowMs, landscape) {
    ctx.clearRect(0, 0, w, h);
    stepTrackPhysics(nowMs);

    if (trackerState.tracks.length === 0) {
      return;
    }

    ctx.save();

    const statusFont = Math.max(13, Math.round(w * 0.021));
    ctx.font = `bold ${statusFont}px "Courier New", Courier, monospace`;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = '#4dff73';

    const statusText = `TRK: ${trackerState.tracks.length} LOCKED`;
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
      const isNear = tr.zone === 'NEAR';
      const isFar = tr.zone === 'FAR';
      const isLocked = tr.lockFrames >= 2;

      let mainColor = isLocked ? '#4dff73' : '#ffd24d';
      if (isNear) mainColor = '#66ff99';
      else if (isFar) mainColor = '#52d6ff';

      const distScale = 0.78 + (tr.prox || 0.5) * 0.44;
      const bw = Math.max(24, Math.round(tr.w));
      const bh = Math.max(24, Math.round(tr.h));
      const x = Math.round(tr.x);
      const y = Math.round(tr.y);

      const thickStroke = Math.max(3.5, Math.round(w * 0.0068 * distScale));
      const outlineStroke = thickStroke + 3.0;

      ctx.fillStyle = isNear ? 'rgba(77, 255, 115, 0.14)' : 'rgba(77, 255, 115, 0.08)';
      ctx.fillRect(x, y, bw, bh);

      ctx.lineJoin = 'miter';
      ctx.lineCap = 'square';
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
      ctx.lineWidth = Math.max(2.0, 3.6 * distScale);
      ctx.strokeRect(x, y, bw, bh);

      ctx.strokeStyle = mainColor;
      ctx.lineWidth = Math.max(1.5, 2.2 * distScale);
      ctx.strokeRect(x, y, bw, bh);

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

      ctx.shadowColor = 'rgba(77, 255, 115, 0.85)';
      ctx.shadowBlur = 8;
      ctx.strokeStyle = mainColor;
      ctx.lineWidth = thickStroke;
      drawCorners();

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
      const label = `ID:${idStr} ${pct}% ${distTag}`;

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
