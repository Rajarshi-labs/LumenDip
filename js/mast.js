const MAST_INVOKE = "https://mast.stsci.edu/api/v0/invoke";
const MAST_DOWNLOAD = "https://mast.stsci.edu/api/v0.1/Download/file";
const EXOPLANET_TAP = "https://exoplanetarchive.ipac.caltech.edu/TAP/sync";

async function mastRequest(request, signal) {
  const response = await fetch(MAST_INVOKE, {
    method: "POST",
    mode: "cors",
    credentials: "omit",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
    body: new URLSearchParams({ request: JSON.stringify(request) }),
    signal
  });
  if (!response.ok) throw new Error("MAST request failed with HTTP " + response.status + ".");
  const payload = await response.json();
  if (payload.status && payload.status !== "COMPLETE") {
    throw new Error(payload.msg || payload.message || "MAST did not complete the archive query.");
  }
  return payload;
}
function targetPatterns(target) {
  const clean = target.trim();
  const kic = clean.match(/^(?:KIC\s*)?(\d{5,12})$/i);
  if (kic) {
    const id = kic[1];
    return ["%kplr" + id.padStart(9, "0") + "%", "%KIC " + id + "%", "%" + id + "%"];
  }
  const tic = clean.match(/^(?:TIC\s*)?(\d{5,14})$/i);
  if (tic) return ["%TIC " + tic[1] + "%", "%tic" + tic[1] + "%", "%" + tic[1] + "%"];
  return ["%" + clean.replace(/[%_]/g, "") + "%"];
}
export async function searchMastLightCurves(target, mission = "ALL", signal) {
  const query = String(target || "").trim();
  if (query.length < 3) throw new Error("Enter a target name, KIC ID or TIC ID.");
  const collections = mission === "ALL" ? ["Kepler", "K2", "TESS"] :
    mission === "KEPLER" ? ["Kepler"] : mission === "K2" ? ["K2"] : ["TESS"];
  const all = [];
  for (const pattern of targetPatterns(query)) {
    const result = await mastRequest({
      service: "Mast.Caom.Filtered",
      format: "json",
      params: {
        columns: "obsid,obs_collection,obs_id,target_name,t_min,t_max,dataproduct_type",
        filters: [
          { paramName: "obs_collection", values: collections },
          { paramName: "dataproduct_type", values: ["timeseries"] },
          { paramName: "target_name", values: [], freeText: pattern }
        ]
      },
      pagesize: 30,
      page: 1
    }, signal);
    for (const observation of (result.data || [])) {
      if (!all.some((item) => String(item.obsid) === String(observation.obsid))) all.push(observation);
    }
    if (all.length >= 30) break;
  }
  if (!all.length) {
    throw new Error("No Kepler, K2 or TESS light-curve observations matched that target. Try its KIC/TIC identifier or a different mission.");
  }
  return all.slice(0, 30);
}
export async function getMastLightCurveProducts(observation, signal) {
  const result = await mastRequest({
    service: "Mast.Caom.Products",
    format: "json",
    params: { obsid: observation.obsid },
    pagesize: 100,
    page: 1
  }, signal);
  const products = (result.data || []).filter((product) => {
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
export async function downloadMastProduct(product, signal) {
  const uri = product.dataURI || product.dataUri;
  if (!uri) throw new Error("MAST product did not include a downloadable data URI.");
  const response = await fetch(MAST_DOWNLOAD, {
    method: "POST",
    mode: "cors",
    credentials: "omit",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ uri }),
    signal
  });
  if (!response.ok) throw new Error("MAST FITS download failed with HTTP " + response.status + ".");
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength < 2880 || buffer.byteLength > 100 * 1024 * 1024) {
    throw new Error("The downloaded FITS file has an unexpected size.");
  }
  return buffer;
}
export async function searchExoplanetArchive(target, signal) {
  const clean = String(target || "").trim();
  const tic = clean.match(/^(?:TIC\\s*)?(\\d{5,14})$/i);
  const toi = clean.match(/^TOI[-\\s]?(\\d{1,6}(?:\\.\\d{1,2})?)$/i);
  const kic = clean.match(/^(?:KIC\\s*)?(\\d{5,12})$/i);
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
    return { rows: [], label: "Enter a TIC ID, KIC ID or TOI number to cross-check this target." };
  }

  const url = EXOPLANET_TAP + "?query=" + encodeURIComponent(query) + "&format=json";
  const response = await fetch(url, { mode: "cors", credentials: "omit", signal });
  if (!response.ok) throw new Error("NASA Exoplanet Archive lookup failed with HTTP " + response.status + ".");
  const rows = await response.json();
  return { rows: Array.isArray(rows) ? rows : [], label };
}
