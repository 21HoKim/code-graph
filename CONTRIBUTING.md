# Contributing

- Thanks for helping
- Small on purpose — changes kept light

## Setup

```bash
npm ci
npm run build      # or `npm run watch`
npm test
npm run lint       # the lint (see Lint)
```

- The same, bundled (`scripts/dev.mjs`; on Windows `node scripts/dev.mjs`), the npm packages installed first when `package-lock.json` changed:

```bash
./scripts/dev.mjs                  # build, package, install in VS Code (--editor codium: another editor)
./scripts/dev.mjs check            # type check, lint, tests
./scripts/dev.mjs try              # build, open an example with it, nothing installed (--folder <path>: another folder)
./scripts/dev.mjs check install    # several steps, stopping at the first that fails
```

- Extension from source without installing (rebuild with `npm run build`, then reload that window):

```bash
code --extensionDevelopmentPath="$PWD" examples/cpp/router
```

- Then: **CodeGraph: Open Circuit View** from the command palette
- Editor settings and debug configurations (`.vscode/`): personal, not part of the repository
- Without VS Code:

```bash
node dist/cli.js examples/python/pipeline -o out/graph.json        # analyzer only
node dist/cli.js examples/cpp/features/problems --verify -o out/broken.json  # + compile check
node dist/cli.js trace examples/cpp/router -o out/run.json        # Run & Trace
npm run demo                                                      # out/demo.html — the webview with sample data and traces
# small hostable page that loads ELK from a CDN instead of inlining it:
ELK_CDN=https://cdn.jsdelivr.net/npm/elkjs@0.12.1/lib/ node scripts/build-demo.mjs out/site/index.html en out/cpp-router.json:C++
```

## Layout

