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
  uniform float u_fisheye;       // 0.0 a 1.0 (intensidade da lente)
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

  // Fisheye redondo preservado, com proteção para r grande no topo/base (9:16) não estourar
  vec2 applyFisheye(vec2 normCoord, float strength, out float r) {
    r = length(normCoord);
    if (strength <= 0.001 || r <= 0.00001) {
      return normCoord;
    }
    float power = mix(0.0, 1.45, strength);
    float bind = 1.0;
    float theta = atan(normCoord.y, normCoord.x);
    float rSafe = min(r, 1.05);
    float distortedR = tan(rSafe * power) / tan(bind * power);
    distortedR = mix(rSafe, distortedR * 0.88, strength);
    if (r > 1.05) {
      float edgeVal = mix(1.05, (tan(1.05 * power) / tan(bind * power)) * 0.88, strength);
      distortedR = edgeVal + (r - 1.05);
    }
    return vec2(cos(theta), sin(theta)) * distortedR;
  }

  // Amostra segura sem puxar/esticar bordas
  vec3 sampleSafe(vec2 uv) {
    if (uv.x < 0.002 || uv.x > 0.998 || uv.y < 0.002 || uv.y > 0.998) {
      return vec3(0.0);
    }
    return texture2D(u_image, uv).rgb;
  }

  // Amostra luminância com brilho alto para alimentar o CCD Bloom analógico
  vec3 sampleBloomTap(vec2 uv) {
    vec3 s = sampleSafe(uv);
    float l = dot(s, vec3(0.35, 0.50, 0.15));
    float knee = smoothstep(0.56, 0.96, l);
    return s * knee * knee;
  }

  void main() {
    float aspect = u_resolution.x / u_resolution.y;

    vec2 centered = (v_texCoord - 0.5) * 2.0;
    vec2 circleCoord = vec2(centered.x, centered.y / aspect);

    float r = 0.0;
    vec2 warpedCircle = applyFisheye(circleCoord, u_fisheye, r);

    vec2 warpedNorm = vec2(warpedCircle.x, warpedCircle.y * aspect);
    vec2 finalUV = warpedNorm * 0.5 + 0.5;

    float lensRadius = mix(2.4, 1.04, u_fisheye);

    if (u_fisheye > 0.05 && r > lensRadius) {
      gl_FragColor = vec4(0.01, 0.015, 0.01, 1.0);
      return;
    }

    // =========================================================
    // 1. GLITCH ALEATÓRIO INTERMITENTE (sem esticar topo/base)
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

      if (bandRand > 0.74) {
        glitchShiftX += (bandRand - 0.87) * 0.10 * u_glitchActive;
        glitchBurstBand = 1.0;
      }
      if (fineBand > 0.88) {
        glitchShiftX -= (fineBand - 0.88) * 0.12 * u_glitchActive;
        glitchBurstBand = max(glitchBurstBand, 0.75);
      }

      float vJitter = hash1(tStep + u_glitchSeed * 13.0);
      if (vJitter > 0.68) {
        glitchRollY = (vJitter - 0.84) * 0.015 * u_glitchActive;
      }

      glitchExtraCA = 0.008 * u_glitchActive * (0.4 + glitchBurstBand);
    }

    vec2 shiftedUV = vec2(finalUV.x + glitchShiftX, finalUV.y + glitchRollY);

    // Limita r^2 no caAmount para não explodir no topo/base (onde r chega a ~1.78 em 9:16)
    float rCa = min(r, 1.15);
    float caAmount = u_chromatic * 0.014 * (rCa * rCa) + glitchExtraCA;
    vec2 dir = normalize(warpedNorm + vec2(0.0001));

    vec2 uvR = getAspectCorrectedUV(shiftedUV + dir * caAmount);
    vec2 uvG = getAspectCorrectedUV(shiftedUV);
    vec2 uvB = getAspectCorrectedUV(shiftedUV - dir * caAmount);

    // Sem clamp nas bordas que estica a linha superior/inferior: fora da área vira preto limpo
    float colR = sampleSafe(uvR).r;
    float colG = sampleSafe(uvG).g;
    float colB = sampleSafe(uvB).b;

    // =========================================================
    // 2. CCD BLOOM ANALÓGICO (Estouro de luzes e reflexos)
    // =========================================================
    vec3 bloomAccum = vec3(0.0);
    if (u_bloom > 0.005) {
      vec2 stepUV = vec2(0.004, 0.004) * mix(0.4, 1.3, u_bloom);

      bloomAccum += sampleBloomTap(uvG + vec2( stepUV.x,  0.0));
      bloomAccum += sampleBloomTap(uvG + vec2(-stepUV.x,  0.0));
      bloomAccum += sampleBloomTap(uvG + vec2( 0.0,  stepUV.y));
      bloomAccum += sampleBloomTap(uvG + vec2( 0.0, -stepUV.y));

      bloomAccum += sampleBloomTap(uvG + vec2( stepUV.x,  stepUV.y)) * 0.75;
      bloomAccum += sampleBloomTap(uvG + vec2(-stepUV.x,  stepUV.y)) * 0.75;
      bloomAccum += sampleBloomTap(uvG + vec2( stepUV.x, -stepUV.y)) * 0.75;
      bloomAccum += sampleBloomTap(uvG + vec2(-stepUV.x, -stepUV.y)) * 0.75;

      bloomAccum /= 7.0;
    }

    vec3 rawRGB = vec3(colR, colG, colB) + bloomAccum * (u_bloom * 1.45);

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

    // Estouro especular pontual nos brilhos fortes
    float bloomCore = clamp(dot(bloomAccum, vec3(0.333)) * u_bloom * 1.8, 0.0, 1.0);
    vec3 blownHighlight = mix(vec3(0.98, 1.0, 0.99), vec3(0.72, 1.0, 0.78), u_nightLevel);
    nightshotColor = mix(nightshotColor, blownHighlight, bloomCore * 0.65);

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

    float vignette = 1.0 - smoothstep(lensRadius * 0.55, lensRadius, r);
    nightshotColor *= mix(0.25, 1.0, vignette);

    if (u_fisheye > 0.15) {
      float rimBand = smoothstep(lensRadius - 0.045, lensRadius - 0.008, r) *
                      (1.0 - smoothstep(lensRadius - 0.008, lensRadius, r));
      float lightAngle = dot(normalize(circleCoord + 0.001), normalize(vec2(-0.7, 0.7)));
      float glassFlare = pow(max(lightAngle, 0.0), 3.0) * rimBand * 0.45 * u_fisheye;
      float innerRim = rimBand * 0.12 * u_fisheye;

      vec3 rimTint = mix(vec3(0.6, 0.7, 0.65), vec3(0.15, 0.85, 0.35), u_nightLevel);
      nightshotColor += rimTint * (glassFlare + innerRim);
    }

    gl_FragColor = vec4(clamp(nightshotColor, 0.0, 1.0), 1.0);
  }
`;
