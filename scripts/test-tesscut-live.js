import assert from "node:assert/strict";
import {
  searchTessCutSectors,
  downloadTessCutCutout
} from "../js/tesscut.js";
import { parseTessCutLightCurve } from "../js/fits.js";

// This public STScI notebook target has documented TESS coverage in Sector 1.
// Keep the cutout modest (20x20) to make the live check fast and rate-limit friendly.
const target = {
  name: "Pi Mensae (TIC 261136679)",
  ra: 84.2911879979852,
  dec: -80.4691197969941,
  sector: 1
};

const sectors = await searchTessCutSectors(target.ra, target.dec, undefined, {
  timeoutMs: 45_000
});
assert.ok(
  sectors.some((item) => item.sector === target.sector),
  "MAST TESSCut did not report the documented Pi Mensae Sector 1 coverage."
);

const cutout = await downloadTessCutCutout(
  target.ra,
  target.dec,
  target.sector,
  undefined,
  { size: 20, timeoutMs: 90_000, maxBytes: 100 * 1024 * 1024 }
);
assert.ok(cutout.files.length > 0, "MAST TESSCut returned no FITS files.");

const parsed = [];
for (const file of cutout.files) {
  const result = parseTessCutLightCurve(file.buffer, {
    targetCoordinates: { ra: target.ra, dec: target.dec },
    apertureMode: "wcs",
    apertureRadiusPixels: 1.5,
    backgroundMode: "median",
    excludeFlagged: true,
    fileName: file.name
  });
  assert.ok(result.points.length >= 10, file.name + " produced fewer than 10 usable cadences.");
  assert.ok(result.points.every((point) =>
    Number.isFinite(point.time) && Number.isFinite(point.flux) && point.flux > 0
  ), file.name + " produced invalid time or background-subtracted flux values.");
  assert.ok(result.metadata.aperturePixelCount > 0, file.name + " produced an empty source aperture.");
  assert.ok(result.metadata.backgroundApplied, file.name + " did not apply local background subtraction.");
  assert.ok(result.metadata.backgroundPixelCount >= 3, file.name + " did not use enough background pixels.");
  assert.equal(result.metadata.apertureMethod, "WCS-centred circular aperture");
  parsed.push({
    filename: file.name,
    sector: result.metadata.sector,
    dimensions: result.metadata.cutoutWidth + "x" + result.metadata.cutoutHeight,
    cadences: result.points.length,
    aperturePixels: result.metadata.aperturePixelCount,
    backgroundPixels: result.metadata.backgroundPixelCount,
    fluxColumn: result.metadata.fluxColumn,
    timeSystem: result.metadata.timeSystem
  });
}

assert.ok(parsed.length > 0, "No downloaded TESSCut file was parsed.");
process.stdout.write(JSON.stringify({
  status: "PASS",
  source: "Live anonymous MAST TESSCut",
  target: target.name,
  ra: target.ra,
  dec: target.dec,
  sector: target.sector,
  parsedProducts: parsed
}, null, 2) + "\n");