| folder | what is in it | rules |
| --- | --- | --- |
| `src/core/` | the analyzer and everything that runs without VS Code, by folder: `analysis/` (extractors in `extract/`, one file per language, `cppnames.ts` for C/C++ names and library APIs, `net-*-apis.ts` for network and file APIs; the linker in `link/`, change impact), `verify/` (compile check), `runtime/` (Run & Trace: build, run, trace model, live, heat), `docker/` (Compose, Dockerfiles), `source/` (code for the panels and the hover preview), `config.ts` | no `vscode` import: it runs in the CLI, worker threads and tests; what depends on the language is in a file per family (`link/`, `verify/checkers/`, `runtime/runners/`), the files beside them are shared |
| `src/host/` | the VS Code side: commands, the circuit panel, Run & Trace and its messages, project settings | |
| `src/webview/` | the circuit view: projection, layout, rendering, timeline, live lanes, container cards; `main.ts` is the app, its larger areas in `details.ts`, `replay.ts`, `heatpanel.ts`, `tooltip.ts` (methods of the app, see docs/ARCHITECTURE.md) | browser code, no Node APIs; UI strings in `i18n.ts` (English and Korean) |
| `src/shared/` | what host, view and analyzer have in common: the languages CodeGraph reads (`langs.ts`), the messages between host and view (`protocol.ts`, `graphpatch.ts`), tables keyed by names from the code (`table.ts`) | adding a language: [ARCHITECTURE § 10](docs/ARCHITECTURE.md#10-adding-a-language) |
| `src/extension.ts`, `src/cli.ts` | entry points of the extension and of `code-graph` on the command line | |
| `runtime/` | the tracers that run inside the user's program: `c/` (C99 + pthreads, C++11 part), `python/` (standard library only) | no dependencies; with tracing off the program must behave exactly as without them |
| `examples/` | programs to try every feature on, per language: `features/<feature>/` folders with a checklist each, and a few realistic programs — see [examples/README.md](examples/README.md) | every README claim is checked in `test/examples.test.ts`; generic names only |
| `test/` | `node --test` suites, one per area (`analyzer`, `trace`, `live`, `compose`, `timeline` …); `examples.test.ts` runs the examples; `golden.test.ts` against the snapshots in `golden/`; `ui/` the browser tests (own `package.json`, Playwright); `lint/` the cases of the lint rules (wrong on purpose, never compiled) | fixtures written to a temporary folder, with generic names |
| `scripts/` | `dev.mjs`, the everyday npm commands bundled; the build (esbuild), the demo page, the release version and notes; `lint/`: `npm run lint`, the repository's lint rules, the baseline of old findings | |
| `schemas/` | `codegraph.schema.json`, `.codegraph.json` for the editor | keep it in step with `src/core/config.ts` (a test compares their keys) |
| `l10n/`, `package.nls*.json` | Korean strings of the host and of `package.json` | English is the source; add both |
| `media/` | the icons the extension ships | |
| `docs/` | [GUIDE](docs/GUIDE.md), [ARCHITECTURE](docs/ARCHITECTURE.md), [VERSIONING](docs/VERSIONING.md), [ROADMAP](docs/ROADMAP.md) (English and Korean where users read them), `images/` for the README | |
| `.github/` | `workflows/ci.yml` (`test`, `ui`, `lint`) and `workflows/visual.yml` (`visual`), `workflows/perf.yml` (`perf`): the checks every pull request needs; `workflows/platforms.yml`: the same tests on macOS, on Windows and with older Pythons; `workflows/publish.yml`: release on every merge into `main`; `rulesets/main.json`: the protection of `main`; `scripts/changelog-pr.sh`: the changelog commit of a release as a pull request | |

- Docker Compose tests: real containers, skipped unless `CODE_GRAPH_DOCKER_TEST=1` and Docker running (set in CI) — `CODE_GRAPH_DOCKER_TEST=1 npm test`
- Tests that time things (`*.timing.test.ts`: the heat checks, the tracer's speed with several threads): run by `npm test` after the others, one at a time (`scripts/test.mjs`), so the other tests are not their load
- The Python the tests trace: the first `python3` on the `PATH`; an older one there (3.8 is the oldest supported) runs the tracer's other way of following a program, `sys.setprofile` instead of `sys.monitoring`
- README GIFs: recorded from code-server with Playwright (drawn cursor, segments cut with ffmpeg, compressed with gifsicle)

## Lint

- `npm run lint`: every lint check, as the `lint` job in CI runs them (`scripts/lint/run.mjs`) — defects only, never style
  - Oxlint (`.oxlintrc.json`): its type-aware rules (TypeScript's types through oxlint-tsgolint) and this repository's rules in `scripts/lint/rules/`, one file each, its header saying the defect it prevents and how to fix what it reports
  - The browser tests' types (`test/ui/tsconfig.json`, after `npm ci` in `test/ui`); `npm run typecheck` checks the rest
  - Ruff (`ruff.toml`) and vermin on the Python tracer and the examples, which run on Python 3.8 and later; ShellCheck on the shell scripts (those Run & Trace writes, `src/core/runtime/shims.ts`, in `npm test`: `test/compose.test.ts`)
  - actionlint and zizmor on the workflows: every action pinned to the commit of its tag, the tag in a comment (`uses: actions/checkout@<commit> # v7`), so a moved tag cannot run other code in a release; no credentials kept after a checkout, except where a step pushes
    - To update an action: `gh api repos/actions/checkout/commits/v7 --jq .sha` says the commit its tag names now; the same commit in every workflow, in one change
  - clang-tidy (`runtime/c/.clang-tidy`) on the C and C++ tracer runtime, on Linux, where its every part builds; the runtime's warnings with strict flags and `-Werror`, by every compiler found, in `npm test` (`test/runtime-hygiene.test.ts`)
  - The Python-side tools at the versions CI uses: `python -m pip install -r scripts/lint/requirements.txt` (clang-tidy too); a tool not installed skipped with a note (a failure in CI)
- TypeScript and oxlint-tsgolint updated together: tsgolint reads the types with a TypeScript of its own, `7.0.2009` made for TypeScript `7.0.2` (checked first by `npm run lint`)
- A finding the rule is wrong about: excused on its line, with the reason
  - TypeScript, JavaScript: `// oxlint-disable-next-line <rule> -- <reason>`; an excuse no longer needed fails
  - Python: `# noqa: <code> - <reason>`; a line that runs only on a newer Python, after a version check: `# novermin - <reason>`
  - C, C++: `// NOLINT(<check>): <reason>`, in a macro `/* NOLINT(<check>): <reason> */`
  - Workflows: `# zizmor: ignore[<audit>] <reason>`
- A rule wrong about many lines: changed or turned off, never excused line by line
- Old findings (`scripts/lint/baseline.json`): counted per rule and file until fixed
  - More than counted: a failure, the findings of that rule in that file shown
  - Fewer: a failure too, until the count comes down — `npm run lint -- --lower-baseline` (it only lowers)
  - A new rule that finds old code: `npm run lint -- --baseline-rule <rule>`, once, in the pull request that turns it on
- A new rule of the repository: a file in `scripts/lint/rules/`, its line in `scripts/lint/plugin.mjs` and in `.oxlintrc.json`, its cases in `test/lint/<rule>.ts` (a line to report ending in `// reported`, checked by `test/lint-rules.test.ts`)
- Languages: no decision by a language's name (`codegraph/lang-branch`) or by a file's ending (`codegraph/file-ending`) — the row in `src/shared/langs.ts` asked instead, or a table the compiler makes complete (`Record<Lang, …>`, `Record<Family, …>`); both rules read the names and endings from that file
  - A file named after a language or family (`python.ts`, `net-cpp.ts`): may name it and its files
- `npx oxlint --fix`: Oxlint's safe fixes, the diff read before committing (a fix can drop a comment)
- In the editor: the Oxc extension reads the same `.oxlintrc.json`, if you want it

## Releases

- Trigger: every merge into `main` changing the extension (`src/`, `runtime/`, `media/`, `package.json`, …) → `.github/workflows/publish.yml`
  - Tests, then the VS Code Marketplace and a GitHub release with the `.vsix`
  - Then the changelog commit ("Unreleased" renamed to the version) as a pull request of its own, merged by the workflow once its checks passed (`.github/scripts/changelog-pr.sh`)
- Docs-only pushes: no release; README changes with the next release, or a manual run (*Actions* → *Publish* → *Run workflow*)
- **What changed, written with the change**: a line under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md) and [CHANGELOG.ko.md](CHANGELOG.ko.md)
  - Under `### Added` / `### Changed` / `### Fixed` (추가 / 변경 / 수정), in words a user understands
  - Style: nested bullets, each ending in a noun phrase (Korean: a noun, no `~해요`/`~함`); no italics in Korean — UI names in bold followed by a noun
  - At release: the section becomes the notes and is renamed to the version (`scripts/release-notes.mjs`); without entries, the commit titles
- Version: `scripts/release-version.mjs` — the next patch after the newest release
  - New minor or major: set in `package.json` (`npm version minor --no-git-tag-version`), then a push
  - Meaning of each number: [docs/VERSIONING.md](docs/VERSIONING.md)
- Sign-in: Marketplace Trusted Publishing (GitHub OIDC), no token in the repository
  - Publisher `21HoKim` policy: owner `21HoKim`, repository `code-graph`, workflow `publish.yml`

## Pull requests

- From outside: a branch of your fork, the pull request into `main`; `npm run typecheck && npm test && npm run lint` before you push
- `main`: changes only through pull requests, merged only with the required checks passed (ruleset `.github/rulesets/main.json`) — no direct push, no force push
- Required checks
  - `test` (`ci.yml`): type check, `npm test` — unit tests, the examples, golden snapshots, Docker Compose — and packaging
  - `lint` (`ci.yml`): `npm run lint` (see Lint)
  - `ui` (`ci.yml`): the circuit view in a browser (`test/ui/*.spec.ts`)
    - `behavior.spec.ts`: levels, opening and closing blocks, details, search, class members, problems, legend, timeline (wheel, scrollbar, seeking, speeds), a workspace over the file limit, the view limit
    - `view.spec.ts`: the same picture with or without a run, live or replayed (blocks in place, the view not moving, one range of wire widths, charges along the call stacks); wiring at every level of every sample, with the usual and the compact placement (no wire round the picture, wires side by side 6 px apart or more, never on one line); work the view skips (a picture seen before not laid out again, charges drawn in a worker and flowing during a pan or zoom, or without a worker not redrawn during one); wires through no block but those holding their ends; the code alone drawing nothing; replay values covering no block; a zoom of a large view keeping up with the wheel (wires drawn in the forms that cost little, a redraw holding the view back under 0.6 s); the picture zoomed out the same one, only smaller
  - `visual` (`visual.yml`): screenshots of the view on the base branch and on the pull request, same data and browser, compared pixel by pixel
  - `perf` (`perf.yml`): the view's speed on the base branch and on the pull request, same data, browser and machine, taking turns (`test/ui/perf.mjs`): the main thread's busy share while idle, hovered, panned, zoomed and replaying, the time to pick levels and open blocks, and how late a large view follows a drag and a wheel zoom; slower than the base past the tolerance fails
- Also run, not required: `Platforms` (`platforms.yml`), `npm test` on macOS and Windows with the runner's own compilers, Python and debuggers, and on Linux with Python 3.8 and 3.11 — what a system cannot do skipped by the tests themselves, with the reason, and the failures listed on the run's page
- Branch up to date with `main` before merging (strict checks): **Update branch** on the pull request, then the checks again
- Merge method: a merge commit or a rebase to keep each commit, squash for a single change
- Another required check: in `.github/rulesets/main.json` and in `checks` of `.github/scripts/changelog-pr.sh`, which reports the checks on a release's changelog pull request (`test/workflows.test.ts` compares the two), then the ruleset applied again (below)
- Repository settings behind it, once by an admin, after `ci.yml`, `visual.yml` and `perf.yml` are on `main` (a required check has to exist before it can be required)

```bash
gh api -X PUT repos/21HoKim/code-graph/actions/permissions/workflow -F can_approve_pull_request_reviews=true  # Publish opens the changelog pull request
gh label create ui-change -R 21HoKim/code-graph --color FBCA04 --description "Intended change in how the circuit view looks"
gh label create perf-change -R 21HoKim/code-graph --color FBCA04 --description "Intended change in how quick the circuit view is"
gh api -X POST repos/21HoKim/code-graph/rulesets --input .github/rulesets/main.json                          # the protection of main
```

- After a change to `main.json` is on `main`, an admin applies it to the ruleset that is there (a second `POST` would add another one)

```bash
id=$(gh api repos/21HoKim/code-graph/rulesets --jq '.[] | select(.name | startswith("main:")).id')
gh api -X PUT "repos/21HoKim/code-graph/rulesets/$id" --input .github/rulesets/main.json
```


### Checks that fail on purpose

- Analysis or a run changed (golden snapshot)
  - The failure: the snapshot file and the lines that changed (`-` gone, `+` new)
  - Meant: `UPDATE_GOLDEN=1 npm test`, then the files in `test/golden/` committed with the change — the diff of the pull request showing what moved
- Look changed (`visual`)
  - The run's summary: the scenarios that differ; the `visual-report` artifact: before, after and difference for each
  - Meant: the `ui-change` label on the pull request → `visual` runs again and passes, the differences still listed
- Slower (`perf`)
  - The run's summary: each scenario on the base and on the pull request; the `perf-report` artifact: the same as JSON
  - Meant (a feature that costs time): the `perf-change` label on the pull request → `perf` runs again and passes, the numbers still listed
  - Over its limit (the wheel zoom of a large view): no label lifts it; the circuit has to be drawn at less cost
- Behavior changed (`ui`)
  - The test in `test/ui/` updated with the change, in the same pull request — a test removed only with the feature it checks
- A lint finding (`lint`)
  - The failure: each finding with its rule and how to fix it, also as a note on the line of the pull request
  - Meant: the code fixed; where the rule is wrong about the line, excused there with the reason (see Lint)
  - Old findings fixed: `npm run lint -- --lower-baseline`, the lowered `scripts/lint/baseline.json` committed with the fix

### Running the checks locally

- From the repository root; Chromium for Playwright once (`npx playwright install chromium` in `test/ui`)

```bash
npm run typecheck && npm test        # test (Docker Compose part: CODE_GRAPH_DOCKER_TEST=1)
npm run lint                         # lint (python -m pip install -r scripts/lint/requirements.txt once)
UPDATE_GOLDEN=1 npm test             # test/golden/ rewritten after an intended change

npm run demo                         # out/demo.html — the page the browser tests open
(cd test/ui && npm ci && npx playwright test)        # ui (`npx playwright test --ui`: step by step)

# visual: main in a worktree, built; both pages with this checkout's data; shot and compared
git worktree add ../cg-main main && (cd ../cg-main && npm ci && node scripts/build.mjs)
node test/ui/build-page.mjs ../cg-main out/visual/before.html
node test/ui/build-page.mjs . out/visual/after.html
node test/ui/visual.mjs shoot out/visual/before.html out/visual/before
node test/ui/visual.mjs shoot out/visual/after.html out/visual/after
node test/ui/visual.mjs compare out/visual/before out/visual/after out/visual/report   # → out/visual/report/index.html
(cd test/ui && node perf.mjs ../../out/visual/before.html ../../out/visual/after.html ../../out/perf)   # perf: the same two pages
```

### Contents

- New resolution rules: an example (a line in the matching `examples/<language>/features/` folder and its README checklist, or a snippet in a test) plus a test assertion
- Uncertain links: marked `guess` rather than invented; no link the analyzer cannot justify
- Instrumenter changes: stable line numbers (probes on the line of the `{`) plus a test in `test/trace.test.ts`
- UI strings: through `src/webview/i18n.ts` (English + Korean)
- Every language: a feature or fix for one of C, C++ and Python is made for the others it applies to, or the pull request says why not (C++ namespaces, for example, exist only in C++)
- Generic names only: examples, tests, comments and messages use made-up names (`Server`, `Customer`, `f`), never code from private projects
- Korean text (UI strings, `*.ko.md`): the formal style (합니다체) throughout, short labels as nouns, the terms already used in `i18n.ts` and the Korean guide
- Docs other than READMEs: bullet points ending in noun phrases, as in the changelog
