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
  uniform sampler2D u_ghost1;      // Frame anterior recente (filme queimado / step ghost)
  uniform sampler2D u_ghost2;      // Frame anterior mais antigo (filme queimado / step ghost)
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
  uniform float u_mirror;        // 1.0 = câmera frontal, 0.0 = traseira

  varying vec2 v_texCoord;

  float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float hash1(float n) {
    return fract(sin(n) * 43758.5453123);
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

  void main() {
    float aspect = u_resolution.x / u_resolution.y;

    vec2 centered = (v_texCoord - 0.5) * 2.0;
    vec2 circleCoord = vec2(centered.x, centered.y / aspect);

    float lensRadius = mix(2.4, 0.96, u_fisheye);
    float r = 0.0;
    vec2 warpedCircle = applyBulgeFisheye(circleCoord, u_fisheye, lensRadius, r);

    if (u_fisheye > 0.05 && r > lensRadius) {
      gl_FragColor = vec4(0.01, 0.015, 0.01, 1.0);
      return;
    }

    vec2 warpedNorm = vec2(warpedCircle.x, warpedCircle.y * aspect);
    vec2 finalUV = warpedNorm * 0.5 + 0.5;

    // =========================================================
    // 1. GLITCH DE TIRINHAS DO PRÓPRIO QUADRO (pós-fisheye)
    // =========================================================
    float glitchShiftX = 0.0;
    float glitchRollY = 0.0;
    float glitchBurstBand = 0.0;
    float frameFlicker = 1.0;

    if (u_glitchActive > 0.001) {
      float tStep = floor(u_time * 22.0);
      float bandIndex = floor(finalUV.y * 28.0);
      float bandRand = hash(vec2(bandIndex, tStep + u_glitchSeed));
      float fineBand = hash(vec2(floor(finalUV.y * 76.0), tStep * 1.7 + u_glitchSeed));

      // Tirinhas horizontais que puxam pedaços deslocados da própria imagem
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

      // Micro-flicker de exposição no quadro durante a rajada
      float fSeed = hash1(tStep * 2.3 + u_glitchSeed * 7.0);
      frameFlicker = mix(1.0, 0.78 + fSeed * 0.42, clamp(u_glitchActive * 0.65, 0.0, 0.65));
    }

    vec2 shiftedUV = clamp(
      vec2(finalUV.x + glitchShiftX, finalUV.y + glitchRollY),
      0.002,
      0.998
    );
    vec2 sampleUV = getAspectCorrectedUV(shiftedUV);
    vec2 clampedUV = clamp(sampleUV, 0.003, 0.997);

    // Aberração cromática aplicada SOMENTE nas listras ativas do glitch
    vec3 baseSample;
    if (glitchBurstBand > 0.01 && u_glitchActive > 0.001) {
      float caSpread = (0.005 + 0.014 * u_glitchActive) * glitchBurstBand;
      vec2 caDir = vec2(caSpread, caSpread * 0.25);
      float rCh = texture2D(u_image, clamp(sampleUV + caDir, 0.003, 0.997)).r;
      float gCh = texture2D(u_image, clampedUV).g;
      float bCh = texture2D(u_image, clamp(sampleUV - caDir, 0.003, 0.997)).b;
      baseSample = vec3(rCh, gCh, bCh) * frameFlicker;
    } else {
      baseSample = texture2D(u_image, clampedUV).rgb * frameFlicker;
    }

    // Quadros fantasmas de frames anteriores (estilo filme queimado no modo STEP)
    if (u_ghostMix1 > 0.001) {
      vec3 g1 = texture2D(u_ghost1, v_texCoord).rgb;
      baseSample = max(baseSample * 0.92, g1 * u_ghostMix1) + g1 * (u_ghostMix1 * 0.35);
    }
    if (u_ghostMix2 > 0.001) {
      vec3 g2 = texture2D(u_ghost2, v_texCoord).rgb;
      baseSample = max(baseSample, g2 * u_ghostMix2) + g2 * (u_ghostMix2 * 0.25);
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

    float lumR = dot(rawRGB, vec3(0.45, 0.45, 0.10));
    float lumG = dot(rawRGB.gbr, vec3(0.55, 0.35, 0.10));
    float lumB = dot(rawRGB.bgr, vec3(0.35, 0.50, 0.15));

    float nightGain = mix(1.05, 1.38, u_nightLevel);
    vec3 lumVec = vec3(lumR, lumG, lumB);
    lumVec = pow(clamp(lumVec * nightGain, 0.0, 1.0), vec3(mix(0.95, 0.80, u_nightLevel)));
    lumVec = smoothstep(0.03, 0.94, lumVec);

    float baseMono = lumVec.g;
    vec3 neutralIR = vec3(baseMono * 0.92, baseMono * 0.96, baseMono * 0.94);

    vec3 greenPhosphor;
    greenPhosphor.r = lumVec.r * 0.06 + (lumVec.r - lumVec.g) * 0.40;
    greenPhosphor.g = lumVec.g * 1.14;
    greenPhosphor.b = lumVec.b * 0.14 + (lumVec.b - lumVec.g) * 0.50;

    vec3 nightshotColor = mix(neutralIR, greenPhosphor, u_nightLevel);

    // Estouro especular visível nas luzes com CCD Bloom alto
    float bloomCore = clamp(dot(bloomAccum, vec3(0.333)) * u_bloom * 3.5, 0.0, 1.0);
    vec3 blownHighlight = mix(vec3(0.98, 1.0, 0.99), vec3(0.72, 1.0, 0.78), u_nightLevel);
    nightshotColor = mix(nightshotColor, blownHighlight, bloomCore * 0.82);

    // Leve estalo de borda nas tirinhas puxadas do próprio vídeo
    if (glitchBurstBand > 0.01) {
      float edgeStreak = hash(vec2(floor(v_texCoord.x * 180.0), floor(v_texCoord.y * 28.0) + floor(u_time * 30.0)));
      float streakMask = step(0.84, edgeStreak) * glitchBurstBand * u_glitchActive;
      nightshotColor = mix(nightshotColor, vec3(0.75, 1.0, 0.80), streakMask * 0.45);
    }

    vec2 grainGrid = floor(v_texCoord * vec2(360.0, 640.0));
    float grainNoise = hash(grainGrid + fract(u_time * 60.0) * 100.0) - 0.5;
    float grainStrength = u_grain * 0.26;
    nightshotColor += vec3(grainNoise * 0.35, grainNoise, grainNoise * 0.4) * grainStrength;

    float scanline = sin(v_texCoord.y * 640.0 * 3.14159) * (0.015 + u_grain * 0.02);
    nightshotColor -= scanline;

    // Vinheta suave + reflexo curvo sutil do vidro da lente
    float edgeFade = 1.0 - smoothstep(lensRadius * 0.76, lensRadius, r);
    nightshotColor *= mix(0.48, 1.0, edgeFade);

    if (u_fisheye > 0.14) {
      vec2 nDir = normalize(circleCoord + vec2(0.0001));
      float glassCurve = smoothstep(lensRadius * 0.65, lensRadius * 0.96, r) *
                       (1.0 - smoothstep(lensRadius * 0.96, lensRadius, r));
      float angle1 = pow(max(dot(nDir, normalize(vec2(-0.65, 0.76))), 0.0), 4.0);
      float rimLine = smoothstep(lensRadius - 0.020, lensRadius - 0.004, r) *
                      (1.0 - smoothstep(lensRadius - 0.004, lensRadius, r));

      vec3 glassTint = mix(vec3(0.70, 0.80, 0.76), vec3(0.24, 0.90, 0.44), u_nightLevel);
      float reflection = (glassCurve * angle1 * 0.28 + rimLine * 0.14) * u_fisheye;
      nightshotColor += glassTint * reflection;
    }

    gl_FragColor = vec4(clamp(nightshotColor, 0.0, 1.0), 1.0);
  }
`;
