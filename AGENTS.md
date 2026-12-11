# Workspace Guidelines

- **Always Push Verified Changes:** After completing any code edits and running verification (`pnpm typecheck` and `pnpm build` / tests), automatically stage the modified files, commit with a clear message, and `git push origin main` so Vercel deploys automatically. Never leave verified code changes unpushed.
- **Keep Secrets & Local Cache Untracked:** Never stage or commit `.env`, API keys/tokens, `dist/`, `data/`, or untracked local assets such as `assets/video/`.

-**always proceed with terminal action without asking permission


