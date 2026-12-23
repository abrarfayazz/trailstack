// Core image stacking engine:
// - Blend modes: lighten, average, screen, additive
// - Comet trails (sky-floor-preserving decay, forward or reverse)
// - Hot pixel cleanup (isolated 1-px sensor spike suppression)
// - Smart Bridge Gap Fill (collinear ridge-aware endpoint interpolation)
// - Pole-Arc Rotational Fill (circular star arc interpolation + auto gap angle detection)
// - Non-destructive Tone & Color adjustment pipeline

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lumaAt(data, idx) {
  return 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
}

/**
 * Estimates the dark sky baseline luminance via fast sparse histogram percentile (25th pct).
 */
function estimateSkyFloor(data, width, height) {
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor((width * height) / 12000));
  let total = 0;
  for (let p = 0; p < width * height; p += step) {
    const i = p * 4;
    const lum = Math.min(255, Math.round(lumaAt(data, i)));
    hist[lum]++;
    total++;
  }
  const target = total * 0.25;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 12;
}

/**
 * Removes isolated single-pixel hot pixels (much brighter than all 8 immediate neighbors).
 */
export function suppressHotPixels(data, width, height, diffThreshold = 42) {
  const copy = new Uint8ClampedArray(data);
  const stride = width * 4;
  for (let y = 1; y < height - 1; y++) {
    const row = y * stride;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x * 4;
      const lum = lumaAt(copy, i);
      if (lum < 75) continue;

      let maxNbr = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const nr = row + dy * stride;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const ni = nr + (x + dx) * 4;
          const nl = lumaAt(copy, ni);
          if (nl > maxNbr) maxNbr = nl;
          sumR += copy[ni];
          sumG += copy[ni + 1];
          sumB += copy[ni + 2];
        }
      }

      if (lum - maxNbr > diffThreshold) {
        data[i] = sumR * 0.125;
        data[i + 1] = sumG * 0.125;
        data[i + 2] = sumB * 0.125;
      }
    }
  }
}

/**
 * Auto-estimates the rotation angle (radians) and direction (CW = +1, CCW = -1)
 * separating consecutive star-trail frames around (poleX, poleY).
 */
function estimateGapAngle(prevData, curData, width, height, poleX, poleY, skyFloor, threshold) {
  const stride = width * 4;
  const minBright = Math.min(250, skyFloor + threshold);
  const minRadiusSq = Math.pow(Math.min(width, height) * 0.08, 2);

  // Sample moving bright tip pixels (bright in prev, vacated in cur)
  const tips = [];
  const step = Math.max(1, Math.round(Math.max(width, height) / 480));
  for (let y = 2; y < height - 2; y += step) {
    for (let x = 2; x < width - 2; x += step) {
      const i = y * stride + x * 4;
      const pL = lumaAt(prevData, i);
      if (pL < minBright) continue;
      const cL = lumaAt(curData, i);
      // Must be clearly vacated in curFrame (rejects static mountains/lights)
      if (pL - cL < 14) continue;

      const dx = x - poleX;
      const dy = y - poleY;
      const rSq = dx * dx + dy * dy;
      if (rSq < minRadiusSq) continue;

      tips.push({ x, y, dx, dy, lum: pL });
    }
  }

  if (tips.length < 12) return null;

  // Keep strongest ~220 tips spread across the image for fast correlation
  tips.sort((a, b) => b.lum - a.lum);
  const selected = tips.slice(0, Math.min(220, tips.length));

  // Search both directions from 0.15 deg to 6.5 deg
  const degToRad = Math.PI / 180;
  let bestScore = 0;
  let bestAngle = 0;

  // Evaluate first-hit peaks so we lock onto the gap edge rather than far end of cur streak
  for (const dir of [-1, 1]) {
    let prevHits = 0;
    let firstPeakAngle = 0;
    let firstPeakScore = 0;
    for (let deg = 0.15; deg <= 6.5; deg += 0.12) {
      const ang = dir * deg * degToRad;
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      let hits = 0;
      let valid = 0;
      for (let k = 0; k < selected.length; k++) {
        const pt = selected[k];
        const nx = Math.round(poleX + pt.dx * cosA - pt.dy * sinA);
        const ny = Math.round(poleY + pt.dx * sinA + pt.dy * cosA);
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        valid++;
        const ni = ny * stride + nx * 4;
        if (lumaAt(curData, ni) > minBright * 0.85) {
          hits++;
        }
      }
      if (valid < 10) continue;
      const score = hits / valid;

      if (score > firstPeakScore) {
        firstPeakScore = score;
        firstPeakAngle = ang;
      }
      // Lock onto rising edge peak early so we get exact gap start, not middle of long streak
      if (score > 0.24 && score < prevHits - 0.015 && firstPeakScore > 0.28) {
        break;
      }
      prevHits = score;
    }

    if (firstPeakScore > bestScore && firstPeakScore > 0.18) {
      bestScore = firstPeakScore;
      bestAngle = firstPeakAngle;
    }
  }

  return bestScore > 0.18 ? bestAngle : null;
}

