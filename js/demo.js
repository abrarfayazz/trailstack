// Procedural 10-frame Night Mode star-trail demo generator.
// Includes:
// - Realistic mountain silhouette & horizon airglow
// - Colorful stars rotating CCW around Polaris (0.50, 0.34)
// - Intentional gaps between 30s shots so users can test Gap Fill immediately
// - An airplane light streak on Frame #5 to showcase Flag Outliers & frame removal

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export async function generateDemoFrames(frameCount = 10, width = 1280, height = 853) {
  const rand = seededRandom(42071);
  const poleX = width * 0.5;
  const poleY = height * 0.34;
  const maxR = Math.hypot(width, height) * 0.72;

  // Star catalog with realistic spectral colors (blue-white, white, amber, gold)
  const palette = [
    [205, 226, 255],
    [245, 248, 255],
    [255, 244, 224],
    [255, 212, 152],
    [168, 206, 255],
  ];

  const stars = [];
  for (let i = 0; i < 290; i++) {
    const r = Math.sqrt(rand()) * maxR;
    const baseAngle = rand() * Math.PI * 2;
    const brightness = 0.55 + Math.pow(rand(), 1.8) * 0.95;
    const size = 1.0 + Math.pow(rand(), 2.6) * 2.1;
    const color = palette[Math.floor(rand() * palette.length)];
    stars.push({ r, baseAngle, brightness, size, color });
  }

  // Mountain skyline profile
  const ridge = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const nx = x / width;
    const h =
      0.74 +
      0.065 * Math.sin(nx * 5.2 + 0.6) -
      0.055 * Math.exp(-Math.pow((nx - 0.24) / 0.14, 2)) -
      0.08 * Math.exp(-Math.pow((nx - 0.76) / 0.17, 2)) +
      0.025 * Math.sin(nx * 19.0) +
      0.01 * Math.cos(nx * 41.0);
    ridge[x] = h * height;
  }

  // Pre-render static background (night sky + airglow + subtle Milky Way + mountain silhouette)
  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = width;
  bgCanvas.height = height;
  const bgCtx = bgCanvas.getContext('2d');

  const skyGrad = bgCtx.createLinearGradient(0, 0, 0, height * 0.85);
  skyGrad.addColorStop(0, '#070b14');
  skyGrad.addColorStop(0.55, '#0d1526');
  skyGrad.addColorStop(0.82, '#18243a');
  skyGrad.addColorStop(1, '#262b38');
  bgCtx.fillStyle = skyGrad;
  bgCtx.fillRect(0, 0, width, height);

  // Subtle warm valley glow behind mountain ridge
  const glow = bgCtx.createRadialGradient(width * 0.52, height * 0.79, 20, width * 0.52, height * 0.79, width * 0.52);
  glow.addColorStop(0, 'rgba(245, 178, 108, 0.16)');
  glow.addColorStop(0.55, 'rgba(84, 126, 194, 0.08)');
  glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  bgCtx.fillStyle = glow;
  bgCtx.fillRect(0, 0, width, height);

  // Faint Milky Way dust band
  bgCtx.save();
  bgCtx.translate(width * 0.5, height * 0.42);
  bgCtx.rotate(-0.48);
  const mw = bgCtx.createRadialGradient(0, 0, 18, 0, 0, width * 0.55);
  mw.addColorStop(0, 'rgba(130, 165, 220, 0.09)');
  mw.addColorStop(0.5, 'rgba(100, 130, 185, 0.045)');
  mw.addColorStop(1, 'rgba(0, 0, 0, 0)');
  bgCtx.scale(1.4, 0.36);
  bgCtx.fillStyle = mw;
  bgCtx.beginPath();
  bgCtx.arc(0, 0, width * 0.55, 0, Math.PI * 2);
  bgCtx.fill();
  bgCtx.restore();

  // Mountain foreground polygon
  const mGrad = bgCtx.createLinearGradient(0, height * 0.62, 0, height);
  mGrad.addColorStop(0, '#0c1018');
  mGrad.addColorStop(1, '#04060a');
  bgCtx.fillStyle = mGrad;
  bgCtx.beginPath();
  bgCtx.moveTo(0, height);
  for (let x = 0; x < width; x++) {
    bgCtx.lineTo(x, ridge[x]);
  }
  bgCtx.lineTo(width, height);
  bgCtx.closePath();
  bgCtx.fill();

  // Subtle rim highlight along crest
  bgCtx.strokeStyle = 'rgba(155, 185, 230, 0.14)';
  bgCtx.lineWidth = 1.4;
  bgCtx.beginPath();
  for (let x = 0; x < width; x++) {
    if (x === 0) bgCtx.moveTo(x, ridge[x]);
    else bgCtx.lineTo(x, ridge[x]);
  }
  bgCtx.stroke();

  // Generate frames with visible 30s streak + noticeable gap between frames (for demoing Gap Fill)
  const expArcDeg = 2.0; // Streak drawn during each exposure
  const gapArcDeg = 1.15; // Intentional gap between exposures (visible dotted breaks!)
  const stepDeg = expArcDeg + gapArcDeg;
  const degToRad = Math.PI / 180;
  const baseTime = new Date(2026, 11, 20, 22, 15, 0).getTime();

  const frames = [];
  for (let f = 0; f < frameCount; f++) {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d');
    ctx.drawImage(bgCanvas, 0, 0);

    // Draw stars as short CCW arcs (as recorded in a 30s exposure)
    const startAngleOffset = -f * stepDeg * degToRad;
    const endAngleOffset = -(f * stepDeg + expArcDeg) * degToRad;

    ctx.save();
    // Clip above mountain horizon so stars never draw over land
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(width, 0);
    for (let x = width - 1; x >= 0; x--) {
      ctx.lineTo(x, ridge[x]);
    }
    ctx.closePath();
    ctx.clip();

    for (const s of stars) {
      const a0 = s.baseAngle + startAngleOffset;
      const a1 = s.baseAngle + endAngleOffset;
      const [cr, cg, cb] = s.color;
      const alpha = Math.min(1, s.brightness * 0.92);

      // Soft outer halo
      ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${alpha * 0.28})`;
      ctx.lineWidth = s.size * 2.3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(poleX, poleY, s.r, a0, a1, true);
      ctx.stroke();

      // Crisp bright star core
      ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${alpha})`;
      ctx.lineWidth = s.size;
      ctx.beginPath();
      ctx.arc(poleX, poleY, s.r, a0, a1, true);
      ctx.stroke();
    }

    // Add Polaris glow near the pole
    const pGlow = ctx.createRadialGradient(poleX, poleY, 0, poleX, poleY, 16);
    pGlow.addColorStop(0, 'rgba(255, 250, 232, 0.98)');
    pGlow.addColorStop(0.28, 'rgba(210, 230, 255, 0.55)');
    pGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = pGlow;
    ctx.beginPath();
    ctx.arc(poleX, poleY, 16, 0, Math.PI * 2);
    ctx.fill();

    // Intentional airplane streak & slight sky flare on Frame #5 (index 4)
    if (f === 4) {
      ctx.fillStyle = 'rgba(255, 195, 130, 0.14)';
      ctx.fillRect(0, 0, width, height);

      const x0 = width * 0.08;
      const y0 = height * 0.16;
      const x1 = width * 0.94;
      const y1 = height * 0.58;
      ctx.strokeStyle = 'rgba(255, 240, 210, 0.92)';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();

      // Blinking red/green navigation strobes
      for (let t = 0.08; t < 0.98; t += 0.12) {
        const sx = x0 + (x1 - x0) * t;
        const sy = y0 + (y1 - y0) * t;
        ctx.fillStyle = 'rgba(255, 86, 86, 0.98)';
        ctx.beginPath();
        ctx.arc(sx, sy, 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();

    // Add tiny subtle high-ISO night noise specks
    for (let k = 0; k < 220; k++) {
      const nx = Math.floor(rand() * width);
      const ny = Math.floor(rand() * height);
      const lum = 18 + Math.floor(rand() * 28);
      ctx.fillStyle = `rgba(${lum}, ${lum + 3}, ${lum + 8}, 0.25)`;
      ctx.fillRect(nx, ny, 2, 2);
    }

    // Export as JPEG Blob for realistic frame memory handling
    const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
    const file = new File([blob], `DEMO_IMG_${String(f + 1).padStart(2, '0')}.jpg`, {
      type: 'image/jpeg',
      lastModified: baseTime + f * 48000,
    });

    frames.push({
      file,
      timestamp: baseTime + f * 48000,
      exposureSec: 30,
      iso: 1600,
      isDemo: true,
    });
  }

  return frames;
}
