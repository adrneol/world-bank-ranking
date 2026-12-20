# Third-Party Notices

This project’s own code licence is recorded in `LICENSE` when published (currently pending owner approval — see `README.md`). The notices below cover third-party software dependencies. World Bank data is **not** licensed under this project’s code licence; see [Data Sources and Attribution](docs/DATA_SOURCES_AND_ATTRIBUTION.md).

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

The locked transitive trees (`backend/package-lock.json`, `frontend/package-lock.json`) were inventoried during release preparation. Licence census of installed top-level packages: MIT (majority), ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, MPL-2.0 (2 packages — their own files remain under MPL-2.0), BlueOak-1.0.0 (1), CC0-1.0 (1). No GPL-family licences were found in that census. Each package retains its own licence; consult its `package.json`/lockfile entry for the authoritative text. If any notice is missing for a redistributed component, please open an issue.

## Data

World Bank World Development Indicators data, retrieved via the World Bank Indicators API, is subject to the World Bank’s dataset terms (attribution required; no endorsement implied). This application calculates derived results (ranks, changes, benchmarks) from those observations; derived values are application results, not World Bank publications.
