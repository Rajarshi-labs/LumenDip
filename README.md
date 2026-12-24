# LumenDip

LumenDip is a browser-based exoplanet transit photometry explorer. It loads Kepler/K2/TESS-style light curves, searches for repeated transit-like dimming with a weighted, phase-binned Box Least Squares (BLS) approximation with calibrated robust noise estimation, optional gap-aware detrending and a multi-scale residual block-bootstrap diagnostic and basic eclipsing-binary consistency checks, and plots both the time series and the phase-folded signal.

**Scientific status:** LumenDip is an educational and research-prototyping tool. It is not a validated planet-confirmation pipeline, does not use an AI/ML classifier, and must not be used to announce a confirmed exoplanet. Its outputs are transit-search candidates for further vetting.

## Features

### Light-curve analysis

- Imports CSV, TSV, whitespace-delimited TXT/DAT files with time, flux, optional flux-error and optional quality columns.
- Imports uncompressed FITS binary-table products with scalar TIME, PDCSAP_FLUX (preferred) or SAP_FLUX columns, optional flux errors and QUALITY / SAP_QUALITY. It honors column scaling, null sentinels, TIMEZERO, BJD/JD/MJD reference offsets, column-specific time units and auxiliary FITS fields. It records the declared time system and warns when values are not declared TDB; it does not silently convert time scales.
- Sorts time samples and combines duplicate timestamps using inverse-variance weighting where errors are available.
- Excludes non-zero NASA QUALITY values by default; the UI can retain flagged observations for comparison.
- Normalizes flux and estimates photometric noise with a full-sample Gaussian-scaled MAD, using quoted flux uncertainties as a floor.
- Performs a weighted, phase-binned BLS-style box search using a duration/baseline-squared frequency-grid heuristic, refines multiple separated local peaks, and ranks refined peaks using consistent detections across the transit windows actually observable in the cadence/gap pattern.
- Requires at least two distinct observed transit events before reporting an orbital period.
- Displays transit depth, normalized-error-weighted uncertainty, a BLS depth-SNR ranking statistic, estimated period, epoch, duration, approximate planet radius, repeated events, odd/even depth consistency and secondary-eclipse warnings.
- Folds the observations around the returned period for visual inspection.
- Offers opt-in gap-aware running-median detrending with a mask for a known transit ephemeris.
- Offers opt-in physical transit-shape fitting using a quadratic limb-darkened, circular-orbit model and finite-exposure integration. This fit holds the BLS period fixed and reports convergence plus conditional local-linear errors only when the covariance is identifiable.
- Runs analysis in a browser Web Worker so the interface remains responsive during the search.

### Public astronomy catalog integration

- Searches the public Mikulski Archive for Space Telescopes (MAST) for Kepler, K2 and TESS time-series observations using a target name, KIC, TIC or EPIC ID. Numeric identifiers must include their catalog prefix; ambiguous bare numbers are rejected instead of being silently interpreted as the wrong mission's target.
- Lists available FITS light-curve products and imports the selected product directly into the browser.
- Requests MAST observation sky coordinates (`s_ra`, `s_dec`) so a returned observation can be cross-matched against the Gaia catalog.
- Uses the NASA Exoplanet Archive System Aliases service to resolve named planets and host stars to their recognized system name and catalog aliases.
- For resolved named systems, queries the NASA Exoplanet Archive `pscomppars` table for known planetary and host-star parameters. KIC, TIC and TOI identifiers continue to use their dedicated KOI/TOI tables.
- Uses MAST's public `Mast.Catalogs.GaiaDR3.Cone` service for a small cone search around the selected observation coordinates. The results show source ID, angular separation, parallax, proper motion, G-band magnitude and variability flag. This MAST mirror is used instead of a direct ESA TAP browser request.
- Archive search happens only after the user clicks the search button. Local light-curve files and their photometry are not transmitted to MAST, the NASA Exoplanet Archive or Gaia. Only the entered target name/ID and returned archive coordinates are used for catalog lookup.
- These public archive requests are anonymous: the integrated workflow does not require an API key, account token or secret stored in the browser. It uses MAST and Exoplanet Archive public services, not unrelated NASA APIs such as APOD or launch feeds.
- MAST and Exoplanet Archive requests have a 30-second default timeout, support cancellation and reject malformed payloads. MAST FITS downloads enforce the 100 MB limit while streaming the response.
- Includes reproducible real-observation regression benchmarks for Kepler-10 b and Kepler-8 b using public Kepler Q6 and Q1 PDCSAP FITS products.

