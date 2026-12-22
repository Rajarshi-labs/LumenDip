import test from "node:test";
import assert from "node:assert/strict";
import { parseTessCutLightCurve } from "../js/fits.js";

const BLOCK = 2880;
function card(key, value) {
  let rendered;
  if (typeof value === "string") rendered = "'" + value.replace(/'/g, "''").padEnd(8, " ") + "'";
  else if (typeof value === "boolean") rendered = value ? "T" : "F";
  else rendered = String(value);
  return (key.padEnd(8) + "= " + rendered.padStart(20)).padEnd(80, " ");
}
function pad(bytes) {
  const length = Math.ceil(bytes.length / BLOCK) * BLOCK;
  const output = Buffer.alloc(length, 0x20);
  bytes.copy(output);
  return output;
}
function header(cards) {
  const raw = [...cards.map(([key, value]) => card(key, value)), "END".padEnd(80, " ")].join("");
  return pad(Buffer.from(raw, "ascii"));
}
function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
function makeFits({
  rows = 13,
  width = 5,
  height = 5,
  badTimeRow = -1,
  badQualityRow = 3,
  apertureValues,
  backgroundValue = 10,
  targetFlux = 100,
  targetX = Math.floor(width / 2),
  targetY = Math.floor(height / 2),
  timeSystem = "TDB",
  includeWcs = true,
  includePipelineBackground = true
} = {}) {
  const pixelCount = width * height;
  const maskValues = apertureValues || Array(pixelCount).fill(1);
  assert.equal(maskValues.length, pixelCount);
  const fields = includePipelineBackground ? 6 : 4;
  const rowBytes = 8 + pixelCount * 4 + pixelCount * 4 + 4 +
    (includePipelineBackground ? pixelCount * 4 + pixelCount * 4 : 0);
  const primary = header([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true],
    ["TELESCOP", "TESS"], ["OBJECT", "TIC 261105201"], ["SECTOR", 1],
    ["RA_OBJ", 82.8273670408244], ["DEC_OBJ", -79.0087723001529],
    ["BJDREFI", 2457000], ["BJDREFF", 0], ["TIMESYS", timeSystem]
  ]);
  const tableCards = [
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2],
    ["NAXIS1", rowBytes], ["NAXIS2", rows], ["PCOUNT", 0], ["GCOUNT", 1],
    ["TFIELDS", fields], ["EXTNAME", "PIXELS"],
    ["TTYPE1", "TIME"], ["TFORM1", "D"], ["TUNIT1", "BJD - 2457000, days"],
    ["TTYPE2", "FLUX"], ["TFORM2", pixelCount + "E"], ["TDIM2", "(" + width + "," + height + ")"],
    ["TTYPE3", "FLUX_ERR"], ["TFORM3", pixelCount + "E"], ["TDIM3", "(" + width + "," + height + ")"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "J"]
  ];
  if (includePipelineBackground) {
    tableCards.push(
      ["TTYPE5", "FLUX_BKG"], ["TFORM5", pixelCount + "E"], ["TDIM5", "(" + width + "," + height + ")"],
      ["TTYPE6", "FLUX_BKG_ERR"], ["TFORM6", pixelCount + "E"], ["TDIM6", "(" + width + "," + height + ")"]
    );
  }
  const tableHeader = header(tableCards);
  const table = Buffer.alloc(rowBytes * rows);

  for (let row = 0; row < rows; row += 1) {
    let offset = row * rowBytes;
    const time = row === badTimeRow ? NaN : 1325 + row * 0.02;
    table.writeDoubleBE(time, offset);
    offset += 8;

    const pixelFlux = [];
    for (let pixel = 0; pixel < pixelCount; pixel += 1) {
      pixelFlux.push(pixel === targetY * width + targetX
        ? targetFlux + row * 0.01
        : backgroundValue);
    }
    for (const value of pixelFlux) {
      table.writeFloatBE(value, offset);
      offset += 4;
    }
    for (let pixel = 0; pixel < pixelCount; pixel += 1) {
      table.writeFloatBE(pixel === targetY * width + targetX ? 2 : 1, offset);
      offset += 4;
    }
    table.writeInt32BE(row === badQualityRow ? 1 : 0, offset);
    offset += 4;

    if (includePipelineBackground) {
      for (let pixel = 0; pixel < pixelCount; pixel += 1) {
        table.writeFloatBE(2, offset);
        offset += 4;
      }
      for (let pixel = 0; pixel < pixelCount; pixel += 1) {
        table.writeFloatBE(0.5, offset);
        offset += 4;
      }
    }
  }

  const apertureCards = [
    ["XTENSION", "IMAGE"], ["BITPIX", 32], ["NAXIS", 2],
    ["NAXIS1", width], ["NAXIS2", height], ["PCOUNT", 0], ["GCOUNT", 1],
    ["EXTNAME", "APERTURE"]
  ];
  if (includeWcs) {
    apertureCards.push(
      ["CTYPE1", "RA---TAN"], ["CTYPE2", "DEC--TAN"],
      ["CUNIT1", "deg"], ["CUNIT2", "deg"],
      ["CRVAL1", 120], ["CRVAL2", -20],
      ["CRPIX1", targetX + 1], ["CRPIX2", targetY + 1],
      ["CD1_1", -0.0055555556], ["CD1_2", 0],
      ["CD2_1", 0], ["CD2_2", 0.0055555556]
    );
  }
  const apertureHeader = header(apertureCards);
  const apertureData = Buffer.alloc(pixelCount * 4);
  maskValues.forEach((value, index) => apertureData.writeInt32BE(value, index * 4));
  return Buffer.concat([primary, tableHeader, pad(table), apertureHeader, pad(apertureData)]);
}

