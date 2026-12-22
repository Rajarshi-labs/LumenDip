// Browser-only MAST TESSCut client. All endpoints are public and keyless.
const TESSCUT_BASE = "https://mast.stsci.edu/tesscut/api/v0.1";
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 40;
const DEFAULT_TIMEOUT_MS = 30_000;

function numberInRange(value, label, minimum, maximum, inclusiveMaximum = true) {
  const numeric = Number(value);
  const validMaximum = inclusiveMaximum ? numeric <= maximum : numeric < maximum;
  if (!Number.isFinite(numeric) || numeric < minimum || !validMaximum) {
    throw new TypeError(label + " must be between " + minimum + " and " + maximum +
      (inclusiveMaximum ? "." : " (exclusive)."));
  }
  return numeric;
}

function validateCoordinates(ra, dec) {
  return {
    ra: numberInRange(ra, "Right ascension", 0, 360, false),
    dec: numberInRange(dec, "Declination", -90, 90)
  };
}

function assertTrustedTessCutResponse(response) {
  if (!response?.url) return;
  let finalUrl;
  try {
    finalUrl = new URL(response.url);
  } catch {
    throw new Error("MAST TESSCut returned an invalid final response URL.");
  }
  const allowedOrigins = new Set([
    new URL(TESSCUT_BASE).origin,
    "https://stpubdata.s3.amazonaws.com"
  ]);
  if (finalUrl.protocol !== "https:" || !allowedOrigins.has(finalUrl.origin)) {
    throw new Error("MAST TESSCut redirected outside the trusted MAST/STScI origins to " + finalUrl.origin + ".");
  }
}

function timeoutError(timeoutMs) {
  return new DOMException("TESSCut request timed out after " + timeoutMs + " ms.", "TimeoutError");
}

async function withRequestTimeout(signal, timeoutMs, operation) {
  const controller = new AbortController();
  let timedOut = false;
  const duration = Math.max(100, Math.min(120_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError(duration));
  }, duration);
  const forwardAbort = () => controller.abort(
    signal?.reason || new DOMException("TESSCut request was cancelled.", "AbortError")
  );
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  let rejectAbort;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  const rejectOnAbort = () => rejectAbort(
    controller.signal.reason || new DOMException("TESSCut request was cancelled.", "AbortError")
  );
  controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
  if (controller.signal.aborted) rejectOnAbort();
  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      abortPromise
    ]);
  } catch (error) {
    if (timedOut) throw timeoutError(duration);
    if (signal?.aborted) {
      throw new DOMException("TESSCut request was cancelled.", "AbortError");
    }
    throw error;
  } finally {
    controller.signal.removeEventListener("abort", rejectOnAbort);
    clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
  }
}

async function readBoundedBody(response, maximumBytes) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    throw new Error("TESSCut returned a response without a readable stream.");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      if (!(item.value instanceof Uint8Array)) {
        throw new Error("TESSCut returned an invalid response stream.");
      }
      total += item.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel("TESSCut archive exceeds the local import limit.");
        throw new Error("TESSCut archive exceeds the 100 MB local import limit.");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function isZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
    (bytes[2] === 0x03 && bytes[3] === 0x04 ||
     bytes[2] === 0x05 && bytes[3] === 0x06 ||
     bytes[2] === 0x07 && bytes[3] === 0x08);
}

function findEndOfCentralDirectory(view) {
  const minimum = Math.max(0, view.byteLength - 22 - 65_535);
  for (let offset = view.byteLength - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === view.byteLength) return offset;
  }
  throw new Error("TESSCut returned an invalid ZIP archive: end-of-directory record is missing.");
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function readInflated(stream, expectedBytes, maximumBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > maximumBytes || total > expectedBytes) {
        await reader.cancel("Decompressed ZIP entry exceeded its declared size.");
        throw new Error("TESSCut ZIP entry expanded beyond its declared size.");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock?.();
  }
  if (total !== expectedBytes) {
    throw new Error("TESSCut ZIP entry size does not match its central-directory record.");
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function inflateRaw(bytes, expectedBytes, maximumBytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser does not support ZIP deflate decompression. Use a current Chromium, Firefox or Safari browser.");
  }
  try {
    const source = new Blob([bytes]).stream();
    const decoded = source.pipeThrough(new DecompressionStream("deflate-raw"));
    return await readInflated(decoded, expectedBytes, maximumBytes);
  } catch (error) {
    if (error?.message?.includes("declared size")) throw error;
    throw new Error("Could not decompress a TESSCut FITS file: " + (error?.message || "invalid deflate stream"));
  }
}

