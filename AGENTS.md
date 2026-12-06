# Agent notes

- Bun, TypeScript strict. `bun run check` runs typecheck (`bun check --no-script`), format check (`bun fmt`, options in `bunfig.toml` `[fmt]`) and Biome lint, and runs automatically in the `.husky/pre-commit` hook. Use `bun run lint:write` to auto-fix, `bun test` for unit tests, and `bun run test:integration` to run the full suite against ephemeral Docker Postgres and Redis containers (cleaned up on exit).
- Tooling (tsconfig, biome, build script, CI and release-please) mirrors `HansKristoffer/better-graphile-worker`; copy from there rather than inventing new setups.
- Each subpath export lives in its own `src/<subpath>/` folder with an `index.ts` that lists its exports by name (no `export *`), and is listed in `package.json` `exports`. Export only what an app calls or names in a type; everything else stays internal to its module.
- Wire names shared by server and client (part types, refusal codes, body and thread schemas) live in `src/protocol`; other modules import them from there instead of redefining or re-exporting them.
- Keep the library a thin layer: prefer native features of the peer libraries and hanzio over wrappers, and add an option only when an app needs it.
- `api.txt` lists every public export; CI fails when it is stale. After changing an export run `bun run api`. A diff that removes or renames a line there, adds a value to a union apps switch over, or needs wiring in the app gets a section in `UPGRADING.md` in the same PR, under the version release-please will give it: each removed export with its replacement, the wiring as code, and what to check afterwards. It ships in the tarball with `CHANGELOG.md`, where upgrading agents read it.
- `README.md` and `UPGRADING.md` ship in the public tarball: never name the apps that use the library or their file paths.
- Shared test fixtures are modules named `*Fixtures.test.ts` (or `stub-fetch.test.ts`): the `.test.ts` suffix keeps them out of the build and the tarball.
- Never publish to npm or merge release PRs; the maintainer does that.
