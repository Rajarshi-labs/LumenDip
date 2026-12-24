import {
  DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
  MAX_IMPORT_BYTES,
  resolveRemoteRequestTimeout
} from "./limits.js";
import { lookupExoplanetSystemAliases } from "./catalogs.js";

const MAST_INVOKE = "https://mast.stsci.edu/api/v0/invoke";
const MAST_DOWNLOAD = "https://mast.stsci.edu/api/v0.1/Download/file";
const EXOPLANET_TAP = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync";

function abortError(message = "Archive request was cancelled.") {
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

async function mastRequest(request, signal, options = {}) {
  return withRequestTimeout(
    signal,
    options.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    "MAST archive request",
    async (requestSignal) => {
      const response = await fetch(MAST_INVOKE, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body: new URLSearchParams({ request: JSON.stringify(request) }),
        signal: requestSignal
      });
      if (!response.ok) throw new Error("MAST request failed with HTTP " + response.status + ".");
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("MAST returned an invalid JSON response.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("MAST returned an unexpected response.");
      }
      if (payload.status && payload.status !== "COMPLETE") {
        throw new Error(payload.msg || payload.message || "MAST did not complete the archive query.");
      }
      if (!Array.isArray(payload.data)) {
        throw new Error("MAST returned an unexpected response; the data field must be an array.");
      }
      return payload;
    }
  );
}
function assertNumericIdentifierHasPrefix(target) {
  if (/^\d{5,14}$/.test(target)) {
    throw new Error(
      "Numeric target identifiers are ambiguous without a catalog prefix. Use KIC, TIC or EPIC (for example, KIC 11904151 or TIC 307210830)."
    );
  }
}

function targetPatterns(target) {
  const clean = target.trim();
  const epic = clean.match(/^EPIC\s*(\d{7,10})$/i);
  if (epic) {
    const id = epic[1];
    return ["%EPIC " + id + "%", "%EPIC" + id + "%", "%" + id + "%"];
  }
  const kic = clean.match(/^KIC\s*(\d{5,12})$/i);
  if (kic) {
    const id = kic[1];
    return ["%kplr" + id.padStart(9, "0") + "%", "%KIC " + id + "%", "%" + id + "%"];
  }
  const tic = clean.match(/^TIC\s*(\d{5,14})$/i);
  if (tic) return ["%TIC " + tic[1] + "%", "%tic" + tic[1] + "%", "%" + tic[1] + "%"];
  return ["%" + clean.replace(/[%_]/g, "") + "%"];
}
export async function searchMastLightCurves(target, mission = "ALL", signal, options = {}) {
  const query = String(target || "").trim();
  if (query.length < 3) throw new Error("Enter a target name, KIC ID, TIC ID or EPIC ID.");
  assertNumericIdentifierHasPrefix(query);
  const collections = mission === "ALL" ? ["Kepler", "K2", "TESS"] :
    mission === "KEPLER" ? ["Kepler"] : mission === "K2" ? ["K2"] : ["TESS"];
  const all = [];
  for (const pattern of targetPatterns(query)) {
    const result = await mastRequest({
      service: "Mast.Caom.Filtered",
      format: "json",
      params: {
        columns: "obsid,obs_collection,obs_id,target_name,t_min,t_max,s_ra,s_dec,dataproduct_type",
        filters: [
          { paramName: "obs_collection", values: collections },
          { paramName: "dataproduct_type", values: ["timeseries"] },
          { paramName: "target_name", values: [], freeText: pattern }
        ]
      },
      pagesize: 30,
      page: 1
    }, signal, options);
    for (const observation of result.data) {
      if (!all.some((item) => String(item.obsid) === String(observation.obsid))) all.push(observation);
    }
    if (all.length >= 30) break;
  }
  if (!all.length) {
    throw new Error("No Kepler, K2 or TESS light-curve observations matched that target. Try its KIC/TIC identifier or a different mission.");
  }
  return all.slice(0, 30);
}
export async function getMastLightCurveProducts(observation, signal, options = {}) {
  if (!observation || observation.obsid === null || observation.obsid === undefined || String(observation.obsid).trim() === "") {
    throw new Error("A valid MAST observation identifier is required.");
  }
  const result = await mastRequest({
    service: "Mast.Caom.Products",
    format: "json",
    params: { obsid: observation.obsid },
    pagesize: 100,
    page: 1
  }, signal, options);
  const products = result.data.filter((product) => {
    const filename = String(product.productFilename || "").toLowerCase();
    const subgroup = String(product.productSubGroupDescription || "").toUpperCase();
    return filename.endsWith(".fits") && (subgroup === "LC" || /_lc_/.test(filename) || /light.?curve/i.test(filename));
  });
  if (!products.length) throw new Error("MAST found this observation, but no FITS light-curve product was listed.");
  return products.sort((a, b) => {
    const ap = String(a.productFilename || "").includes("llc") ? 0 : 1;
    const bp = String(b.productFilename || "").includes("llc") ? 0 : 1;
    return ap - bp;
  });
}
// Consume a response incrementally so an absent or incorrect Content-Length
// cannot make an oversized archive file fill memory before the size check.
export async function readBoundedResponseBody(response, maxBytes = MAX_IMPORT_BYTES) {
  const requestedLimit = Number(maxBytes);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
    throw new Error("A positive integer response-size limit is required.");
  }
  const limit = Math.min(requestedLimit, MAX_IMPORT_BYTES);
  const reader = response?.body?.getReader?.();
  if (!reader) {
    throw new Error("Streaming response access is unavailable; the MAST download was not read.");
  }

  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw new Error("MAST returned an invalid binary response stream.");
      }
      if (value.byteLength > limit - totalBytes) {
        try { await reader.cancel(); } catch { /* Preserve the size-limit error. */ }
        throw new Error("The downloaded FITS file exceeds the 100 MB import limit.");
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* Preserve the original stream error. */ }
    throw error;
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result.buffer;
}

