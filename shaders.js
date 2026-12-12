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
  uniform vec2 u_resolution;     // Resolução vertical do canvas (ex: 720x1280)
  uniform vec2 u_videoRes;       // Resolução real do sensor da câmera
  uniform float u_time;          // Tempo contínuo
  uniform float u_fisheye;       // 0.0 a 1.0 (intensidade da lente adaptada)
  uniform float u_chromatic;     // 0.0 a 1.0 (aberração cromática)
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

  // Converte UV da lente (0..1) para UV do sensor da câmera mantendo proporção real
  vec2 getAspectCorrectedUV(vec2 uv) {
    float canvasAspect = u_resolution.x / u_resolution.y;
    float videoAspect = u_videoRes.x / max(u_videoRes.y, 1.0);
    vec2 scale = vec2(1.0);

    if (videoAspect > canvasAspect) {
      scale.x = canvasAspect / videoAspect;
    } else {
      scale.y = videoAspect / canvasAspect;
    }

    vec2 corrected = (uv - 0.5) * scale + 0.5;
    if (u_mirror > 0.5) {
      corrected.x = 1.0 - corrected.x;
    }
    return corrected;
  }

  // Amostra segura: qualquer coordenada fora do quadro real retorna preto puro (0,0,0),
  // eliminando completamente linhas horizontais esticadas ou bordas espelhadas.
  vec3 sampleCameraSafe(vec2 screenUV) {
    if (screenUV.x <= 0.001 || screenUV.x >= 0.999 || screenUV.y <= 0.001 || screenUV.y >= 0.999) {
      return vec3(0.0);
    }
    vec2 camUV = getAspectCorrectedUV(screenUV);
    if (camUV.x <= 0.001 || camUV.x >= 0.999 || camUV.y <= 0.001 || camUV.y >= 0.999) {
      return vec3(0.0);
    }
    return texture2D(u_image, camUV).rgb;
  }

  // Curva óptica monotônica de lente Fisheye adaptada (tipo Opteka / Century 0.3x):
  // Nunca usa tan(r * power) para não ultrapassar pi/2 e inverter/espelhar as bordas.
  vec2 applyAdaptedFisheye(vec2 circleCoord, float strength, out float r) {
    r = length(circleCoord);
    if (strength <= 0.001 || r <= 0.0001) {
      return circleCoord;
    }

    // Mapeamento radial estritamente crescente (barril óptico realista)
    float k1 = mix(0.0, 0.52, strength);
    float k2 = mix(0.0, 0.28, strength);
    float r2 = r * r;
    float r4 = r2 * r2;

    // Leve zoom-out óptico proporcional para simular o campo ultra-wide da lente acoplada
    float zoomOut = mix(1.0, 0.78, strength);
    float sourceR = r * (1.0 + k1 * r2 + k2 * r4) * zoomOut;

    vec2 dir = circleCoord / r;
    return dir * sourceR;
  }

  // Amostra luminância com brilho alto para alimentar o CCD Bloom analógico
  vec3 sampleBloomTap(vec2 screenUV) {
    vec3 s = sampleCameraSafe(screenUV);
    float l = dot(s, vec3(0.35, 0.50, 0.15));
    float knee = smoothstep(0.52, 0.95, l);
    return s * knee * knee;
  }

  void main() {
    float aspect = u_resolution.x / u_resolution.y;

    // Coordenadas normalizadas mantendo círculo geométrico perfeito (aspect-corrected)
    vec2 centered = (v_texCoord - 0.5) * 2.0;
    vec2 circleCoord = vec2(centered.x, centered.y / aspect);

    float r = 0.0;
    vec2 warpedCircle = applyAdaptedFisheye(circleCoord, u_fisheye, r);

    vec2 warpedNorm = vec2(warpedCircle.x, warpedCircle.y * aspect);
    vec2 finalUV = warpedNorm * 0.5 + 0.5;

    // Raio do barril físico da lente adaptada (cresce suavemente conforme o fisheye entra)
    float barrelRadius = mix(2.35, 1.02, smoothstep(0.0, 1.0, u_fisheye));

    // Mascara circular limpa do tubo da lente adaptada
    float barrelMask = 1.0 - smoothstep(barrelRadius - 0.018, barrelRadius + 0.004, r);
    if (u_fisheye > 0.05 && barrelMask <= 0.001) {
      gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }

    // =========================================================
    // 1. GLITCH ALEATÓRIO INTERMITENTE (sem fract/espelho)
    // =========================================================
    float glitchShiftX = 0.0;
    float glitchRollY = 0.0;
    float glitchBurstBand = 0.0;
    float glitchExtraCA = 0.0;

    if (u_glitchActive > 0.001) {
      float tStep = floor(u_time * 24.0);
      float bandIndex = floor(finalUV.y * 18.0);
      float bandRand = hash(vec2(bandIndex, tStep + u_glitchSeed));
      float fineBand = hash(vec2(floor(finalUV.y * 72.0), tStep * 1.7 + u_glitchSeed));

      if (bandRand > 0.72) {
        glitchShiftX += (bandRand - 0.85) * 0.16 * u_glitchActive;
        glitchBurstBand = 1.0;
      }
      if (fineBand > 0.86) {
        glitchShiftX -= (fineBand - 0.86) * 0.22 * u_glitchActive;
        glitchBurstBand = max(glitchBurstBand, 0.75);
      }

      float vJitter = hash1(tStep + u_glitchSeed * 13.0);
      if (vJitter > 0.65) {
        glitchRollY = (vJitter - 0.82) * 0.03 * u_glitchActive;
      }

      glitchExtraCA = 0.016 * u_glitchActive * (0.4 + glitchBurstBand);
    }

    vec2 glitchedUV = vec2(finalUV.x + glitchShiftX, finalUV.y + glitchRollY);

    // Aberração cromática radial realista nas bordas da lente adaptada
    float caAmount = u_chromatic * 0.016 * (r * r) + glitchExtraCA;
    vec2 dir = normalize(warpedNorm + vec2(0.0001));

    vec2 sUvR = glitchedUV + dir * caAmount;
    vec2 sUvG = glitchedUV;
    vec2 sUvB = glitchedUV - dir * caAmount;

    float colR = sampleCameraSafe(sUvR).r;
    float colG = sampleCameraSafe(sUvG).g;
    float colB = sampleCameraSafe(sUvB).b;

    // =========================================================
    // 2. CCD BLOOM ANALÓGICO (Estouro de luzes e reflexos)
    // =========================================================
    vec3 bloomAccum = vec3(0.0);
    if (u_bloom > 0.005) {
      vec2 texel = 1.0 / max(u_videoRes, vec2(360.0, 640.0));
      vec2 r1 = texel * mix(3.0, 11.0, u_bloom);
      vec2 r2 = texel * mix(7.0, 24.0, u_bloom);
      vec2 streak = vec2(texel.x * mix(12.0, 40.0, u_bloom), 0.0);

      bloomAccum += sampleBloomTap(sUvG + vec2( r1.x,  0.0));
      bloomAccum += sampleBloomTap(sUvG + vec2(-r1.x,  0.0));
      bloomAccum += sampleBloomTap(sUvG + vec2( 0.0,  r1.y));
      bloomAccum += sampleBloomTap(sUvG + vec2( 0.0, -r1.y));

      bloomAccum += sampleBloomTap(sUvG + vec2( r2.x,  r2.y)) * 0.8;
      bloomAccum += sampleBloomTap(sUvG + vec2(-r2.x,  r2.y)) * 0.8;
      bloomAccum += sampleBloomTap(sUvG + vec2( r2.x, -r2.y)) * 0.8;
      bloomAccum += sampleBloomTap(sUvG + vec2(-r2.x, -r2.y)) * 0.8;

      bloomAccum += sampleBloomTap(sUvG + streak) * 1.1;
      bloomAccum += sampleBloomTap(sUvG - streak) * 1.1;
      bloomAccum += sampleBloomTap(sUvG + streak * 2.0) * 0.6;
      bloomAccum += sampleBloomTap(sUvG - streak * 2.0) * 0.6;

      bloomAccum /= 9.6;
    }

    vec3 rawRGB = vec3(colR, colG, colB) + bloomAccum * (u_bloom * 2.35);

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

    // Estouro especular nos pontos mais intensos do CCD Bloom
    float bloomCore = clamp(dot(bloomAccum, vec3(0.333)) * u_bloom * 2.6, 0.0, 1.0);
    vec3 blownHighlight = mix(vec3(0.98, 1.0, 0.99), vec3(0.72, 1.0, 0.78), u_nightLevel);
    nightshotColor = mix(nightshotColor, blownHighlight, bloomCore * 0.78);

    // Ruído branco de fita nas faixas do glitch
    if (glitchBurstBand > 0.01) {
      float tapeSnow = hash(vec2(floor(v_texCoord.x * 260.0), floor(v_texCoord.y * 480.0) + floor(u_time * 60.0)));
      float snowMask = step(0.62, tapeSnow) * glitchBurstBand * u_glitchActive;
      nightshotColor = mix(nightshotColor, vec3(0.85, 1.0, 0.88), snowMask * 0.75);
    }

    vec2 grainGrid = floor(v_texCoord * vec2(360.0, 640.0));
    float grainNoise = hash(grainGrid + fract(u_time * 60.0) * 100.0) - 0.5;
    float grainStrength = u_grain * 0.26;
    nightshotColor += vec3(grainNoise * 0.35, grainNoise, grainNoise * 0.4) * grainStrength;

    float scanline = sin(v_texCoord.y * 640.0 * 3.14159) * (0.015 + u_grain * 0.02);
    nightshotColor -= scanline;

    // Vinheta óptica suave dentro do barril da lente adaptada
    float opticalVignette = 1.0 - smoothstep(barrelRadius * 0.62, barrelRadius, r);
    nightshotColor *= mix(0.28, 1.0, opticalVignette);
    nightshotColor *= barrelMask;

    // =========================================================
    // 3. LEVE REFLEXO DE VIDRO NO ANEL INTERNO DA LENTE ADAPTADA
    // =========================================================
    if (u_fisheye > 0.12) {
      float rimOuter = 1.0 - smoothstep(barrelRadius - 0.012, barrelRadius + 0.002, r);
      float rimInner = smoothstep(barrelRadius - 0.055, barrelRadius - 0.014, r);
      float glassRing = rimOuter * rimInner;

      // Reflexo direcional sutil no vidro curvo (canto superior esquerdo e oposto suave)
      vec2 normCircle = circleCoord / max(r, 0.0001);
      float primaryGlint = pow(max(dot(normCircle, normalize(vec2(-0.65, 0.76))), 0.0), 4.0);
      float secondaryGlint = pow(max(dot(normCircle, normalize(vec2(0.65, -0.76))), 0.0), 6.0) * 0.35;

      float ringSheen = (0.07 + primaryGlint * 0.34 + secondaryGlint * 0.20) * glassRing * u_fisheye;
      vec3 glassTint = mix(vec3(0.68, 0.78, 0.74), vec3(0.22, 0.92, 0.42), u_nightLevel);
      nightshotColor += glassTint * ringSheen;
    }

    gl_FragColor = vec4(clamp(nightshotColor, 0.0, 1.0), 1.0);
  }
`;
