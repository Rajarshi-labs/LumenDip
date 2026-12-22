# Real Kepler benchmark fixture

**Target:** Kepler-10 b / KIC 11904151  
**Mission/product:** Kepler Q6 long-cadence PDCSAP light curve  
**Original filename:** `kplr011904151-2010265121752_llc.fits`  
**Observation window:** 2010-06-24 to 2010-09-22 (UTC)  
**Rows:** 4,398 raw cadences; 3,805 quality-zero samples  
**Data product SHA-256:** `24221fb7c7c43353de09eb3d0aabe1f58c80d8f8e64da5f7733b8e7a4bf94f3f`

## Provenance

The original product is public Kepler mission data served by the Mikulski Archive for Space Telescopes (MAST):

- [Original MAST download](https://mast.stsci.edu/api/v0.1/Download/file?uri=mast:KEPLER/url/missions/kepler/lightcurves/0119/011904151/kplr011904151-2010265121752_llc.fits)
- [MAST Kepler public light-curve directory layout](https://stdatu.stsci.edu/kepler/publiclightcurves.html)
- [NASA Exoplanet Archive: Kepler-10](https://exoplanetarchive.ipac.caltech.edu/overview/Kepler-10)
- [Independent raw-file mirror used to seed this fixture](https://github.com/Mo-Ghani/Sampling/blob/6a129ef9e9a95bb16390d1ff30f730957ccd74d3/emcee/kplr011904151-2010265121752_llc.fits)

The fixture's SHA-256 is checked in the regression test. The source metadata identifies Kepler mission data as public domain; the application code remains under the repository's MIT license.

## Benchmark reference

The NASA Exoplanet Archive lists Kepler-10 b as a confirmed planet and gives an orbital period close to **0.83749070 days**. The regression test uses a 0.75–0.95 day search interval, requires the recovered period to be within five minutes of that reference, and checks the real FITS quality mask and repeated-event requirement.

This is a target-level regression test on one quarter of pipeline-corrected PDCSAP data. It is **not** a blind survey test, a proof of planet confirmation, a general mission validation, or a substitute for transit-model fitting and independent vetting. The search interval is informed by the known period; period recovery outside that interval is not tested here.


## Kepler-8 b Q1 benchmark

**Target:** Kepler-8 b / KIC 006922244 / KOI-10.01  
**Product:** `kplr006922244-2009166043257_llc.fits` (Kepler Q1 long cadence)  
**Time span:** 33.47 days  
**Quality-zero normalized observations:** 1,452  
**Original product SHA-256:** `5bc32df02be34ddacb6d95d5e2d0689623bae753f0d989639deeb4c1e5db61ed`  
**Reference orbital period:** 3.522498429 days (NASA Exoplanet Archive DR25 KOI solution)

- [Original MAST download](https://mast.stsci.edu/api/v0.1/Download/file?uri=mast:KEPLER/url/missions/kepler/lightcurves/0069/006922244/kplr006922244-2009166043257_llc.fits)
- [NASA Exoplanet Archive: Kepler-8 b](https://exoplanetarchive.ipac.caltech.edu/overview/Kepler-8)
- [Seed source metadata and preparation script](https://github.com/pk2008uno-jpg/DimmingLab/blob/107ce3651745463fa8b72b4b882c1c42408b8267/scripts/prepare_datasets.py)

The upstream preparation extracts `PDCSAP_FLUX`, applies `SAP_QUALITY == 0`, and normalizes by the positive median. The bundled FITS fixture preserves the primary MAST binary product. The automated regression independently verifies its checksum, recognized quality column, usable row count and period recovery.

This second target tests another host star and another Kepler quarter. Like the Kepler-10 test, its search interval is provided from the known period; it is not a blind discovery test.
