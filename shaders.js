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
  uniform vec2 u_resolution;     // Resolução do canvas (ex: 1280x720 ou 3840x2160)
  uniform vec2 u_videoRes;       // Resolução real da câmera do iPhone
  uniform float u_time;          // Tempo para ruído/grão
  uniform float u_fisheye;       // 0.0 a 1.0 (intensidade da lente)
  uniform float u_chromatic;     // 0.0 a 1.0 (aberração cromática)
  uniform float u_grain;         // 0.0 a 1.0 (intensidade da granulação)
  uniform float u_nightLevel;    // 0.0 a 1.0 (intensidade/saturação do fósforo verde NightShot)
  uniform float u_mirror;        // 1.0 = câmera frontal, 0.0 = traseira

  varying vec2 v_texCoord;

  // Gerador de ruído pseudo-aleatório para grão de sensor CCD antigo
  float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  // Ajusta UV da câmera para preencher 16:9 sem achatar (aspect fill)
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

  // Distorção radial de lente fisheye óptica
  vec2 applyFisheye(vec2 normCoord, float strength, out float r) {
    r = length(normCoord);
    if (strength <= 0.001) {
      return normCoord;
    }
    float power = mix(0.0, 1.45, strength);
    float bind = 1.0;
    float theta = atan(normCoord.y, normCoord.x);
    float distortedR = tan(r * power) / tan(bind * power);
    distortedR = mix(r, distortedR * 0.88, strength);
    return vec2(cos(theta), sin(theta)) * distortedR;
  }

  void main() {
    float aspect = u_resolution.x / u_resolution.y; // 1.777 (16:9)

    // Coordenadas centralizadas com proporção 1:1 real para círculo perfeito
    vec2 centered = (v_texCoord - 0.5) * 2.0;
    vec2 circleCoord = vec2(centered.x * aspect, centered.y);

    float r = 0.0;
    vec2 warpedCircle = applyFisheye(circleCoord, u_fisheye, r);

    // Converte de volta para espaço retangular 16:9
    vec2 warpedNorm = vec2(warpedCircle.x / aspect, warpedCircle.y);
    vec2 finalUV = warpedNorm * 0.5 + 0.5;

    // Raio máximo do barril da lente fisheye
    float lensRadius = mix(2.2, 1.08, u_fisheye);

    // Fora do barril físico da lente fisheye = preto absoluto
    if (u_fisheye > 0.05 && r > lensRadius) {
      gl_FragColor = vec4(0.01, 0.015, 0.01, 1.0);
      return;
    }

    // Aberração cromática radial (deslocamento óptico nos canais R e B)
    float caAmount = u_chromatic * 0.018 * (r * r);
    vec2 dir = normalize(warpedNorm + vec2(0.0001));

    vec2 uvR = getAspectCorrectedUV(finalUV + dir * caAmount);
    vec2 uvG = getAspectCorrectedUV(finalUV);
    vec2 uvB = getAspectCorrectedUV(finalUV - dir * caAmount);

    float colR = texture2D(u_image, clamp(uvR, 0.001, 0.999)).r;
    float colG = texture2D(u_image, clamp(uvG, 0.001, 0.999)).g;
    float colB = texture2D(u_image, clamp(uvB, 0.001, 0.999)).b;

    // Luminância infravermelha monocromática (sem vazamento das cores originais da cena)
    float lumR = dot(vec3(colR, colG, colB), vec3(0.45, 0.45, 0.10));
    float lumG = dot(vec3(colG, colR, colB), vec3(0.55, 0.35, 0.10));
    float lumB = dot(vec3(colB, colG, colR), vec3(0.35, 0.50, 0.15));

    // Ganho e contraste NightShot escalados pela intensidade do modo noturno
    float nightGain = mix(1.05, 1.38, u_nightLevel);
    vec3 lumVec = vec3(lumR, lumG, lumB);
    lumVec = pow(clamp(lumVec * nightGain, 0.0, 1.0), vec3(mix(0.95, 0.80, u_nightLevel)));
    lumVec = smoothstep(0.03, 0.96, lumVec);

    // Base monocromática neutra (PB infravermelho) vs Fósforo Verde NightShot saturado
    float baseMono = lumVec.g;
    vec3 neutralIR = vec3(baseMono * 0.92, baseMono * 0.96, baseMono * 0.94);

    vec3 greenPhosphor;
    greenPhosphor.r = lumVec.r * 0.06 + (lumVec.r - lumVec.g) * 0.40;
    greenPhosphor.g = lumVec.g * 1.12;
    greenPhosphor.b = lumVec.b * 0.14 + (lumVec.b - lumVec.g) * 0.50;

    // Interpolação controlada pelo slider NIGHT GREEN (de IR PB frio até verde fosforescente intenso)
    vec3 nightshotColor = mix(neutralIR, greenPhosphor, u_nightLevel);

    // Granulação digital controlada pelo slider FILM GRAIN (0.0 a 0.28 de amplitude)
    // Normalizamos a grade de grão para 640x360 virtual para que o grão fique visível mesmo em 4K!
    vec2 grainGrid = floor(v_texCoord * vec2(640.0, 360.0));
    float grainNoise = hash(grainGrid + fract(u_time * 60.0) * 100.0) - 0.5;
    float grainStrength = u_grain * 0.26;
    nightshotColor += vec3(grainNoise * 0.35, grainNoise, grainNoise * 0.4) * grainStrength;

    // Scanlines sutis de visor LCD MiniDV
    float scanline = sin(v_texCoord.y * 360.0 * 3.14159) * (0.015 + u_grain * 0.02);
    nightshotColor -= scanline;

    // Vinheta óptica gradual da lente
    float vignette = 1.0 - smoothstep(lensRadius * 0.55, lensRadius, r);
    nightshotColor *= mix(0.25, 1.0, vignette);

    // Reflexo sutil de vidro e brilho interno na borda da lente fisheye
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
