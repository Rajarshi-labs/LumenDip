import { test, expect } from "@playwright/test";
import { Buffer } from "node:buffer";

function makeFitsBuffer() {
  const card = (key, value) => {
    const encoded = typeof value === "string" ? "'" + value + "'" : String(value);
    return (key.padEnd(8) + "= " + encoded.padEnd(70)).slice(0, 80);
  };
  const header = (cards) => {
    const text = [...cards.map(([key, value]) => card(key, value)), "END".padEnd(80)].join("");
    return Buffer.from(text.padEnd(Math.ceil(text.length / 2880) * 2880, " "), "ascii");
  };
  const primary = header([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true], ["BJDREFI", 2457000]
  ]);
  const count = 12, rowLength = 20;
  const extension = header([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2], ["NAXIS1", rowLength],
    ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1], ["TFIELDS", 4], ["EXTNAME", "LIGHTCURVE"],
    ["TTYPE1", "TIME"], ["TFORM1", "1D"],
    ["TTYPE2", "PDCSAP_FLUX"], ["TFORM2", "1E"],
    ["TTYPE3", "PDCSAP_FLUX_ERR"], ["TFORM3", "1E"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "1J"]
  ]);
  const data = Buffer.alloc(Math.ceil(count * rowLength / 2880) * 2880);
  for (let row = 0; row < count; row += 1) {
    const offset = row * rowLength;
    data.writeDoubleBE(row * 0.02, offset);
    data.writeFloatBE(row === 5 ? 0.98 : 1.0, offset + 8);
    data.writeFloatBE(0.001, offset + 12);
    data.writeInt32BE(row === 5 || row === 9 ? 1 : 0, offset + 16);
  }
  return Buffer.concat([primary, extension, data]);
}


function makeTessCutFitsBuffer() {
  const card = (key, value) => {
    const encoded = typeof value === "string" ? "'" + value + "'" : String(value);
    return (key.padEnd(8) + "= " + encoded.padEnd(70)).slice(0, 80);
  };
  const header = (cards) => {
    const raw = [...cards.map(([key, value]) => card(key, value)), "END".padEnd(80)].join("");
    return Buffer.from(raw.padEnd(Math.ceil(raw.length / 2880) * 2880, " "), "ascii");
  };
  const count = 40;
  const width = 5;
  const height = 5;
  const pixels = width * height;
  const rowBytes = 8 + pixels * 4 + pixels * 4 + 4;
  const primary = header([
    ["SIMPLE", true], ["BITPIX", 8], ["NAXIS", 0], ["EXTEND", true],
    ["TELESCOP", "TESS"], ["OBJECT", "TIC 123456"], ["SECTOR", 1],
    ["BJDREFI", 2457000], ["TIMESYS", "TDB"]
  ]);
  const tableHeader = header([
    ["XTENSION", "BINTABLE"], ["BITPIX", 8], ["NAXIS", 2],
    ["NAXIS1", rowBytes], ["NAXIS2", count], ["PCOUNT", 0], ["GCOUNT", 1],
    ["TFIELDS", 4], ["EXTNAME", "PIXELS"],
    ["TTYPE1", "TIME"], ["TFORM1", "1D"], ["TUNIT1", "d"],
    ["TTYPE2", "FLUX"], ["TFORM2", pixels + "E"], ["TDIM2", "(" + width + "," + height + ")"],
    ["TTYPE3", "FLUX_ERR"], ["TFORM3", pixels + "E"], ["TDIM3", "(" + width + "," + height + ")"],
    ["TTYPE4", "QUALITY"], ["TFORM4", "1J"]
  ]);
  const table = Buffer.alloc(count * rowBytes);
  for (let row = 0; row < count; row += 1) {
    const offset = row * rowBytes;
    table.writeDoubleBE(row * 0.02, offset);
    let fluxOffset = offset + 8;
    for (let pixel = 0; pixel < pixels; pixel += 1) {
      const value = pixel === 12 ? 100 - (row % 20 >= 8 && row % 20 <= 10 ? 5 : 0) : 10;
      table.writeFloatBE(value, fluxOffset);
      fluxOffset += 4;
    }
    let errorOffset = offset + 8 + pixels * 4;
    for (let pixel = 0; pixel < pixels; pixel += 1) {
      table.writeFloatBE(pixel === 12 ? 2 : 1, errorOffset);
      errorOffset += 4;
    }
    table.writeInt32BE(0, offset + rowBytes - 4);
  }
  const apertureHeader = header([
    ["XTENSION", "IMAGE"], ["BITPIX", 32], ["NAXIS", 2],
    ["NAXIS1", width], ["NAXIS2", height], ["PCOUNT", 0], ["GCOUNT", 1],
    ["EXTNAME", "APERTURE"],
    ["CTYPE1", "RA---TAN"], ["CTYPE2", "DEC--TAN"],
    ["CUNIT1", "deg"], ["CUNIT2", "deg"],
    ["CRVAL1", 120], ["CRVAL2", -20],
    ["CRPIX1", 3], ["CRPIX2", 3],
    ["CD1_1", -0.0055555556], ["CD1_2", 0],
    ["CD2_1", 0], ["CD2_2", 0.0055555556]
  ]);
  const apertureData = Buffer.alloc(pixels * 4);
  for (let pixel = 0; pixel < pixels; pixel += 1) apertureData.writeInt32BE(1, pixel * 4);
  const pad = (buffer) => {
    const output = Buffer.alloc(Math.ceil(buffer.length / 2880) * 2880);
    buffer.copy(output);
    return output;
  };
  return Buffer.concat([primary, tableHeader, pad(table), apertureHeader, pad(apertureData)]);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZipBuffer(fileName, payload) {
  const name = Buffer.from(fileName, "utf8");
  const raw = Buffer.from(payload);
  const checksum = crc32(raw);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(raw.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(raw.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);

  const centralOffset = local.length + raw.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, raw, central, eocd]);
}