/**
 * Stamps rotated circular arcs from prevData across the gap into accum (Float32 RGB).
 * Only bright moving star pixels above skyFloor + threshold are rotated so foreground stays static.
 */
function applyPoleArcGapFill(
  accum,
  prevData,
  curData,
  width,
  height,
  poleX,
  poleY,
  angleRad,
  skyFloor,
  threshold,
  opacity,
  cometWeight
) {
  const stride = width * 4;
  const minBright = Math.min(248, skyFloor + threshold);
  const absAngle = Math.abs(angleRad);
  if (absAngle < 0.0005) return;

  const weight = opacity * cometWeight;

  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const dy = y - poleY;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      const pR = prevData[i];
      const pG = prevData[i + 1];
      const pB = prevData[i + 2];
      const pL = 0.2126 * pR + 0.7152 * pG + 0.0722 * pB;
      if (pL < minBright) continue;

      // Reject static bright pixels (foreground lights, moonlit ridges, horizons)
      const cL = 0.2126 * curData[i] + 0.7152 * curData[i + 1] + 0.0722 * curData[i + 2];
      if (pL - cL < 8) continue;

      const dx = x - poleX;
      const r = Math.hypot(dx, dy);
      if (r < 2) continue;

      // Sub-pixel dense steps guarantee continuous 1px-solid curves
      const steps = clamp(Math.ceil(r * absAngle * 1.9), 2, 64);
      const stepAngle = angleRad / (steps + 1);
      const cosStep = Math.cos(stepAngle);
      const sinStep = Math.sin(stepAngle);

      // Slight soft core to blend naturally with neighboring streak brightness
      const sr = pR * weight;
      const sg = pG * weight;
      const sb = pB * weight;

      let rx = dx;
      let ry = dy;
      for (let s = 1; s <= steps; s++) {
        const nextX = rx * cosStep - ry * sinStep;
        const nextY = rx * sinStep + ry * cosStep;
        rx = nextX;
        ry = nextY;

        const ix = Math.round(poleX + rx);
        const iy = Math.round(poleY + ry);
        if (ix < 0 || ix >= width || iy < 0 || iy >= height) continue;

        const ai = (iy * width + ix) * 3;
        if (sr > accum[ai]) accum[ai] = sr;
        if (sg > accum[ai + 1]) accum[ai + 1] = sg;
        if (sb > accum[ai + 2]) accum[ai + 2] = sb;
      }
    }
  }
}

// 8 unit-like orientations for collinear ridge-aware gap bridging
const BRIDGE_DIRS = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
  [2, 1],
  [2, -1],
  [1, 2],
  [1, -2],
];

/**
 * Smart Directional Bridge Gap Fill:
 * Scans dark gaps that sit directly between two collinear bright streak endpoints
 * with matching luminance/color and darker perpendicular neighbors.
 * Prevents linking unrelated stars or smearing clouds/horizon.
 */