- Provides an end-to-end TESSCut pixel-photometry workflow in the visible workspace: enter coordinates or copy them from a MAST result, discover observed sectors, choose a cutout size, select a returned FITS product, and send its locally parsed cadence series into the existing analysis worker. Source apertures are centred on the requested sky coordinate using the FITS TAN WCS; per-cadence local median background subtraction propagates source and background uncertainty, with an optional FLUX_BKG/FLUX_BKG_ERR model when available. QUALITY flags and BJD/TDB provenance are retained.


### Live TESSCut integration check

Run `node scripts/test-tesscut-live.js` with Node 22 or newer and an internet connection to query the public MAST TESSCut service, download the documented Pi Mensae Sector 1 20×20-pixel cutout, parse its real FITS pixel table, construct a WCS-centred source aperture, and validate background-subtracted cadences and uncertainty propagation. This check is separate from the offline unit suite because it depends on MAST availability and network access. The same check runs in the dedicated `.github/workflows/tesscut-live.yml` workflow; it requires no API key or secret.

### Broader multi-mission live archive validation

Run `npm run test:live` with Node 22 or newer and an internet connection to exercise additional public mission products that are not bundled in the repository. The dedicated `.github/workflows/multi-mission-live.yml` workflow runs this check manually and weekly; it uses anonymous public MAST access and requires no API key or secret.

The live check covers four complementary paths:

- **K2 Campaign 12:** downloads the official TRAPPIST-1 / EPIC 246199087 long-cadence PDCSAP FITS product, checks its quality column and barycentric time reference, and parses the real binary table.
- **TESS SPOC, two sectors:** downloads the documented 2-minute Pi Mensae / TIC 261136679 PDCSAP products directly from MAST using their exact sector-specific product URIs (Sectors 1 and 4), checks TDB/BJD provenance and quality metadata, and combines the observations. The raw, uninjected BLS outcome is logged as a sensitivity diagnostic and is not required to recover the known planet.
- **Real-noise injection and negative control:** injects a 1,500-ppm, four-hour transit at the published 6.267852-day period into the combined real Pi Mensae cadence/noise samples, requires recovery within 20 minutes and at least three observed events, then permutes the injected flux values while retaining timestamps and requires the scrambled series not to recover the known period.
- **TESSCut, two targets:** downloads Pi Mensae pixel cutouts from Sectors 1 and 4 and a WASP-126 / TIC 25155310 cutout from an available sector; parses the FITS pixel tables and verifies WCS-centred source apertures, positive background-subtracted fluxes, uncertainty values, QUALITY filtering and BJD(TDB) metadata.