test("loads the analysis workspace and its local assets", async ({ page }) => {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/");
  await expect(page).toHaveTitle(/LumenDip.*Exoplanet Transit Analysis/);
  await expect(page.getByRole("heading", { name: /Find the worlds/ })).toBeVisible();
  await expect(page.locator("#workspace")).toBeVisible();
  await expect(page.locator("#light-curve")).toBeVisible();
  await expect(pageErrors).toEqual([]);
});

test("demo dataset runs in the worker and populates period analysis", async ({ page }) => {
  // The moving-block bootstrap now evaluates 381 surrogates. CI runners can
  // vary materially in CPU speed, so wait for analysis completion rather than
  // using the suite-wide 12-second assertion timeout.
  test.setTimeout(90_000);
  await page.goto("/");
  await page.getByRole("button", { name: /LOAD SIMULATED DATA/ }).click();
  await expect(page.locator("#point-count")).toHaveText("1,251", { timeout: 45_000 });
  await expect(page.locator("#period")).not.toHaveText("Not constrained");
  await expect(page.locator("#result-detail")).toContainText(/moving-block residual bootstrap exceedance rate/i, { timeout: 45_000 });
  await expect(page.locator("#result-detail")).toContainText(/95% family-wise Wilson upper bound/i);
  await expect(page.locator("#result-detail")).toContainText(/381 total surrogates/);
  await expect(page.locator("#result-detail")).toContainText(/6-sample block/);
  await expect(page.locator("#result-detail")).toContainText(/stride 1/);
  await expect(page.locator("#result-detail")).toContainText(/Alias-aware period ranking/);
  await expect(page.locator("#result-detail")).toContainText(/observable transit windows/);
  await expect(page.locator("#phase-curve")).toBeVisible();
});

test("bundled Kepler-10 real-data benchmark loads and recovers its published period", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /LOAD REAL KEPLER-10 DATA/ }).click();
  await expect(page.locator("#dataset-name")).toHaveText("Kepler-10 Q6 · public MAST PDCSAP FITS");
  await expect(page.locator("#point-count")).toHaveText("3,805", { timeout: 15_000 });
  const recoveredPeriodText = await page.locator("#period").textContent();
  const recoveredPeriodDays = Number(String(recoveredPeriodText).replace(" d", ""));
  expect(Number.isFinite(recoveredPeriodDays)).toBe(true);
  expect(Math.abs(recoveredPeriodDays - 0.83749070) * 24 * 60).toBeLessThan(5);
  await expect(page.locator("#result-detail")).toContainText(/Known-target benchmark: Kepler-10 b/);
  await expect(page.locator("#result-detail")).toContainText(/preselected 0.75–0.95 d period range/);
  await expect(page.locator("#result-detail")).toContainText(/Candidate screening withheld/);
  await expect(page.locator("#status")).toContainText("Analysed 3,805 usable observations");
});
 