export async function downloadMastProduct(product, signal, options = {}) {
  const uri = product?.dataURI || product?.dataUri;
  if (typeof uri !== "string" || !/^mast:[^\s]+$/i.test(uri)) {
    throw new Error("MAST product did not include a valid downloadable data URI.");
  }
  return withRequestTimeout(
    signal,
    options.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    "MAST FITS download",
    async (requestSignal) => {
      const response = await fetch(MAST_DOWNLOAD, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ uri }),
        signal: requestSignal
      });
      if (!response.ok) throw new Error("MAST FITS download failed with HTTP " + response.status + ".");
      const rawContentLength = response.headers?.get?.("content-length");
      const contentLength = rawContentLength === null || rawContentLength === undefined || rawContentLength === ""
        ? NaN
        : Number(rawContentLength);
      if (Number.isFinite(contentLength) && contentLength > MAX_IMPORT_BYTES) {
        throw new Error("The downloaded FITS file exceeds the 100 MB import limit.");
      }
      const buffer = await readBoundedResponseBody(response);
      if (buffer.byteLength < 2880) {
        throw new Error("The downloaded FITS file is too small to contain a valid FITS header.");
      }
      if (buffer.byteLength > MAX_IMPORT_BYTES) {
        throw new Error("The downloaded FITS file exceeds the 100 MB import limit.");
      }
      return buffer;
    }
  );
}
export async function searchExoplanetArchive(target, signal, options = {}) {
  const clean = String(target || "").trim();
  assertNumericIdentifierHasPrefix(clean);
  const tic = clean.match(/^TIC\s*(\d{5,14})$/i);
  const toi = clean.match(/^TOI[-\s]?(\d{1,6}(?:\.\d{1,2})?)$/i);
  const kic = clean.match(/^KIC\s*(\d{5,12})$/i);
  let query = null;
  let label = "";
  if (tic) {
    const columns = "toi,tid,tfopwg_disp,pl_orbper,pl_trandurh,pl_trandep,pl_rade,st_rad,pl_tranmid";
    query = "select " + columns + " from toi where tid = " + tic[1] + " order by toi";
    label = "NASA Exoplanet Archive — TESS Objects of Interest";
  } else if (toi) {
    const columns = "toi,tid,tfopwg_disp,pl_orbper,pl_trandurh,pl_trandep,pl_rade,st_rad,pl_tranmid";
    query = "select " + columns + " from toi where toi = " + toi[1];
    label = "NASA Exoplanet Archive — TESS Objects of Interest";
  } else if (kic) {
    const columns = "kepid,kepoi_name,koi_disposition,koi_period,koi_duration,koi_depth,koi_prad";
    query = "select " + columns + " from q1_q17_dr25_koi where kepid = " + kic[1] + " order by kepoi_name";
    label = "NASA Exoplanet Archive — Kepler Objects of Interest (DR25)";
  } else {
    const aliases = await lookupExoplanetSystemAliases(clean, signal, options);
    if (!aliases) {
      return {
        rows: [],
        aliases: null,
        label: "No matching named system was found in the NASA Exoplanet Archive."
      };
    }
    const safeHostname = aliases.systemName.replace(/'/g, "''");
    query = "select pl_name,hostname,discoverymethod,disc_year,pl_orbper,pl_trandur,pl_trandep,pl_rade,st_rad,st_teff " +
      "from pscomppars where hostname = '" + safeHostname + "' order by pl_name";
    label = "NASA Exoplanet Archive — Planetary Systems (PSCompPars)";
    const namedUrl = EXOPLANET_TAP + "?query=" + encodeURIComponent(query) + "&format=json";
    const namedRows = await withRequestTimeout(
      signal,
      options.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
      "NASA Exoplanet Archive planetary-system request",
      async (requestSignal) => {
        const response = await fetch(namedUrl, {
          mode: "cors",
          credentials: "omit",
          signal: requestSignal,
          headers: { Accept: "application/json" }
        });
        if (!response.ok) {
          throw new Error("NASA Exoplanet Archive planetary-system lookup failed with HTTP " + response.status + ".");
        }
        let payload;
        try {
          payload = await response.json();
        } catch {
          throw new Error("NASA Exoplanet Archive returned an invalid JSON response.");
        }
        if (!Array.isArray(payload)) {
          throw new Error("NASA Exoplanet Archive returned an unexpected response; a JSON array was expected.");
        }
        return payload;
      }
    );
    return { rows: namedRows, label, aliases };
  }

  const url = EXOPLANET_TAP + "?query=" + encodeURIComponent(query) + "&format=json";
  const rows = await withRequestTimeout(
    signal,
    options.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    "NASA Exoplanet Archive request",
    async (requestSignal) => {
      const response = await fetch(url, { mode: "cors", credentials: "omit", signal: requestSignal });
      if (!response.ok) throw new Error("NASA Exoplanet Archive lookup failed with HTTP " + response.status + ".");
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("NASA Exoplanet Archive returned an invalid JSON response.");
      }
      if (!Array.isArray(payload)) {
        throw new Error("NASA Exoplanet Archive returned an unexpected response; a JSON array was expected.");
      }
      return payload;
    }
  );
  return { rows, label, aliases: null };
}
