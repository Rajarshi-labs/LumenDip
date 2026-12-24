// Minimal, standards-aware FITS binary-table reader for public Kepler/K2/TESS
// light-curve products. It intentionally supports scalar columns only.
import { MAX_IMPORT_BYTES, resolveLightCurvePointLimit } from "./limits.js";
const BLOCK_SIZE = 2880;
const CARD_SIZE = 80;

function paddedDataEnd(start, bytes, limit) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("Invalid FITS HDU data size in header.");
  }
  const end = start + Math.ceil(bytes / BLOCK_SIZE) * BLOCK_SIZE;
  if (!Number.isSafeInteger(end) || end > limit) {
    throw new Error("Truncated FITS file: an HDU data block extends beyond the end of the file.");
  }
  return end;
}
function readHeader(view, start) {
  const cards = {};
  let offset = start;
  let ended = false;
  while (offset + CARD_SIZE <= view.byteLength) {
    let text = "";
    for (let i = 0; i < CARD_SIZE; i += 1) text += String.fromCharCode(view.getUint8(offset + i));
    offset += CARD_SIZE;
    const key = text.slice(0, 8).trim();
    if (key === "END") { ended = true; break; }
    if (!key || text.slice(8, 10) !== "= ") continue;
    let raw = text.slice(10);
    let quoted = false;
    let valuePart = "";
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] === "'") quoted = !quoted;
      if (raw[i] === "/" && !quoted) break;
      valuePart += raw[i];
    }
    const value = valuePart.trim();
    if (value.startsWith("'")) cards[key] = value.slice(1, value.lastIndexOf("'")).trim();
    else if (value === "T" || value === "F") cards[key] = value === "T";
    else if (value) {
      const numeric = Number(value.replace(/[dD]/g, "E"));
      cards[key] = Number.isFinite(numeric) ? numeric : value;
    }
  }
  if (!ended) throw new Error("Invalid FITS file: header END card was not found.");
  return { header: cards, dataOffset: start + Math.ceil((offset - start) / BLOCK_SIZE) * BLOCK_SIZE };
}
function columnFormat(format) {
  const normalized = String(format || "").trim();
  const match = normalized.match(/^(\d*)([A-Z])([A-Z])?(?:\(\d+\))?$/);
  if (!match) throw new Error("Unsupported FITS column format: " + format);
  const repeat = Number(match[1] || 1);
  const code = match[2];
  const descriptorType = match[3] || null;
  if (!Number.isSafeInteger(repeat) || repeat < 1) {
    throw new Error("Invalid FITS column repeat count: " + format);
  }
  const widths = { L: 1, B: 1, I: 2, J: 4, K: 8, A: 1, E: 4, D: 8, C: 8, M: 16 };
  let bytes;
  if (code === "X") {
    if (descriptorType) throw new Error("Invalid FITS bit-array column format: " + format);
    bytes = Math.ceil(repeat / 8);
  } else if (code === "P" || code === "Q") {
    if (!descriptorType || !(descriptorType in widths) || descriptorType === "A" ||
        descriptorType === "C" || descriptorType === "M") {
      throw new Error("Invalid FITS variable-length array descriptor: " + format);
    }
    bytes = repeat * (code === "P" ? 8 : 16);
  } else {
    if (descriptorType || !(code in widths)) throw new Error("Unsupported FITS column format: " + format);
    bytes = repeat * widths[code];
  }
  return {
    code,
    repeat,
    bytes,
    scalarSupported: repeat === 1 && ["L", "B", "I", "J", "K", "E", "D"].includes(code)
  };
}
function readScalar(view, offset, code) {
  switch (code) {
    case "L": return view.getUint8(offset) === 84;
    case "B": return view.getUint8(offset);
    case "I": return view.getInt16(offset, false);
    case "J": return view.getInt32(offset, false);
    case "K": {
      const value = view.getBigInt64(offset, false);
      if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
        throw new Error("FITS 64-bit integer column exceeds JavaScript's safe integer precision.");
      }
      return Number(value);
    }
    case "E": return view.getFloat32(offset, false);
    case "D": return view.getFloat64(offset, false);
    default: throw new Error("Unsupported FITS scalar type: " + code);
  }
}
function finiteColumn(header, count) {
  const columns = [];
  let byteOffset = 0;
  for (let index = 1; index <= count; index += 1) {
    const format = columnFormat(header["TFORM" + index]);
    const name = String(header["TTYPE" + index] || "").trim().toUpperCase();
    const scale = header["TSCAL" + index] === undefined ? 1 : Number(header["TSCAL" + index]);
    const zero = header["TZERO" + index] === undefined ? 0 : Number(header["TZERO" + index]);
    const nullValue = header["TNULL" + index] === undefined ? null : Number(header["TNULL" + index]);
    if (!Number.isFinite(scale) || !Number.isFinite(zero)) {
      throw new Error("Invalid FITS scaling metadata for column " + name + ".");
    }
    columns.push({ name, index, offset: byteOffset, scale, zero, nullValue, ...format });
    byteOffset += format.bytes;
  }
  return { columns, rowBytes: byteOffset };
}
function columnByName(columns, names) {
  for (const name of names) {
    const match = columns.find((column) => column.name === name);
    if (match) return match;
  }
  return null;
}
function readColumnValue(view, offset, column) {
  if (!column.scalarSupported) {
    throw new Error("FITS column " + column.name + " must use a supported scalar numeric format.");
  }
  const raw = readScalar(view, offset, column.code);
  if (column.nullValue !== null && raw === column.nullValue) return null;
  if (typeof raw !== "number") return raw;
  return raw * column.scale + column.zero;
}
export function parseFitsLightCurve(buffer, options = {}) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < BLOCK_SIZE) {
    throw new Error("The selected file is not a valid FITS light-curve file.");
  }
  if (buffer.byteLength > MAX_IMPORT_BYTES) throw new Error("FITS light-curve input exceeds the 100 MB import limit.");
  const maxRows = resolveLightCurvePointLimit(options.maxRows);
  const view = new DataView(buffer);
  let cursor = 0;
  const primary = readHeader(view, cursor);
  const primaryHeader = primary.header;
  const dataOffset = primary.dataOffset;
  const primaryAxes = Object.keys(primaryHeader)
    .filter((key) => /^NAXIS\d+$/.test(key))
    .map((key) => Number(primaryHeader[key]));
  const primaryPixels = Number(primaryHeader.NAXIS || 0) === 0
    ? 0
    : primaryAxes.reduce((size, value) => size * value, 1);
  const primaryGroupCount = Number(primaryHeader.GCOUNT ?? 1);
  const primaryParameterCount = Number(primaryHeader.PCOUNT ?? 0);
  const primaryBytes = (
    Math.abs(Number(primaryHeader.BITPIX || 8)) / 8 * primaryPixels + primaryParameterCount
  ) * primaryGroupCount;
  cursor = paddedDataEnd(dataOffset, primaryBytes, view.byteLength);

  let chosen = null;
  while (cursor + CARD_SIZE <= view.byteLength) {
    const parsed = readHeader(view, cursor);
    const header = parsed.header;
    const extension = String(header.XTENSION || "").trim().toUpperCase();
    const naxis1 = Number(header.NAXIS1 || 0);
    const naxis2 = Number(header.NAXIS2 || 0);
    const pcount = Number(header.PCOUNT ?? 0);
    const gcount = Number(header.GCOUNT ?? 1);
    const fields = Number(header.TFIELDS || 0);
    const axisValues = Object.keys(header)
      .filter((key) => /^NAXIS\d+$/.test(key))
      .map((key) => Number(header[key]));
    const imagePixels = Number(header.NAXIS || 0) === 0
      ? 0
      : axisValues.reduce((size, value) => size * value, 1);
    if (![naxis1, naxis2, pcount, gcount].every((value) => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error("Invalid FITS HDU dimensions or group parameters.");
    }
    const byteLength = extension === "BINTABLE"
      ? (naxis1 * naxis2 + pcount) * gcount
      : (Math.abs(Number(header.BITPIX || 8)) / 8 * imagePixels + pcount) * gcount;
    const nextHdu = paddedDataEnd(parsed.dataOffset, byteLength, view.byteLength);
    if (extension === "BINTABLE" && naxis1 > 0 && naxis2 > 0 && fields > 0) {
      const layout = finiteColumn(header, fields);
      if (layout.rowBytes !== naxis1) {
        throw new Error("FITS BINTABLE row width does not match the sum of its TFORM column widths.");
      }
      const columns = layout.columns;
      const time = columnByName(columns, ["TIME"]);
      const flux = columnByName(columns, ["PDCSAP_FLUX", "SAP_FLUX", "FLUX"]);
      const error = columnByName(columns, ["PDCSAP_FLUX_ERR", "SAP_FLUX_ERR", "FLUX_ERR"]);
      const quality = columnByName(columns, ["SAP_QUALITY", "QUALITY"]);
      if (time && flux) {
        if (naxis2 > maxRows) {
          throw new Error("FITS light-curve table exceeds the configured row limit of " + maxRows.toLocaleString() + ".");
        }
        const selected = [time, flux, error, quality].filter(Boolean);
        if (selected.some((column) => !column.scalarSupported)) {
          throw new Error("TIME, flux, uncertainty and quality columns must use supported scalar FITS types.");
        }
        chosen = { header, columns, time, flux, error, quality, rowLength: naxis1, rowCount: naxis2, offset: parsed.dataOffset };
        break;
      }
    }
    cursor = nextHdu;
    if (cursor <= parsed.dataOffset) break;
  }
  if (!chosen) throw new Error("No supported TIME plus PDCSAP_FLUX/SAP_FLUX binary table was found in this FITS file.");

  const meta = chosen.header;
  const readReference = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(primaryHeader, key)) return Number(primaryHeader[key]);
      if (Object.prototype.hasOwnProperty.call(meta, key)) return Number(meta[key]);
    }
    return null;
  };
  const bjdInteger = readReference("BJDREFI");
  const bjdFraction = readReference("BJDREFF");
  const jdInteger = readReference("JDREFI");
  const jdFraction = readReference("JDREFF");
  const mjdInteger = readReference("MJDREFI");
  const mjdFraction = readReference("MJDREFF");
  let reference = 0;
  let referenceKind = "RELATIVE";
  if (bjdInteger !== null || bjdFraction !== null) {
    reference = (bjdInteger ?? 0) + (bjdFraction ?? 0);
    referenceKind = "BJD";
  } else if (readReference("BJDREF") !== null) {
    reference = readReference("BJDREF");
    referenceKind = "BJD";
  } else if (jdInteger !== null || jdFraction !== null) {
    reference = (jdInteger ?? 0) + (jdFraction ?? 0);
    referenceKind = "JD";
  } else if (readReference("JDREF") !== null) {
    reference = readReference("JDREF");
    referenceKind = "JD";
  } else if (mjdInteger !== null || mjdFraction !== null) {
    reference = 2400000.5 + (mjdInteger ?? 0) + (mjdFraction ?? 0);
    referenceKind = "MJD";
  } else if (readReference("MJDREF") !== null) {
    reference = 2400000.5 + readReference("MJDREF");
    referenceKind = "MJD";
  }
  if (!Number.isFinite(reference)) throw new Error("Invalid FITS time reference value.");

  const timeUnit = String(meta["TUNIT" + chosen.time.index] ||
    meta.TIMEUNIT || primaryHeader.TIMEUNIT || "d").trim().toLowerCase();
  const unitScales = {
    d: 1, day: 1, days: 1,
    s: 1 / 86400, sec: 1 / 86400, second: 1 / 86400, seconds: 1 / 86400,
    m: 1 / 1440, min: 1 / 1440, minute: 1 / 1440, minutes: 1 / 1440,
    h: 1 / 24, hr: 1 / 24, hour: 1 / 24, hours: 1 / 24
  };
  let timeScale = unitScales[timeUnit];
  if (!Number.isFinite(timeScale)) {
    // Some Kepler products use TUNITn as a legacy label ("BJD - 2454833")
    // rather than a pure physical unit. Treat only this exact day-based form
    // specially and verify that its offset agrees with the FITS time reference.
    const descriptiveBjd = timeUnit.match(/^(?:bjd|jd)\s*-\s*(\d+(?:\.\d+)?)(?:\s*,\s*(?:d|day|days))?$/);
    if (descriptiveBjd) {
      const labelReference = Number(descriptiveBjd[1]);
      if (reference === 0) reference = labelReference;
      else if (Math.abs(reference - labelReference) > 1e-6) {
        throw new Error("FITS TIME column label and BJD reference disagree.");
      }
      referenceKind = timeUnit.startsWith("bjd") ? "BJD" : "JD";
      timeScale = 1;
    }
  }
  if (!Number.isFinite(timeScale)) {
    throw new Error("Unsupported FITS time unit in the TIME column: " + timeUnit);
  }
  const timeZero = Number(meta.TIMEZERO ?? primaryHeader.TIMEZERO ?? 0);
  if (!Number.isFinite(timeZero)) throw new Error("Invalid FITS TIMEZERO value.");
  const columns = [chosen.time, chosen.flux, chosen.error, chosen.quality].filter(Boolean);
  const points = [];
  let rejectedInvalidCount = 0;
  let rejectedQualityCount = 0;
  const excludeFlagged = options.excludeFlagged !== false;

  for (let row = 0; row < chosen.rowCount; row += 1) {
    const base = chosen.offset + row * chosen.rowLength;
    const timeValue = readColumnValue(view, base + chosen.time.offset, chosen.time);
    const fluxValue = readColumnValue(view, base + chosen.flux.offset, chosen.flux);
    const errorValue = chosen.error ? readColumnValue(view, base + chosen.error.offset, chosen.error) : null;
    const qualityValue = chosen.quality ? readColumnValue(view, base + chosen.quality.offset, chosen.quality) : null;
    if (!Number.isFinite(timeValue) || !Number.isFinite(fluxValue) || fluxValue === 0) {
      rejectedInvalidCount += 1; continue;
    }
    if (excludeFlagged && qualityValue !== null && qualityValue !== 0) {
      rejectedQualityCount += 1;
      continue;
    }
    const time = ((timeValue + timeZero) * timeScale) + reference;
    if (!Number.isFinite(time)) {
      rejectedInvalidCount += 1;
      continue;
    }
    const error = Number.isFinite(errorValue) && errorValue > 0 ? errorValue : null;
    points.push({ time, flux: fluxValue, error, quality: qualityValue, source: "MAST FITS" });
  }
  if (points.length < 10) {
    throw new Error("FITS file contained fewer than 10 usable observations after quality filtering.");
  }
  points.sort((a, b) => a.time - b.time);
  return {
    points,
    metadata: {
      mission: primaryHeader.TELESCOP || meta.TELESCOP || "Unknown mission",
      object: primaryHeader.OBJECT || meta.OBJECT || primaryHeader.KEPLERID || primaryHeader.TICID || "Unknown target",
      fluxColumn: chosen.flux.name,
      qualityColumnPresent: Boolean(chosen.quality),
      qualityMode: excludeFlagged ? "QUALITY = 0 only" : "All quality values retained",
      rejectedQualityCount,
      rejectedInvalidCount,
      duplicateCount: 0,
      timeScale: primaryHeader.TIMESYS || meta.TIMESYS || "Unknown",
      timeSystem: String(primaryHeader.TIMESYS || meta.TIMESYS || "UNKNOWN").trim().toUpperCase(),
      timeSystemConversionRequired: Boolean(
        String(primaryHeader.TIMESYS || meta.TIMESYS || "UNKNOWN").trim().toUpperCase() !== "TDB" &&
        String(primaryHeader.TIMESYS || meta.TIMESYS || "UNKNOWN").trim().toUpperCase() !== "UNKNOWN"
      ),
      timeReferenceKind: referenceKind,
      timeUnit: referenceKind === "BJD"
        ? "BJD days"
        : referenceKind === "JD" || referenceKind === "MJD"
          ? referenceKind === "MJD" ? "JD days (from MJDREF)" : "JD days"
          : "Relative days",
      timeSystemWarning: String(primaryHeader.TIMESYS || meta.TIMESYS || "UNKNOWN").trim().toUpperCase() === "TDB" ||
        String(primaryHeader.TIMESYS || meta.TIMESYS || "UNKNOWN").trim().toUpperCase() === "UNKNOWN"
        ? null
        : "The FITS time values declare " + String(primaryHeader.TIMESYS || meta.TIMESYS).trim().toUpperCase() +
          "; values were not converted to TDB.",
      observationStart: points[0].time,
      observationEnd: points[points.length - 1].time,
      productName: options.fileName || "MAST FITS product"
    }
  };
}


