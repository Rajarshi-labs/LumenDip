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

test("Gaia DR3 query validates coordinates and parses TAP JSON metadata", async () => {
  let requested;
  globalThis.fetch = async (url, init) => {
    requested = new URL(url);
    assert.equal(init.credentials, "omit");
    return {
      ok: true,
      json: async () => ({
        metadata: [
          { name: "source_id" },
          { name: "ra" },
          { name: "dec" },
          { name: "parallax" },
          { name: "phot_g_mean_mag" },
          { name: "teff_gspphot" },
          { name: "radius_gspphot" },
          { name: "separation_deg" }
        ],
        data: [[
          "1234567890123456789", 294.1769, 50.2413, 8.2, 10.4, 5700, 0.98, 0.0002
        ]]
      })
    };
  };

  const result = await searchGaiaDR3(294.1769, 50.2413);
  const query = requested.searchParams.get("QUERY");
  assert.equal(requested.searchParams.get("FORMAT"), "json");
  assert.match(query, /gaiadr3\.gaia_source/i);
  assert.match(query, /gaiadr3\.astrophysical_parameters/i);
  assert.match(query, /CIRCLE\('ICRS'/i);
  assert.match(query, /TOP 5/i);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].source_id, "1234567890123456789");
  assert.ok(Math.abs(result.rows[0].separation_arcsec - 0.72) < 1e-9);
});

test("Gaia DR3 rejects invalid coordinates and unreasonable cone radii before network access", async () => {
  let requested = false;
  globalThis.fetch = async () => { requested = true; throw new Error("unexpected request"); };
  await assert.rejects(searchGaiaDR3(360, 0), /right ascension/);
  await assert.rejects(searchGaiaDR3(10, -91), /declination/);
  await assert.rejects(searchGaiaDR3(10, 10, undefined, { radiusArcsec: 31 }), /between 0.1 and 30/);
  assert.equal(requested, false);
});

test("Gaia DR3 rejects malformed TAP row metadata instead of fabricating columns", async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ metadata: [{ name: "source_id" }, { name: "ra" }], data: [["only-one-value"]] })
  });
  await assert.rejects(searchGaiaDR3(10, 20), /does not match its column metadata/);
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