test("bundled Kepler-8 real-data benchmark loads and recovers its published period", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /LOAD REAL KEPLER-8 DATA/ }).click();
  await expect(page.locator("#dataset-name")).toHaveText("Kepler-8 Q1 · public MAST PDCSAP FITS");
  await expect(page.locator("#point-count")).toHaveText("1,452", { timeout: 15_000 });
  const recoveredPeriodText = await page.locator("#period").textContent();
  const recoveredPeriodDays = Number(String(recoveredPeriodText).replace(" d", ""));
  expect(Number.isFinite(recoveredPeriodDays)).toBe(true);
  expect(Math.abs(recoveredPeriodDays - 3.522498429) * 24 * 60).toBeLessThan(5);
  await expect(page.locator("#result-detail")).toContainText(/Known-target benchmark: Kepler-8 b/);
  await expect(page.locator("#result-detail")).toContainText(/Time reference: BJD days/);
  await expect(page.locator("#result-detail")).toContainText(/Declared time system: TDB/);
  await expect(page.locator("#result-detail")).toContainText(/preselected 3.3–3.75 d period range/);
  await expect(page.locator("#status")).toContainText("Analysed 1,452 usable observations");
});
 
test("a newer dataset request supersedes an in-flight real-data benchmark", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /LOAD REAL KEPLER-10 DATA/ }).click();
  await page.getByRole("button", { name: /LOAD REAL KEPLER-8 DATA/ }).click();
  await expect(page.locator("#dataset-name")).toHaveText("Kepler-8 Q1 · public MAST PDCSAP FITS");
  await expect(page.locator("#point-count")).toHaveText("1,452", { timeout: 15_000 });
  const recoveredPeriodText = await page.locator("#period").textContent();
  const recoveredPeriodDays = Number(String(recoveredPeriodText).replace(" d", ""));
  expect(Number.isFinite(recoveredPeriodDays)).toBe(true);
  expect(Math.abs(recoveredPeriodDays - 3.522498429) * 24 * 60).toBeLessThan(5);
  await expect(page.locator("#result-detail")).toContainText(/Kepler-8 b/);
  await expect(page.locator("#result-detail")).not.toContainText(/Kepler-10 b/);
});

test("manual CSV upload updates the dataset metrics", async ({ page }) => {
  await page.goto("/");
  const lines = ["time,relative_flux,flux_error"];
  for (let index = 0; index < 80; index += 1) {
    lines.push((index * 0.1).toFixed(2) + "," + (1 + (index % 7) * 0.0001).toFixed(6) + ",0.0002");
  }
  await page.locator("#file-input").setInputFiles({
    name: "manual-lightcurve.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(lines.join("\n"))
  });
  await expect(page.locator("#dataset-name")).toHaveText("manual-lightcurve.csv");
  await expect(page.locator("#point-count")).toHaveText("80");
  await expect(page.locator("#status")).toContainText("Analysed 80 usable observations");
});

