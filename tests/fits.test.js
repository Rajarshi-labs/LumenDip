import test from "node:test";
import assert from "node:assert/strict";
import { parseFitsLightCurve } from "../js/fits.js";

function makeCard(key, value) {
  let encoded = value;
  if (typeof value === "string") encoded = "'" + value + "'";
  return (key.padEnd(8) + "= " + String(encoded).padEnd(70)).slice(0, 80);
}
function makeHeader(cards) {
  const text = cards.map(([key, value]) => makeCard(key, value)).concat(["END".padEnd(80)]).join("");
  const padded = text.padEnd(Math.ceil(text.length / 2880) * 2880, " ");
  return new TextEncoder().encode(padded);
}
function makeTestFits(includeImageExtension = false) {
  const primary = makeHeader([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true], ["BJDREFI", 2457000]
  ]);
  const count = 12;
  const rowLength = 20;
  const imageExtension = includeImageExtension ? makeHeader([
    ["XTENSION", "IMAGE"], ["BITPIX", -32], ["NAXIS", 2], ["NAXIS1", 1000],
    ["NAXIS2", 1000], ["PCOUNT", 0], ["GCOUNT", 1]
  ]) : null;
  const imageBytes = includeImageExtension ? new Uint8Array(Math.ceil(4_000_000 / 2880) * 2880) : null;
  const extension = makeHeader([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2], ["NAXIS1", rowLength],
    ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1], ["TFIELDS", 4], ["EXTNAME", "LIGHTCURVE"],
    ["TTYPE1", "TIME"], ["TFORM1", "1D"],
    ["TTYPE2", "PDCSAP_FLUX"], ["TFORM2", "1E"],
    ["TTYPE3", "PDCSAP_FLUX_ERR"], ["TFORM3", "1E"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "1J"]
  ]);
  const dataLength = Math.ceil(count * rowLength / 2880) * 2880;
  const buffer = new ArrayBuffer(primary.length + (imageExtension ? imageExtension.length + imageBytes.length : 0) + extension.length + dataLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(primary, 0);
  let extensionStart = primary.length;
  if (imageExtension) {
    bytes.set(imageExtension, extensionStart);
    extensionStart += imageExtension.length;
    bytes.set(imageBytes, extensionStart);
    extensionStart += imageBytes.length;
  }
  bytes.set(extension, extensionStart);
  const view = new DataView(buffer);
  const dataStart = extensionStart + extension.length;
  for (let row = 0; row < count; row += 1) {
    const offset = dataStart + row * rowLength;
    view.setFloat64(offset, row * 0.02, false);
    view.setFloat32(offset + 8, row === 5 ? 0.98 : 1.0, false);
    view.setFloat32(offset + 12, 0.001, false);
    view.setInt32(offset + 16, row === 5 || row === 9 ? 1 : 0, false);
  }
  return buffer;
}

test("reads Kepler/TESS-style binary-table FITS light curves and BJD reference", () => {
  const parsed = parseFitsLightCurve(makeTestFits(), { excludeFlagged: false, fileName: "test.fits" });
  assert.equal(parsed.points.length, 12);
  assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
  assert.equal(parsed.metadata.qualityColumnPresent, true);
  assert.equal(parsed.points[0].time, 2457000);
  assert.equal(parsed.points[5].quality, 1);
  assert.ok(Math.abs(parsed.points[5].error - 0.001) < 1e-8);
});

test("FITS parser can conservatively discard non-zero quality flags", () => {
  const parsed = parseFitsLightCurve(makeTestFits(), { excludeFlagged: true });
  assert.equal(parsed.points.length, 10);
  assert.equal(parsed.metadata.rejectedQualityCount, 2);
  assert.ok(parsed.points.every((point) => point.quality === 0));
});

test("rejects a non-FITS binary payload with a useful error", () => {
  assert.throws(() => parseFitsLightCurve(new ArrayBuffer(20)), /valid FITS/);
});


test("skips a padded float IMAGE extension before the light-curve binary table", () => {
  const parsed = parseFitsLightCurve(makeTestFits(true), { excludeFlagged: false });
  assert.equal(parsed.points.length, 12);
  assert.equal(parsed.points[0].time, 2457000);
  assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
});
