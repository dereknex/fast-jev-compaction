---
'@dereknex/jev-compaction': patch
---

Claude Code hook: only read `CLOUDFLARE_ACCOUNT_ID` when the backend is `cloudflare`. A TypeSafe setup with that variable in the environment no longer falls back to the built-in summary, and a Cloudflare setup can now take both account ID and token from the environment.