test("TESSCut dense availability mask is not mistaken for a stellar source aperture", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits()), {
    targetCoordinates: { ra: 120, dec: -20 },
    apertureRadiusPixels: 0.6,
    excludeFlagged: false
  });
  assert.equal(result.points.length, 13);
  assert.ok(Math.abs(result.points[0].flux - 90) < 1e-5);
  assert.ok(result.points[0].error > 2 && result.points[0].error < 2.1);
  assert.equal(result.metadata.apertureMethod, "WCS-centred circular aperture");
  assert.equal(result.metadata.aperturePixelCount, 1);
  assert.equal(result.metadata.backgroundApplied, true);
  assert.equal(result.metadata.backgroundMethod, "per-cadence median of off-aperture pixels");
  assert.equal(result.metadata.backgroundPixelCount, 24);
  assert.equal(result.metadata.targetPixelX, 2);
  assert.equal(result.metadata.targetPixelY, 2);
  assert.equal(result.metadata.mission, "TESS");
  assert.equal(result.metadata.object, "TIC 261105201");
  assert.equal(result.metadata.sector, 1);
  assert.equal(result.metadata.timeSystem, "TDB");
});

test("TESSCut explicit sparse APERTURE mask remains supported", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits({
    width: 3,
    height: 3,
    targetX: 1,
    targetY: 1,
    apertureValues: [1,0,0,0,1,0,0,0,1]
  })), {
    apertureMode: "mask",
    backgroundMode: "none",
    excludeFlagged: false
  });
  assert.equal(result.points.length, 13);
  assert.ok(Math.abs(result.points[0].flux - 120) < 1e-5);
  assert.equal(result.metadata.apertureMethod, "TESSCut APERTURE mask");
  assert.equal(result.metadata.aperturePixelCount, 3);
  assert.equal(result.metadata.backgroundApplied, false);
});

test("TESSCut empty APERTURE mask falls back to a WCS-centred target aperture", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits({
    apertureValues: Array(25).fill(0)
  })), {
    targetCoordinates: { ra: 120, dec: -20 },
    apertureRadiusPixels: 0.6
  });
  assert.ok(Math.abs(result.points[0].flux - 90) < 1e-5);
  assert.equal(result.metadata.apertureMethod, "WCS-centred circular aperture");
  assert.equal(result.metadata.aperturePixelCount, 1);
});

