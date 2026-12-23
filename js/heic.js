// HEIC / HEIF detection and cross-browser decoding.
// 1. iOS Safari & macOS Safari decode HEIC natively via createImageBitmap / <img>.
// 2. Chrome / Firefox / Edge fall back lazily to `heic2any` from CDN when needed.

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

let heic2anyPromise = null;

export async function isHeicFile(file) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type === 'image/heic' || type === 'image/heif' || name.endsWith('.heic') || name.endsWith('.heif')) {
    return true;
  }
  try {
    const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    if (header.length >= 12) {
      const box = String.fromCharCode(header[4], header[5], header[6], header[7]);
      const brand = String.fromCharCode(header[8], header[9], header[10], header[11]).toLowerCase();
      if (box === 'ftyp' && HEIC_BRANDS.has(brand)) return true;
    }
  } catch {
    // Ignore slice read failures
  }
  return false;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

async function getHeic2Any() {
  if (typeof window.heic2any === 'function') return window.heic2any;
  if (!heic2anyPromise) {
    heic2anyPromise = (async () => {
      const urls = [
        'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js',
        'https://unpkg.com/heic2any@0.0.4/dist/heic2any.min.js',
      ];
      let lastErr = null;
      for (const url of urls) {
        try {
          await loadScript(url);
          if (typeof window.heic2any === 'function') return window.heic2any;
        } catch (err) {
          lastErr = err;
        }
      }
      heic2anyPromise = null;
      throw lastErr || new Error('Could not load HEIC decoder library.');
    })();
  }
  return heic2anyPromise;
}

async function decodeNative(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return {
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        cleanup: () => bmp.close?.(),
      };
    } catch {
      // Fallback to HTMLImageElement below
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        cleanup: () => URL.revokeObjectURL(url),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Browser cannot natively decode this image format.'));
    };
    img.src = url;
  });
}

/**
 * Decodes a File/Blob (including HEIC/HEIF) to a drawable image source.
 * If the browser cannot decode HEIC natively, converts via heic2any on demand.
 */
export async function decodeImageFile(file, onStatus) {
  try {
    return await decodeNative(file);
  } catch (nativeErr) {
    const heic = await isHeicFile(file);
    if (!heic) throw nativeErr;

    onStatus?.('Loading HEIC converter…');
    const heic2any = await getHeic2Any();
    onStatus?.(`Converting ${file.name}…`);
    const converted = await heic2any({
      blob: file,
      toType: 'image/jpeg',
      quality: 0.96,
    });
    const outBlob = Array.isArray(converted) ? converted[0] : converted;
    const decoded = await decodeNative(outBlob);
    decoded.convertedBlob = outBlob;
    return decoded;
  }
}

/**
 * Helper to draw a decoded source onto a sized canvas and return ImageData.
 */
export function drawSourceToCanvas(decoded, targetW, targetH) {
  const c = document.createElement('canvas');
  c.width = targetW;
  c.height = targetH;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(decoded.source, 0, 0, targetW, targetH);
  return c;
}

/**
 * Generates a small thumbnail data URL and quick brightness stats for outlier detection.
 */
export function createThumbnailAndStats(decoded, maxThumb = 180) {
  const ratio = Math.min(1, maxThumb / Math.max(decoded.width, decoded.height));
  const w = Math.max(1, Math.round(decoded.width * ratio));
  const h = Math.max(1, Math.round(decoded.height * ratio));
  const canvas = drawSourceToCanvas(decoded, w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h).data;

  let sumLum = 0;
  let sumBright = 0;
  let countBright = 0;
  const pxCount = w * h;
  for (let i = 0; i < img.length; i += 4) {
    const lum = 0.2126 * img[i] + 0.7152 * img[i + 1] + 0.0722 * img[i + 2];
    sumLum += lum;
    if (lum > 140) {
      sumBright += lum;
      countBright++;
    }
  }

  return {
    thumbUrl: canvas.toDataURL('image/jpeg', 0.76),
    width: decoded.width,
    height: decoded.height,
    meanLum: sumLum / pxCount,
    brightFrac: countBright / pxCount,
  };
}
