import {
  DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
  resolveRemoteRequestTimeout
} from "./limits.js";

const EXOPLANET_ALIAS_LOOKUP =
  "https://exoplanetarchive.ipac.caltech.edu/cgi-bin/Lookup/nph-aliaslookup.py";
const MAST_INVOKE = "https://mast.stsci.edu/api/v0/invoke";

function abortError(message = "Astronomy catalog request was cancelled.") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function withRequestTimeout(signal, timeoutMs, label, operation) {
  const controller = new AbortController();
  const timeout = resolveRemoteRequestTimeout(timeoutMs);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    };
    const finish = (handler, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      handler(value);
    };
    const onCallerAbort = () => {
      controller.abort();
      finish(reject, abortError());
    };

    if (signal?.aborted) {
      onCallerAbort();
      return;
    }
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error(label + " timed out after " + timeout + " ms.");
      error.name = "TimeoutError";
      finish(reject, error);
    }, timeout);

    Promise.resolve()
      .then(() => settled ? undefined : operation(controller.signal))
      .then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

async function fetchJson(url, signal, options, label) {
  return withRequestTimeout(
    signal,
    options?.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    label,
    async (requestSignal) => {
      const response = await fetch(url, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: requestSignal
      });
      if (!response.ok) {
        throw new Error(label + " failed with HTTP " + response.status + ".");
      }
      try {
        return await response.json();
      } catch {
        throw new Error(label + " returned invalid JSON.");
      }
    }
  );
}

/**
 * Resolve a recognized exoplanet or host-star name to its NASA Exoplanet
 * Archive system name and catalog aliases. Returns null for an unrecognized
 * target; no private credentials are required.
 */
export async function lookupExoplanetSystemAliases(target, signal, options = {}) {
  const rawName = String(target ?? "");
  if (/[\u0000-\u001f\u007f]/.test(rawName)) {
    throw new Error("Enter a target name between 3 and 128 printable characters without control characters.");
  }
  const name = rawName.trim();
  if (name.length < 3 || name.length > 128) {
    throw new Error("Enter a target name between 3 and 128 printable characters.");
  }

  const url = new URL(EXOPLANET_ALIAS_LOOKUP);
  url.searchParams.set("objname", name);
  const payload = await fetchJson(
    url,
    signal,
    options,
    "NASA Exoplanet Archive alias lookup"
  );

  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !payload.manifest || typeof payload.manifest !== "object") {
    throw new Error("NASA Exoplanet Archive alias lookup returned an unexpected response.");
  }

  const manifest = payload.manifest;
  if (manifest.lookup_status !== "OK" || !payload.system?.objects) return null;

  const systemName = String(manifest.system_name || "").trim();
  const resolvedName = String(manifest.resolved_name || "").trim();
  if (!systemName || !resolvedName) return null;

  const hostSet = payload.system.objects.stellar_set?.stars || {};
  const hostAliases = [];
  for (const [hostName, host] of Object.entries(hostSet)) {
    const aliases = Array.isArray(host?.alias_set?.aliases) ? host.alias_set.aliases : [];
    hostAliases.push(...aliases, hostName);
  }

  const planetSet = payload.system.objects.planet_set?.planets || {};
  const planets = Object.entries(planetSet).map(([planetName, planet]) => ({
    name: String(planet?.alias_set?.default_name || planetName),
    aliases: Array.isArray(planet?.alias_set?.aliases)
      ? planet.alias_set.aliases.map(String).slice(0, 20)
      : []
  }));

  return {
    requestedName: String(manifest.requested_name || name),
    resolvedName,
    systemName,
    hostAliases: [...new Set(hostAliases.map(String))].slice(0, 30),
    planets: planets.slice(0, 20),
    compilationDate: manifest.compilation_date || null,
    source: "NASA Exoplanet Archive System Aliases"
  };
}