function safeZipPath(name) {
  if (!name || name.startsWith("/") || name.startsWith("\\") || /^[a-zA-Z]:/.test(name)) return false;
  const segments = name.replace(/\\/g, "/").split("/");
  return !segments.some((part) => part === ".." || part === ".");
}

function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export async function extractTessCutZip(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const maximumBytes = Math.max(1, Math.min(MAX_ARCHIVE_BYTES, Number(options.maxBytes) || MAX_ARCHIVE_BYTES));
  if (bytes.byteLength < 22 || bytes.byteLength > maximumBytes || !isZip(bytes)) {
    throw new Error("The TESSCut response is not a valid ZIP archive within the 100 MB import limit.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  const diskNumber = view.getUint16(eocd + 4, true);
  const centralDisk = view.getUint16(eocd + 6, true);
  const diskEntries = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (diskNumber !== 0 || centralDisk !== 0 || diskEntries !== totalEntries ||
      totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error("Multi-disk and ZIP64 TESSCut archives are not supported.");
  }
  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new Error("TESSCut archive contains too many files to process safely.");
  }
  if (centralOffset + centralSize > eocd || centralOffset < 0) {
    throw new Error("TESSCut ZIP central directory is outside the archive bounds.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files = [];
  let cursor = centralOffset;
  let totalExpanded = 0;

  for (let entryIndex = 0; entryIndex < totalEntries; entryIndex += 1) {
    if (cursor + 46 > centralOffset + centralSize ||
        view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("TESSCut ZIP central directory contains an invalid file record.");
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > centralOffset + centralSize || diskStart !== 0 ||
        compressedSize === 0xffffffff || uncompressedSize === 0xffffffff ||
        localOffset === 0xffffffff) {
      throw new Error("TESSCut ZIP entry has unsupported ZIP64 or invalid directory metadata.");
    }
    if (flags & 1) throw new Error("Encrypted TESSCut ZIP entries are not supported.");
    if (method !== 0 && method !== 8) {
      throw new Error("TESSCut ZIP uses an unsupported compression method (" + method + ").");
    }
    let name;
    try {
      name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    } catch {
      throw new Error("TESSCut ZIP contains a filename that is not valid UTF-8.");
    }
    cursor = recordEnd;
    if (name.endsWith("/")) continue;
    if (!safeZipPath(name)) throw new Error("TESSCut ZIP contains an unsafe file path.");
    if (!/\.fits?$/i.test(name)) continue;
    if (uncompressedSize > maximumBytes || totalExpanded + uncompressedSize > maximumBytes) {
      throw new Error("Decompressed TESSCut data exceeds the 100 MB local import limit.");
    }
    if (localOffset + 30 > centralOffset ||
        view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error("TESSCut ZIP local-file header is invalid.");
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > centralOffset || dataOffset < localOffset) {
      throw new Error("TESSCut ZIP file data is outside the archive bounds.");
    }
    const compressed = bytes.subarray(dataOffset, dataEnd);
    const decoded = method === 0
      ? new Uint8Array(compressed)
      : await inflateRaw(compressed, uncompressedSize, maximumBytes - totalExpanded);
    if (decoded.byteLength !== uncompressedSize || crc32(decoded) !== expectedCrc) {
      throw new Error("TESSCut ZIP file failed its size or CRC integrity check.");
    }
    if (decoded.length < 8 ||
        String.fromCharCode(...decoded.subarray(0, 8)) !== "SIMPLE  ") {
      throw new Error("TESSCut ZIP entry is not a valid FITS file.");
    }
    totalExpanded += decoded.byteLength;
    files.push({ name, buffer: toArrayBuffer(decoded) });
  }

  if (!files.length) {
    throw new Error("TESSCut archive did not contain a FITS pixel file for this sector.");
  }
  return files;
}

export async function searchTessCutSectors(ra, dec, signal, options = {}) {
  const coordinates = validateCoordinates(ra, dec);
  return withRequestTimeout(signal, options.timeoutMs, async (requestSignal) => {
    const url = new URL(TESSCUT_BASE + "/sector");
    url.searchParams.set("ra", String(coordinates.ra));
    url.searchParams.set("dec", String(coordinates.dec));
    const response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      redirect: "follow",
      headers: { Accept: "application/json" },
      signal: requestSignal
    });
    assertTrustedTessCutResponse(response);
    if (!response.ok) throw new Error("MAST TESSCut sector search failed (HTTP " + response.status + ").");
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("MAST TESSCut returned an invalid sector response.");
    }
    if (!payload || !Array.isArray(payload.results)) {
      throw new Error("MAST TESSCut sector response must contain a results array.");
    }
    const unique = new Map();
    for (const row of payload.results) {
      if (!row || typeof row !== "object") continue;
      const sector = Number(row.sector);
      const camera = Number(row.camera);
      const ccd = Number(row.ccd);
      if (![sector, camera, ccd].every(Number.isSafeInteger) ||
          sector < 1 || sector > 999 || camera < 1 || camera > 4 || ccd < 1 || ccd > 4) continue;
      const sectorName = typeof row.sectorName === "string" && row.sectorName.trim()
        ? row.sectorName.trim()
        : "TESS Sector " + sector;
      const normalized = { sector, sectorName, camera, ccd };
      unique.set([sector, camera, ccd].join("-"), normalized);
    }
    return [...unique.values()].sort((a, b) =>
      a.sector - b.sector || a.camera - b.camera || a.ccd - b.ccd);
  });
}

