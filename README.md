# LumenDip

LumenDip is a browser-based exoplanet transit photometry exploration tool. It visualizes time-series stellar brightness and runs a transparent, simplified box-least-squares-style search for repeating dips.

**Important:** LumenDip is an educational/research prototype, not a validated exoplanet discovery pipeline. A periodic signal is a candidate for further vetting, not a confirmed planet. False positives can arise from stellar variability, eclipsing binaries, instrumental systematics, data gaps and other effects.

## What it does

- Loads CSV, TSV, whitespace-delimited TXT and DAT files containing time and flux columns.
- Processes the selected file locally in the browser; no upload service or backend is used.
- Normalizes flux using a robust upper-quantile reference level.
- Searches a user-selected period range for repeating box-shaped flux dips. For very large uploads, the period screen uses up to 30,000 uniformly spaced observations; all observations remain available to the plotted series.
- Displays a light curve and a phase-folded view when repeat events can be identified.
- Reports transit depth, a screening SNR statistic, observed event count, a trial period and duration.
- Estimates planet radius from depth only when an assumed host-star radius is provided.

## Run locally

No build step or dependency installation is required for the website. Because the app uses JavaScript modules, serve the directory over HTTP rather than opening index.html as a file URL.

For example, with Python installed:

~~~bash
python -m http.server 8000
~~~

Then open http://localhost:8000.

## Tests

Node.js 20 or newer is recommended.

~~~bash
npm test
~~~

The tests cover parsing, malformed input, repeated-period recovery and the single-transit limitation.

## Input format

The first two columns should contain observation time and measured flux. A header row is supported. Column labels containing time, BJD, JD or BTJD are recognized as time columns; labels containing flux, brightness or relative_intensity are recognized as flux columns.

Example:

~~~csv
time,relative_flux,flux_error
0.00,1.00012,0.0008
0.02,0.99998,0.0008
0.04,1.00021,0.0008
~~~

Comment lines beginning with # or // are ignored. At least ten distinct numeric time/flux observations are required. The file size limit in the UI is 20 MB.

## Interpretation and scientific limitations

### Period search

The current search is a compact, phase-binned box-search approximation. It tests a finite grid of trial periods and transit-window widths. It is designed to make the workflow understandable and usable in a browser, not to reproduce a production-grade BLS implementation. Grid resolution, sampling cadence and gaps can bias the reported period and duration.

### SNR and candidate label

The displayed SNR is a screening statistic derived from the estimated transit depth, robust scatter and in-transit sample count. The 7.1-sigma value is used as a familiar screening heuristic; it is **not** a calibrated false-alarm probability and the UI does not claim AI confidence.

### Planet radius

The approximate radius uses Rp/Rstar approximately equal to square root of fractional transit depth, then multiplies by the user-entered stellar radius. This assumes a simple, fully superimposed, opaque-planet transit and ignores limb darkening, impact parameter, dilution, stellar uncertainty and other effects. A wrong stellar radius yields a wrong planet radius.

### Before scientific use

A serious validation pipeline needs careful quality-flag handling, outlier and systematic correction, robust detrending, more complete BLS period refinement, bootstrap or injection/recovery false-alarm assessment, transit-shape fitting, secondary-eclipse and odd/even checks, centroid and blend vetting, stellar characterization and independent follow-up. Do not use this prototype to announce a confirmed planet.

## Architecture

- index.html: page structure and controls
- css/main.css: responsive interface
- js/parser.js: text photometry parser
- js/analysis.js: normalization, period search and derived quantities
- js/chart.js: dependency-free canvas plots
- js/app.js: browser UI and file handling
- tests/analysis.test.js: Node test suite

## License

MIT. See LICENSE.