// Parse a TESSCut target-pixel FITS file into a simple aperture-summed light curve.
// TESSCut stores one FLUX vector per cadence plus a 2-D APERTURE image.
function readFitsImagePixel(view, offset, bitpix) {
  switch (bitpix) {
    case 8: return view.getUint8(offset);
    case 16: return view.getInt16(offset, false);
    case 32: return view.getInt32(offset, false);
    case -32: return view.getFloat32(offset, false);
    case -64: return view.getFloat64(offset, false);
    default: throw new Error("Unsupported TESSCut APERTURE image BITPIX value: " + bitpix);
  }
}

function readVectorElement(view, offset, column, index) {
  if (!["B", "I", "J", "K", "E", "D"].includes(column.code)) {
    throw new Error("FITS pixel column " + column.name + " must contain numeric values.");
  }
  const widths = { B: 1, I: 2, J: 4, K: 8, E: 4, D: 8 };
  const raw = readScalar(view, offset + index * widths[column.code], column.code);
  if (column.nullValue !== null && raw === column.nullValue) return null;
  return raw * column.scale + column.zero;
}


function medianFinite(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function medianAbsoluteDeviationFinite(values, center) {
  return medianFinite(values.filter(Number.isFinite).map((value) => Math.abs(value - center)));
}

function finiteHeaderValue(...values) {
  for (const value of values) {
    if (value === null || value === undefined || String(value).trim() === "") continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

// Convert an ICRS sky coordinate into zero-based FITS image coordinates.
// TESSCut products use a TAN image projection; unsupported WCS projections
// are rejected rather than silently putting the aperture at the wrong pixel.
function tessWorldToPixel(header, raDegrees, decDegrees) {
  const ctype1 = String(header.CTYPE1 || "").trim().toUpperCase();
  const ctype2 = String(header.CTYPE2 || "").trim().toUpperCase();
  if (!ctype1.startsWith("RA") || !ctype2.startsWith("DEC") ||
      !ctype1.includes("TAN") || !ctype2.includes("TAN")) {
    throw new Error("TESSCut target aperture requires RA---TAN / DEC--TAN WCS axes in the APERTURE extension.");
  }
  const unit1 = String(header.CUNIT1 || "deg").trim().toLowerCase();
  const unit2 = String(header.CUNIT2 || "deg").trim().toLowerCase();
  if (!["deg", "degree", "degrees"].includes(unit1) ||
      !["deg", "degree", "degrees"].includes(unit2)) {
    throw new Error("TESSCut WCS coordinates must use degree units.");
  }

  const crval1 = finiteHeaderValue(header.CRVAL1);
  const crval2 = finiteHeaderValue(header.CRVAL2);
  const crpix1 = finiteHeaderValue(header.CRPIX1);
  const crpix2 = finiteHeaderValue(header.CRPIX2);
  if ([crval1, crval2, crpix1, crpix2].some((value) => value === null)) {
    throw new Error("TESSCut APERTURE WCS is missing CRVAL or CRPIX coordinates.");
  }

  let cd11 = finiteHeaderValue(header.CD1_1);
  let cd12 = finiteHeaderValue(header.CD1_2);
  let cd21 = finiteHeaderValue(header.CD2_1);
  let cd22 = finiteHeaderValue(header.CD2_2);
  const hasAnyCd = [cd11, cd12, cd21, cd22].some((value) => value !== null);
  if (hasAnyCd) {
    if ([cd11, cd12, cd21, cd22].some((value) => value === null)) {
      throw new Error("TESSCut APERTURE WCS contains an incomplete CD matrix.");
    }
  } else {
    const scale1 = finiteHeaderValue(header.CDELT1);
    const scale2 = finiteHeaderValue(header.CDELT2);
    if (scale1 === null || scale2 === null) {
      throw new Error("TESSCut APERTURE WCS is missing CD or CDELT matrix values.");
    }
    const pc11 = finiteHeaderValue(header.PC1_1) ?? 1;
    const pc12 = finiteHeaderValue(header.PC1_2) ?? 0;
    const pc21 = finiteHeaderValue(header.PC2_1) ?? 0;
    const pc22 = finiteHeaderValue(header.PC2_2) ?? 1;
    cd11 = scale1 * pc11;
    cd12 = scale1 * pc12;
    cd21 = scale2 * pc21;
    cd22 = scale2 * pc22;
  }

  const determinant = cd11 * cd22 - cd12 * cd21;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-15) {
    throw new Error("TESSCut APERTURE WCS pixel-scale matrix is singular.");
  }

  const radians = Math.PI / 180;
  const ra = raDegrees * radians;
  const dec = decDegrees * radians;
  const ra0 = crval1 * radians;
  const dec0 = crval2 * radians;
  const deltaRa = Math.atan2(Math.sin(ra - ra0), Math.cos(ra - ra0));
  const denominator = Math.sin(dec) * Math.sin(dec0) +
    Math.cos(dec) * Math.cos(dec0) * Math.cos(deltaRa);
  if (!(denominator > 0)) {
    throw new Error("The requested TESSCut target lies behind the APERTURE WCS tangent plane.");
  }
  const xi = Math.cos(dec) * Math.sin(deltaRa) / denominator / radians;
  const eta = (
    Math.sin(dec) * Math.cos(dec0) -
    Math.cos(dec) * Math.sin(dec0) * Math.cos(deltaRa)
  ) / denominator / radians;

  const deltaX = (cd22 * xi - cd12 * eta) / determinant;
  const deltaY = (-cd21 * xi + cd11 * eta) / determinant;
  const x = crpix1 + deltaX - 1;
  const y = crpix2 + deltaY - 1;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("TESSCut APERTURE WCS produced a non-finite target pixel coordinate.");
  }
  return { x, y };
}

function resolveTessTargetCoordinates(options, primaryHeader, tableHeader) {
  const supplied = options.targetCoordinates || options.coordinates || {};
  const ra = finiteHeaderValue(
    supplied.ra, supplied.RA, options.targetRa, options.ra,
    primaryHeader.RA_OBJ, tableHeader.RA_OBJ,
    primaryHeader.RA_TARG, tableHeader.RA_TARG
  );
  const dec = finiteHeaderValue(
    supplied.dec, supplied.DEC, options.targetDec, options.dec,
    primaryHeader.DEC_OBJ, tableHeader.DEC_OBJ,
    primaryHeader.DEC_TARG, tableHeader.DEC_TARG
  );
  if (ra === null || ra < 0 || ra >= 360 || dec === null || dec < -90 || dec > 90) {
    return null;
  }
  return { ra, dec };
}

function makeTessSourceAperture({
  apertureMask,
  width,
  height,
  apertureHeader,
  targetCoordinates,
  mode,
  radiusPixels
}) {
  const pixelCount = width * height;
  const selectedMaskPixels = apertureMask.reduce((sum, value) => sum + value, 0);
  const apertureMode = mode || "auto";
  if (!["auto", "mask", "wcs"].includes(apertureMode)) {
    throw new Error("TESSCut apertureMode must be auto, mask or wcs.");
  }

  let targetPixel = null;
  let wcsError = null;
  if (targetCoordinates) {
    try {
      targetPixel = tessWorldToPixel(
        apertureHeader,
        targetCoordinates.ra,
        targetCoordinates.dec
      );
    } catch (error) {
      wcsError = error;
    }
  }

  // TESSCut APERTURE extensions can describe the available cutout pixels,
  // not a target-specific optimal aperture. A dense/all-one mask therefore
  // must not be mistaken for the star's photometric aperture.
  const denseMaskLimit = Math.max(3, pixelCount * 0.5);
  const maskIsTargetSpecific = selectedMaskPixels > 0 &&
    selectedMaskPixels <= denseMaskLimit &&
    (!targetPixel ||
      (Math.round(targetPixel.x) >= 0 && Math.round(targetPixel.x) < width &&
       Math.round(targetPixel.y) >= 0 && Math.round(targetPixel.y) < height &&
       apertureMask[Math.round(targetPixel.y) * width + Math.round(targetPixel.x)] === 1));

  if (apertureMode === "mask" || (apertureMode === "auto" && maskIsTargetSpecific)) {
    if (!selectedMaskPixels) {
      throw new Error("TESSCut APERTURE image has no pixels marked for the requested mask aperture.");
    }
    return {
      mask: apertureMask,
      pixelCount: selectedMaskPixels,
      method: "TESSCut APERTURE mask",
      radiusPixels: null,
      targetPixel,
      maskPixelCount: selectedMaskPixels
    };
  }

  if (!targetCoordinates) {
    throw new Error("A target RA/Dec is required to construct a source aperture from TESSCut WCS. Supply targetCoordinates when importing this cutout.");
  }
  if (!targetPixel) {
    throw new Error(wcsError?.message ||
      "TESSCut target coordinates could not be projected using the APERTURE WCS.");
  }
  if (targetPixel.x < -0.5 || targetPixel.x > width - 0.5 ||
      targetPixel.y < -0.5 || targetPixel.y > height - 0.5) {
    throw new Error("The requested target position falls outside the downloaded TESSCut image.");
  }

  const radius = Number(radiusPixels ?? 1.5);
  if (!Number.isFinite(radius) || radius < 0.5 || radius > 5) {
    throw new Error("TESSCut apertureRadiusPixels must be between 0.5 and 5 pixels.");
  }
  const mask = new Uint8Array(pixelCount);
  let selected = 0;
  const radiusSquared = radius * radius;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - targetPixel.x;
      const dy = y - targetPixel.y;
      const index = y * width + x;
      if (dx * dx + dy * dy <= radiusSquared + 1e-12) {
        mask[index] = 1;
        selected += 1;
      }
    }
  }
  if (!selected) {
    throw new Error("The WCS-based TESSCut source aperture contains no image pixels.");
  }
  return {
    mask,
    pixelCount: selected,
    method: "WCS-centred circular aperture",
    radiusPixels: radius,
    targetPixel,
    maskPixelCount: selectedMaskPixels
  };
}

