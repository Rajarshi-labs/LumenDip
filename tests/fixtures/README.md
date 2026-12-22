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
