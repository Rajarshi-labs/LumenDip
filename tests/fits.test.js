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


function makeScaledTimeFits() {
  const primary = makeHeader([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true], ["BJDREFI", 2457000]
  ]);
  const count = 12;
  const rowLength = 16;
  const extension = makeHeader([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2], ["NAXIS1", rowLength],
    ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1], ["TFIELDS", 4], ["EXTNAME", "LIGHTCURVE"],
    ["TIMEUNIT", "s"], ["TIMEZERO", 30],
    ["TTYPE1", "TIME"], ["TFORM1", "1J"], ["TSCAL1", 2], ["TZERO1", 10], ["TNULL1", -999],
    ["TTYPE2", "PDCSAP_FLUX"], ["TFORM2", "1J"], ["TSCAL2", 0.5], ["TZERO2", 100],
    ["TTYPE3", "PDCSAP_FLUX_ERR"], ["TFORM3", "1E"], ["TSCAL3", 0.0005],
    ["TTYPE4", "QUALITY"], ["TFORM4", "1J"]
  ]);
  const dataLength = Math.ceil(count * rowLength / 2880) * 2880;
  const buffer = new ArrayBuffer(primary.length + extension.length + dataLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(primary, 0);
  bytes.set(extension, primary.length);
  const view = new DataView(buffer);
  const dataStart = primary.length + extension.length;
  for (let row = 0; row < count; row += 1) {
    const offset = dataStart + row * rowLength;
    view.setInt32(offset, row === 2 ? -999 : row * 30, false);
    view.setInt32(offset + 4, 2, false);
    view.setFloat32(offset + 8, 2, false);
    view.setInt32(offset + 12, 0, false);
  }
  return buffer;
}

function makeAuxiliaryColumnsFits(timeUnit = "d") {
  const primary = makeHeader([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true], ["BJDREFI", 2457000]
  ]);
  const count = 12;
  const rowLength = 36;
  const extension = makeHeader([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2], ["NAXIS1", rowLength],
    ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1], ["TFIELDS", 6], ["EXTNAME", "LIGHTCURVE"],
    ["TTYPE1", "CHANNEL_NAME"], ["TFORM1", "4A"],
    ["TTYPE2", "TIME"], ["TFORM2", "1D"], ["TUNIT2", timeUnit],
    ["TTYPE3", "AUX_VECTOR"], ["TFORM3", "3E"],
    ["TTYPE4", "PDCSAP_FLUX"], ["TFORM4", "1E"],
    ["TTYPE5", "PDCSAP_FLUX_ERR"], ["TFORM5", "1E"],
    ["TTYPE6", "SAP_QUALITY"], ["TFORM6", "1J"]
  ]);
  const dataLength = Math.ceil(count * rowLength / 2880) * 2880;
  const buffer = new ArrayBuffer(primary.length + extension.length + dataLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(primary, 0);
  bytes.set(extension, primary.length);
  const view = new DataView(buffer);
  const dataStart = primary.length + extension.length;
  for (let row = 0; row < count; row += 1) {
    const offset = dataStart + row * rowLength;
    bytes.set(new TextEncoder().encode("TARG"), offset);
    view.setFloat64(offset + 4, row * 0.02, false);
    view.setFloat32(offset + 12, 1, false);
    view.setFloat32(offset + 16, 2, false);
    view.setFloat32(offset + 20, 3, false);
    view.setFloat32(offset + 24, 1 - (row === 5 ? 0.01 : 0), false);
    view.setFloat32(offset + 28, 0.001, false);
    view.setInt32(offset + 32, 0, false);
  }
  return buffer;
}