function estimateTessMedianBackground(values, errors) {
  const finiteValues = values.filter(Number.isFinite);
  if (finiteValues.length < 3) return null;
  const median = medianFinite(finiteValues);
  const mad = medianAbsoluteDeviationFinite(finiteValues, median);
  const empiricalSigma = Number.isFinite(mad) ? 1.482602218505602 * mad : 0;
  const empiricalMedianError = 1.2533141373155 * empiricalSigma / Math.sqrt(finiteValues.length);
  const formalErrors = errors.filter((value) => Number.isFinite(value) && value > 0);
  const formalMedianError = formalErrors.length >= 3
    ? 1.2533141373155 *
      Math.sqrt(formalErrors.reduce((sum, value) => sum + value * value, 0)) /
      formalErrors.length
    : 0;
  return {
    value: median,
    error: Math.max(empiricalMedianError, formalMedianError),
    pixelCount: finiteValues.length
  };
}

export function parseTessCutLightCurve(buffer, options = {}) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < BLOCK_SIZE) {
    throw new Error("The selected file is not a valid TESSCut FITS pixel file.");
  }
  if (buffer.byteLength > MAX_IMPORT_BYTES) {
    throw new Error("TESSCut FITS input exceeds the 100 MB import limit.");
  }
  const maxRows = resolveLightCurvePointLimit(options.maxRows);
  const view = new DataView(buffer);
  const primary = readHeader(view, 0);
  const primaryHeader = primary.header;
  const primaryAxes = Object.keys(primaryHeader)
    .filter((key) => /^NAXIS\d+$/.test(key))
    .map((key) => Number(primaryHeader[key]));
  const primaryPixels = Number(primaryHeader.NAXIS || 0) === 0
    ? 0
    : primaryAxes.reduce((size, value) => size * value, 1);
  const primaryBytes = (
    Math.abs(Number(primaryHeader.BITPIX || 8)) / 8 * primaryPixels +
    Number(primaryHeader.PCOUNT ?? 0)
  ) * Number(primaryHeader.GCOUNT ?? 1);
  let cursor = paddedDataEnd(primary.dataOffset, primaryBytes, view.byteLength);
  let pixelTable = null;
  let apertureMask = null;
  let apertureHeader = null;

  while (cursor + CARD_SIZE <= view.byteLength) {
    const parsed = readHeader(view, cursor);
    const header = parsed.header;
    const extension = String(header.XTENSION || "").trim().toUpperCase();
    const naxis = Number(header.NAXIS || 0);
    const pcount = Number(header.PCOUNT ?? 0);
    const gcount = Number(header.GCOUNT ?? 1);
    const dimensions = Object.keys(header)
      .filter((key) => /^NAXIS\d+$/.test(key))
      .map((key) => Number(header[key]));
    let dataBytes = 0;

    if (extension === "BINTABLE") {
      const rowBytes = Number(header.NAXIS1 || 0);
      const rows = Number(header.NAXIS2 || 0);
      dataBytes = (rowBytes * rows + pcount) * gcount;
      if (![rowBytes, rows, pcount, gcount].every((value) =>
        Number.isSafeInteger(value) && value >= 0)) {
        throw new Error("Invalid TESSCut FITS table dimensions.");
      }
      const fields = Number(header.TFIELDS || 0);
      if (fields > 0 && rows > 0) {
        const layout = finiteColumn(header, fields);
        if (layout.rowBytes !== rowBytes) {
          throw new Error("TESSCut FITS table row width does not match its column definitions.");
        }
        const columns = layout.columns;
        const time = columnByName(columns, ["TIME"]);
        const flux = columnByName(columns, ["FLUX"]);
        if (time && flux && String(header.EXTNAME || "").trim().toUpperCase() === "PIXELS") {
          const error = columnByName(columns, ["FLUX_ERR"]);
          const quality = columnByName(columns, ["QUALITY", "SAP_QUALITY"]);
          const pipelineBackground = columnByName(columns, ["FLUX_BKG"]);
          const pipelineBackgroundError = columnByName(columns, ["FLUX_BKG_ERR"]);
          const numericVector = (column) => column &&
            ["B", "I", "J", "K", "E", "D"].includes(column.code);
          if (!time.scalarSupported || !numericVector(flux)) {
            throw new Error("TESSCut TIME must be scalar and FLUX must be a numeric pixel vector.");
          }
          if (error && (!numericVector(error) || error.repeat !== flux.repeat)) {
            throw new Error("TESSCut FLUX_ERR must match the FLUX pixel-vector length.");
          }
          if (pipelineBackground && (!numericVector(pipelineBackground) ||
              pipelineBackground.repeat !== flux.repeat)) {
            throw new Error("TESSCut FLUX_BKG must match the FLUX pixel-vector length.");
          }
          if (pipelineBackgroundError && (!numericVector(pipelineBackgroundError) ||
              pipelineBackgroundError.repeat !== flux.repeat)) {
            throw new Error("TESSCut FLUX_BKG_ERR must match the FLUX pixel-vector length.");
          }
          if (quality && !quality.scalarSupported) {
            throw new Error("TESSCut QUALITY must use a supported scalar FITS type.");
          }
          if (rows > maxRows) {
            throw new Error("TESSCut FITS table exceeds the configured row limit of " +
              maxRows.toLocaleString() + ".");
          }
          pixelTable = {
            header, columns, time, flux, error, quality,
            pipelineBackground, pipelineBackgroundError,
            rowBytes, rowCount: rows, offset: parsed.dataOffset
          };
        }
      }
    } else {
      const bitpix = Number(header.BITPIX || 0);
      const pixels = naxis === 0 ? 0 : dimensions.reduce((size, value) => size * value, 1);
      dataBytes = (Math.abs(bitpix) / 8 * pixels + pcount) * gcount;
      if (String(header.EXTNAME || "").trim().toUpperCase() === "APERTURE") {
        if (naxis !== 2 || ![8, 16, 32, -32, -64].includes(bitpix)) {
          throw new Error("TESSCut APERTURE must be a supported two-dimensional FITS image.");
        }
        const width = Number(header.NAXIS1);
        const height = Number(header.NAXIS2);
        const pixelCount = width * height;
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
            width < 1 || height < 1 || pixelCount > 10_000) {
          throw new Error("TESSCut APERTURE dimensions are invalid or exceed 10,000 pixels.");
        }
        const bytesPerPixel = Math.abs(bitpix) / 8;
        const scale = Number(header.BSCALE ?? 1);
        const zero = Number(header.BZERO ?? 0);
        const blank = header.BLANK === undefined ? null : Number(header.BLANK);
        if (!Number.isFinite(scale) || !Number.isFinite(zero)) {
          throw new Error("TESSCut APERTURE scaling metadata is invalid.");
        }
        const mask = new Uint8Array(pixelCount);
        for (let index = 0; index < pixelCount; index += 1) {
          const offset = parsed.dataOffset + index * bytesPerPixel;
          const raw = readFitsImagePixel(view, offset, bitpix);
          const value = blank !== null && raw === blank ? null : raw * scale + zero;
          if (value === 1) mask[index] = 1;
        }
        apertureMask = mask;
        apertureHeader = header;
      }
    }

    const next = paddedDataEnd(parsed.dataOffset, dataBytes, view.byteLength);
    if (next <= parsed.dataOffset) {
      throw new Error("Invalid TESSCut FITS extension length.");
    }
    cursor = next;
  }

  if (!pixelTable) {
    throw new Error("No supported PIXELS table with TIME and vector FLUX columns was found in this TESSCut FITS file.");
  }
  if (!apertureMask || !apertureHeader) {
    throw new Error("TESSCut FITS file has no APERTURE image extension; target-pixel dimensions and WCS cannot be verified.");
  }
  const width = Number(apertureHeader.NAXIS1);
  const height = Number(apertureHeader.NAXIS2);
  const pixelCount = width * height;
  if (pixelTable.flux.repeat !== pixelCount) {
    throw new Error("TESSCut FLUX vector length does not match the APERTURE image dimensions.");
  }

  const targetCoordinates = resolveTessTargetCoordinates(
    options, primaryHeader, pixelTable.header
  );
  const aperture = makeTessSourceAperture({
    apertureMask,
    width,
    height,
    apertureHeader,
    targetCoordinates,
    mode: options.apertureMode,
    radiusPixels: options.apertureRadiusPixels
  });
  const sourceIndices = [];
  const backgroundIndices = [];
  for (let index = 0; index < pixelCount; index += 1) {
    if (aperture.mask[index]) sourceIndices.push(index);
    else backgroundIndices.push(index);
  }
  const backgroundMode = options.backgroundMode || "median";
  if (!["median", "pipeline", "none"].includes(backgroundMode)) {
    throw new Error("TESSCut backgroundMode must be median, pipeline or none.");
  }
  if (backgroundMode === "pipeline" &&
      (!pixelTable.pipelineBackground || !pixelTable.pipelineBackgroundError)) {
    throw new Error("Pipeline background correction requires FLUX_BKG and FLUX_BKG_ERR pixel columns. Use median background correction instead.");
  }
  if (backgroundMode === "median" && backgroundIndices.length < 3) {
    throw new Error("TESSCut median background correction requires at least three pixels outside the source aperture. Increase the cutout size or explicitly use backgroundMode='none'.");
  }

  const meta = pixelTable.header;
  const readReference = (...keys) => {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(primaryHeader, key)) return Number(primaryHeader[key]);
      if (Object.prototype.hasOwnProperty.call(meta, key)) return Number(meta[key]);
    }
    return null;
  };
  const bjdInteger = readReference("BJDREFI");
  const bjdFraction = readReference("BJDREFF");
  const jdInteger = readReference("JDREFI");
  const jdFraction = readReference("JDREFF");
  const mjdInteger = readReference("MJDREFI");
  const mjdFraction = readReference("MJDREFF");
  let reference = 0;
  let referenceKind = "RELATIVE";
  if (bjdInteger !== null || bjdFraction !== null) {
    reference = (bjdInteger ?? 0) + (bjdFraction ?? 0);
    referenceKind = "BJD";
  } else if (readReference("BJDREF") !== null) {
    reference = readReference("BJDREF");
    referenceKind = "BJD";
  } else if (jdInteger !== null || jdFraction !== null) {
    reference = (jdInteger ?? 0) + (jdFraction ?? 0);
    referenceKind = "JD";
  } else if (readReference("JDREF") !== null) {
    reference = readReference("JDREF");
    referenceKind = "JD";
  } else if (mjdInteger !== null || mjdFraction !== null) {
    reference = 2_400_000.5 + (mjdInteger ?? 0) + (mjdFraction ?? 0);
    referenceKind = "MJD";
  } else if (readReference("MJDREF") !== null) {
    reference = 2_400_000.5 + readReference("MJDREF");
    referenceKind = "MJD";
  }
  if (!Number.isFinite(reference)) throw new Error("TESSCut FITS time reference is invalid.");

  const timeUnit = String(meta["TUNIT" + pixelTable.time.index] ||
    meta.TIMEUNIT || primaryHeader.TIMEUNIT || "d").trim().toLowerCase();
  const unitScales = {
    d: 1, day: 1, days: 1,
    s: 1 / 86400, sec: 1 / 86400, second: 1 / 86400, seconds: 1 / 86400,
    m: 1 / 1440, min: 1 / 1440, minute: 1 / 1440, minutes: 1 / 1440,
    h: 1 / 24, hr: 1 / 24, hour: 1 / 24, hours: 1 / 24
  };
  let timeScale = unitScales[timeUnit];
  if (!Number.isFinite(timeScale)) {
    const descriptiveBjd = timeUnit.match(/^(?:bjd|jd)\s*-\s*(\d+(?:\.\d+)?)(?:\s*,.*)?$/);
    if (descriptiveBjd) {
      const labelReference = Number(descriptiveBjd[1]);
      if (reference === 0) reference = labelReference;
      else if (Math.abs(reference - labelReference) > 1e-6) {
        throw new Error("TESSCut TIME column label and FITS time reference disagree.");
      }
      referenceKind = timeUnit.startsWith("bjd") ? "BJD" : "JD";
      timeScale = 1;
    }
  }
  if (!Number.isFinite(timeScale)) {
    throw new Error("Unsupported TESSCut TIME unit: " + timeUnit);
  }
  const timeZero = Number(meta.TIMEZERO ?? primaryHeader.TIMEZERO ?? 0);
  if (!Number.isFinite(timeZero)) throw new Error("TESSCut TIMEZERO is invalid.");

  const points = [];
  let rejectedInvalidCount = 0;
  let rejectedQualityCount = 0;
  let rejectedBackgroundCount = 0;
  const excludeFlagged = options.excludeFlagged !== false;

  for (let row = 0; row < pixelTable.rowCount; row += 1) {
    const base = pixelTable.offset + row * pixelTable.rowBytes;
    const rawTime = readColumnValue(view, base + pixelTable.time.offset, pixelTable.time);
    const quality = pixelTable.quality
      ? readColumnValue(view, base + pixelTable.quality.offset, pixelTable.quality)
      : null;
    if (!Number.isFinite(rawTime)) {
      rejectedInvalidCount += 1;
      continue;
    }
    if (excludeFlagged && quality !== null && quality !== 0) {
      rejectedQualityCount += 1;
      continue;
    }

    let sourceFlux = 0;
    let sourceVariance = 0;
    let validSourcePixels = 0;
    let validSourceErrors = 0;
    for (const pixelIndex of sourceIndices) {
      const value = readVectorElement(
        view, base + pixelTable.flux.offset, pixelTable.flux, pixelIndex
      );
      if (!Number.isFinite(value)) continue;
      sourceFlux += value;
      validSourcePixels += 1;
      if (pixelTable.error) {
        const sigma = readVectorElement(
          view, base + pixelTable.error.offset, pixelTable.error, pixelIndex
        );
        if (Number.isFinite(sigma) && sigma > 0) {
          sourceVariance += sigma * sigma;
          validSourceErrors += 1;
        }
      }
    }
    if (!validSourcePixels || !Number.isFinite(sourceFlux)) {
      rejectedInvalidCount += 1;
      continue;
    }

    let backgroundFlux = 0;
    let backgroundVariance = 0;
    let backgroundPixelCount = 0;
    let backgroundErrorAvailable = false;
    if (backgroundMode === "median") {
      const backgroundValues = [];
      const backgroundErrors = [];
      for (const pixelIndex of backgroundIndices) {
        const value = readVectorElement(
          view, base + pixelTable.flux.offset, pixelTable.flux, pixelIndex
        );
        if (!Number.isFinite(value)) continue;
        backgroundValues.push(value);
        if (pixelTable.error) {
          const sigma = readVectorElement(
            view, base + pixelTable.error.offset, pixelTable.error, pixelIndex
          );
          if (Number.isFinite(sigma) && sigma > 0) backgroundErrors.push(sigma);
        }
      }
      const estimate = estimateTessMedianBackground(backgroundValues, backgroundErrors);
      if (!estimate) {
        rejectedBackgroundCount += 1;
        continue;
      }
      backgroundFlux = estimate.value * sourceIndices.length;
      backgroundVariance = (estimate.error * sourceIndices.length) ** 2;
      backgroundPixelCount = estimate.pixelCount;
      backgroundErrorAvailable = true;
    } else if (backgroundMode === "pipeline") {
      let validPipelineBackground = 0;
      let validPipelineErrors = 0;
      for (const pixelIndex of sourceIndices) {
        const background = readVectorElement(
          view,
          base + pixelTable.pipelineBackground.offset,
          pixelTable.pipelineBackground,
          pixelIndex
        );
        const backgroundError = readVectorElement(
          view,
          base + pixelTable.pipelineBackgroundError.offset,
          pixelTable.pipelineBackgroundError,
          pixelIndex
        );
        if (!Number.isFinite(background)) continue;
        backgroundFlux += background;
        validPipelineBackground += 1;
        if (Number.isFinite(backgroundError) && backgroundError > 0) {
          backgroundVariance += backgroundError * backgroundError;
          validPipelineErrors += 1;
        }
      }
      if (validPipelineBackground !== validSourcePixels) {
        rejectedBackgroundCount += 1;
        continue;
      }
      backgroundPixelCount = validPipelineBackground;
      backgroundErrorAvailable = validPipelineErrors === validSourcePixels;
    }

    const flux = sourceFlux - backgroundFlux;
    if (!Number.isFinite(flux)) {
      rejectedInvalidCount += 1;
      continue;
    }
    const time = (rawTime + timeZero) * timeScale + reference;
    if (!Number.isFinite(time)) {
      rejectedInvalidCount += 1;
      continue;
    }
    const error = pixelTable.error && validSourceErrors === validSourcePixels &&
      validSourceErrors > 0 &&
      (backgroundMode === "none" || backgroundErrorAvailable)
      ? Math.sqrt(sourceVariance + backgroundVariance)
      : null;
    points.push({
      time,
      flux,
      error,
      quality,
      source: "MAST TESSCut aperture photometry"
    });
  }

  if (points.length < 10) {
    throw new Error("TESSCut FITS file contained fewer than 10 usable cadences after quality and background filtering.");
  }
  points.sort((a, b) => a.time - b.time);
  const timeSystem = String(primaryHeader.TIMESYS || meta.TIMESYS || "UNKNOWN").trim().toUpperCase();
  const sector = Number(primaryHeader.SECTOR ?? meta.SECTOR);
  const backgroundName = backgroundMode === "median"
    ? "per-cadence median of off-aperture pixels"
    : backgroundMode === "pipeline"
      ? "FLUX_BKG pixel model"
      : "disabled by request";
  const targetName = primaryHeader.OBJECT || meta.OBJECT || primaryHeader.TICID ||
    meta.TICID || (targetCoordinates
      ? "RA " + targetCoordinates.ra.toFixed(5) + "°, Dec " + targetCoordinates.dec.toFixed(5) + "°"
      : "Unknown target");
  return {
    points,
    metadata: {
      mission: "TESS",
      object: targetName,
      fluxColumn: "FLUX (APERTURE SUM" +
        (backgroundMode === "none" ? ")" : ", BACKGROUND-SUBTRACTED)"),
      qualityColumnPresent: Boolean(pixelTable.quality),
      qualityMode: excludeFlagged ? "QUALITY = 0 only" : "All quality values retained",
      rejectedQualityCount,
      rejectedInvalidCount,
      rejectedBackgroundCount,
      duplicateCount: 0,
      timeScale: timeSystem,
      timeSystem,
      timeSystemConversionRequired: timeSystem !== "TDB" && timeSystem !== "UNKNOWN",
      timeReferenceKind: referenceKind,
      timeUnit: referenceKind === "BJD" ? "BJD days" :
        referenceKind === "JD" || referenceKind === "MJD" ? "JD days" : "Relative days",
      timeSystemWarning: timeSystem === "TDB" || timeSystem === "UNKNOWN" ? null :
        "The FITS time values declare " + timeSystem + "; values were not converted to TDB.",
      observationStart: points[0].time,
      observationEnd: points[points.length - 1].time,
      productName: options.fileName || "MAST TESSCut FITS product",
      sector: Number.isFinite(sector) ? sector : null,
      cutoutWidth: width,
      cutoutHeight: height,
      cutoutPixelCount: pixelCount,
      apertureMethod: aperture.method,
      aperturePixelCount: aperture.pixelCount,
      apertureRadiusPixels: aperture.radiusPixels,
      targetPixelX: aperture.targetPixel?.x ?? null,
      targetPixelY: aperture.targetPixel?.y ?? null,
      backgroundMethod: backgroundName,
      backgroundPixelCount: backgroundMode === "median"
        ? backgroundIndices.length
        : backgroundMode === "pipeline"
          ? sourceIndices.length
          : 0,
      backgroundApplied: backgroundMode !== "none",
      backgroundWarning: rejectedBackgroundCount
        ? rejectedBackgroundCount + " cadences were excluded because a valid background estimate was unavailable."
        : null,
      wcsNote: aperture.targetPixel
        ? "Target location derived from the cutout APERTURE-extension TAN WCS; WCS represents a reference position and may not capture all sector-long motion."
        : null
    }
  };
}
