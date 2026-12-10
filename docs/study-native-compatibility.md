# Study native backend compatibility

The standalone Study backend is `https://study.ekatech.net`. The former `ekatech.net` origin no longer serves the native Study deployment. Keep stored tokens, vault IDs and asset IDs intact: the existing `obs_` bearer-token, auth state, vault and binary multipart contracts remain unchanged.

The matching server routes and browser login approval flow are restored in Ezakamak/ekatech-study-ios, branch `codex/native-maintenance-20261210`. Deploy that backend and its idempotent Obsidian schema migration before releasing this plugin change. This branch does not deploy services or migrate user data.

Validation: `npm run validate:study` verifies the auth origin/callback/state, secure identifiers and lossless binary multipart parsing. `npm run check` passes lint, TypeScript/build, grid, lightbox and release checks. Real Obsidian mobile/desktop auth, account changes, expiration, revoked tokens and duplicate image retries still require end-to-end validation against the deployed backend.
