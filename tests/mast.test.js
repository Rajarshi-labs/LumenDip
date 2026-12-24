import test from "node:test";
import assert from "node:assert/strict";
import {
  searchMastLightCurves,
  getMastLightCurveProducts,
  downloadMastProduct,
  readBoundedResponseBody,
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
  assert.match(requests[0].params.columns, /s_ra/);
  assert.match(requests[0].params.columns, /s_dec/);
  assert.ok(requests[0].params.filters.some((filter) => filter.paramName === "target_name" && filter.freeText.includes("kplr011904151")));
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

test("MAST download rejects HTTP errors and returns streamed FITS bytes", async () => {
  const expected = Uint8Array.from({ length: 2880 }, (_, index) => index % 256);
  mockFetch(async (_url, init) => {
    assert.equal(new URLSearchParams(init.body).get("uri"), "mast:test");
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(expected.slice(0, 1024));
          controller.enqueue(expected.slice(1024));
          controller.close();
        }
      })
    };
  });
  const result = await downloadMastProduct({ dataURI: "mast:test" });
  assert.equal(result.byteLength, 2880);
  assert.deepEqual(Array.from(new Uint8Array(result.slice(0, 32))), Array.from(expected.slice(0, 32)));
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

test("MAST search supports explicit K2 EPIC identifiers", async () => {
  const requests = [];
  mockFetch(async (_url, init) => {
    const body = JSON.parse(new URLSearchParams(init.body).get("request"));
    requests.push(body);
    return {
      ok: true,
      json: async () => ({
        status: "COMPLETE",
        data: [{ obsid: 246199087, obs_collection: "K2", target_name: "EPIC 246199087", dataproduct_type: "timeseries" }]
      })
    };
  });
  const results = await searchMastLightCurves("EPIC 246199087", "K2");
  assert.equal(results.length, 1);
  assert.equal(requests.length, 3);
  assert.match(
    requests[0].params.filters.find((filter) => filter.paramName === "target_name").freeText,
    /EPIC 246199087/
  );
  assert.deepEqual(requests[0].params.filters.find((filter) => filter.paramName === "obs_collection").values, ["K2"]);
});

test("archive lookups reject ambiguous bare numeric identifiers before making network requests", async () => {
  let requested = false;
  mockFetch(async () => {
    requested = true;
    throw new Error("unexpected archive request");
  });

  await assert.rejects(
    searchMastLightCurves("11904151", "KEPLER"),
    /ambiguous without a catalog prefix.*KIC.*TIC.*EPIC/i
  );
  await assert.rejects(
    searchExoplanetArchive("11904151"),
    /ambiguous without a catalog prefix.*KIC.*TIC.*EPIC/i
  );
  assert.equal(requested, false);
});


test("NASA Exoplanet Archive resolves a named system and queries composite planet parameters", async () => {
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/nph-aliaslookup.py")) {
      assert.equal(parsed.searchParams.get("objname"), "Kepler-10 b");
      return {
        ok: true,
        json: async () => ({
          manifest: {
            requested_name: "Kepler-10 b",
            resolved_name: "Kepler-10 b",
            system_name: "Kepler-10",
            lookup_status: "OK"
          },
          system: {
            objects: {
              stellar_set: {
                stars: {
                  "Kepler-10": { alias_set: { aliases: ["KIC 11904151", "TIC 38846515"] } }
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
      };
    }
    const query = parsed.searchParams.get("query");
    requests.push(query);
    return {
      ok: true,
      json: async () => [{
        pl_name: "Kepler-10 b",
        hostname: "Kepler-10",
        discoverymethod: "Transit",
        pl_orbper: 0.837,
        pl_trandur: 1.8,
        pl_trandep: 0.015,
        pl_rade: 1.4,
        st_rad: 0.98,
        st_teff: 5700
      }]
    };
  };

  const result = await searchExoplanetArchive("Kepler-10 b");
  assert.equal(requests.length, 1);
  assert.match(requests[0], /from pscomppars/i);
  assert.match(requests[0], /hostname\s*=\s*'Kepler-10'/i);
  assert.equal(result.aliases.systemName, "Kepler-10");
  assert.equal(result.aliases.resolvedName, "Kepler-10 b");
  assert.equal(result.rows[0].pl_name, "Kepler-10 b");
  assert.match(result.label, /Planetary Systems/);
});

test("NASA Exoplanet Archive escapes alias-derived host names before building TAP SQL", async () => {
  let tapQuery = "";
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/nph-aliaslookup.py")) {
      return {
        ok: true,
        json: async () => ({
          manifest: {
            requested_name: "O'Brien system",
            resolved_name: "O'Brien b",
            system_name: "O'Brien",
            lookup_status: "OK"
          },
          system: { objects: {} }
        })
      };
    }
    tapQuery = parsed.searchParams.get("query");
    return { ok: true, json: async () => [] };
  };
  await searchExoplanetArchive("O'Brien system");
  assert.match(tapQuery, /hostname\s*=\s*'O''Brien'/i);
});

test("NASA Exoplanet Archive name lookup returns no match without running a TAP query", async () => {
  let tapRequested = false;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/nph-aliaslookup.py")) {
      return {
        ok: true,
        json: async () => ({ manifest: { lookup_status: "NOT_FOUND" } })
      };
    }
    tapRequested = true;
    throw new Error("unexpected TAP request");
  };
  const result = await searchExoplanetArchive("Not A Real Star 9000");
  assert.equal(result.rows.length, 0);
  assert.equal(result.aliases, null);
  assert.equal(tapRequested, false);
});

