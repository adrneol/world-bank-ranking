# WDI Research Explorer

An independent economic research application built on World Bank World Development Indicators (WDI, source 2). It lets you explore eligible economies, official aggregates and custom groups through inspectable observations, documented calculations, coverage evidence and provenance — with serious attention to numerical correctness, database integrity, refresh reliability and measurement-backed optimization.

**Live site:** [world-bank-ranking.vercel.app](https://world-bank-ranking.vercel.app/) · Public data discovery: `/public-data/` on the same origin (when the read API is enabled on that deployment).

![Overview workspace](docs/assets/screenshots/overview/overview-light-1440.png)

*Overview: focus-economy cards and history for the selected indicator. All values are calculated by the backend from stored World Bank observations.*

## Analytical workspaces

| Workspace | What it answers |
|---|---|
| **Overview** | How has one economy’s indicator evolved, and how does a selected year compare? |
| **Data** | What are the underlying annual observations over a range? |
| **Rank** | Where does an economy rank this year (full table + neighbour verification)? |
| **Movement** | How did values and rank positions move between start, middle and end years — observed or like-for-like? |
| **YoY** | Who grew fastest year over year (ranking + verification)? |
| **Compare** | How do two countries, aggregates or custom groups compare under each supported operation? |
| **Coverage** | Which economies actually have data for this indicator and year? |
| **Audit** | Can this value be traced to a stored World Bank observation and vintage? |
| **Status** | Is the dataset fresh, verified, and which store is serving? |

Plus Home, Guide (chapter-based help for using each workspace), Methodology (in-app, family → metric → basis) and About pages.

## Indicators

Twenty canonical WDI series: GDP per capita and total GDP (current US$, constant 2015 US$, current PPP intl$, constant 2021 PPP intl$), CPI inflation and CPI index, GDP-deflator inflation, exports, imports, FDI inflows and FDI/GDP, official exchange rate, current account, reserves excluding gold, remittances, and population. Units, valid operations and ranking directions are declared in one backend registry; unsupported calculations are unavailable with a reason — never approximated. See [Analytical Methodology](docs/ANALYTICAL_METHODOLOGY.md).

## Architecture and data

React renders backend-calculated results only. Express validates bounded requests and serves human and optional public routes from the same handlers. World Bank retrieval validates source identity, complete pagination and vintage before atomic publication. Storage is libSQL: a Turso primary with local SQLite fallback/serving modes, maintained together by one shared acquisition and independent per-store delta publications (`dataset_state.content_version` is the content generation; source vintage and check freshness are separate facts). Vercel functions forward an allowlist of requests with signed client identity and render public documents.

**Data:** [World Bank WDI](https://databank.worldbank.org/source/world-development-indicators) via the [Indicators API](https://datahelpdesk.worldbank.org/knowledgebase/articles/898581). This independent application is not the World Bank and implies no endorsement. Terms and attribution: [Data Sources and Attribution](docs/DATA_SOURCES_AND_ATTRIBUTION.md).

## Quick start

Requires Node.js ≥ 22.12 (verified on Node 24) and npm. Windows PowerShell:

```powershell
cd backend; npm ci
if (!(Test-Path .env)) { Copy-Item .env.example .env }
cd ../frontend; npm ci
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

Then run `npm run dev` in `backend` (port 3001) and `npm run dev` in `frontend` (port 5173) in separate terminals and open <http://localhost:5173>. Local SQLite (`DB_MODE=local`) needs no other services; Turso is optional. Full instructions, first-run behaviour and verification: [Getting Started](docs/GETTING_STARTED.md) · Every setting: [Configuration Guide](CONFIGURATION_GUIDE.md).

## Documentation

Start at the [documentation index](docs/README.md): user guidebook with screenshots and research walkthroughs, analytical methodology, architecture, codebase guide, complete CLI and configuration references, database/refresh and data-integrity references, measured optimizations, operations, deployment, testing, troubleshooting, security, and data attribution.

## Known limitations

- Scheduled TTL refresh runs only while the backend process executes; suspension delays checks until startup/maintenance resumes. No keep-alive traffic is assumed.
- Render Free can opt into temporary SQLite fallback. The peer may disappear on restart or redeploy. Durable hosted SQLite requires an actually mounted persistent volume. See the [Deployment Guide](docs/DEPLOYMENT_GUIDE.md).
- Long World Bank outages can leave valid-but-stale data; the Status view distinguishes failed attempts from successful verification.
- Ranks are application-derived from World Bank observations (the World Bank does not publish them) and legitimately change when WDI revises history.

## Licence status

The original application code is currently **all rights reserved**. The owner’s software licence approval and copyright details are pending. Third-party software retains its own licence terms, documented in [Third-Party Notices](THIRD_PARTY_NOTICES.md). World Bank WDI data is governed separately by the applicable dataset and indicator terms. See [Data Sources and Attribution](docs/DATA_SOURCES_AND_ATTRIBUTION.md).