test("NASA search cross-checks a KIC and imports a quality-filtered FITS product", async ({ page }) => {
  await page.route("https://mast.stsci.edu/api/v0/invoke", async (route) => {
    const request = JSON.parse(new URLSearchParams(route.request().postData() || "").get("request"));
    let data = [];
    if (request.service === "Mast.Caom.Filtered") {
      data = [{
        obsid: 123456,
        obs_collection: "Kepler",
        obs_id: "kplr011904151",
        target_name: "KIC 11904151",
        s_ra: 294.1769,
        s_dec: 50.2413,
        t_min: 0,
        t_max: 1,
        dataproduct_type: "timeseries"
      }];
    } else if (request.service === "Mast.Caom.Products") {
      data = [{
        productFilename: "kplr011904151_llc.fits",
        productSubGroupDescription: "LC",
        dataURI: "mast:TEST_LIGHTCURVE"
      }];
    } else if (request.service === "Mast.Catalogs.GaiaDR3.Cone") {
      data = [];
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ status: "COMPLETE", data })
    });
  });
  await page.route("https://mast.stsci.edu/api/v0.1/Download/file", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/fits",
      headers: { "access-control-allow-origin": "*" },
      body: makeFitsBuffer()
    });
  });
  await page.route("https://exoplanetarchive.ipac.caltech.edu/TAP/sync?**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify([{
        kepid: 11904151,
        kepoi_name: "K00001.01",
        koi_disposition: "CANDIDATE",
        koi_period: 3.4,
        koi_duration: 2.2,
        koi_depth: 900,
        koi_prad: 1.3
      }])
    });
  });

  await page.goto("/");
  await page.locator("#mast-target").fill("KIC 11904151");
  await page.locator("#mast-search").click();
  await expect(page.locator("#archive-reference")).toBeVisible();
  await expect(page.locator("#archive-reference")).toContainText("K00001.01");
  await expect(page.locator("#mast-results")).toContainText("KIC 11904151");
  await expect(page.locator("#tesscut-use-mast-coordinates")).toBeEnabled();
  await page.locator("#tesscut-use-mast-coordinates").click();
  await expect(page.locator("#tesscut-ra")).toHaveValue("294.176900");
  await expect(page.locator("#tesscut-dec")).toHaveValue("50.241300");
  await page.locator(".mast-result-button").click();
  await expect(page.locator("#dataset-name")).toHaveText("kplr011904151_llc.fits");
  await expect(page.locator("#point-count")).toHaveText("10");
  await expect(page.locator("#status")).toContainText("Excluded 2 non-zero QUALITY observations");
});

test("named target search resolves NASA aliases and enriches the target from Gaia DR3", async ({ page }) => {
  await page.route("https://mast.stsci.edu/api/v0/invoke", async (route) => {
    const request = JSON.parse(new URLSearchParams(route.request().postData() || "").get("request"));
    let data = [];
    if (request.service === "Mast.Caom.Filtered") {
      const targetFilter = request.params.filters.find((filter) => filter.paramName === "target_name");
      const targetPattern = targetFilter?.freeText || "";
      if (/kplr011904151|KIC 11904151/i.test(targetPattern)) {
        data = [{
          obsid: 654321,
          obs_collection: "Kepler",
          obs_id: "kplr011904151",
          target_name: "Kepler-10",
          s_ra: 294.1769,
          s_dec: 50.2413,
          t_min: 120,
          t_max: 150,
          dataproduct_type: "timeseries"
        }];
      }
    } else if (request.service === "Mast.Catalogs.GaiaDR3.Cone") {
      expect(request.params.ra).toBeCloseTo(294.1769, 6);
      expect(request.params.dec).toBeCloseTo(50.2413, 6);
      expect(request.params.radius).toBeCloseTo(5 / 3600, 9);
      data = [{
        source_id: "1234567890123456789",
        ra: 294.1769,
        dec: 50.2415,
        parallax: 8.2,
        parallax_error: 0.2,
        pmra: 4.5,
        pmdec: -2.1,
        phot_g_mean_mag: 10.4,
        phot_variable_flag: "NOT_AVAILABLE"
      }];
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ status: "COMPLETE", data })
    });
  });

  await page.route("https://exoplanetarchive.ipac.caltech.edu/cgi-bin/Lookup/nph-aliaslookup.py?**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({
        manifest: {
          requested_name: "Kepler-10 b",
          resolved_name: "Kepler-10 b",
          system_name: "Kepler-10",
          lookup_status: "OK",
          compilation_date: "2026-12-20"
        },
        system: {
          objects: {
            stellar_set: {
              stars: {
                "Kepler-10": {
                  alias_set: { aliases: ["KIC 11904151", "TIC 38846515"] }
                }
              }
            },
            planet_set: {
              planets: {
                "Kepler-10 b": {
                  alias_set: { default_name: "Kepler-10 b", aliases: ["KOI-72.01"] }
                }
              }
            }
          }
        }
      })
    });
  });

  await page.route("https://exoplanetarchive.ipac.caltech.edu/TAP/sync?**", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("query") || "";
    expect(query).toMatch(/from pscomppars/i);
    expect(query).toMatch(/hostname\s*=\s*'Kepler-10'/i);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify([{
        pl_name: "Kepler-10 b",
        hostname: "Kepler-10",
        discoverymethod: "Transit",
        pl_orbper: 0.837,
        pl_trandur: 1.8,
        pl_trandep: 0.015,
        pl_rade: 1.4,
        st_rad: 0.98,
        st_teff: 5700
      }])
    });
  });

  await page.goto("/");
  await page.locator("#mast-target").fill("Kepler-10 b");
  await page.locator("#mast-search").click();

  await expect(page.locator("#archive-reference")).toBeVisible();
  await expect(page.locator("#archive-reference")).toContainText("Resolved Kepler-10 b");
  await expect(page.locator("#archive-reference")).toContainText("KIC 11904151");
  await expect(page.locator("#archive-reference")).toContainText("Kepler-10 b · Transit");
  await expect(page.locator("#archive-reference")).toContainText("Gaia DR3 1234567890123456789");
  await expect(page.locator("#archive-reference")).toContainText("temperature 5700 K");
  await expect(page.locator("#archive-reference")).toContainText("parallax 8.200 mas");
  await expect(page.locator("#archive-reference")).toContainText("PM RA 4.50 mas/yr");
  await expect(page.locator("#mast-results")).toContainText("Kepler-10");
});


