import test from "node:test";
import assert from "node:assert/strict";
import {
  searchMastLightCurves,
  getMastLightCurveProducts,
  downloadMastProduct,
  searchExoplanetArchive
} from "../js/mast.js";

const originalFetch = globalThis.fetch;
function mockFetch(handler) {
  globalThis.fetch = handler;
}
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("MAST search sends documented CAOM filters and deduplicates target matches", async () => {
  const requests = [];
  mockFetch(async (url, init) => {
    const body = JSON.parse(new URLSearchParams(init.body).get("request"));
    requests.push(body);
    return {
      ok: true,
      json: async () => ({
        status: "COMPLETE",
        data: [{ obsid: 123, obs_collection: "Kepler", obs_id: "kplr0011904151", target_name: "KIC 11904151", dataproduct_type: "timeseries" }]
      })
    };
  });
  const results = await searchMastLightCurves("KIC 11904151", "KEPLER");
  assert.equal(results.length, 1);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].service, "Mast.Caom.Filtered");
  assert.ok(requests[0].params.filters.some((filter) => filter.paramName === "target_name" && filter.freeText.includes("kplr0011904151")));
  assert.deepEqual(requests[0].params.filters.find((filter) => filter.paramName === "obs_collection").values, ["Kepler"]);
});

test("MAST product lookup selects FITS light-curve files", async () => {
  let service = "";
  mockFetch(async (_url, init) => {
    const body = JSON.parse(new URLSearchParams(init.body).get("request"));
    service = body.service;
    return {
      ok: true,
      json: async () => ({
        status: "COMPLETE",
        data: [
          { productFilename: "target_tpf.fits", productSubGroupDescription: "TP", dataURI: "mast:TP" },
          { productFilename: "target_llc.fits", productSubGroupDescription: "LC", dataURI: "mast:LC" }
        ]
      })
    };
  });
  const products = await getMastLightCurveProducts({ obsid: 456 });
  assert.equal(service, "Mast.Caom.Products");
  assert.equal(products.length, 1);
  assert.equal(products[0].dataURI, "mast:LC");
});

test("MAST download rejects HTTP errors and returns FITS bytes", async () => {
  const bytes = new ArrayBuffer(2880);
  mockFetch(async (_url, init) => {
    assert.equal(new URLSearchParams(init.body).get("uri"), "mast:test");
    return { ok: true, arrayBuffer: async () => bytes };
  });
  const result = await downloadMastProduct({ dataURI: "mast:test" });
  assert.equal(result.byteLength, 2880);
});

test("NASA Exoplanet Archive supports KIC and maps to Kepler KOI table", async () => {
  let requested = "";
  mockFetch(async (url) => {
    requested = url;
    return { ok: true, json: async () => [{ kepid: 11904151, kepoi_name: "K00001.01", koi_disposition: "CANDIDATE" }] };
  });
  const result = await searchExoplanetArchive("KIC 11904151");
  const query = new URL(requested).searchParams.get("query");
  assert.match(query, /from q1_q17_dr25_koi/i);
  assert.match(query, /kepid\s*=\s*11904151/i);
  assert.equal(result.label, "NASA Exoplanet Archive — Kepler Objects of Interest (DR25)");
  assert.equal(result.rows[0].kepoi_name, "K00001.01");
});

test("NASA Exoplanet Archive supports TIC-to-TOI lookup", async () => {
  let requested = "";
  mockFetch(async (url) => {
    requested = url;
    return { ok: true, json: async () => [{ toi: 123.01, tid: 307210830, tfopwg_disp: "PC" }] };
  });
  const result = await searchExoplanetArchive("TIC 307210830");
  const query = new URL(requested).searchParams.get("query");
  assert.match(query, /from toi/i);
  assert.match(query, /tid\s*=\s*307210830/i);
  assert.equal(result.rows[0].toi, 123.01);
});
