# Data Sources and Attribution

## Sources used by this application

- **World Bank World Development Indicators (WDI, source 2)** — all economic observations, country/economy metadata and indicator metadata.
- **World Bank Indicators API v2** (`https://api.worldbank.org/v2`) — retrieval of the above; no API key is required.
- Indicator definitions/units as published per series (canonical codes listed in [Analytical Methodology](ANALYTICAL_METHODOLOGY.md)).

## Attribution

Attribute the underlying observations to **The World Bank: World Development Indicators (source 2)** and the data providers named in the indicator metadata. The public [indicator source credits](../frontend/public/data-attribution.txt) identify the providers and official metadata pages for all 20 canonical indicators. When using screenshots, exports or calculated results, identify the underlying WDI observations and the application's derived analyses. The World Bank does not publish the rank values produced here.

## Terms that govern the data (summary — official text controls)

The World Bank dataset terms specify CC BY 4.0 as the default unless a dataset or indicator is labeled differently, with additional dispute-resolution and attribution conditions. The specific dataset terms take priority over conflicting general website terms. The WDI dataset record and metadata for all 20 selected indicators displayed CC BY 4.0 during the review on 21 December 2026. CC BY 4.0 permits copying, adaptation and redistribution, including commercial reuse, subject to its conditions. [World Bank dataset terms](https://www.worldbank.org/ext/en/legal/terms-conditions/datasets), [WDI dataset record](https://datacatalog.worldbank.org/search/dataset/0037712/world-development-indicators), [Data Catalog licensing](https://datacatalog.worldbank.org/public-licenses).

- Retain source and provider credits, link the applicable terms and identify adaptations and application-derived analyses. Review current indicator metadata because third-party restrictions or different terms may apply. [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- WDI Research Explorer is independent of the World Bank. Avoid implying sponsorship, affiliation or endorsement, and follow the World Bank's restrictions on its names, marks and emblems. [World Bank dataset terms](https://www.worldbank.org/ext/en/legal/terms-conditions/datasets).
- The Indicators API provides authorized programmatic access under the applicable terms. [World Bank developer information](https://datahelpdesk.worldbank.org/knowledgebase/articles/889386-developer-information-overview).

## Code vs data licensing

The original application code has no published software licence at present. The proposed software licence, if approved by the owner, will cover the original application code. World Bank data remains subject to its own terms. Third-party software retains its applicable licences and notices. See [Third-Party Notices](../THIRD_PARTY_NOTICES.md).

The committed `backend/test/fixtures/wb-snapshot.json` contains versioned WDI observations and source metadata. The Total GDP and Phase-5 fixtures combine documented WDI anchor observations with synthetic test rows. WDI-derived fixture data and underlying observations in screenshots remain subject to the data terms and provider credit above. Synthetic values are test inputs. Application artwork and screenshots have separate ownership considerations in addition to the underlying data terms. The owner can specify their licensing scope when approving the original software licence.
