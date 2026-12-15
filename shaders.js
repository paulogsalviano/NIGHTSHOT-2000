const VERTEX_SHADER_SOURCE = `
  attribute vec2 a_position;
  attribute vec2 a_texCoord;
  varying vec2 v_texCoord;
  void main() {
    gl_Position = vec4(a_position, 0.0, 1.0);
    v_texCoord = a_texCoord;
  }
`;

const FRAGMENT_SHADER_SOURCE = `
  precision highp float;

  uniform sampler2D u_image;
  uniform sampler2D u_ghost1;      // Frame anterior recente (filme queimado / step ghost / ping-pong loop)
  uniform sampler2D u_ghost2;      // Frame anterior mais antigo (filme queimado / step ghost / ping-pong loop)
  uniform sampler2D u_osdTex;      // Camada OSD queimada no vídeo ("NO SIGNAL" / burn-in HUD + ERROR)
  uniform float u_ghostMix1;     // Peso do frame fantasma 1 (0.0 a 1.0)
  uniform float u_ghostMix2;     // Peso do frame fantasma 2 (0.0 a 1.0)
  uniform vec2 u_resolution;     // Resolução vertical do canvas (ex: 720x1280)
  uniform vec2 u_videoRes;       // Resolução real do sensor da câmera
  uniform float u_time;          // Tempo contínuo
  uniform float u_fisheye;       // 0.0 a 1.0 (intensidade da lente)
  uniform float u_zoom;          // 1.0 a 8.0 (zoom digital progressivo)
  uniform float u_grain;         // 0.0 a 1.0 (intensidade da granulação)
  uniform float u_nightLevel;    // 0.0 a 1.0 (intensidade do fósforo verde NightShot)
  uniform float u_bloom;         // 0.0 a 1.0 (CCD Bloom / estouro de luz analógico)
  uniform float u_glitchActive;  // 0.0 a 1.0 (rajada intermitente de glitch de fita MiniDV)
  uniform float u_glitchSeed;    // Semente aleatória da rajada atual
  uniform float u_staticBurst;   // 0.0 a 1.0 (rajada de Drop-Out / Static Bursts no modo ERR)
  uniform float u_jitterAmount;  // 0.0 a 1.0 (jitter + bad tracking + CRT scanlines no modo ERR)
  uniform float u_thermalMode;   // 1.0 = Visão Térmica Roxo / Rosa / Vermelho, 0.0 = NightShot
  uniform float u_vcrMode;     // 1.0 = Modo VCR Flash (fita analógica de flash estourado + sombras lavadas)
  uniform float u_mirror;        // 1.0 = câmera frontal, 0.0 = traseira
  uniform float u_effectOrient;  // 0.0 = vertical (9:16), 1.0 = horizontal (16:9)
  uniform float u_torchActive;   // 1.0 quando a lanterna/IR real ligou
  uniform float u_irFlare;       // 0.0 -> 1.0 estouro de luz + adaptação de exposição do sensor ao ligar IR
  uniform float u_nearProx;      // 0.0 -> 1.0 proximidade estimada de objeto no centro
  uniform vec2 u_tapFocusUV;     // (0.0 -> 1.0) coordenada no visor onde o usuário tocou
  uniform float u_tapPulse;      // 0.0 -> 1.0 intensidade ativa da adaptação automática no toque

  varying vec2 v_texCoord;

  float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float hash1(float n) {
    return fract(sin(n) * 43758.5453123);
  }

  // Adapta coordenadas dos efeitos de linha/tracking ao enquadramento do visor (9:16 ou 16:9)
  vec2 orientEffectUV(vec2 uv) {
    if (u_effectOrient > 0.5) {
      vec2 c = uv - 0.5;
      return vec2(c.y * (16.0 / 9.0), c.x * (9.0 / 16.0)) + 0.5;
    }
    return uv;
  }

  vec2 getAspectCorrectedUV(vec2 uv) {
    float canvasAspect = u_resolution.x / u_resolution.y;
    float videoAspect = u_videoRes.x / max(u_videoRes.y, 1.0);
    vec2 scale = vec2(1.0);

    if (videoAspect > canvasAspect) {
      scale.x = canvasAspect / videoAspect;
    } else {
      scale.y = videoAspect / canvasAspect;
    }

    vec2 zoomed = (uv - 0.5) / max(u_zoom, 1.0) + 0.5;
    vec2 corrected = (zoomed - 0.5) * scale + 0.5;
    if (u_mirror > 0.5) {
      corrected.x = 1.0 - corrected.x;
    }
    return corrected;
  }

  // Efeito "inchado" (convex bulge): incha/amplia o centro de forma suave sem estourar o aro
  vec2 applyBulgeFisheye(vec2 normCoord, float strength, float lensRadius, out float r) {
    r = length(normCoord);
    if (strength <= 0.001 || r <= 0.00001) {
      return normCoord;
    }
    float u = clamp(r / max(lensRadius, 0.001), 0.0, 1.0);
    float bulge = mix(0.0, 0.56, strength);
    float warpedU = u * (1.0 - bulge * (1.0 - u * u));
    float fillScale = mix(1.0, 0.96, strength);
    float targetR = warpedU * lensRadius * fillScale;
    return (normCoord / r) * targetR;
  }

  // Amostra luminância com brilho alto para alimentar o CCD Bloom analógico
  vec3 sampleBloomTap(vec2 uv) {
    if (uv.x < 0.003 || uv.x > 0.997 || uv.y < 0.003 || uv.y > 0.997) {
      return vec3(0.0);
    }
    vec3 s = texture2D(u_image, uv).rgb;
    float l = max(max(s.r, s.g), s.b);
    float knee = smoothstep(0.36, 0.86, l);
    return s * knee * (0.5 + 0.5 * knee);
  }

  // Paleta térmica: roxo profundo -> magenta/rosa -> vermelho -> branco rosado quente
  vec3 thermalPinkPurpleRed(float t) {
    t = clamp(t, 0.0, 1.0);
    vec3 c0 = vec3(0.05, 0.01, 0.14); // fundo frio quase preto-violeta
    vec3 c1 = vec3(0.36, 0.05, 0.58); // roxo intenso
    vec3 c2 = vec3(0.86, 0.14, 0.62); // rosa / magenta vibrante
    vec3 c3 = vec3(0.98, 0.12, 0.18); // vermelho quente
    vec3 c4 = vec3(1.00, 0.72, 0.84); // núcleo superaquecido

    if (t < 0.28) {
      return mix(c0, c1, t / 0.28);
    } else if (t < 0.58) {
      return mix(c1, c2, (t - 0.28) / 0.30);
    } else if (t < 0.84) {
      return mix(c2, c3, (t - 0.58) / 0.26);
    } else {
      return mix(c3, c4, (t - 0.84) / 0.16);
    }
  }

  void main() {
    float aspect = u_resolution.x / u_resolution.y;

    vec2 centered = (v_texCoord - 0.5) * 2.0;
    vec2 circleCoord = vec2(centered.x, centered.y / aspect);

    float lensRadius = mix(2.4, 0.96, u_fisheye);
    float r = 0.0;
    vec2 warpedCircle = applyBulgeFisheye(circleCoord, u_fisheye, lensRadius, r);
    bool outsideFisheye = (u_fisheye > 0.05 && r > lensRadius);

    vec2 warpedNorm = outsideFisheye ? circleCoord : vec2(warpedCircle.x, warpedCircle.y * aspect);
    vec2 finalUV = warpedNorm * 0.5 + 0.5;

    // Coordenadas adaptadas ao visor em 9:16 ou 16:9
    vec2 fxUV = orientEffectUV(finalUV);
    vec2 screenFxUV = orientEffectUV(v_texCoord);

    // =========================================================
    // 1. GLITCH DE TIRINHAS + BAD TRACKING + CRT SCANLINES
    // =========================================================
    float glitchShiftX = 0.0;
    float glitchRollY = 0.0;
    float glitchBurstBand = 0.0;
    float frameFlicker = 1.0;
    float trackingNoiseBand = 0.0;

    if (u_glitchActive > 0.001) {
      float tStep = floor(u_time * 22.0);
      float bandIndex = floor(fxUV.y * 28.0);
      float bandRand = hash(vec2(bandIndex, tStep + u_glitchSeed));
      float fineBand = hash(vec2(floor(fxUV.y * 76.0), tStep * 1.7 + u_glitchSeed));

      if (bandRand > 0.68) {
        glitchShiftX += (bandRand - 0.84) * 0.22 * u_glitchActive;
        glitchBurstBand = 1.0;
      }
      if (fineBand > 0.84) {
        glitchShiftX -= (fineBand - 0.92) * 0.26 * u_glitchActive;
        glitchBurstBand = max(glitchBurstBand, 0.8);
      }

      float vJitter = hash1(tStep + u_glitchSeed * 13.0);
      if (vJitter > 0.62) {
        glitchRollY = (vJitter - 0.81) * 0.022 * u_glitchActive;
      }

      float fSeed = hash1(tStep * 2.3 + u_glitchSeed * 7.0);
      frameFlicker = mix(1.0, 0.78 + fSeed * 0.42, clamp(u_glitchActive * 0.65, 0.0, 0.65));
    }

    // Jitter com looping de frames + problema de imagem + bad tracking + CRT scanlines
    if (u_jitterAmount > 0.001) {
      float trackBarPos = fract(u_time * 0.42 + sin(u_time * 2.7) * 0.14);
      float distToBar = abs(fxUV.y - trackBarPos);
      float trackBand = exp(-pow(distToBar / 0.085, 2.0));

      float secondBarPos = fract(trackBarPos + 0.47 + cos(u_time * 3.9) * 0.06);
      float secondBand = exp(-pow(abs(fxUV.y - secondBarPos) / 0.042, 2.0)) * 0.65;

      float combinedTrack = clamp(trackBand + secondBand, 0.0, 1.35);
      trackingNoiseBand = combinedTrack * u_jitterAmount;

      float jx = (
        sin(u_time * 37.0) * 0.45 +
        cos(u_time * 63.0 + 1.1) * 0.35 +
        (hash1(floor(u_time * 40.0)) - 0.5) * 0.75
      ) * 0.018 * u_jitterAmount;

      float trackTearX = (
        sin(fxUV.y * 55.0 + u_time * 28.0) * 0.045 +
        (hash(vec2(floor(fxUV.y * 90.0), floor(u_time * 35.0))) - 0.5) * 0.16
      ) * combinedTrack * u_jitterAmount;

      float jy = (
        sin(u_time * 21.0) * 0.018 +
        (hash1(floor(u_time * 26.0) + 11.0) - 0.5) * 0.024
      ) * u_jitterAmount;

      glitchShiftX += jx + trackTearX;
      glitchRollY += jy;
      glitchBurstBand = max(glitchBurstBand, clamp(combinedTrack * 0.85 * u_jitterAmount, 0.0, 1.0));
      frameFlicker *= mix(1.0, 0.84 + 0.28 * sin(u_time * 48.0), clamp(u_jitterAmount * 0.7, 0.0, 0.7));
    }

    // Drop-out horizontal tear extra quando u_staticBurst está ativo (NO SIGNAL)
    if (u_staticBurst > 0.001) {
      float sStep = floor(u_time * 34.0);
      float tearBand = hash(vec2(floor(fxUV.y * 19.0), sStep + 3.1));
      if (tearBand > (0.76 - u_staticBurst * 0.34)) {
        glitchShiftX += (tearBand - 0.65) * 0.34 * u_staticBurst;
        glitchBurstBand = max(glitchBurstBand, u_staticBurst);
      }
      float dropRoll = hash1(sStep * 4.7);
      if (dropRoll > 0.55) {
        glitchRollY += (dropRoll - 0.75) * 0.045 * u_staticBurst;
      }
    }

    vec2 shiftedUV = clamp(
      vec2(finalUV.x + glitchShiftX, finalUV.y + glitchRollY),
      0.002,
      0.998
    );

    vec2 sampleUV = getAspectCorrectedUV(shiftedUV);
    vec2 clampedUV = clamp(sampleUV, 0.003, 0.997);

    // Aberração cromática nas listras de glitch / bad tracking
    vec3 baseSample;
    if (glitchBurstBand > 0.01 && (u_glitchActive > 0.001 || u_staticBurst > 0.001 || u_jitterAmount > 0.001)) {
      float effectiveBurst = max(max(u_glitchActive, u_staticBurst), u_jitterAmount);
      float caSpread = (0.006 + 0.016 * effectiveBurst) * glitchBurstBand;
      vec2 caDir = vec2(caSpread, caSpread * 0.25);
      float rCh = texture2D(u_image, clamp(sampleUV + caDir, 0.003, 0.997)).r;
      float gCh = texture2D(u_image, clampedUV).g;
      float bCh = texture2D(u_image, clamp(sampleUV - caDir, 0.003, 0.997)).b;
      baseSample = vec3(rCh, gCh, bCh) * frameFlicker;
    } else {
      baseSample = texture2D(u_image, clampedUV).rgb * frameFlicker;
    }

    // Adaptação automática de foco e exposição na área tocada no visor
    float tapDist = length((v_texCoord - u_tapFocusUV) * vec2(aspect, 1.0));
    float focusZone = 1.0 - smoothstep(0.05, 0.30, tapDist);
    float outsideFocus = (1.0 - focusZone) * u_tapPulse;

    if (outsideFocus > 0.005) {
      float dofStep = outsideFocus * 0.0042;
      vec3 softNeigh = (
        texture2D(u_image, clamp(clampedUV + vec2( dofStep, 0.0), 0.003, 0.997)).rgb +
        texture2D(u_image, clamp(clampedUV + vec2(-dofStep, 0.0), 0.003, 0.997)).rgb +
        texture2D(u_image, clamp(clampedUV + vec2(0.0,  dofStep), 0.003, 0.997)).rgb +
        texture2D(u_image, clamp(clampedUV + vec2(0.0, -dofStep), 0.003, 0.997)).rgb
      ) * 0.25;
      baseSample = mix(baseSample, softNeigh * frameFlicker, outsideFocus * 0.72);
    }

    if (u_tapPulse > 0.01 && focusZone > 0.02) {
      vec3 cSharp = texture2D(u_image, clampedUV).rgb;
      vec3 cCross = (
        texture2D(u_image, clamp(clampedUV + vec2( 0.0018, 0.0), 0.003, 0.997)).rgb +
        texture2D(u_image, clamp(clampedUV + vec2(-0.0018, 0.0), 0.003, 0.997)).rgb +
        texture2D(u_image, clamp(clampedUV + vec2(0.0,  0.0018), 0.003, 0.997)).rgb +
        texture2D(u_image, clamp(clampedUV + vec2(0.0, -0.0018), 0.003, 0.997)).rgb
      ) * 0.25;
      vec3 detailBoost = cSharp - cCross;
      baseSample += detailBoost * focusZone * u_tapPulse * 0.68;
    }

    // Quadros fantasmas: no modo STEP (filme queimado) ou no LOOP ping-pong do JITTER
    if (u_ghostMix1 > 0.001) {
      vec3 g1 = texture2D(u_ghost1, v_texCoord).rgb;
      if (u_jitterAmount > 0.001) {
        baseSample = mix(baseSample, g1, clamp(u_ghostMix1, 0.0, 0.95));
      } else {
        baseSample = max(baseSample * 0.92, g1 * u_ghostMix1) + g1 * (u_ghostMix1 * 0.35);
      }
    }
    if (u_ghostMix2 > 0.001) {
      vec3 g2 = texture2D(u_ghost2, v_texCoord).rgb;
      if (u_jitterAmount > 0.001) {
        baseSample = mix(baseSample, g2, clamp(u_ghostMix2, 0.0, 0.85));
      } else {
        baseSample = max(baseSample, g2 * u_ghostMix2) + g2 * (u_ghostMix2 * 0.25);
      }
    }

    // =========================================================
    // 2. CCD BLOOM ANALÓGICO (Estouro de luzes e halo analógico visível)
    // =========================================================
    vec3 bloomAccum = vec3(0.0);
    if (u_bloom > 0.005) {
      vec2 step1 = vec2(0.006, 0.006) * mix(0.5, 1.8, u_bloom);
      vec2 step2 = vec2(0.014, 0.014) * mix(0.5, 2.2, u_bloom);

      bloomAccum += sampleBloomTap(clampedUV + vec2( step1.x,  0.0));
      bloomAccum += sampleBloomTap(clampedUV + vec2(-step1.x,  0.0));
      bloomAccum += sampleBloomTap(clampedUV + vec2( 0.0,  step1.y));
      bloomAccum += sampleBloomTap(clampedUV + vec2( 0.0, -step1.y));

      bloomAccum += sampleBloomTap(clampedUV + vec2( step2.x,  step2.y)) * 0.85;
      bloomAccum += sampleBloomTap(clampedUV + vec2(-step2.x,  step2.y)) * 0.85;
      bloomAccum += sampleBloomTap(clampedUV + vec2( step2.x, -step2.y)) * 0.85;
      bloomAccum += sampleBloomTap(clampedUV + vec2(-step2.x, -step2.y)) * 0.85;

      bloomAccum /= 7.4;
    }

    vec3 rawRGB = baseSample + bloomAccum * (u_bloom * 2.9);

    // Exposição automática adaptada à luminosidade da área tocada no visor
    if (u_tapPulse > 0.01) {
      vec2 tapSampleUV = clamp(getAspectCorrectedUV(u_tapFocusUV), 0.004, 0.996);
      vec3 tapCol = (
        texture2D(u_image, tapSampleUV).rgb +
        texture2D(u_image, clamp(tapSampleUV + vec2( 0.015,  0.0), 0.004, 0.996)).rgb +
        texture2D(u_image, clamp(tapSampleUV + vec2(-0.015,  0.0), 0.004, 0.996)).rgb +
        texture2D(u_image, clamp(tapSampleUV + vec2( 0.0,  0.015), 0.004, 0.996)).rgb +
        texture2D(u_image, clamp(tapSampleUV + vec2( 0.0, -0.015), 0.004, 0.996)).rgb
      ) * 0.2;
      float tapLum = dot(tapCol, vec3(0.299, 0.587, 0.114));
      float targetGain = clamp(0.58 / max(tapLum + 0.10, 0.14), 0.55, 1.85);
      float localAeGain = mix(1.0, targetGain, u_tapPulse * mix(0.35, 1.0, focusZone));
      rawRGB *= localAeGain;
    }

    float lumR = dot(rawRGB, vec3(0.45, 0.45, 0.10));
    float lumG = dot(rawRGB.gbr, vec3(0.55, 0.35, 0.10));
    float lumB = dot(rawRGB.bgr, vec3(0.35, 0.50, 0.15));

    float nightGain = mix(1.05, 1.38, u_nightLevel);
    vec3 lumVec = vec3(lumR, lumG, lumB);
    lumVec = pow(clamp(lumVec * nightGain, 0.0, 1.0), vec3(mix(0.95, 0.80, u_nightLevel)));
    lumVec = smoothstep(0.03, 0.94, lumVec);

    vec3 outputColor;

    // Simulação ótica de emissor IR com estimativa de proximidade, sombra projetada e difusão no ambiente
    float irBeamMask = 0.0;
    float irCoreSpot = 0.0;
    float irSpillAmbient = 0.0;
    if (u_torchActive > 0.5) {
      vec2 irCoord = vec2(centered.x * 0.96, centered.y / max(aspect, 0.5) * 0.90);
      float irDist = length(irCoord);

      // Amostras vizinhas para detectar contorno/proximidade local do objeto
      float texel = 0.016;
      vec3 cL = texture2D(u_image, clamp(sampleUV + vec2(-texel, 0.0), 0.003, 0.997)).rgb;
      vec3 cR = texture2D(u_image, clamp(sampleUV + vec2( texel, 0.0), 0.003, 0.997)).rgb;
      vec3 cU = texture2D(u_image, clamp(sampleUV + vec2(0.0, -texel), 0.003, 0.997)).rgb;
      vec3 cD = texture2D(u_image, clamp(sampleUV + vec2(0.0,  texel), 0.003, 0.997)).rgb;
      float localEdge = length((cR - cL) + (cU - cD)) * 0.75;

      float pixelLum = dot(rawRGB, vec3(0.299, 0.587, 0.114));
      float centerWeight = exp(-pow(irDist / 0.68, 2.0));
      // Proximidade combinada: objeto próximo reflete mais e tem contraste/borda nítida perto do centro
      float nearObjMask = clamp(
        (smoothstep(0.24, 0.85, pixelLum) * 0.65 + smoothstep(0.05, 0.35, localEdge) * 0.45) *
        (0.35 + 0.85 * centerWeight) * (0.45 + 0.85 * u_nearProx),
        0.0, 1.0
      );

      // Feixe IR moldado: concentra mais no objeto próximo e abre/difunde o que "sobra" ao redor
      float spotRadius = mix(0.46, 0.34, nearObjMask * 0.65);
      float coneRadius = mix(0.80, 0.66, nearObjMask * 0.55);
      irCoreSpot = exp(-pow(irDist / spotRadius, 2.0)) * (1.0 + nearObjMask * 0.45);
      irBeamMask = exp(-pow(irDist / coneRadius, 2.0));

      // Sombra projetada radialmente para fora a partir do objeto próximo (oclusão direcional)
      vec2 radialDir = irDist > 0.001 ? (irCoord / irDist) : vec2(0.0, 1.0);
      vec2 behindCoord = irCoord - radialDir * 0.14;
      float behindDist = length(behindCoord);
      float behindSpot = exp(-pow(behindDist / (spotRadius * 1.05), 2.0));
      float shadowOccluded = clamp(nearObjMask * (1.0 - irCoreSpot * 0.65) * smoothstep(spotRadius * 0.65, spotRadius * 1.45, irDist) * (0.45 + 0.55 * behindSpot), 0.0, 0.72);

      // O que "sobra" do feixe se projeta e difunde suavemente no ambiente ao redor
      float spillDist = smoothstep(0.18, 1.45, irDist);
      irSpillAmbient = (1.0 - irCoreSpot * 0.65) * (0.28 + 0.32 * nearObjMask) * (1.0 - spillDist * 0.55);

      float specRefl = smoothstep(0.26, 0.88, max(max(rawRGB.r, rawRGB.g), rawRGB.b));
      float nearIntensityBoost = 1.0 + nearObjMask * (0.34 + 0.26 * u_nearProx) + specRefl * irBeamMask * 0.28;
      float irBoost = (1.0 + irBeamMask * 0.20 + irCoreSpot * 0.16) * nearIntensityBoost;

      // Auto-íris: quando objeto está muito próximo, o entorno escurece mais, mas mantém difusão residual
      float surroundFalloff = smoothstep(1.42, 0.16, irDist);
      float autoIrisDrop = mix(1.0, 0.72, u_nearProx * (1.0 - nearObjMask * 0.85));
      float edgeDrop = mix(0.32, 1.05, pow(surroundFalloff, 1.15)) * autoIrisDrop + irSpillAmbient * 0.24;
      edgeDrop = clamp(edgeDrop * (1.0 - shadowOccluded * 0.68), 0.16, 1.18);

      lumVec = clamp(lumVec * irBoost * edgeDrop, 0.0, 1.0);
      rawRGB = clamp(rawRGB * irBoost * edgeDrop, 0.0, 1.0);
    }

    if (u_vcrMode > 0.5) {
      // Estética das referências: flash estourando altos brilhos, flares esbranquiçados nos pequenos pontos brilhantes
      // (grillz, joias, metal, reflexos) e sombras lavadas com um toque extra de roxo de fita analógica
      vec3 vcrCol = rawRGB;

      // Chroma smear / arrasto horizontal analógico de fita de baixa resolução
      vec3 smearL = texture2D(u_image, clamp(clampedUV + vec2(-0.0085, 0.0), 0.003, 0.997)).rgb;
      vec3 smearR = texture2D(u_image, clamp(clampedUV + vec2( 0.0085, 0.0), 0.003, 0.997)).rgb;
      vcrCol = mix(vcrCol, (vcrCol * 0.55 + smearL * 0.225 + smearR * 0.225), 0.42);

      // Levanta sombras lavadas com um pouco mais de roxo/violeta de fita analógica
      float lumaRaw = dot(vcrCol, vec3(0.299, 0.587, 0.114));
      vec3 liftedShadows = max(vcrCol, vec3(0.115, 0.078, 0.155));
      vcrCol = mix(liftedShadows, vcrCol * 1.12, smoothstep(0.08, 0.58, lumaRaw));
      // Toque roxo sutil nas sombras e médios-baixos sem matar as cores originais
      float purpleMask = 1.0 - smoothstep(0.10, 0.65, lumaRaw);
      vcrCol += vec3(0.032, 0.004, 0.055) * purpleMask;

      // Flares esbranquiçados / glint starburst equilibrados para pequenos brilhos e reflexos médios/maiores
      vec3 glintCross = vec3(0.0);
      float flareSteps[4];
      flareSteps[0] = 0.008;
      flareSteps[1] = 0.018;
      flareSteps[2] = 0.031;
      flareSteps[3] = 0.046;

      for (int i = 0; i < 4; i++) {
        float d = flareSteps[i];
        float w = (1.0 - float(i) * 0.22);
        // Eixo horizontal e vertical (cruz de flare de lente) + diagonais suaves para estrelinha
        vec3 sH1 = texture2D(u_image, clamp(clampedUV + vec2( d, 0.0), 0.003, 0.997)).rgb;
        vec3 sH2 = texture2D(u_image, clamp(clampedUV + vec2(-d, 0.0), 0.003, 0.997)).rgb;
        vec3 sV1 = texture2D(u_image, clamp(clampedUV + vec2(0.0,  d * 0.62), 0.003, 0.997)).rgb;
        vec3 sV2 = texture2D(u_image, clamp(clampedUV + vec2(0.0, -d * 0.62), 0.003, 0.997)).rgb;

        float lH1 = smoothstep(0.54, 0.92, max(max(sH1.r, sH1.g), sH1.b));
        float lH2 = smoothstep(0.54, 0.92, max(max(sH2.r, sH2.g), sH2.b));
        float lV1 = smoothstep(0.54, 0.92, max(max(sV1.r, sV1.g), sV1.b));
        float lV2 = smoothstep(0.54, 0.92, max(max(sV2.r, sV2.g), sV2.b));

        glintCross += vec3(0.97, 0.96, 1.0) * (lH1 + lH2) * 0.145 * w;
        glintCross += vec3(0.97, 0.96, 1.0) * (lV1 + lV2) * 0.115 * w;

        if (i < 3) {
          float dd = d * 0.68;
          vec3 sD1 = texture2D(u_image, clamp(clampedUV + vec2( dd,  dd * 0.62), 0.003, 0.997)).rgb;
          vec3 sD2 = texture2D(u_image, clamp(clampedUV + vec2(-dd,  dd * 0.62), 0.003, 0.997)).rgb;
          vec3 sD3 = texture2D(u_image, clamp(clampedUV + vec2( dd, -dd * 0.62), 0.003, 0.997)).rgb;
          vec3 sD4 = texture2D(u_image, clamp(clampedUV + vec2(-dd, -dd * 0.62), 0.003, 0.997)).rgb;
          float lD = smoothstep(0.58, 0.94, max(max(sD1.r, sD1.g), sD1.b))
                   + smoothstep(0.58, 0.94, max(max(sD2.r, sD2.g), sD2.b))
                   + smoothstep(0.58, 0.94, max(max(sD3.r, sD3.g), sD3.b))
                   + smoothstep(0.58, 0.94, max(max(sD4.r, sD4.g), sD4.b));
          glintCross += vec3(0.96, 0.94, 1.0) * lD * 0.075 * w;
        }
      }

      // Flash direto estourado: tudo que passa de brilho médio-alto estoura com halation levemente lilás/branco
      float maxCh = max(max(vcrCol.r, vcrCol.g), vcrCol.b);
      float flashClip = smoothstep(0.46, 0.88, maxCh);
      float specularFlash = smoothstep(0.66, 0.97, lumaRaw);
      vec3 flashTint = mix(vec3(0.96, 0.94, 1.0), vec3(1.0, 0.98, 1.0), specularFlash);
      vcrCol = mix(vcrCol, flashTint, clamp(flashClip * 0.68 + specularFlash * 0.34, 0.0, 0.96));

      // Soma os flares esbranquiçados com intensidade mais controlada e alcance maior para reflexos amplos
      vcrCol += glintCross * (0.44 + u_bloom * 0.42);

      // Realce leve de cor/contraste médio para manter textura de pele, roupa, metal e detalhes
      float midTone = smoothstep(0.12, 0.72, lumaRaw) * (1.0 - smoothstep(0.72, 0.98, lumaRaw));
      vec3 meanCol = vec3((vcrCol.r + vcrCol.g + vcrCol.b) / 3.0);
      vcrCol = mix(vcrCol, meanCol + (vcrCol - meanCol) * 1.24, midTone * 0.65);

      outputColor = vcrCol;
    } else if (u_thermalMode > 0.5) {
      // Modo Visão Térmica Roxo / Rosa / Vermelho
      float heat = dot(rawRGB, vec3(0.34, 0.52, 0.14));
      heat = pow(clamp(heat * mix(0.95, 1.48, u_nightLevel), 0.0, 1.0), 0.86);
      heat = smoothstep(0.04, 0.95, heat);
      outputColor = thermalPinkPurpleRed(heat);

      float bloomCore = clamp(dot(bloomAccum, vec3(0.333)) * u_bloom * 3.5, 0.0, 1.0);
      outputColor = mix(outputColor, vec3(1.0, 0.86, 0.92), bloomCore * 0.78);
    } else {
      // Modo NightShot: ao diminuir o slider, puxa um tom mais ciano até chegar a um P&B com leve traço das cores originais
      float baseMono = lumVec.g;
      vec3 bwBase = vec3(baseMono * 0.95, baseMono * 0.97, baseMono * 0.96);
      vec3 subtleOrigTint = mix(bwBase, clamp(rawRGB * 1.04, 0.0, 1.0), 0.13);

      vec3 cyanPhosphor;
      cyanPhosphor.r = lumVec.r * 0.08;
      cyanPhosphor.g = lumVec.g * 1.04;
      cyanPhosphor.b = max(lumVec.b * 0.95, lumVec.g * 0.92);
      vec3 cyanWithSubtleOrig = mix(cyanPhosphor, subtleOrigTint, 0.12);

      vec3 greenPhosphor;
      greenPhosphor.r = lumVec.r * 0.06 + (lumVec.r - lumVec.g) * 0.40;
      greenPhosphor.g = lumVec.g * 1.14;
      greenPhosphor.b = lumVec.b * 0.14 + (lumVec.b - lumVec.g) * 0.50;

      // 0.0 -> P&B com leve traço da cor original | ~0.45 -> ciano | 1.0 -> fósforo verde clássico
      float toCyan = smoothstep(0.0, 0.45, u_nightLevel);
      float toGreen = smoothstep(0.45, 1.0, u_nightLevel);
      vec3 lowToMidTone = mix(subtleOrigTint, cyanWithSubtleOrig, toCyan);
      outputColor = mix(lowToMidTone, greenPhosphor, toGreen);

      if (u_torchActive > 0.5) {
        // Círculo central translúcido moldado + difusão suave do que sobra do feixe no ambiente
        float translucentCenter = irCoreSpot * (0.26 + 0.46 * smoothstep(0.24, 0.90, lumVec.g));
        float ambientDiffuseLift = irSpillAmbient * (0.14 + 0.24 * lumVec.g);
        vec3 irGlowTint = mix(vec3(0.08, 0.13, 0.14), vec3(0.04, 0.14, 0.06), toGreen);
        outputColor += irGlowTint * (translucentCenter + ambientDiffuseLift);
      }

      float bloomCore = clamp(dot(bloomAccum, vec3(0.333)) * u_bloom * 3.5, 0.0, 1.0);
      vec3 blownHighlight = mix(vec3(0.95, 1.0, 1.0), vec3(0.72, 1.0, 0.78), toGreen);
      outputColor = mix(outputColor, blownHighlight, bloomCore * 0.82);
    }

    // Faixa de chiado/estática do Bad Tracking durante o Jitter
    if (trackingNoiseBand > 0.01) {
      float tCell = hash(vec2(floor(screenFxUV.x * 210.0), floor(screenFxUV.y * 380.0) + floor(u_time * 52.0)));
      float trackSnow = clamp(trackingNoiseBand * 0.72, 0.0, 0.88);
      vec3 trackTint = u_thermalMode > 0.5 ? vec3(1.0, 0.45, 0.85) : vec3(0.72, 1.0, 0.78);
      outputColor = mix(outputColor, mix(vec3(tCell), trackTint, 0.30), trackSnow * step(0.28, hash(vec2(floor(screenFxUV.y * 120.0), floor(u_time * 40.0)))));
    }

    // =========================================================
    // 3. DROP-OUT / STATIC BURSTS (NO SIGNAL)
    // =========================================================
    if (u_staticBurst > 0.001) {
      float stTime = floor(u_time * 48.0);
      vec2 staticCell = floor(screenFxUV * vec2(260.0, 460.0));
      float snowNoise = hash(staticCell + vec2(stTime * 17.3, stTime * 9.1));

      float stripeGroup = floor(screenFxUV.y * 34.0);
      float stripeProb = hash(vec2(stripeGroup, stTime * 1.3));
      float bandSnowMask = step(1.0 - u_staticBurst * 0.72, stripeProb);

      float dropoutDot = step(1.0 - u_staticBurst * 0.28, hash(vec2(floor(screenFxUV.x * 140.0), floor(screenFxUV.y * 320.0) + stTime)));

      float staticIntensity = clamp((bandSnowMask * 0.85 + dropoutDot * 0.75) * u_staticBurst, 0.0, 1.0);
      vec3 snowColor = vec3(snowNoise);
      if (u_thermalMode > 0.5) {
        snowColor = mix(vec3(snowNoise), vec3(1.0, 0.45, 0.82), 0.35);
      } else {
        snowColor = mix(vec3(snowNoise), vec3(0.72, 1.0, 0.78), 0.25);
      }
      outputColor = mix(outputColor, snowColor, staticIntensity);
    }

    // Leve estalo de borda nas tirinhas puxadas do próprio vídeo
    if (glitchBurstBand > 0.01) {
      float edgeStreak = hash(vec2(floor(screenFxUV.x * 180.0), floor(screenFxUV.y * 28.0) + floor(u_time * 30.0)));
      float streakMask = step(0.84, edgeStreak) * glitchBurstBand * max(max(u_glitchActive, u_staticBurst), u_jitterAmount);
      vec3 streakTint = u_thermalMode > 0.5 ? vec3(1.0, 0.55, 0.88) : vec3(0.75, 1.0, 0.80);
      outputColor = mix(outputColor, streakTint, streakMask * 0.45);
    }

    vec2 grainGrid = floor(screenFxUV * vec2(360.0, 640.0));
    float grainNoise = hash(grainGrid + fract(u_time * 60.0) * 100.0) - 0.5;
    float irGrainAtten = u_torchActive > 0.5 ? mix(1.12, 0.58, irBeamMask) : 1.0;
    float grainStrength = u_grain * 0.26 * irGrainAtten;
    if (u_vcrMode > 0.5) {
      outputColor += vec3(grainNoise * 0.88, grainNoise * 0.72, grainNoise * 0.96) * (grainStrength * 1.15);
    } else if (u_thermalMode > 0.5) {
      outputColor += vec3(grainNoise * 0.9, grainNoise * 0.3, grainNoise * 0.75) * grainStrength;
    } else {
      outputColor += vec3(grainNoise * 0.35, grainNoise, grainNoise * 0.4) * grainStrength;
    }

    // CRT Scanlines adaptadas à orientação escolhida (9:16 ou 16:9)
    float crtBoost = u_jitterAmount * 0.14;
    float scanlineWave = 0.5 + 0.5 * sin(screenFxUV.y * 320.0 * 3.14159 + u_jitterAmount * u_time * 18.0);
    float scanline = (1.0 - scanlineWave) * (0.015 + u_grain * 0.02 + crtBoost);
    outputColor -= scanline;

    // Estouro de luz + acomodação automática de íris do sensor CCD ao ligar o IR
    if (u_irFlare > 0.001 && u_irFlare < 0.999) {
      float attack = smoothstep(0.0, 0.13, u_irFlare);
      float decay = pow(clamp(1.0 - (u_irFlare - 0.13) / 0.87, 0.0, 1.0), 1.85);
      float flarePulse = (u_irFlare < 0.13) ? attack : decay;

      // Halo central um pouco maior e translúcido como lâmpada saturando o sensor
      float radialDist = length(vec2(centered.x * 0.94, centered.y / max(aspect, 0.5) * 0.88));
      float lampCore = exp(-pow(radialDist / mix(0.62, 1.35, flarePulse), 2.0));
      float haloSpread = exp(-pow(radialDist / 1.25, 2.0));

      float highlightWash = smoothstep(0.14, 0.84, max(max(outputColor.r, outputColor.g), outputColor.b));
      float overexposeAmt = flarePulse * (0.42 + haloSpread * 0.34 + highlightWash * 0.32);

      vec3 flareColor = u_thermalMode > 0.5
        ? vec3(1.0, 0.88, 0.96)
        : mix(vec3(0.98, 1.0, 0.99), vec3(0.84, 1.0, 0.88), u_nightLevel);

      outputColor = mix(outputColor, flareColor, clamp(overexposeAmt, 0.0, 0.86));
      outputColor += flareColor * (lampCore * flarePulse * 0.34);

      // Fase intermediária de auto-íris fechando (sensor compensa o excesso de luz e escurece o entorno)
      float irisDip = sin(clamp((u_irFlare - 0.22) / 0.78, 0.0, 1.0) * 3.14159) * 0.20;
      outputColor *= (1.0 - irisDip);
    }

    // Vinheta suave + reflexo curvo sutil do vidro da lente
    float edgeFade = 1.0 - smoothstep(lensRadius * 0.76, lensRadius, r);
    outputColor *= mix(0.48, 1.0, edgeFade);

    if (u_fisheye > 0.14) {
      vec2 nDir = normalize(circleCoord + vec2(0.0001));
      float glassCurve = smoothstep(lensRadius * 0.65, lensRadius * 0.96, r) *
                       (1.0 - smoothstep(lensRadius * 0.96, lensRadius, r));
      float angle1 = pow(max(dot(nDir, normalize(vec2(-0.65, 0.76))), 0.0), 4.0);
      float rimLine = smoothstep(lensRadius - 0.020, lensRadius - 0.004, r) *
                      (1.0 - smoothstep(lensRadius - 0.004, lensRadius, r));

      vec3 glassTint = u_thermalMode > 0.5
        ? vec3(0.95, 0.32, 0.78)
        : mix(vec3(0.70, 0.80, 0.76), vec3(0.24, 0.90, 0.44), u_nightLevel);
      float reflection = (glassCurve * angle1 * 0.28 + rimLine * 0.14) * u_fisheye;
      outputColor += glassTint * reflection;
    }

    if (outsideFisheye) {
      outputColor = vec3(0.01, 0.015, 0.01);
    }

    vec4 osdSample = texture2D(u_osdTex, v_texCoord);
    if (osdSample.a > 0.01) {
      outputColor = mix(outputColor, osdSample.rgb, osdSample.a);
    }

    gl_FragColor = vec4(clamp(outputColor, 0.0, 1.0), 1.0);
  }
`;