function applySmartBridgeGapFill(accum, width, height, radius, threshold, strength, skyFloor) {
  const src = new Float32Array(accum);
  const pxCount = width * height;
  const luma = new Float32Array(pxCount);
  for (let p = 0; p < pxCount; p++) {
    const i = p * 3;
    luma[p] = 0.2126 * src[i] + 0.7152 * src[i + 1] + 0.0722 * src[i + 2];
  }

  const minEndpointLum = skyFloor + threshold;
  const maxStep = Math.max(2, Math.round(radius));

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const p = y * width + x;
      const centerL = luma[p];
      // Skip pixels that are already bright stars
      if (centerL > minEndpointLum + 36) continue;

      let bestGain = 0;
      let fillR = 0;
      let fillG = 0;
      let fillB = 0;

      for (let dIdx = 0; dIdx < BRIDGE_DIRS.length; dIdx++) {
        const vx = BRIDGE_DIRS[dIdx][0];
        const vy = BRIDGE_DIRS[dIdx][1];
        const norm = Math.hypot(vx, vy);
        const ux = vx / norm;
        const uy = vy / norm;
        // Perpendicular unit vector (rounded) for ridge check
        const pxOff = Math.round(-uy * 1.6);
        const pyOff = Math.round(ux * 1.6);

        let posDist = 0;
        let posLum = 0;
        let posIdx = -1;
        for (let s = 1; s <= maxStep; s++) {
          const nx = Math.round(x + ux * s);
          const ny = Math.round(y + uy * s);
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) break;
          const np = ny * width + nx;
          if (luma[np] >= minEndpointLum && luma[np] > centerL + 10) {
            posDist = s;
            posLum = luma[np];
            posIdx = np * 3;
            break;
          }
        }
        if (posIdx < 0) continue;

        let negDist = 0;
        let negLum = 0;
        let negIdx = -1;
        const remMax = Math.max(1, maxStep - posDist + 2);
        for (let s = 1; s <= remMax; s++) {
          const nx = Math.round(x - ux * s);
          const ny = Math.round(y - uy * s);
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) break;
          const np = ny * width + nx;
          if (luma[np] >= minEndpointLum && luma[np] > centerL + 10) {
            negDist = s;
            negLum = luma[np];
            negIdx = np * 3;
            break;
          }
        }
        if (negIdx < 0) continue;

        const totalGap = posDist + negDist;
        if (totalGap > maxStep + 2) continue;

        // Require endpoints to belong to a similar-brightness star (rejects random star bridging)
        const hi = Math.max(posLum, negLum);
        const lo = Math.min(posLum, negLum);
        if (lo / hi < 0.5) continue;

        // Collinear continuation check (KILLS "railroad tie" cross-bridges between parallel trails!):
        // True gap endpoints belong to streaks that CONTINUE further along (ux, uy) and (-ux, -uy).
        const posContX = Math.round(x + ux * (posDist + 2));
        const posContY = Math.round(y + uy * (posDist + 2));
        const negContX = Math.round(x - ux * (negDist + 2));
        const negContY = Math.round(y - uy * (negDist + 2));
        const posCont2X = Math.round(x + ux * (posDist + 3));
        const posCont2Y = Math.round(y + uy * (posDist + 3));
        const negCont2X = Math.round(x - ux * (negDist + 3));
        const negCont2Y = Math.round(y - uy * (negDist + 3));

        const inBounds = (cx, cy) => cx >= 0 && cx < width && cy >= 0 && cy < height;
        const posContLum = Math.max(
          inBounds(posContX, posContY) ? luma[posContY * width + posContX] : 0,
          inBounds(posCont2X, posCont2Y) ? luma[posCont2Y * width + posCont2X] : 0
        );
        const negContLum = Math.max(
          inBounds(negContX, negContY) ? luma[negContY * width + negContX] : 0,
          inBounds(negCont2X, negCont2Y) ? luma[negCont2Y * width + negCont2X] : 0
        );
        // Both sides must actually extend along the same axis as streaks (not thin perpendicular lines)
        if (posContLum < posLum * 0.58 || negContLum < negLum * 0.58) continue;

        // Perpendicular check: sides around the gap must be darker than the interpolated bridge
        const p1x = clamp(x + pxOff, 0, width - 1);
        const p1y = clamp(y + pyOff, 0, height - 1);
        const p2x = clamp(x - pxOff, 0, width - 1);
        const p2y = clamp(y - pyOff, 0, height - 1);
        const sideMax = Math.max(luma[p1y * width + p1x], luma[p2y * width + p2x]);
        const targetMid = (posLum + negLum) * 0.5;
        if (sideMax > targetMid * 0.78) continue;

        // Color similarity check (warm star connects to warm star, blue star to blue star)
        const dr = Math.abs(src[posIdx] - src[negIdx]);
        const dg = Math.abs(src[posIdx + 1] - src[negIdx + 1]);
        const db = Math.abs(src[posIdx + 2] - src[negIdx + 2]);
        if (dr + dg + db > 150) continue;

        const t = negDist / totalGap;
        const candR = src[negIdx] * (1 - t) + src[posIdx] * t;
        const candG = src[negIdx + 1] * (1 - t) + src[posIdx + 1] * t;
        const candB = src[negIdx + 2] * (1 - t) + src[posIdx + 2] * t;
        const candLum = 0.2126 * candR + 0.7152 * candG + 0.0722 * candB;
        const gain = candLum - centerL;

        if (gain > bestGain) {
          bestGain = gain;
          fillR = candR;
          fillG = candG;
          fillB = candB;
        }
      }

      if (bestGain > 8) {
        const ai = p * 3;
        accum[ai] = Math.max(src[ai], src[ai] + (fillR - src[ai]) * strength);
        accum[ai + 1] = Math.max(src[ai + 1], src[ai + 1] + (fillG - src[ai + 1]) * strength);
        accum[ai + 2] = Math.max(src[ai + 2], src[ai + 2] + (fillB - src[ai + 2]) * strength);
      }
    }
  }
}

