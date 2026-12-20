# Data Sources and Attribution

## Sources used by this application

- **World Bank World Development Indicators (WDI, source 2)** — all economic observations, country/economy metadata and indicator metadata.
- **World Bank Indicators API v2** (`https://api.worldbank.org/v2`) — retrieval of the above; no API key is required.
- Indicator definitions/units as published per series (canonical codes listed in [Analytical Methodology](ANALYTICAL_METHODOLOGY.md)).

## Attribution

> The World Bank Group authorizes the use of this material subject to the terms and conditions on its website, [Legal](https://www.worldbank.org/en/about/legal).

When reusing data or screenshots/exports from this application, attribute the underlying observations to the World Bank (WDI) and note that ranks, changes, benchmarks and other derived results are calculated by this application from those observations — the World Bank does not publish the rank values produced here.

## Terms that govern the data (summary — official text controls)

Per the World Bank Group Terms & Conditions (amended 25 July 2025) and the dataset-specific terms incorporated by reference for Data Catalog datasets:

- Use must comply with the applicable dataset terms; general site/API framing is non-commercial unless the specific dataset terms state otherwise. Confirm the WDI dataset page’s licence wording before any commercial redistribution of the data itself.
- Proper attribution to the World Bank Group (and underlying providers where stated) is required.
- **No endorsement/association:** do not represent or imply World Bank sponsorship, approval, or affiliation; World Bank names/logos are trademarks and are not used here as branding.
- API use must stay within reasonable request volume and applicable terms.

This summary is documentation, not legal advice and not a claim of compliance beyond following the published terms. Dataset-specific terms can differ per series — check the indicator’s DataBank/API metadata before reuse.

## Code vs data licensing

The eventual software licence for this codebase (see `LICENSE` when published; currently pending) covers only the original application code. It does **not** license World Bank data, and World Bank terms do not license the application code. Third-party software dependencies are listed in [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).
