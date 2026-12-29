# v4 Greenfield cleanup boundary

Independent removal cut from `4d822ea1fd11751b4d5ead786fc7602d9c18e10a`. The existing published v3 version remains in Git history and its released packages; this change does not migrate or remove any installed application, user project, media asset, billing record or branch/tag.

Removed obsolete tracked v3 runtime trees `src/main`, `src/preload`, `src/renderer`, `src/shared` (including old migrations/tests), original Colab worker/workflows `colab/`, its old electron-vite/electron-builder/TypeScript entry configs, installer script, legacy desktop/package/QA scripts, and `.github/workflows/ci-release.yml`. The v4 source, its dedicated TypeScript/build/CI scripts, MCP, current assets/resources (including previously stored audio and font licenses), icon, license and documentation remain unchanged. The prior implementation is still reviewable at the commit above, without parallel runtime or migration code.

At the removal baseline, a tracked-tree search over `src/v4`, `scripts/v4*`, `electron.v4.config.ts`, `tsconfig.v4.json` and `.github/workflows/v4-phase0.yml` found no references to the deleted runtime paths, imports via old @main/@shared/@renderer aliases, Colab paths, old build or installer entrypoints. The dedicated v4 gate is:
`pnpm v4:typecheck`, `pnpm exec eslint src/v4`, `pnpm exec vitest run src/v4`, `pnpm v4:build`, `pnpm v4:mcp-build`.

Separate integration intentionally owns package.json, vitest.config.ts and the v4 workflow. Until that integration, the obsolete default package scripts (`dev`, `build`, `preview`, `typecheck`, `candidate:win`, `check:p0`, `audit:layout`, `check:runtime-deps`, `build:win*`, `build:linux*`) still reference deleted v3 entries. Do not use them; reconcile to the v4 commands before making the v4 default. The old vitest alias definitions and README descriptions likewise remain pending integration, not live adapters. No release or update to main/develop is authorized here.
