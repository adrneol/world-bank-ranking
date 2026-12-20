# Security

## Trust boundaries

- **Browser → hosting functions → backend:** production analytical requests are forwarded only for allowlisted routes/methods from a fixed server-configured origin, without redirects or cookie forwarding. When `API_PROXY_SECRET` is set, the backend requires a signed, short-lived, method/path-bound identity (using the platform-overwritten client IP); unsigned analytical ingress is denied (403). Health/capability checks stay available; invalid forwarding claims never become client identity. The only forwarded POST is manual refresh, which keeps its own bearer authorization + rate limit.
- **Backend is authoritative:** route validators, bounded parameterized queries, rate limits and capability gates live server-side. The frontend renders backend results; robots/public documents guide discovery and never grant authorization.
- **Refresh administration:** `POST /api/data/refresh` requires `REFRESH_ADMIN_TOKEN` when configured (production must configure it) plus rate limiting. Never expose dev hooks in production (`ALLOW_DEV_HOOKS` + non-production only; routes absent in production).

## Secrets handling

Secrets (server-only): `TURSO_AUTH_TOKEN`, `REFRESH_ADMIN_TOKEN`, `API_PROXY_SECRET`, and the Turso URL / `BACKEND_API_ORIGIN` as private infrastructure identifiers (not credentials themselves). Rules: keep them only in active env files/hosting settings (git-ignored), never in `VITE_*` (public by design), never in logs, screenshots, issues or commits. Templates ship blank placeholders only.

**Exposure response:** any credential ever pushed to a public repo must be treated as compromised — removing it from history does not revoke it. Rotate from the provider console, update all consumers together, restart/redeploy, verify. History sanitization in this release removed a private backend hostname from old revisions; no credential values were found by the comprehensive scan (see release notes in repo history), and the backend address itself was not changed.

## Public-release hygiene (applied)

Active `.env` files, databases, backups, logs and private evidence are git-ignored and excluded from the public tree; `.gitignore` does not untrack previously committed files, which is why history was rewritten rather than merely ignored. Release verification re-scans the rewritten history (Gitleaks) plus targeted project-specific checks. Residual copies (forks, clones, caches) cannot be recalled by a rewrite — rotate anything that was ever a true credential.

## Reporting

Do not open public issues with live endpoints, tokens, or unredacted logs. Redact values, keep commit/file references, and contact the repository owner privately for credential-related reports.
