# Documentation Index

Start here. The [root README](../README.md) is the project overview; this index organizes the detailed references. The authoritative environment-variable reference lives at the repository root because the test suite asserts it — it is linked, not duplicated: **[Configuration Guide](../CONFIGURATION_GUIDE.md)**.

## For users

- [Getting Started](GETTING_STARTED.md) — install, configure, run, and verify locally (Windows PowerShell first).
- [User Guide](USER_GUIDE.md) — illustrated guidebook for every workspace, with real screenshots, basis explanations, Like-for-Like, and worked research walkthroughs.

## For analysts and reviewers

- [Analytical Methodology](ANALYTICAL_METHODOLOGY.md) — all 20 indicators, exact formulas, eligibility/undefined rules, ranking method, Like-for-Like semantics, worked examples.
- [Data Integrity](DATA_INTEGRITY.md) — validation, fingerprints, cross-database verification, and dated verification evidence.

## For developers and operators

- [Architecture](ARCHITECTURE.md) — system, request, refresh, failover and publication diagrams (Mermaid).
- [Codebase Guide](CODEBASE_GUIDE.md) — what every meaningful source file does and where to debug what.
- [Configuration Guide](../CONFIGURATION_GUIDE.md) — root-level complete environment reference (56 backend + 12 frontend template keys, plus code-only keys).
- [CLI Reference](CLI_REFERENCE.md) — every supported command with preconditions, effects and exit codes.
- [Database and Refresh](DATABASE_AND_REFRESH.md) — SQLite/Turso, serving modes, TTL, dual-store publication, vintage vs freshness vs generation.
- [Optimization](OPTIMIZATION.md) — implemented optimizations with measured, workload-scoped evidence.
- [Operations Guide](OPERATIONS_GUIDE.md) — daily operation, health checks, refresh, verification, backup and recovery.
- [Deployment Guide](DEPLOYMENT_GUIDE.md) — supported hosting topology, configuration, verification and rollback notes.
- [Testing and Validation](TESTING_AND_VALIDATION.md) — test suites, browser checks, and what passing tests do/do not prove.
- [Troubleshooting](TROUBLESHOOTING.md) — symptom → likely cause → safe diagnostics → recovery.
- [Security](SECURITY.md) — trust boundaries, secrets handling, public-release hygiene.
- [Data Sources and Attribution](DATA_SOURCES_AND_ATTRIBUTION.md) — World Bank terms, attribution, and what the code licence does not cover.

Screenshots live under [`assets/screenshots/`](assets/screenshots/) organized by workspace and are embedded beside the instructions they illustrate in the user guide. They were captured from the real application running against local fixture/populated test databases (no live writes); the homepage screenshot was refreshed for Update 016, while workspace screenshots predate the Guide header tab (cosmetic only — workspace content is unchanged).