function parseGaiaRows(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Array.isArray(payload.data)) {
    throw new Error("MAST Gaia DR3 returned an unexpected response; a data array was expected.");
  }
  if (payload.status && payload.status !== "COMPLETE") {
    throw new Error(payload.msg || payload.message || "MAST Gaia DR3 did not complete the catalog query.");
  }
  return payload.data.slice(0, 30).map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("MAST Gaia DR3 returned a row that was not a named catalog record.");
    }
    return row;
  });
}

function angularSeparationArcseconds(ra1, dec1, ra2, dec2) {
  const radians = Math.PI / 180;
  const firstDec = dec1 * radians;
  const secondDec = dec2 * radians;
  const deltaRa = (ra2 - ra1) * radians;
  const cosine = Math.sin(firstDec) * Math.sin(secondDec) +
    Math.cos(firstDec) * Math.cos(secondDec) * Math.cos(deltaRa);
  return Math.acos(Math.max(-1, Math.min(1, cosine))) * 180 / Math.PI * 3600;
}

/**
 * Find the nearest Gaia DR3 sources via MAST's public catalog cone service.
 * This is anonymous and uses the same MAST endpoint as the light-curve search,
 * avoiding a separate browser-to-ESA TAP CORS dependency.
 */
export async function searchGaiaDR3(raDegrees, decDegrees, signal, options = {}) {
  const ra = Number(raDegrees);
  const dec = Number(decDegrees);
  const radiusArcsec = Number(options.radiusArcsec ?? 5);

  if (!Number.isFinite(ra) || ra < 0 || ra >= 360) {
    throw new Error("Gaia lookup requires right ascension from 0° up to (but not including) 360°.");
  }
  if (!Number.isFinite(dec) || dec < -90 || dec > 90) {
    throw new Error("Gaia lookup requires declination between -90° and +90°.");
  }
  if (!Number.isFinite(radiusArcsec) || radiusArcsec < 0.1 || radiusArcsec > 30) {
    throw new Error("Gaia cross-match radius must be between 0.1 and 30 arcseconds.");
  }

  const request = {
    service: "Mast.Catalogs.GaiaDR3.Cone",
    format: "json",
    params: {
      ra,
      dec,
      radius: radiusArcsec / 3600
    },
    pagesize: 30,
    page: 1
  };
  const payload = await withRequestTimeout(
    signal,
    options.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    "MAST Gaia DR3 catalog query",
    async (requestSignal) => {
      const response = await fetch(MAST_INVOKE, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Accept": "application/json"
        },
        body: new URLSearchParams({ request: JSON.stringify(request) }),
        signal: requestSignal
      });
      if (!response.ok) {
        throw new Error("MAST Gaia DR3 catalog query failed with HTTP " + response.status + ".");
      }
      let body;
      try {
        body = await response.text();
      } catch {
        throw new Error("MAST Gaia DR3 response body could not be read.");
      }
      // Gaia source_id is a 64-bit identifier. Preserve unquoted integer
      // tokens as strings before JSON.parse so JavaScript cannot round them.
      const losslessBody = body.replace(
        /("source_id"\s*:\s*)(\d{16,})(?=\s*[,}])/g,
        '$1"$2"'
      );
      try {
        return JSON.parse(losslessBody);
      } catch {
        throw new Error("MAST Gaia DR3 returned invalid JSON.");
      }
    }
  );

  const rows = parseGaiaRows(payload).map((row) => {
    const hasCoordinates = (value) => value !== null && value !== undefined &&
      value !== "" && Number.isFinite(Number(value));
    return {
      ...row,
      separation_arcsec: hasCoordinates(row.ra) && hasCoordinates(row.dec)
        ? angularSeparationArcseconds(ra, dec, Number(row.ra), Number(row.dec))
        : null
    };
  }).sort((left, right) => {
    if (left.separation_arcsec === null) return 1;
    if (right.separation_arcsec === null) return -1;
    return left.separation_arcsec - right.separation_arcsec;
  }).slice(0, 5);

  return {
    rows,
    label: "MAST mirror of ESA Gaia Data Release 3",
    queryRadiusArcsec: radiusArcsec,
    coordinates: { ra, dec },
    source: "Gaia DR3 via MAST"
  };
}
