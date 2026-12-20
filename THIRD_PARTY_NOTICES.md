# Third-Party Notices

The original application code has no published software licence at present. The notices below cover third-party software. World Bank data is governed separately by its dataset and indicator terms. See [Data Sources and Attribution](docs/DATA_SOURCES_AND_ATTRIBUTION.md).

## Direct dependencies (verified from installed package metadata)

### Backend (`backend/package.json`)
- `@libsql/client` — MIT
- `cors` — MIT
- `express` — MIT

### Frontend (`frontend/package.json`)
- `react` — MIT
- `react-dom` — MIT
- `recharts` — MIT

### Development dependencies
- `@types/react`, `@types/react-dom` — MIT
- `@vitejs/plugin-react` — MIT
- `jsdom` — MIT
- `oxlint` — MIT
- `vite` — MIT
- `vitest` — MIT

## Transitive dependencies

The locked backend tree contains 92 package entries (84 installed for the review platform). The locked frontend tree contains 171 (121 installed), including platform-specific optional and development packages. The declared licences are MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, MPL-2.0, MIT-0, BlueOak-1.0.0, CC0-1.0, 0BSD and MIT AND ISC. No GPL-family licences were identified in the locked metadata.

The [browser distribution notices](frontend/public/third-party-notices.txt) reproduce the licence and copyright notices from the 44 runtime dependency entries, including the pinned `victory-vendor` 37.3.6 [upstream MIT licence](https://github.com/FormidableLabs/victory/blob/v37.3.6/LICENSE.txt) and its 13 vendored licence files. The vendored D3 files include BSD-3-Clause obligations alongside MIT and ISC. The file also includes the Vite core notice for starter-template material. Keep these notices available with browser builds and update them when dependencies change.

MIT, ISC and the BSD licences require their applicable notices to accompany distributed copies. Apache-2.0 requires preserving the applicable licence, notices and modification statements. The MPL-2.0 packages here are development tooling (Lightning CSS and platform bindings). Redistribution of their covered files requires complying with the MPL source-availability and notice requirements. MIT-0, 0BSD and CC0 have their own permissive terms. Blue Oak licensed software requires the licence or its link to accompany recipients. [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0), [MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/), [Blue Oak](https://blueoakcouncil.org/license/1.0.0).

An installed package's declared identifier is an inventory aid. Its actual licence text governs redistribution. Some server/tool packages lack a licence file at their package root, so consult the exact upstream package licences before redistributing those packages as binaries or archives. For example, the libSQL client's [upstream licence](https://github.com/tursodatabase/libsql-client-ts/blob/main/LICENSE) is MIT. The repository's package lockfiles reference dependencies without checking their package binaries into source control.

## Data

World Bank WDI observations are subject to the [dataset terms](https://www.worldbank.org/ext/en/legal/terms-conditions/datasets) and applicable indicator licences. The [indicator source credits](frontend/public/data-attribution.txt) identify the providers. Ranks, changes, benchmarks and other derived results are this independent application's calculations.
