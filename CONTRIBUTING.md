# Contributing

Thanks for helping improve **Personal Gmail Read Tracker**!

## Local Setup

1. Fork and clone the repository.
2. Start the local zero-dependency mock backend:
   ```bash
   API_SECRET=dev-secret node backend/dev-server.js
   ```
3. Load `extension/` unpacked in `chrome://extensions/` (enable Developer mode).
4. Point **Settings → Backend Worker URL** to `http://localhost:8787` with `dev-secret`.

## Quick Checks Before Opening a PR

```bash
node --input-type=module --check < backend/worker.js
node --check backend/dev-server.js
node --check extension/background.js
node --check extension/content.js
node --check extension/popup.js
```

## Guidelines

- Never commit secrets, personal Worker URLs, or KV namespace IDs (use `backend/wrangler.local.toml`, which is gitignored).
- Keep the extension **zero-OAuth** (no Google API scopes required).
- Preserve the per-email URL allowlist on `/c/:id` to prevent open-redirect vulnerabilities.
- Avoid introducing unnecessary build steps or heavy runtime dependencies.