export async function downloadTessCutCutout(ra, dec, sector, signal, options = {}) {
  const coordinates = validateCoordinates(ra, dec);
  const sectorNumber = numberInRange(sector, "TESS sector", 1, 999);
  if (!Number.isInteger(sectorNumber)) throw new TypeError("TESS sector must be an integer.");
  const size = options.size === undefined ? 10 : numberInRange(options.size, "Cutout side length", 2, 100);
  if (!Number.isInteger(size) || size * size > 10_000) {
    throw new TypeError("TESS cutout size must be a whole number whose area does not exceed 10,000 pixels.");
  }
  const maximumBytes = Math.max(1024, Math.min(MAX_ARCHIVE_BYTES, Number(options.maxBytes) || MAX_ARCHIVE_BYTES));

  return withRequestTimeout(signal, options.timeoutMs, async (requestSignal) => {
    const url = new URL(TESSCUT_BASE + "/astrocut");
    url.searchParams.set("ra", String(coordinates.ra));
    url.searchParams.set("dec", String(coordinates.dec));
    url.searchParams.set("x", String(size));
    url.searchParams.set("y", String(size));
    url.searchParams.set("units", "px");
    url.searchParams.set("sector", String(sectorNumber));
    const response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      redirect: "follow",
      headers: { Accept: "application/zip, application/json" },
      signal: requestSignal
    });
    assertTrustedTessCutResponse(response);
    if (!response.ok) {
      throw new Error("MAST TESSCut cutout request failed (HTTP " + response.status + ").");
    }
    const contentType = response.headers?.get?.("content-type") || "";
    if (/json/i.test(contentType)) {
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("MAST TESSCut returned an invalid empty-result response.");
      }
      if (payload && Array.isArray(payload.results) && payload.results.length === 0) {
        throw new Error("MAST TESSCut has no pixel cutout for this target in Sector " + sectorNumber + ".");
      }
      throw new Error("MAST TESSCut returned JSON instead of a FITS cutout archive.");
    }
    const archive = await readBoundedBody(response, maximumBytes);
    if (!isZip(archive)) {
      throw new Error("MAST TESSCut did not return a ZIP archive.");
    }
    const files = await extractTessCutZip(archive, { maxBytes: maximumBytes });
    return {
      sector: sectorNumber,
      ra: coordinates.ra,
      dec: coordinates.dec,
      size,
      files,
      label: "MAST TESSCut SPOC pixel cutout"
    };
  });
}
