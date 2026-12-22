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
function header(cards) {
  const values = [...cards.map(([key, value]) => card(key, value)), "END".padEnd(80, " ")];
  const raw = values.join("");
  return pad(Buffer.from(raw, "ascii"));
}
function pad(bytes) {
  const length = Math.ceil(bytes.length / BLOCK) * BLOCK;
  const output = Buffer.alloc(length, 0x20);
  bytes.copy(output);
  return output;
}
function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
function makeFits({ rows = 13, badTimeRow = -1, badQualityRow = 3, apertureValues = [1,0,0,0,1,0,0,0,1], fluxRepeat = 9 } = {}) {
  const rowBytes = 8 + fluxRepeat * 4 + fluxRepeat * 4 + 4;
  const primary = header([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true],
    ["TELESCOP", "TESS"], ["OBJECT", "TIC 123456789"], ["SECTOR", 7]
  ]);
  const tableHeader = header([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2],
    ["NAXIS1", rowBytes], ["NAXIS2", rows], ["PCOUNT", 0], ["GCOUNT", 1],
    ["TFIELDS", 4], ["EXTNAME", "PIXELS"],
    ["TTYPE1", "TIME"], ["TFORM1", "D"], ["TUNIT1", "BJD - 2457000, days"],
    ["TTYPE2", "FLUX"], ["TFORM2", fluxRepeat + "E"], ["TDIM2", "(3,3)"],
    ["TTYPE3", "FLUX_ERR"], ["TFORM3", fluxRepeat + "E"], ["TDIM3", "(3,3)"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "J"],
    ["BJDREFI", 2457000], ["BJDREFF", 0], ["TIMESYS", "TDB"]
  ]);
  const table = Buffer.alloc(rowBytes * rows);
  for (let row = 0; row < rows; row += 1) {
    let offset = row * rowBytes;
    const time = row === badTimeRow ? NaN : 1325 + row * 0.02;
    table.writeDoubleBE(time, offset);
    offset += 8;
    for (let pixel = 0; pixel < fluxRepeat; pixel += 1) {
      table.writeFloatBE(pixel + 1 + row * 0.01, offset);
      offset += 4;
    }
    for (let pixel = 0; pixel < fluxRepeat; pixel += 1) {
      table.writeFloatBE(0.1, offset);
      offset += 4;
    }
    table.writeInt32BE(row === badQualityRow ? 1 : 0, offset);
  }
  const apertureHeader = header([
    ["XTENSION", "IMAGE"], ["BITPIX", 32], ["NAXIS", 2],
    ["NAXIS1", 3], ["NAXIS2", 3], ["PCOUNT", 0], ["GCOUNT", 1],
    ["EXTNAME", "APERTURE"]
  ]);
  const apertureData = Buffer.alloc(36);
  apertureValues.forEach((value, index) => apertureData.writeInt32BE(value, index * 4));
  return Buffer.concat([primary, tableHeader, pad(table), apertureHeader, pad(apertureData)]);
}

test("TESSCut parser sums only APERTURE=1 pixels and combines pixel uncertainties", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits()), { excludeFlagged: false });
  assert.equal(result.points.length, 13);
  assert.equal(result.points[0].flux, 15);
  assert.ok(Math.abs(result.points[0].error - Math.sqrt(3) * 0.1) < 1e-6);
  assert.equal(result.points[0].time, 2458325);
  assert.equal(result.metadata.mission, "TESS");
  assert.equal(result.metadata.object, "TIC 123456789");
  assert.equal(result.metadata.sector, 7);
  assert.equal(result.metadata.cutoutWidth, 3);
  assert.equal(result.metadata.cutoutHeight, 3);
  assert.equal(result.metadata.aperturePixelCount, 3);
  assert.equal(result.metadata.cutoutPixelCount, 9);
  assert.equal(result.metadata.timeSystem, "TDB");
});

test("TESSCut parser applies QUALITY filtering and drops invalid cadence times", () => {
  const result = parseTessCutLightCurve(toArrayBuffer(makeFits({ badTimeRow: 4 })), { excludeFlagged: true });
  assert.equal(result.points.length, 11);
  assert.equal(result.metadata.rejectedQualityCount, 1);
  assert.equal(result.metadata.rejectedInvalidCount, 1);
  assert.ok(result.points.every((point) => point.quality === 0));
});

test("TESSCut parser rejects files with no aperture pixels", () => {
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({ apertureValues: Array(9).fill(0) }))),
    /no pixels marked for photometry/
  );
});

test("TESSCut parser rejects a mismatch between FLUX vector and aperture dimensions", () => {
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({ fluxRepeat: 8 }))),
    /FLUX vector length does not match/
  );
});

test("TESSCut parser rejects non-FITS and undersampled products", () => {
  assert.throws(() => parseTessCutLightCurve(new ArrayBuffer(100)), /not a valid TESSCut FITS/);
  assert.throws(
    () => parseTessCutLightCurve(toArrayBuffer(makeFits({ rows: 9 })), { excludeFlagged: false }),
    /fewer than 10 usable cadences/
  );
});
