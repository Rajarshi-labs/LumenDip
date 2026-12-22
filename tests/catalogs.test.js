import test from "node:test";
import assert from "node:assert/strict";
import {
  lookupExoplanetSystemAliases,
  searchGaiaDR3
} from "../js/catalogs.js";

const originalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

function aliasPayload(status = "OK") {
  return {
    manifest: {
      requested_name: "Kepler-10 b",
      resolved_name: "Kepler-10 b",
      system_name: "Kepler-10",
      lookup_status: status,
      compilation_date: "2026-12-20"
    },
    system: {
      objects: {
        stellar_set: {
          stars: {
            "Kepler-10": {
              alias_set: {
                aliases: ["KIC 11904151", "TIC 38846515"]
              }
            }
          }
        },
        planet_set: {
          planets: {
            "Kepler-10 b": {
              alias_set: {
                default_name: "Kepler-10 b",
                aliases: ["KOI-72.01", "KIC 11904151 b"]
              }
            }
          }
        }
      }
    }
  };
}

test("NASA alias lookup normalizes a named exoplanet system and its catalog IDs", async () => {
  let requested;
  globalThis.fetch = async (url, init) => {
    requested = new URL(url);
    assert.equal(init.credentials, "omit");
    return { ok: true, json: async () => aliasPayload() };
  };

  const result = await lookupExoplanetSystemAliases("Kepler-10 b");
  assert.equal(requested.searchParams.get("objname"), "Kepler-10 b");
  assert.equal(result.systemName, "Kepler-10");
  assert.equal(result.resolvedName, "Kepler-10 b");
  assert.ok(result.hostAliases.includes("KIC 11904151"));
  assert.equal(result.planets[0].name, "Kepler-10 b");
  assert.ok(result.planets[0].aliases.includes("KOI-72.01"));
});

test("NASA alias lookup returns null for a valid but unrecognized target", async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => aliasPayload("NOT_FOUND")
  });
  assert.equal(await lookupExoplanetSystemAliases("Not A Real Star 9000"), null);
});

test("NASA alias lookup rejects invalid or control-character target names before network access", async () => {
  let requested = false;
  globalThis.fetch = async () => { requested = true; throw new Error("unexpected request"); };
  await assert.rejects(lookupExoplanetSystemAliases("ab"), /between 3 and 128/);
  await assert.rejects(lookupExoplanetSystemAliases("Kepler-10\n"), /between 3 and 128/);
  assert.equal(requested, false);
});

test("Gaia DR3 uses the public MAST cone service and sorts matches by angular separation", async () => {
  let request;
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, "https://mast.stsci.edu");
    assert.equal(new URL(url).pathname, "/api/v0/invoke");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    request = JSON.parse(new URLSearchParams(init.body).get("request"));
    return {
      ok: true,
      json: async () => ({
        status: "COMPLETE",
        data: [
          {
            source_id: "1234567890123456789",
            ra: 294.1769,
            dec: 50.2415,
            parallax: 8.2,
            parallax_error: 0.2,
            pmra: 4.5,
            pmdec: -2.1,
            phot_g_mean_mag: 10.4,
            phot_variable_flag: "NOT_AVAILABLE"
          },
          {
            source_id: "2234567890123456789",
            ra: 294.1769,
            dec: 50.2418,
            parallax: 8.0,
            phot_g_mean_mag: 11.1
          }
        ]
      })
    };
  };

  const result = await searchGaiaDR3(294.1769, 50.2413);
  assert.equal(request.service, "Mast.Catalogs.GaiaDR3.Cone");
  assert.equal(request.params.ra, 294.1769);
  assert.equal(request.params.dec, 50.2413);
  assert.ok(Math.abs(request.params.radius - 5 / 3600) < 1e-12);
  assert.equal(request.pagesize, 30);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].source_id, "1234567890123456789");
  assert.ok(Math.abs(result.rows[0].separation_arcsec - 0.72) < 1e-5);
  assert.ok(result.rows[0].separation_arcsec < result.rows[1].separation_arcsec);
  assert.match(result.label, /Gaia Data Release 3/);
});

test("Gaia DR3 rejects invalid coordinates and unreasonable cone radii before network access", async () => {
  let requested = false;
  globalThis.fetch = async () => { requested = true; throw new Error("unexpected request"); };
  await assert.rejects(searchGaiaDR3(360, 0), /right ascension/);
  await assert.rejects(searchGaiaDR3(10, -91), /declination/);
  await assert.rejects(searchGaiaDR3(10, 10, undefined, { radiusArcsec: 31 }), /between 0.1 and 30/);
  assert.equal(requested, false);
});

test("Gaia DR3 rejects malformed MAST catalog rows", async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ status: "COMPLETE", data: [["not", "a", "catalog object"]] })
  });
  await assert.rejects(searchGaiaDR3(10, 20), /not a named catalog record/);
});

test("Gaia DR3 requests time out and respect caller cancellation", async () => {
  globalThis.fetch = async () => new Promise(() => {});
  await assert.rejects(
    searchGaiaDR3(10, 20, undefined, { timeoutMs: 10 }),
    (error) => error.name === "TimeoutError"
  );

  const controller = new AbortController();
  const pending = searchGaiaDR3(10, 20, controller.signal, { timeoutMs: 1000 });
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
});