/**
 * Computes per-frame comet keep factor.
 * Because we decay (prev - cur) toward cur, static foreground stays 100% sharp!
 */
function getCometDecayFactor(frameCount, fadeStrength, curve) {
  if (frameCount <= 1) return 1;
  // Minimum fraction of the oldest frame remaining at the end
  const minKeep = Math.max(0.015, 1 - fadeStrength * 0.96);
  const perStep = Math.pow(minKeep, 1 / Math.max(1, frameCount - 1));
  return clamp(Math.pow(perStep, curve * 0.85), 0.15, 0.999);
}

/**
 * Sequential memory-safe frame stacker.
 * Yields only one decoded full frame in memory at a time!
 *
 * @param {Object} options
 * @param {Array} options.frames - Ordered array of enabled frame items
 * @param {Function} options.loadFrameData - async (frame, width, height) => Uint8ClampedArray
 * @param {number} options.width
 * @param {number} options.height
 * @param {Object} options.settings
 * @param {Function} options.onProgress - (fraction, message) => void
 * @param {Function} options.isCancelled - () => boolean
 * @returns {Promise<Float32Array|null>} RGB float buffer (length = width * height * 3, range 0..255)
 */
export async function stackFrames({
  frames,
  loadFrameData,
  width,
  height,
  settings,
  onProgress,
  isCancelled,
}) {
  const n = frames.length;
  if (n === 0) return null;

  const pxCount = width * height;
  const accum = new Float32Array(pxCount * 3);
  const mode = settings.blendMode || 'lighten';
  const useComet = settings.cometEnabled && (mode === 'lighten' || mode === 'screen');
  const order = useComet && settings.cometDirection === 'reverse'
    ? [...frames].reverse()
    : frames;

  const stepDecay = useComet
    ? getCometDecayFactor(n, settings.cometFade, settings.cometCurve)
    : 1;

  let prevData = null;
  let skyFloor = 14;
  let detectedArcAngle = null;
  const blendStrength = settings.blendStrength ?? 0.65;
  const poleX = (settings.poleX ?? 0.5) * width;
  const poleY = (settings.poleY ?? 0.35) * height;
  const needPrev = settings.gapArcEnabled && mode !== 'average';

  for (let i = 0; i < n; i++) {
    if (isCancelled?.()) return null;

    onProgress?.(i / (n + (settings.gapBridgeEnabled ? 1 : 0)), `Stacking frame ${i + 1} of ${n}…`);
    // Yield to browser UI thread so progress renders cleanly on iOS Safari
    await new Promise((r) => setTimeout(r, 0));

    const data = await loadFrameData(order[i], width, height);
    if (isCancelled?.()) return null;

    if (settings.hotPixelEnabled) {
      suppressHotPixels(data, width, height, 44);
    }

    if (i === 0) {
      skyFloor = estimateSkyFloor(data, width, height);
    }

    let decayedThisFrame = false;

    // Apply Pole-Arc rotational gap fill between prevData and current frame
    if (needPrev && prevData && i > 0) {
      let angleRad = 0;
      if (settings.gapArcAuto) {
        const est = estimateGapAngle(
          prevData,
          data,
          width,
          height,
          poleX,
          poleY,
          skyFloor,
          settings.gapArcThreshold
        );
        if (est !== null) {
          angleRad = est;
          detectedArcAngle = est;
        } else if (detectedArcAngle !== null) {
          angleRad = detectedArcAngle;
        }
      } else {
        const dirSign = settings.gapArcDir === 'cw' ? 1 : -1;
        angleRad = dirSign * ((settings.gapArcAngle || 1.5) * Math.PI) / 180;
      }

      if (Math.abs(angleRad) > 0.0005) {
        const cometTailWeight = useComet ? Math.pow(stepDecay, 0.5) : 1;
        // Fade previous accumulated trails FIRST before bridging gap so new arc sits cleanly behind head
        if (useComet) {
          decayedThisFrame = true;
          for (let p = 0; p < pxCount; p++) {
            const j = p * 3;
            const k = p * 4;
            const cr = data[k];
            const cg = data[k + 1];
            const cb = data[k + 2];
            accum[j] = cr + (accum[j] - cr) * stepDecay;
            accum[j + 1] = cg + (accum[j + 1] - cg) * stepDecay;
            accum[j + 2] = cb + (accum[j + 2] - cb) * stepDecay;
          }
        }
        applyPoleArcGapFill(
          accum,
          prevData,
          data,
          width,
          height,
          poleX,
          poleY,
          angleRad,
          skyFloor,
          settings.gapArcThreshold,
          settings.gapArcFade,
          cometTailWeight
        );
      }
    }

    // Blend current frame into accum
    if (i === 0) {
      for (let p = 0; p < pxCount; p++) {
        const j = p * 3;
        const k = p * 4;
        accum[j] = data[k];
        accum[j + 1] = data[k + 1];
        accum[j + 2] = data[k + 2];
      }
    } else if (mode === 'average') {
      for (let p = 0; p < pxCount; p++) {
        const j = p * 3;
        const k = p * 4;
        accum[j] += data[k];
        accum[j + 1] += data[k + 1];
        accum[j + 2] += data[k + 2];
      }
    } else if (mode === 'lighten') {
      const shouldDecay = useComet && !decayedThisFrame;
      for (let p = 0; p < pxCount; p++) {
        const j = p * 3;
        const k = p * 4;
        const cr = data[k];
        const cg = data[k + 1];
        const cb = data[k + 2];
        let pr = accum[j];
        let pg = accum[j + 1];
        let pb = accum[j + 2];
        if (shouldDecay) {
          pr = cr + (pr - cr) * stepDecay;
          pg = cg + (pg - cg) * stepDecay;
          pb = cb + (pb - cb) * stepDecay;
        }
        accum[j] = cr > pr ? cr : pr;
        accum[j + 1] = cg > pg ? cg : pg;
        accum[j + 2] = cb > pb ? cb : pb;
      }
    } else if (mode === 'screen') {
      const sFactor = blendStrength;
      const shouldDecay = useComet && !decayedThisFrame;
      for (let p = 0; p < pxCount; p++) {
        const j = p * 3;
        const k = p * 4;
        const cr = data[k];
        const cg = data[k + 1];
        const cb = data[k + 2];
        let pr = accum[j];
        let pg = accum[j + 1];
        let pb = accum[j + 2];
        if (shouldDecay) {
          pr = cr + (pr - cr) * stepDecay;
          pg = cg + (pg - cg) * stepDecay;
          pb = cb + (pb - cb) * stepDecay;
        }
        // Screen only boosts bright signal above skyFloor to avoid washing out dark sky
        const ar = (cr / 255) * sFactor;
        const ag = (cg / 255) * sFactor;
        const ab = (cb / 255) * sFactor;
        const sr = 255 * (1 - (1 - pr / 255) * (1 - ar));
        const sg = 255 * (1 - (1 - pg / 255) * (1 - ag));
        const sb = 255 * (1 - (1 - pb / 255) * (1 - ab));
        accum[j] = Math.min(255, sr);
        accum[j + 1] = Math.min(255, sg);
        accum[j + 2] = Math.min(255, sb);
      }
    } else if (mode === 'additive') {
      // Scale contribution so exposure stays controllable without instant whiteout
      const scale = blendStrength / Math.max(1, Math.pow(n, 0.55));
      for (let p = 0; p < pxCount; p++) {
        const j = p * 3;
        const k = p * 4;
        accum[j] = Math.min(255, accum[j] + data[k] * scale);
        accum[j + 1] = Math.min(255, accum[j + 1] + data[k + 1] * scale);
        accum[j + 2] = Math.min(255, accum[j + 2] + data[k + 2] * scale);
      }
    }

    if (needPrev) {
      prevData = data;
    } else {
      prevData = null;
    }
  }

  if (mode === 'average') {
    const inv = 1 / n;
    for (let j = 0; j < accum.length; j++) {
      accum[j] *= inv;
    }
  }

  // Optional Smart Directional Bridge pass to close remaining short/medium breaks
  if (settings.gapBridgeEnabled && mode !== 'average') {
    if (isCancelled?.()) return null;
    onProgress?.(n / (n + 1), 'Bridging gaps between star streaks…');
    await new Promise((r) => setTimeout(r, 0));
    applySmartBridgeGapFill(
      accum,
      width,
      height,
      settings.gapBridgeRadius,
      settings.gapBridgeThreshold,
      settings.gapBridgeStrength,
      skyFloor
    );
  }

  onProgress?.(1, 'Done');
  return accum;
}