function makeMjdReferenceFits() {
  const primary = makeHeader([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true],
    ["MJDREFI", 56999], ["MJDREFF", 0.5], ["TIMESYS", "UTC"]
  ]);
  const count = 12;
  const rowLength = 20;
  const extension = makeHeader([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2], ["NAXIS1", rowLength],
    ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1], ["TFIELDS", 4],
    ["TIMEUNIT", "d"], ["TIMEZERO", 0],
    ["TTYPE1", "TIME"], ["TFORM1", "1D"], ["TUNIT1", "s"],
    ["TTYPE2", "PDCSAP_FLUX"], ["TFORM2", "1E"],
    ["TTYPE3", "PDCSAP_FLUX_ERR"], ["TFORM3", "1E"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "1J"]
  ]);
  const dataLength = Math.ceil(count * rowLength / 2880) * 2880;
  const buffer = new ArrayBuffer(primary.length + extension.length + dataLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(primary, 0);
  bytes.set(extension, primary.length);
  const view = new DataView(buffer);
  const dataStart = primary.length + extension.length;
  for (let row = 0; row < count; row += 1) {
    const offset = dataStart + row * rowLength;
    view.setFloat64(offset, row * 86400, false);
    view.setFloat32(offset + 8, 1, false);
    view.setFloat32(offset + 12, 0.001, false);
    view.setInt32(offset + 16, 0, false);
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

test("applies FITS column scaling, integer nulls and TIMEZERO before converting time units", () => {
  const parsed = parseFitsLightCurve(makeScaledTimeFits(), { excludeFlagged: false });
  assert.equal(parsed.points.length, 11);
  assert.equal(parsed.metadata.rejectedInvalidCount, 1);
  assert.equal(parsed.metadata.timeReferenceKind, "BJD");
  assert.equal(parsed.metadata.timeUnit, "BJD days");
  assert.ok(Math.abs(parsed.points[0].time - (2457000 + 40 / 86400)) < 1e-10);
  assert.ok(Math.abs(parsed.points[1].time - (2457000 + 100 / 86400)) < 1e-10);
  assert.ok(Math.abs(parsed.points[2].time - (2457000 + 220 / 86400)) < 1e-10);
  assert.equal(parsed.points[0].flux, 101);
  assert.ok(Math.abs(parsed.points[0].error - 0.001) < 1e-9);
});

test("skips unrelated text and vector columns while reading scalar photometry fields", () => {
  const parsed = parseFitsLightCurve(makeAuxiliaryColumnsFits(), { excludeFlagged: false });
  assert.equal(parsed.points.length, 12);
  assert.equal(parsed.points[0].time, 2457000);
  assert.equal(parsed.points[0].flux, 1);
  assert.equal(parsed.metadata.fluxColumn, "PDCSAP_FLUX");
});

test("accepts TESS descriptive BJD offset labels with an explicit days suffix", () => {
  const parsed = parseFitsLightCurve(
    makeAuxiliaryColumnsFits("BJD - 2457000, days"),
    { excludeFlagged: false }
  );
  assert.equal(parsed.points.length, 12);
  assert.equal(parsed.metadata.timeReferenceKind, "BJD");
  assert.equal(parsed.metadata.timeUnit, "BJD days");
  assert.equal(parsed.points[0].time, 2457000);
  assert.ok(Math.abs(parsed.points[5].time - (2457000 + 0.1)) < 1e-10);
});

test("rejects a descriptive BJD day label that disagrees with the FITS reference", () => {
  assert.throws(
    () => parseFitsLightCurve(makeAuxiliaryColumnsFits("BJD - 2454833, days"), { excludeFlagged: false }),
    /FITS TIME column label and BJD reference disagree/
  );
});

test("honors TUNIT on the TIME column and MJDREF integer/fractional offsets", () => {
  const parsed = parseFitsLightCurve(makeMjdReferenceFits(), { excludeFlagged: false });
  assert.equal(parsed.points.length, 12);
  assert.equal(parsed.metadata.timeReferenceKind, "MJD");
  assert.equal(parsed.metadata.timeUnit, "JD days (from MJDREF)");
  assert.equal(parsed.metadata.timeSystem, "UTC");
  assert.equal(parsed.metadata.timeSystemConversionRequired, true);
  assert.match(parsed.metadata.timeSystemWarning, /not converted to TDB/);
  assert.ok(Math.abs(parsed.points[0].time - 2457000) < 1e-10);
  assert.ok(Math.abs(parsed.points[1].time - 2457001) < 1e-10);
});

test("rejects a FITS file whose binary-table data block is truncated", () => {
  const complete = makeTestFits();
  const truncated = complete.slice(0, complete.byteLength - 2880);
  assert.throws(() => parseFitsLightCurve(truncated, { excludeFlagged: false }), /Truncated FITS file/);
});

test("FITS parser rejects a light-curve table above the configured row cap", () => {
  assert.throws(
    () => parseFitsLightCurve(makeTestFits(), { maxRows: 10 }),
    /configured row limit of 10/
  );
});

function makeUnsafe64BitFits() {
  const primary = makeHeader([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true], ["BJDREFI", 2457000]
  ]);
  const count = 12;
  const rowLength = 24;
  const extension = makeHeader([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2], ["NAXIS1", rowLength],
    ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1], ["TFIELDS", 4],
    ["TTYPE1", "TIME"], ["TFORM1", "1K"],
    ["TTYPE2", "PDCSAP_FLUX"], ["TFORM2", "1D"],
    ["TTYPE3", "PDCSAP_FLUX_ERR"], ["TFORM3", "1E"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "1J"]
  ]);
  const dataLength = Math.ceil(count * rowLength / 2880) * 2880;
  const buffer = new ArrayBuffer(primary.length + extension.length + dataLength);
  new Uint8Array(buffer).set(primary, 0);
  new Uint8Array(buffer).set(extension, primary.length);
  const view = new DataView(buffer);
  const dataStart = primary.length + extension.length;
  for (let row = 0; row < count; row += 1) {
    const offset = dataStart + row * rowLength;
    view.setBigInt64(offset, BigInt(Number.MAX_SAFE_INTEGER) + 1n + BigInt(row), false);
    view.setFloat64(offset + 8, 1, false);
    view.setFloat32(offset + 16, 0.001, false);
    view.setInt32(offset + 20, 0, false);
  }
  return buffer;
}

test("rejects 64-bit FITS integer values that cannot be represented exactly", () => {
  assert.throws(
    () => parseFitsLightCurve(makeUnsafe64BitFits(), { excludeFlagged: false }),
    /exceeds JavaScript's safe integer precision/
  );
});