test("MAST archive calls time out instead of waiting forever", async () => {
  mockFetch(async () => new Promise(() => {}));
  await assert.rejects(
    searchMastLightCurves("KIC 11904151", "KEPLER", undefined, { timeoutMs: 10 }),
    (error) => error.name === "TimeoutError" && /timed out after 10 ms/i.test(error.message)
  );
});

test("MAST archive requests respect caller cancellation", async () => {
  const controller = new AbortController();
  mockFetch(async () => new Promise(() => {}));
  const request = searchMastLightCurves("KIC 11904151", "KEPLER", controller.signal, { timeoutMs: 1000 });
  controller.abort();
  await assert.rejects(request, (error) => error.name === "AbortError");
});

test("MAST rejects malformed successful payloads instead of treating them as empty results", async () => {
  mockFetch(async () => ({ ok: true, json: async () => ({ status: "COMPLETE", data: {} }) }));
  await assert.rejects(
    searchMastLightCurves("KIC 11904151", "KEPLER"),
    /data field must be an array/
  );
});

test("MAST download rejects oversized Content-Length before reading the body", async () => {
  mockFetch(async () => ({
    ok: true,
    headers: { get: (name) => name.toLowerCase() === "content-length" ? String(100 * 1024 * 1024 + 1) : null },
    arrayBuffer: async () => { throw new Error("body should not be read"); }
  }));
  await assert.rejects(
    downloadMastProduct({ dataURI: "mast:KEPLER/test.fits" }),
    /exceeds the 100 MB import limit/
  );
});

test("MAST download rejects malformed product URIs before making a network request", async () => {
  let requested = false;
  mockFetch(async () => { requested = true; throw new Error("unexpected request"); });
  await assert.rejects(downloadMastProduct({ dataURI: "https://example.invalid/file" }), /valid downloadable data URI/);
  assert.equal(requested, false);
});


test("NASA Exoplanet Archive requests time out and validate the JSON shape", async () => {
  mockFetch(async () => new Promise(() => {}));
  await assert.rejects(
    searchExoplanetArchive("KIC 11904151", undefined, { timeoutMs: 10 }),
    (error) => error.name === "TimeoutError"
  );

  mockFetch(async () => ({ ok: true, json: async () => ({ rows: [] }) }));
  await assert.rejects(
    searchExoplanetArchive("KIC 11904151"),
    /JSON array was expected/
  );
});

test("bounded response reader combines chunks without relying on Content-Length", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.from([1, 2, 3]));
      controller.enqueue(Uint8Array.from([4, 5]));
      controller.close();
    }
  });
  const buffer = await readBoundedResponseBody({ body }, 10);
  assert.deepEqual(Array.from(new Uint8Array(buffer)), [1, 2, 3, 4, 5]);
});

test("bounded response reader cancels an oversized stream before consuming it fully", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4));
      controller.enqueue(new Uint8Array(4));
    },
    cancel() {
      cancelled = true;
    }
  });
  await assert.rejects(
    readBoundedResponseBody({ body }, 6),
    /exceeds the 100 MB import limit/
  );
  assert.equal(cancelled, true);
});

test("bounded response reader fails closed when streaming is unavailable", async () => {
  await assert.rejects(
    readBoundedResponseBody({ arrayBuffer: async () => new ArrayBuffer(8) }, 10),
    /Streaming response access is unavailable/
  );
});