test("TESSCut WCS applies rotated CD matrices and RA wrap safely", () => {
  const bytes = makeFits();
  const headerBytes = Buffer.from(bytes);
  const text = headerBytes.toString("ascii");
  const original = card("CD1_2", 0);
  const replacement = card("CD1_2", 0.001);
  const offset = text.indexOf(original);
  assert.notEqual(offset, -1);
  headerBytes.write(replacement, offset, "ascii");
  const result = parseTessCutLightCurve(toArrayBuffer(headerBytes), {
    targetCoordinates: { ra: 120, dec: -20 },
    apertureRadiusPixels: 1.5
  });
  assert.ok(result.metadata.targetPixelX !== null);
  assert.ok(result.metadata.targetPixelY !== null);
  assert.ok(Number.isFinite(result.points[0].flux));
});

test("TESSCut background uncertainty is propagated in quadrature", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits()), {
    targetCoordinates: { ra: 120, dec: -20 },
    apertureRadiusPixels: 0.6
  });
  const sourceError = 2;
  assert.ok(result.points[0].error > sourceError);
});

test("TESSCut can use per-pixel FLUX_BKG and FLUX_BKG_ERR when explicitly requested", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits()), {
    targetCoordinates: { ra: 120, dec: -20 },
    apertureRadiusPixels: 0.6,
    backgroundMode: "pipeline",
    excludeFlagged: false
  });
  assert.ok(Math.abs(result.points[0].flux - 98) < 1e-5);
  assert.ok(Math.abs(result.points[0].error - Math.sqrt(4 + 0.25)) < 1e-5);
  assert.equal(result.metadata.backgroundMethod, "FLUX_BKG pixel model");
});

test("TESSCut rejects missing pipeline-background columns when pipeline mode is selected", () => {
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({ includePipelineBackground: false })), {
      targetCoordinates: { ra: 120, dec: -20 },
      apertureRadiusPixels: 0.6,
      backgroundMode: "pipeline"
    }),
    /requires FLUX_BKG and FLUX_BKG_ERR/
  );
});

test("TESSCut applies QUALITY filtering and drops invalid cadence times", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits({ badTimeRow: 4 })), {
    targetCoordinates: { ra: 120, dec: -20 },
    apertureRadiusPixels: 0.6
  });
  assert.equal(result.points.length, 11);
  assert.equal(result.metadata.rejectedQualityCount, 1);
  assert.equal(result.metadata.rejectedInvalidCount, 1);
  assert.ok(result.points.every((point) => point.quality === 0));
});

test("TESSCut rejects dense all-pixel masks without usable WCS coordinates", () => {
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({ includeWcs: false }))),
    /RA---TAN \/ DEC--TAN WCS axes/
  );
});

test("TESSCut rejects target coordinates outside the downloaded cutout", () => {
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits()), {
      targetCoordinates: { ra: 120.2, dec: -20 },
      apertureRadiusPixels: 0.6
    }),
    /falls outside the downloaded TESSCut image/
  );
});

test("TESSCut rejects cutouts too small to estimate the requested local background", () => {
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({
      width: 1,
      height: 1,
      targetX: 0,
      targetY: 0
    })), {
      targetCoordinates: { ra: 120, dec: -20 },
      apertureRadiusPixels: 0.6
    }),
    /requires at least three pixels outside/
  );
});

test("TESSCut parser rejects a mismatch between FLUX vector and aperture dimensions", () => {
  const complete = makeFits();
  const altered = Buffer.from(complete);
  const oldCard = card("NAXIS1", 25);
  const newCard = card("NAXIS1", 4);
  const apertureHeaderOffset = altered.lastIndexOf(oldCard);
  assert.notEqual(apertureHeaderOffset, -1, "APERTURE image width card must be present");
  altered.write(newCard, apertureHeaderOffset, "ascii");
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(altered), {
      targetCoordinates: { ra: 120, dec: -20 }
    }),
    /FLUX vector length does not match/
  );
});

test("TESSCut parser rejects non-FITS and undersampled products", () => {
  assert.throws(() => parseTessCutLightCurve(new ArrayBuffer(100)), /not a valid TESSCut FITS/);
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({ rows: 9 })), {
      targetCoordinates: { ra: 120, dec: -20 },
      apertureRadiusPixels: 0.6
    }),
    /fewer than 10 usable cadences/
  );
});
