// Lightweight EXIF DateTimeOriginal & exposure metadata reader for JPEG files.
// Falls back cleanly to file.lastModified for HEIC/PNG or images without EXIF.

function readAscii(view, offset, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    const code = view.getUint8(offset + i);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function parseExifDate(str) {
  // Format: "YYYY:MM:DD HH:MM:SS"
  const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const dt = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

function parseIfd(view, tiffStart, ifdOffset, littleEndian) {
  const result = {};
  if (ifdOffset < 0 || tiffStart + ifdOffset + 2 > view.byteLength) return result;
  const count = view.getUint16(tiffStart + ifdOffset, littleEndian);
  for (let i = 0; i < count; i++) {
    const entry = tiffStart + ifdOffset + 2 + i * 12;
    if (entry + 12 > view.byteLength) break;
    const tag = view.getUint16(entry, littleEndian);
    const type = view.getUint16(entry + 2, littleEndian);
    const numValues = view.getUint32(entry + 4, littleEndian);
    const valOffset = entry + 8;

    // 0x8769 = ExifIFD pointer
    if (tag === 0x8769) {
      const subOffset = view.getUint32(valOffset, littleEndian);
      Object.assign(result, parseIfd(view, tiffStart, subOffset, littleEndian));
    } else if ((tag === 0x9003 || tag === 0x0132) && type === 2) {
      // DateTimeOriginal (0x9003) or DateTime (0x0132)
      const strPtr = numValues > 4 ? tiffStart + view.getUint32(valOffset, littleEndian) : valOffset;
      if (strPtr + numValues <= view.byteLength) {
        const ts = parseExifDate(readAscii(view, strPtr, numValues));
        if (ts && (tag === 0x9003 || !result.timestamp)) {
          result.timestamp = ts;
        }
      }
    } else if (tag === 0x829A && type === 5) {
      // ExposureTime (RATIONAL)
      const ptr = tiffStart + view.getUint32(valOffset, littleEndian);
      if (ptr + 8 <= view.byteLength) {
        const num = view.getUint32(ptr, littleEndian);
        const den = view.getUint32(ptr + 4, littleEndian);
        if (den > 0) result.exposureSec = num / den;
      }
    } else if (tag === 0x8827 && type === 3) {
      // ISOSpeedRatings
      result.iso = view.getUint16(valOffset, littleEndian);
    }
  }
  return result;
}

export async function readPhotoMeta(file) {
  const meta = {
    timestamp: file.lastModified || Date.now(),
    exposureSec: null,
    iso: null,
  };

  try {
    // Only inspect header slice (first 256 KB) for speed & low RAM
    const slice = file.slice(0, 262144);
    const buf = await slice.arrayBuffer();
    const view = new DataView(buf);
    if (view.byteLength < 12) return meta;

    // JPEG SOI 0xFFD8
    if (view.getUint16(0, false) === 0xffd8) {
      let offset = 2;
      while (offset + 4 < view.byteLength) {
        const marker = view.getUint16(offset, false);
        offset += 2;
        if (marker === 0xffe1) {
          // APP1
          const size = view.getUint16(offset, false);
          if (offset + 8 <= view.byteLength && readAscii(view, offset + 2, 4) === 'Exif') {
            const tiffStart = offset + 8;
            const little = view.getUint16(tiffStart, false) === 0x4949;
            const firstIfd = view.getUint32(tiffStart + 4, little);
            const parsed = parseIfd(view, tiffStart, firstIfd, little);
            if (parsed.timestamp) meta.timestamp = parsed.timestamp;
            if (parsed.exposureSec) meta.exposureSec = parsed.exposureSec;
            if (parsed.iso) meta.iso = parsed.iso;
          }
          offset += size;
        } else if ((marker & 0xff00) === 0xff00) {
          if (marker === 0xffda || marker === 0xffd9) break;
          const size = view.getUint16(offset, false);
          offset += size;
        } else {
          break;
        }
      }
    }
  } catch {
    // Ignore malformed metadata; lastModified fallback is already populated.
  }

  return meta;
}

export function formatTimeShort(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatExposure(sec) {
  if (!sec || !Number.isFinite(sec)) return '';
  if (sec >= 1) return `${sec >= 10 ? Math.round(sec) : sec.toFixed(1)}s`;
  return `1/${Math.round(1 / sec)}s`;
}