The K2 example product follows the [STScI K2 light-curve tutorial](https://spacetelescope.github.io/mast_notebooks/notebooks/K2/Lightcurve/Lightcurve.html). Pi Mensae's multi-sector coverage and TESS SPOC products are documented by the [NASA TESS Science Support Center](https://heasarc.gsfc.nasa.gov/docs/tess/HowToFindAnExoplanet-UserVersion.html); the independent Pi Mensae c reference period is 6.267852 days ([NASA Exoplanet Archive](https://exoplanetarchive.ipac.caltech.edu/overview/pi%20Men%20c)). The second TESSCut target's TIC coordinates are published by [ExoFOP-TESS](https://exofop.ipac.caltech.edu/tess/target.php?id=25155310).

This is a live integration and target-level injection/recovery check, not a mission-wide completeness study. The raw Pi Mensae light curve is analyzed and its period/event diagnostics are reported independently; failure to recover the real planet in the raw pipeline product is not hidden or relabelled as a discovery. The controlled injection checks that LumenDip can recover a known synthetic signal in the actual cadence/noise structure, not that it can confirm the real planet. MAST may revise, reprocess, or retire products; a remote outage should be distinguished from an offline unit-test regression. The injected search interval is intentionally narrow around a known ephemeris, so this does not demonstrate blind discovery or survey completeness.

### Red-noise bootstrap diagnostic

When the BLS search finds at least two apparent events, LumenDip can run a moving-block residual bootstrap. It first subtracts the best-fit box signal, then resamples contiguous residual blocks independently within uninterrupted observing segments. The tested scales include 6- and 24-sample blocks plus a third block length tied to the maximum searched period (capped at one quarter of the sampled data length). Each surrogate is searched over the same coarse period grid, phase bins and refinement settings as the observed bootstrap statistic. The browser runs **127 surrogates per scale** (normally 381 total); the plus-one exceedance estimate has a per-scale resolution of 1/128 (0.78%). For datasets above the bootstrap point limit, the sampled series is uniformly downsampled and the result records that stride; block lengths are then in sampled-observation units, not raw mission cadences.

The diagnostic reports a **95% family-wise Wilson upper confidence bound** for the largest exceedance rate across the tested block scales. Each scale's one-sided Wilson bound is adjusted for the number of scales, and the candidate-screening gate requires at least 127 surrogates per scale and an upper bound no greater than 5%. This makes finite-surrogate uncertainty visible and prevents a small number of simulations from being treated as a precise tail estimate.

**This diagnostic is not a calibrated survey false-alarm probability.** It conditions on a fitted box, uses a reduced coarse BLS search for practical browser performance, and tests a finite set of residual-block scales. Moving-block resampling cannot guarantee preservation of long-lived stellar variability, evolving instrument systematics, or every non-stationary noise process. The 7.1σ screening threshold remains heuristic. LumenDip withholds the candidate-screening label if the bootstrap is disabled, has fewer than 127 surrogates per scale, or has an upper confidence bound above 5%.

### Real-data regression benchmarks

The workspace provides separate **LOAD REAL KEPLER-10 DATA** and **LOAD REAL KEPLER-8 DATA** actions. Each loads a versioned, public MAST long-cadence PDCSAP FITS fixture locally, applies the mission-specific `SAP_QUALITY = 0` mask, and uses a narrow period range informed by the published reference ephemeris.

| Confirmed target | Kepler data product | Archive reference period | Benchmark search interval |
|---|---|---:|---:|
| Kepler-10 b (KIC 11904151) | Q6: `kplr011904151-2010265121752_llc.fits` | 0.83749070 d | 0.75–0.95 d |
| Kepler-8 b (KIC 006922244) | Q1: `kplr006922244-2009166043257_llc.fits` | 3.522498429 d | 3.3–3.75 d |

Both source URLs, source hashes, preprocessing notes and product attributions are recorded in [tests/fixtures/README.md](tests/fixtures/README.md). The Kepler-10 regression retains 3,805 quality-zero samples and recovered 0.8375538 days (about 5.4 seconds from the archive reference) on the documented build. The Kepler-8 regression independently verifies the 3.522498429-day signal on a different host star and observing quarter.

The regression suite also injects a 500-ppm box transit into the real Kepler-10 Q6 photometric noise and requires recovery of its preselected 2.37-day period. A separate 16-case real-noise injection matrix spans two Kepler targets, 2.1- and 4.5-day periods, 1,000- and 2,500-ppm depths, and 1.5- and 3-hour durations. The alias-aware search now recovers 14/16 injections (87.5%): 8/8 in Kepler-10 Q6 and 6/8 in Kepler-8 Q1, up from the prior 10/16 (62.5%) baseline and 2/8 Kepler-8 cases. The test logs per-case outcomes, recovery fraction and 95% Wilson binomial interval and holds 14/16 as the deterministic regression floor. This is a result on two specific quarters and this fixed injection grid, not a mission-wide detection-completeness estimate.

A separate blind-range regression removes the documented Kepler-8 b transit windows from the Q1 noise baseline, injects seven unknown 2.1- and 4.5-day signals at 1,000- and 2,500-ppm depths, and searches the entire 1–10 day interval without passing the injected period to the search. The current implementation recovers 7/7 within five minutes. That controlled, single-quarter experiment is useful evidence that alias ranking works on this fixture; it is not a survey-completeness or planet-confirmation result. The suite also creates an alternating-depth primary/secondary eclipse impostor on real observations and requires the odd/even screen to block the planet-candidate label. A time-scrambled real-data control must not recover the original coherent Kepler-8 period.

**Important benchmark limitation:** the 16-case real-noise matrix samples only two target light curves and a small depth/duration grid; its 95% Wilson interval describes that finite regression sample, not a mission-wide detection-completeness rate. The observed 87.5% is not a general Kepler recovery-efficiency estimate; it is a result on these two specific quarters. The 7-case blind-range exercise is also a controlled single-quarter injection test, not a survey-completeness measurement or independent confirmation. These tests measure regression and signal-recovery behaviour; they do not prove that a detected signal is a planet. The injected binary is a controlled signal, not a substitute for a real catalogued eclipsing-binary dataset.

## Quick start

Node.js 22 or newer is recommended.

~~~bash
npm install
npm start
~~~

Open http://127.0.0.1:4173.

The local Node server is a small static-file server implemented with built-in modules. LumenDip currently runs its scientific engine in the browser and Web Worker; it has no server-side API, database or secret key. For a quick alternative, Python's built-in server also works:

~~~bash
python -m http.server 8000
~~~

## Verification

~~~bash
npm test
npm run test:e2e
~~~

npm test runs JavaScript syntax checks and Node regression tests covering:

- CSV/TSV/TXT/DAT parsing, blank-cell rejection, sorting, duplicate handling, invalid rows and quality masks.
- Canonical quality filtering before duplicate-cadence merging, bitmask-preserving quality aggregation and overflow-safe inverse-variance averaging.
- Gaussian-noise calibration, full-sample robust MAD, one-sided outlier robustness and quoted-error floors.
- Weighted BLS frequency grids, multiple local-peak refinement, phase-bin duration quantization and observed-event semantics.
- Segment-preserving moving-block residual resampling, period-range-aware block scales, deterministic surrogate diagnostics, plus-one exceedance estimates, Wilson upper confidence bounds, and candidate-gate handling for insufficient surrogate counts.
- Gap-aware transit-protected detrending, out-of-transit window sizing, short-segment fallback and uncertainty propagation.
- Circular quadratic-limb-darkened transit geometry, finite-exposure integration, geometric overlap benchmarks and physical parameter constraints.
- Physical transit fitting, synthetic-parameter recovery, optimizer convergence and conditional covariance diagnostics.
- Real Kepler-10 Q6 and Kepler-8 Q1 FITS checksums, quality filtering, period recovery and physical transit fitting.
- FITS scalar science fields with auxiliary vector/text columns, TSCAL/TZERO/TNULL, TIMEZERO, BJD/JD/MJD references, column-specific time units, TDB provenance and truncated-HDU rejection.
- Real-noise injection recovery across a 16-case period/depth/duration matrix with a Wilson interval, eclipsing-binary odd/even and secondary-eclipse controls, a 127-surrogate-per-scale time-scrambled negative control, and candidate-screening safeguards.
- Worker lifecycle, superseded-request cancellation, local fallback cancellation and MAST request-race handling.
- MAST observation/product and streamed-download contracts; live K2 Campaign 12 and multi-sector TESS SPOC FITS parsing; TESS time-scrambled negative control; multi-target, multi-sector TESSCut WCS apertures, local background subtraction and uncertainty propagation; NASA KIC/TIC/TOI and named-system alias lookup; PSCompPars host/planet queries; Gaia DR3 cone-search request/response contracts, coordinate limits, lossless 64-bit source IDs, timeout and cancellation.
- Main-page asset wiring and named-target browser workflow, including KIC-alias fallback and Gaia catalog enrichment.

npm run test:e2e runs Playwright Chromium checks covering page load, background-worker demo analysis, real Kepler-10 Q6 and Kepler-8 Q1 benchmark loading, manual CSV upload, a mocked MAST → FITS → quality-filtered import, Exoplanet Archive rendering, rapid dataset switching/cancellation, BJD(TDB) provenance display, and mobile layout overflow.

## Input format

A header row is supported. Column names containing time, BJD, BTJD, BKJD, JD or MJD are recognized as time. Names containing PDCSAP_FLUX, SAP_FLUX, relative_flux, flux or brightness are recognized as flux. Error columns such as flux_err and quality columns such as QUALITY are optional.

The text parser normalizes common date-reference offsets: BTJD is shifted by 2,457,000 days to BJD, BKJD by 2,454,833 days to BJD, and MJD by 2,400,000.5 days to JD. Explicit labels such as `BJD - 2457000` and `JD - 2400000.5` are also honored. Plain BJD and JD values are left unchanged. This adjusts the date origin only; it does **not** convert UTC or TT values to TDB. Headerless or custom relative time columns can supply `timeOffsetDays` to `parseLightCurve`.

Example:

~~~csv
time,relative_flux,flux_error,quality
0.00,1.00012,0.0008,0
0.02,0.99998,0.0008,0
0.04,1.00021,0.0008,0
~~~

Text inputs need at least 10 distinct time/flux observations. Imports are limited to 100 MB and one million observations across text, FITS and direct analysis inputs. These limits are enforced below the UI as well as by the file picker.

## Method and limitations

### Weighted, phase-binned BLS

The search is a simplified implementation of a weighted periodic box model inspired by the BLS method of Kovács, Zucker & Mazeh (2002). It bins normalized observations by phase for a finite grid of trial frequencies, evaluates box-shaped windows of selected durations using weighted in-transit/out-of-transit means, then refines the best coarse frequency locally.

The browser implementation is not a drop-in replacement for Astropy's BoxLeastSquares implementation. Finite period grids, binning, gaps, cadence, stellar variability and detrending choices can shift the best period and depth. Very large inputs are downsampled uniformly to at most 12,000 observations for the period search; all accepted observations remain in the plot. The app scans up to 6,000 coarse trial frequencies, refines up to 16 separated local peaks by default (24 when explicitly requested), and adapts the number of refinement steps (up to 120) to the coarse spacing and requested duration/baseline frequency resolution. Each refined peak is ranked by its weighted BLS SNR multiplied by the square root of (the number of consistent detected events × the fraction of cadence-supported transit windows that show an event). This penalizes aliases with high raw SNR but only a handful of coherent transits. The raw BLS score, event-coverage diagnostics and leading alternatives remain visible. The ranking and the 4σ minimum repeated-signal display threshold are heuristics, not calibrated false-alarm probabilities. Candidate screening is still withheld whenever the coarse search grid is capped or local peak refinement cannot reach the requested spacing; tighten the period interval before interpreting a signal as a screened candidate.

### Radius estimate

For a small, opaque, fully superimposed planet in a simple transit geometry, Rp/Rstar is approximately the square root of transit depth. LumenDip multiplies this ratio by the user-supplied stellar radius. This quick estimate ignores limb darkening, impact parameter, dilution/blending, grazing geometry, stellar-radius uncertainty and eccentricity effects. The default stellar radius is only a placeholder assumption.

### Physical transit-shape fit

The browser analysis API can run an opt-in fit with `fitTransitModel: true`. The fit uses a numerical quadratic-limb-darkened stellar disk model, circular orbital geometry and optional finite-exposure averaging. It optimizes the transit epoch, planet/star radius ratio, impact parameter, scaled semi-major axis and a small baseline offset with bounded Nelder–Mead optimization. The orbital period remains fixed to the BLS result; it is not jointly re-estimated.

The fit reports optimizer convergence and weighted residual diagnostics. A local weighted-Jacobian covariance is reported only when the optimizer converges and the resulting errors remain within the physical parameter domains. These are **conditional local-linear errors**, not posterior intervals. They hold fixed the BLS period, adopted limb-darkening coefficients, circular-orbit assumption, selected transit windows and per-point noise model. They do not include correlated stellar/instrumental noise, eccentricity, dilution, stellar-parameter uncertainty or the uncertainty in the period itself.

The physical fit does not override the BLS candidate-screening safeguards and is not a planet-confirmation step.

### Archive dispositions

A Kepler Object of Interest or TESS Object of Interest is not automatically a confirmed planet. The NASA Exoplanet Archive includes candidate, false-positive, confirmed and not-dispositioned states; a KOI/TOI disposition is contextual reference data, not a verdict on the locally analyzed light curve.

### Required validation before research claims

The following components are present as research-prototyping tools, but require broader independent validation before scientific production use:

- Mission-specific quality-mask policy and cadence-aware gap handling.
- Mission-specific detrending and systematic correction validated not to remove or distort transit signals (the current gap-aware running-median detrending is an optional prototype).
- A fully benchmarked BLS implementation with large-scale injection/recovery, window-function and survey-completeness analysis (current period-grid and injection coverage remain limited).
- A calibrated, independently validated red-noise false-alarm model beyond the current multi-scale block-bootstrap diagnostic.
- A more complete transit-model fitting and uncertainty framework (the current quadratic limb-darkened circular model returns conditional local-linear errors only, holds the BLS period fixed, and does not account for correlated noise, eccentricity or stellar-parameter uncertainty).
- Odd/even transit, secondary eclipse, centroid/blend and contamination checks.
- Stellar characterization and independent follow-up.

## Architecture

- index.html: workspace structure and controls
- css/main.css: responsive interface
- js/parser.js: CSV/TSV/TXT/DAT parser
- js/fits.js: supported FITS binary-table reader
- js/mast.js: MAST archive and NASA Exoplanet Archive requests
- js/analysis.js: weighted phase-binned BLS, opt-in physical fitting entry point, period-range-aware residual-block bootstrap with family-wise confidence bounds, and basic eclipsing-binary consistency checks
- js/statistics.js: calibrated robust noise estimates, Wilson confidence bounds, and segment-preserving moving-block resampling
- js/data-preparation.js: canonical quality filtering, sorting and duplicate-cadence merging
- js/detrend.js: opt-in gap-aware robust running-median detrending with optional transit protection
- js/transit-model.js: numerical quadratic-limb-darkened circular-orbit transit model with finite-exposure integration
- js/transit-fit.js: bounded physical transit-shape fitting and conditional local-linear uncertainty diagnostics
- js/analysis-client.js: cancellable single-flight Web Worker lifecycle
- js/analysis-worker.js: off-main-thread analysis
- js/chart.js: dependency-free Canvas plots
- js/app.js: UI, uploads, NASA archive workflows and rendering
- scripts/serve.js: local development/test server
- tests/: Node regression and API-contract tests
- e2e/: Playwright browser tests

## Data-source documentation

- [MAST API services](https://mast.stsci.edu/api/v0/_services.html) — includes the Gaia DR3 cone-search service.
- [MAST Gaia DR3 field descriptions](https://mast.stsci.edu/api/v0/_gaiafields.html)
- [MAST API request examples](https://mast.stsci.edu/api/v0/pyex.html)
- [NASA Exoplanet Archive TAP guide](https://exoplanetarchive.ipac.caltech.edu/docs/TAP/usingTAP.html)
- [NASA Exoplanet Archive System Aliases lookup](https://exoplanetarchive.ipac.caltech.edu/docs/sysaliases.html)
- [NASA Planetary Systems / PSCompPars column definitions](https://exoplanetarchive.ipac.caltech.edu/docs/API_TD_columns.html)
- [Kepler Objects of Interest table columns](https://exoplanetarchive.ipac.caltech.edu/docs/API_kepcandidate_columns.html)
- [Kepler KOI activity table purpose and releases](https://exoplanetarchive.ipac.caltech.edu/docs/PurposeOfKOITable.html)
- [Astropy Box Least Squares guide](https://docs.astropy.org/en/stable/timeseries/bls.html)

**API key policy:** the services currently integrated into LumenDip are public archive endpoints and do not require a user API key. Do not paste personal tokens into source files or commit secrets. Services such as NASA ADS require a private token and are not part of the browser application; adding them would require a server-side secret store and a separate literature-search feature.

For scientific publications using the NASA Exoplanet Archive, follow its [dataset citation and acknowledgement guidance](https://exoplanetarchive.ipac.caltech.edu/docs/acknowledging_the_archive.html).

## License

MIT. See LICENSE.
