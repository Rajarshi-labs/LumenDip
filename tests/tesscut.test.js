import test from "node:test";
import assert from "node:assert/strict";
import {
  searchTessCutSectors,
  downloadTessCutCutout,
  extractTessCutZip
} from "../js/tesscut.js";

const originalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function makeZip(entries, compression = "store") {
  const crc32 = (bytes) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const raw = Buffer.from(entry.data);
    const method = compression === "deflate" ? 8 : compression === "unsupported" ? 99 : 0;
    let packed = raw;
    if (method === 8) {
      const compressed = await requireDeflate(raw);
      packed = compressed;
    }
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    localParts.push(local, packed);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    name.copy(central, 46);
    centralParts.push(central);
    localOffset += local.length + packed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const centralOffset = localOffset;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}
async function requireDeflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return Buffer.from(await new Response(stream).arrayBuffer());
}
function fakeFits() {
  const bytes = Buffer.alloc(2880);
  Buffer.from("SIMPLE  =").copy(bytes);
  return bytes;
}
function mockResponse(body, contentType = "application/zip", status = 200, responseUrl = null) {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: responseUrl,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? contentType : null },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      }
    }),
    json: async () => JSON.parse(Buffer.from(bytes).toString("utf8"))
  };
}

test("TESSCut sector lookup validates coordinates and normalizes/deduplicates results", async () => {
  let requested;
  globalThis.fetch = async (url, init) => {
    requested = new URL(url);
    assert.equal(init.credentials, "omit");
    assert.equal(init.method, "GET");
    return {
      ok: true,
      json: async () => ({
        results: [
          { sectorName: "tess-s0007-2-1", sector: "0007", camera: "2", ccd: "1" },
          { sectorName: "tess-s0007-2-1", sector: "0007", camera: "2", ccd: "1" },
          { sectorName: "tess-s0010-1-4", sector: "0010", camera: "1", ccd: "4" },
          { sectorName: "bad", sector: "x", camera: "1", ccd: "1" }
        ]
      })
    };
  };
  const sectors = await searchTessCutSectors(120.5, -22.25);
  assert.equal(requested.pathname, "/tesscut/api/v0.1/sector");
  assert.equal(requested.searchParams.get("ra"), "120.5");
  assert.equal(requested.searchParams.get("dec"), "-22.25");
  assert.deepEqual(sectors.map((item) => item.sector), [7, 10]);
});

test("TESSCut rejects invalid coordinates before making a network request", async () => {
  let requested = false;
  globalThis.fetch = async () => { requested = true; throw new Error("unexpected"); };
  await assert.rejects(searchTessCutSectors(360, 0), /Right ascension/);
  await assert.rejects(searchTessCutSectors(10, -91), /Declination/);
  assert.equal(requested, false);
});

test("TESSCut downloads one sector, enforces area limits and extracts FITS entries", async () => {
  const archive = await makeZip([{ name: "tess-s0007-2-1_cutout.fits", data: fakeFits() }]);
  let requested;
  globalThis.fetch = async (url, init) => {
    requested = new URL(url);
    assert.equal(init.credentials, "omit");
    return mockResponse(archive);
  };
  const result = await downloadTessCutCutout(120.5, -22.25, 7, undefined, { size: 5 });
  assert.equal(requested.pathname, "/tesscut/api/v0.1/astrocut");
  assert.equal(requested.searchParams.get("sector"), "7");
  assert.equal(requested.searchParams.get("x"), "5");
  assert.equal(requested.searchParams.get("y"), "5");
  assert.equal(requested.searchParams.get("units"), "px");
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].name, "tess-s0007-2-1_cutout.fits");
  assert.equal(result.files[0].buffer.byteLength, 2880);
});

test("TESSCut archive extractor handles raw DEFLATE entries", async () => {
  const archive = await makeZip([{ name: "pixel.fits", data: fakeFits() }], "deflate");
  const files = await extractTessCutZip(archive);
  assert.equal(files.length, 1);
  assert.equal(files[0].buffer.byteLength, 2880);
});

test("TESSCut archive extractor rejects unsafe names, corrupt CRC and unsupported compression", async () => {
  const unsafe = await makeZip([{ name: "../evil.fits", data: fakeFits() }]);
  await assert.rejects(extractTessCutZip(unsafe), /unsafe file path/);

  const valid = await makeZip([{ name: "pixel.fits", data: fakeFits() }]);
  const corrupted = Buffer.from(valid);
  corrupted[30 + "pixel.fits".length + 1] ^= 1;
  await assert.rejects(extractTessCutZip(corrupted), /CRC integrity check|invalid FITS/);

  const unsupported = await makeZip([{ name: "pixel.fits", data: fakeFits() }], "unsupported");
  await assert.rejects(extractTessCutZip(unsupported), /unsupported compression method/);
});


test("TESSCut accepts the official STScI public-data S3 redirect", async () => {
  const archive = await makeZip([{ name: "pixel.fits", data: fakeFits() }]);
  globalThis.fetch = async () => mockResponse(
    archive,
    "application/zip",
    200,
    "https://stpubdata.s3.amazonaws.com/tesscut/pixel.zip"
  );
  const result = await downloadTessCutCutout(120, -20, 7);
  assert.equal(result.files.length, 1);
});

test("TESSCut rejects empty sectors and unexpected JSON responses", async () => {
  const bytes = Buffer.from(JSON.stringify({ results: [] }));
  globalThis.fetch = async () => mockResponse(bytes, "application/json");
  await assert.rejects(downloadTessCutCutout(120, -20, 7), /no pixel cutout/);
});

test("TESSCut enforces sector, cutout area and input response limits", async () => {
  globalThis.fetch = async () => { throw new Error("unexpected"); };
  await assert.rejects(downloadTessCutCutout(10, 20, 0), /TESS sector/);
  await assert.rejects(downloadTessCutCutout(10, 20, 7.5), /TESS sector/);
  await assert.rejects(downloadTessCutCutout(10, 20, 7, undefined, { size: 101 }), /between 2 and 100/);
  await assert.rejects(downloadTessCutCutout(10, 20, 7, undefined, { size: 101 }), /between 2 and 100/);
});


test("TESSCut follows same-origin redirects but rejects redirects to untrusted origins", async () => {
  globalThis.fetch = async () => ({
    url: "https://example.com/tesscut/sector",
    ok: true,
    json: async () => ({ results: [] })
  });
  await assert.rejects(
    searchTessCutSectors(120, -20),
    /redirected the request outside the official mast.stsci.edu origin/
  );
});

test("TESSCut requests time out and respect caller cancellation", async () => {
  globalThis.fetch = async () => new Promise(() => {});
  await assert.rejects(
    searchTessCutSectors(10, 20, undefined, { timeoutMs: 100 }),
    (error) => error.name === "TimeoutError"
  );
  const controller = new AbortController();
  const pending = searchTessCutSectors(10, 20, controller.signal, { timeoutMs: 1000 });
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
});
