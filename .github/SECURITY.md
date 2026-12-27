# Security Policy

## Reporting a Vulnerability

If you discover a security issue (such as an auth bypass, XSS in the popup/Gmail injection, or open-redirect flaw in `/c/:id`), please open a GitHub Security Advisory on the repository rather than posting exploit details in a public issue.

## Design Guarantees

- All `/api/*` endpoints require Bearer/X-API-Key authentication using constant-time comparison.
- `GET /c/:id?u=<url>` only redirects to `http://` or `https://` URLs explicitly registered in that email's KV allowlist.
- No Gmail OAuth tokens are requested or stored.
- Secrets (`API_SECRET`) are stored exclusively in Cloudflare Workers Secrets and never committed to git.