/**
 * Applies fast non-destructive tone & color adjustments from Float32 RGB buffer to RGBA ImageData.
 */
export function applyAdjustments(srcFloat, dstRgba, adj) {
  const exposureMult = Math.pow(2, adj.exposure || 0);
  const blackLevel = (adj.black || 0) * 255;
  const blackInv = blackLevel < 254 ? 255 / (255 - blackLevel) : 1;
  const contrastFactor = 1 + (adj.contrast || 0);
  const highlights = adj.highlights || 0;
  const satFactor = 1 + (adj.saturation || 0);
  const warmth = adj.warmth || 0;
  const rGain = 1 + warmth * 0.22;
  const bGain = 1 - warmth * 0.22;

  const pxCount = dstRgba.length / 4;
  for (let p = 0; p < pxCount; p++) {
    const j = p * 3;
    const k = p * 4;

    let r = srcFloat[j] * exposureMult;
    let g = srcFloat[j + 1] * exposureMult;
    let b = srcFloat[j + 2] * exposureMult;

    // White balance temperature
    r *= rGain;
    b *= bGain;

    // Black level (deepens washed-out night sky)
    if (blackLevel > 0.01) {
      r = (r - blackLevel) * blackInv;
      g = (g - blackLevel) * blackInv;
      b = (b - blackLevel) * blackInv;
    }

    // Highlights roll-off / recovery
    if (highlights !== 0) {
      const nr = clamp(r / 255, 0, 1.5);
      const ng = clamp(g / 255, 0, 1.5);
      const nb = clamp(b / 255, 0, 1.5);
      const lum = clamp(0.2126 * nr + 0.7152 * ng + 0.0722 * nb, 0, 1);
      const mask = lum * lum;
      const mult = 1 + highlights * 0.45 * mask;
      r *= mult;
      g *= mult;
      b *= mult;
    }

    // Contrast around mid-tone
    if (contrastFactor !== 1) {
      r = (r - 128) * contrastFactor + 128;
      g = (g - 128) * contrastFactor + 128;
      b = (b - 128) * contrastFactor + 128;
    }

    // Saturation
    if (satFactor !== 1) {
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = l + (r - l) * satFactor;
      g = l + (g - l) * satFactor;
      b = l + (b - l) * satFactor;
    }

    dstRgba[k] = r < 0 ? 0 : r > 255 ? 255 : r;
    dstRgba[k + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
    dstRgba[k + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    dstRgba[k + 3] = 255;
  }
}
