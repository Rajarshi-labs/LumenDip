# LumenDip

LumenDip is a browser-based exoplanet transit photometry explorer. It loads Kepler/K2/TESS-style light curves, searches for repeated transit-like dimming with a weighted, phase-binned Box Least Squares (BLS) approximation, and plots both the time series and the phase-folded signal.

**Scientific status:** LumenDip is an educational and research-prototyping tool. It is not a validated planet-confirmation pipeline, does not use an AI/ML classifier, and must not be used to announce a confirmed exoplanet. Its outputs are transit-search candidates for further vetting.

## Features

### Light-curve analysis

- Imports CSV, TSV, whitespace-delimited TXT/DAT files with time, flux, optional flux-error and optional quality columns.
- Imports uncompressed FITS binary-table products with scalar TIME, PDCSAP_FLUX (preferred) or SAP_FLUX columns, optional flux errors and QUALITY / SAP_QUALITY.
- Sorts time samples and combines duplicate timestamps using inverse-variance weighting where errors are available.
- Excludes non-zero NASA QUALITY values by default; the UI can retain flagged observations for comparison.
- Estimates a robust reference flux and high-side scatter.
- Performs a weighted, phase-binned BLS-style box search over trial periods and transit durations, followed by local frequency-peak refinement.
- Requires at least two distinct observed transit events before reporting an orbital period.
- Displays transit depth, depth uncertainty, a BLS depth-SNR ranking statistic, estimated period, epoch, duration, approximate planet radius, and the number of repeated events.
- Folds the observations around the returned period for visual inspection.
- Runs analysis in a browser Web Worker so the interface remains responsive during the search.

### NASA archive integration

- Searches the public Mikulski Archive for Space Telescopes (MAST) for Kepler, K2 and TESS time-series observations using a target name, KIC ID or TIC ID.
- Lists available FITS light-curve products and imports the selected product directly into the browser.
- Cross-checks KIC IDs against the NASA Exoplanet Archive Kepler Objects of Interest Q1–Q17 DR25 table.
- Cross-checks TIC IDs and TOI identifiers against the NASA Exoplanet Archive TESS Objects of Interest table.
- Archive search happens only after the user clicks the search button. Local uploads are not transmitted to MAST or NASA.
- Includes a reproducible, real-observation regression benchmark for Kepler-10 b using a public Kepler Q6 PDCSAP FITS product.

### False-alarm diagnostic

When the BLS search finds at least two apparent events, LumenDip can run a reproducible, coarse flux-permutation diagnostic. It shuffles the normalized flux values across observation times and compares the strongest shuffled BLS scores with the observed score. The browser UI currently runs 48 shuffles; its best possible reported resolution is therefore about 2.0%.

**This is not a calibrated false-alarm probability.** Shuffling destroys time-correlated stellar variability and instrument systematics, so the test can underestimate false alarms for red-noise-dominated data. Use the result as a rough diagnostic only, not as a significance claim. The 7.1σ screening threshold is likewise a heuristic.

### Real-data regression benchmark

The workspace includes a **LOAD REAL KEPLER-10 DATA** action. It loads the bundled public Kepler Q6 long-cadence PDCSAP FITS product for Kepler-10 b (KIC 11904151), then applies the `SAP_QUALITY = 0` mask and searches a period interval of 0.75–0.95 days.

The source product is `kplr011904151-2010265121752_llc.fits`. Its SHA-256 is `24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f`. The original MAST download URL and provenance are recorded in [tests/fixtures/README.md](tests/fixtures/README.md). The fixture contains 4,398 FITS rows: 126 rows with invalid time/flux values are rejected, 467 finite rows are excluded by non-zero `SAP_QUALITY`, and 3,805 observations remain.

Against the NASA Exoplanet Archive reference period of 0.83749070 days, this implementation recovered 0.8375538 days (about 5.4 seconds difference), 89 repeated events, a 1.5-hour box duration, and an approximate 177 ppm depth. After correcting the flux-error normalization, the weighted BLS depth uncertainty on this run was about 2.86 ppm and the BLS score about 62.0. The quoted uncertainty and score are still conditional on this simplified box model and the adopted noise estimate; correlated noise is not fully modeled.

**Important benchmark limitation:** the search interval is deliberately informed by Kepler-10 b's published period. This is a target-specific regression test of FITS parsing, quality masking, uncertainty units and local period refinement—not a blind planet search, a survey-completeness result, or independent planet confirmation. The benchmark action skips the coarse flux-permutation diagnostic; the general analysis workflow still exposes that diagnostic with its documented limitations.

## Quick start

Node.js 22 or newer is recommended.

~~~bash
npm install
npm start
~~~

Open http://127.0.0.1:4173.

The local server is a small static-file server implemented with Node built-ins. No backend, database or secret key is needed. For a quick alternative, Python's built-in server also works:

~~~bash
python -m http.server 8000
~~~

## Verification

~~~bash
npm test
npm run test:e2e
~~~

npm test runs JavaScript syntax checks and Node regression tests covering:

- CSV and whitespace parsing, sorting, duplicate handling and invalid files.
- Recovery of injected repeated transit periods.
- Rejection of single-event and flat-noise false positives.
- Quality-flag masking and weighted BLS depth/duration estimates.
- Reproducibility and finite resolution of the permutation diagnostic.
- FITS binary-table parsing, BJD reference handling, mission-specific SAP_QUALITY filtering and the real Kepler-10 Q6 period-recovery benchmark.
- MAST and NASA Exoplanet Archive request contracts.
- Main page asset wiring.

npm run test:e2e runs Playwright Chromium checks covering page load, background-worker demo analysis, real Kepler-10 Q6 benchmark loading, manual CSV upload, a mocked MAST → FITS → quality-filtered import, Exoplanet Archive rendering, and mobile layout overflow.

## Input format

A header row is supported. Column names containing time, BJD, JD or BTJD are recognized as time. Names containing PDCSAP_FLUX, SAP_FLUX, relative_flux, flux or brightness are recognized as flux. Error columns such as flux_err and quality columns such as QUALITY are optional.

Example:

~~~csv
time,relative_flux,flux_error,quality
0.00,1.00012,0.0008,0
0.02,0.99998,0.0008,0
0.04,1.00021,0.0008,0
~~~

Text inputs need at least 10 distinct time/flux observations. Manual files are limited to 100 MB in the UI.

## Method and limitations

### Weighted, phase-binned BLS

The search is a simplified implementation of a weighted periodic box model inspired by the BLS method of Kovács, Zucker & Mazeh (2002). It bins normalized observations by phase for a finite grid of trial frequencies, evaluates box-shaped windows of selected durations using weighted in-transit/out-of-transit means, then refines the best coarse frequency locally.

The browser implementation is not a drop-in replacement for Astropy's BoxLeastSquares implementation. Finite period grids, binning, gaps, cadence, stellar variability and detrending choices can shift the best period and depth. Very large inputs are downsampled uniformly to at most 12,000 observations for the period search; all accepted observations remain in the plot. The search grid is capped at 3,500 trial frequencies, and the UI flags when that cap is reached.

### Radius estimate

For a small, opaque, fully superimposed planet in a simple transit geometry, Rp/Rstar is approximately the square root of transit depth. LumenDip multiplies this ratio by the user-supplied stellar radius. The estimate ignores limb darkening, impact parameter, dilution/blending, grazing geometry, stellar-radius uncertainty and eccentricity effects. The default stellar radius is only a placeholder assumption. Do not interpret the planet-radius result without a reliable stellar characterization and a transit-shape fit.

### Archive dispositions

A Kepler Object of Interest or TESS Object of Interest is not automatically a confirmed planet. The NASA Exoplanet Archive includes candidate, false-positive, confirmed and not-dispositioned states; a KOI/TOI disposition is contextual reference data, not a verdict on the locally analyzed light curve.

### Required validation before research claims

A production scientific workflow would still need, at minimum:

- Mission-specific quality-mask policy and cadence-aware gap handling.
- Detrending / systematic correction that avoids removing transit signals.
- A more thoroughly validated BLS implementation with injection-recovery and window-function analysis.
- Correlated-noise-aware bootstrap or red-noise false-alarm assessment.
- Transit-model fitting including limb darkening and parameter uncertainties.
- Odd/even transit, secondary eclipse, centroid/blend and contamination checks.
- Stellar characterization and independent follow-up.

## Architecture

- index.html: workspace structure and controls
- css/main.css: responsive interface
- js/parser.js: CSV/TSV/TXT/DAT parser
- js/fits.js: supported FITS binary-table reader
- js/mast.js: MAST archive and NASA Exoplanet Archive requests
- js/analysis.js: weighted phase-binned BLS and permutation diagnostic
- js/analysis-worker.js: off-main-thread analysis
- js/chart.js: dependency-free Canvas plots
- js/app.js: UI, uploads, NASA archive workflows and rendering
- scripts/serve.js: local development/test server
- tests/: Node regression and API-contract tests
- e2e/: Playwright browser tests

## Data-source documentation

- [MAST API services](https://mast.stsci.edu/api/v0/_services.html)
- [MAST API request examples](https://mast.stsci.edu/api/v0/pyex.html)
- [NASA Exoplanet Archive TAP guide](https://exoplanetarchive.ipac.caltech.edu/docs/TAP/usingTAP.html)
- [Kepler Objects of Interest table columns](https://exoplanetarchive.ipac.caltech.edu/docs/API_kepcandidate_columns.html)
- [Kepler KOI activity table purpose and releases](https://exoplanetarchive.ipac.caltech.edu/docs/PurposeOfKOITable.html)
- [Astropy Box Least Squares guide](https://docs.astropy.org/en/stable/timeseries/bls.html)

For scientific publications using the NASA Exoplanet Archive, follow its [dataset citation and acknowledgement guidance](https://exoplanetarchive.ipac.caltech.edu/docs/acknowledging_the_archive.html).

## License

MIT. See LICENSE.