test("TESSCut workspace finds sectors, downloads a pixel FITS and hands its light curve to analysis", async ({ page }) => {
  const fits = makeTessCutFitsBuffer();
  const archive = makeZipBuffer(
    "tess-s0001-4-2_120.000000_-20.000000_20x20_astrocut.fits",
    fits
  );
  await page.route("https://mast.stsci.edu/tesscut/api/v0.1/sector?**", async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("ra")).toBe("120");
    expect(url.searchParams.get("dec")).toBe("-20");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({
        results: [
          { sectorName: "tess-s0001-4-2", sector: "0001", camera: "4", ccd: "2" },
          { sectorName: "tess-s0001-3-1", sector: "0001", camera: "3", ccd: "1" }
        ]
      })
    });
  });
  await page.route("https://mast.stsci.edu/tesscut/api/v0.1/astrocut?**", async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("sector")).toBe("1");
    expect(url.searchParams.get("x")).toBe("20");
    expect(url.searchParams.get("y")).toBe("20");
    await route.fulfill({
      status: 200,
      contentType: "application/zip",
      headers: { "access-control-allow-origin": "*" },
      body: archive
    });
  });

  await page.goto("/");
  await page.locator("#tesscut-ra").fill("120");
  await page.locator("#tesscut-dec").fill("-20");
  await page.locator("#tesscut-search").click();
  await expect(page.locator("#tesscut-sector-results")).toContainText("1 TESS sector found");
  await expect(page.locator(".tesscut-sector-button")).toHaveCount(1);
  await expect(page.locator(".tesscut-sector-button")).toContainText("Camera 4 / CCD 2");
  await expect(page.locator(".tesscut-sector-button")).toContainText("Camera 3 / CCD 1");

  await page.locator(".tesscut-sector-button").click();
  await expect(page.locator(".tesscut-product-button")).toHaveCount(1);
  await expect(page.locator("#tesscut-product-results")).toContainText("40 cadences");
  await expect(page.locator("#tesscut-product-results")).toContainText("WCS-centred circular aperture");

  await page.locator(".tesscut-product-button").click();
  await expect(page.locator("#dataset-name")).toContainText("TESS Sector 1");
  await expect(page.locator("#point-count")).toHaveText("40", { timeout: 15_000 });
  await expect(page.locator("#status")).toContainText("Analysed 40 usable observations");
  await expect(page.locator("#result-detail")).toContainText("TESSCut sector 1");
  await expect(page.locator("#result-detail")).toContainText("Source aperture: WCS-centred circular aperture");
  await expect(page.locator("#result-detail")).toContainText("Background: per-cadence median of off-aperture pixels");
  await expect(page.locator("#tesscut-status")).toContainText("Loaded");
});

test("mobile layout remains within the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator("#workspace")).toBeVisible();
  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth
  }));
  expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport + 1);
  await expect(page.locator("#demo-button")).toBeVisible();
});
