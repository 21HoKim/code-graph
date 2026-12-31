# Contributing

[한국어](CONTRIBUTING.ko.md) · [README](README.md) · [Guide](docs/GUIDE.md) · [Architecture](docs/ARCHITECTURE.md) · [Examples](examples/README.md)

- CodeGraph: open source under the [MIT license](LICENSE), contributions of every size welcome
- Languages here: English or Korean, whichever you write best, in issues and pull requests

| You want to | Start with |
| --- | --- |
| report something broken | [an issue](#issues) with the *Bug* form |
| report a block or wire that is wrong or missing | [an issue](#issues) with the *Wrong picture* form: a few lines of code are enough |
| suggest a feature | [an issue](#issues) with the *Idea* form; [ROADMAP](docs/ROADMAP.md) for what is already thought of |
| correct a text or a translation | [a pull request](#your-first-pull-request) straight away |
| fix a bug, add an example or a test | [a pull request](#your-first-pull-request) straight away; issues labelled [`good first issue`](https://github.com/21HoKim/code-graph/labels/good%20first%20issue) or [`help wanted`](https://github.com/21HoKim/code-graph/labels/help%20wanted) for something to begin with |
| build a larger feature, change the structure | an issue first, so that the design is agreed before the work |
| add a language | an issue first, then [ARCHITECTURE § 10](docs/ARCHITECTURE.md#10-adding-a-language) |

- Further down, for when you need it: [setup](#setup), [layout of the repository](#layout), [lint](#lint), [releases](#releases), [required checks](#pull-requests), [checks that fail on purpose](#checks-that-fail-on-purpose)

## Your first pull request

Needs Git, Node.js 22 (the version CI uses) with npm, and VS Code to look at the result. The tests of a language whose compiler or interpreter you do not have are skipped, and CI runs them.

1. Fork the repository on GitHub, then clone your fork and make a branch from `main`:

   ```bash
   git clone https://github.com/<you>/code-graph && cd code-graph
   git switch -c fix/import-alias
   ```

2. See it run before changing anything (Windows: `node scripts/dev.mjs try`):

   ```bash
   ./scripts/dev.mjs try              # builds, opens an example in a VS Code window with your build
   ```

3. Make the change. Where to look, and what goes with it: [Contents of a pull request](#contents-of-a-pull-request)
4. Add the test that fails without the change, and run only that one while you work:

   ```bash
   npm test -- --test-name-pattern="import alias"
   ```

5. Commit, then run the checks of a pull request on that commit before you push:

   ```bash
   ./scripts/dev.mjs check            # what CI runs, as far as your machine can
   ```

6. Push, and open the pull request into `main`. The template asks what changed, why, and how you checked it

- What happens then
  - The checks run on the pull request; on a first contribution GitHub may wait for a maintainer to start them
  - A red check says in its log or summary what differs: [Checks that fail on purpose](#checks-that-fail-on-purpose) for what to do about each
  - Labels (`ui-change`, `perf-change`): set by a maintainer, so an intended change of look or speed said in the pull request is enough
  - Not finished, or stuck: a draft pull request with your question in it

## Issues

- One problem or idea per issue, after a search through the [open and closed ones](https://github.com/21HoKim/code-graph/issues?q=is%3Aissue)
- [Limitations](docs/GUIDE.md#limitations) in the guide: known gaps, with their reasons
- **Nothing private**: issues are public. No code, names, paths, addresses or screenshots from a private project; the smallest made-up program that shows the same thing instead (`Server`, `Customer`, `f`)
  - A graph or trace JSON holds file paths, names and recorded values: only from a made-up program
- Title: where it happens, then what happens

| Instead of | Write |
| --- | --- |
| `Doesn't work` | `Run & Trace: a program that reads stdin never ends` |
| `Python bug` | `Python: no wire for a method called through a dictionary` |
| `Improve the UI` | `Circuit view: search also by file name` |

A report that can be worked on at once (made up):

````markdown
Title: C++: no wire for a call through a reference member

Code (main.cpp, the whole program):

```cpp
struct Server { void start() {} };
struct App { Server& server; void run() { server.start(); } };
int main() { Server s; App{s}.run(); }
```

Expected: a wire `App::run` → `Server::start`
Shown: `App::run` without any wire
CodeGraph 0.7.0, VS Code 1.105, Ubuntu 24.04, g++ 13
````

## Contents of a pull request

- One subject per pull request; a refactoring apart from a change of behaviour
- With the change, in the same pull request

| Change | Code | Test | Also |
| --- | --- | --- | --- |
| a block or wire found in one file | `src/core/analysis/extract/` | `test/analyzer.test.ts` | a line in the matching `examples/<language>/features/` folder and its README checklist |
| a call resolved across files | `src/core/analysis/link/` | `test/analyzer.test.ts` | the same |
| network and file APIs (*Outside*) | `src/core/analysis/extract/net-*.ts`, `src/core/analysis/outside/` | `test/outside.test.ts` | |
| compile check | `src/core/verify/` | `test/compilecheck.test.ts`, `test/preproc.test.ts`, `test/buildflags.test.ts` | |
| what is read, kept and sent when a workspace is opened or a file saved | `src/core/workspace/` | `test/workspace.test.ts` | |
| what the extension does in the editor: commands, files saved, a view opened and closed | `src/extension.ts`, `src/host/` | `test/extension.test.ts`: the built extension run with a stand-in for VS Code (`test/vscode.ts`) | |
| Run & Trace, the tracers | `src/core/runtime/`, `runtime/` | `test/trace.test.ts`; `test/unchanged.test.ts` for a program that tracing disturbed | |
| the circuit view | `src/webview/` | `test/projection.test.ts` and its neighbours; `test/ui/behavior.spec.ts` for what is clicked | a picture before and after |
| words on the screen | `src/webview/i18n.ts`, `l10n/`, `package.nls*.json` | `test/strings.test.ts` (there already) | English and Korean |
| an example | `examples/<language>/features/<feature>/` | `test/examples.test.ts` | its README checklist, the snapshot (`UPDATE_GOLDEN=1 npm test`) |
| documents | `*.md` | `test/docs.test.ts` (there already) | the Korean file (`*.ko.md`) where there is one |

- **Every language**: a feature or fix for one of C, C++ and Python is made for the others it applies to, or the pull request says why not (C++ namespaces, for example, exist only in C++)
- **Generic names only**: examples, tests, comments, commits and messages use made-up names (`Server`, `Customer`, `f`), never code from private projects
- **What a user notices**: a line under `## Unreleased` in both changelogs (style: [Releases](#releases)), and the guide ([English](docs/GUIDE.md), [Korean](docs/GUIDE.ko.md)) where it describes it
- The cause fixed for every case of its kind, rather than the one case that showed it
- New resolution rules: an example (a line in a feature folder, or a snippet in a test) plus a test assertion
- Uncertain links: marked `guess` rather than invented; no link the analyzer cannot justify
- Instrumenter changes: stable line numbers (probes on the line of the `{`) plus a test in `test/trace.test.ts`
- UI strings: through `src/webview/i18n.ts` (English + Korean)
- Korean text (UI strings, `*.ko.md`): the formal style (합니다체) throughout, short labels as nouns, the terms already used in `i18n.ts` and the Korean guide
- Korean not your language: the English alone, said in the pull request, and a maintainer adds the Korean
- Docs other than READMEs: bullet points ending in noun phrases, as in the changelog

## Commits and titles

- Branch: `fix/…`, `feat/…` or `docs/…` with a few words (`fix/import-alias`)
- Title of a commit and of a pull request: the area, a colon, what is true now — in English, since a release without changelog entries uses the commit titles as its notes
  - Areas: a language (`Python`), a part of the product (`Circuit view`, `Run & Trace`, `Outside`, `Heat`), or `Docs`, `Tests`, `Lint`, `CI`
  - No issue number and no `feat:` / `fix:` prefix needed: the issue goes in the description (`Closes #123`)
  - Checked by `./scripts/dev.mjs check`, with the hook also before a push
- Body of a commit: why, and what is not obvious from the diff; none for a small change
- A commit for each step that stands on its own, tests included

| Instead of | Write |
| --- | --- |
| `fix bug` | `Python: a call through an import alias gets its wire` |
| `Update cpp.ts` | `C++: overloads told apart by the number of arguments` |
| `WIP`, `review comments` | the change folded into the commit it belongs to, or a title of its own |

A description that can be reviewed at once (made up):

```markdown
## What and why

A Python call through an import alias (`import shop.pricing as p`, then `p.tax()`) had no wire: the alias was looked
up only at the top of the file, not in a function's own imports. Both are read now.

Closes #123

## How it was checked

- New test: `import alias inside a function` in `test/analyzer.test.ts`, failing without the change
- Opened `examples/python/features/calls`: `main` → `tax` is there
- C and C++: nothing to do, they have no import aliases; `using` declarations have their own tests
- Not checked: Windows
```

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
./scripts/dev.mjs package          # only the .vsix, and how to install it (what ./build.sh runs)
./scripts/dev.mjs quick            # type check, lint, tests of the files as they are
./scripts/dev.mjs check            # every check of a pull request, on the last commit (see "Before a push")
./scripts/dev.mjs hooks            # once: git stops the push of a commit that `check` did not pass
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
node scripts/build-demo.mjs out/page.html en out/graph.json:Pipeline out/run.json:Router   # the same page with analyses of your own
```

## Layout

| folder | what is in it | rules |
| --- | --- | --- |
| `src/core/` | the analyzer and everything that runs without VS Code, by folder: `analysis/` (extractors in `extract/`, one file per language, `cppnames.ts` for C/C++ names and library APIs, `net-*-apis.ts` for network and file APIs; the linker in `link/`, change impact), `workspace/` (all of it for one workspace, on a thread of its own, as the extension asks for it), `verify/` (compile check), `runtime/` (Run & Trace: build, run, trace model, live, heat), `docker/` (Compose, Dockerfiles), `source/` (code for the panels and the hover preview), `config.ts` | no `vscode` import: it runs in the CLI, worker threads and tests; what depends on the language is in a file per family (`link/`, `verify/checkers/`, `runtime/runners/`), the files beside them are shared |
| `src/host/` | the VS Code side: commands, the circuit panel, Run & Trace and its messages, project settings | |
| `src/webview/` | the circuit view: projection, layout, rendering, timeline, live lanes, container cards; `main.ts` is the app, its larger areas in `details.ts`, `replay.ts`, `heatpanel.ts`, `tooltip.ts` (methods of the app, see docs/ARCHITECTURE.md) | browser code, no Node APIs; UI strings in `i18n.ts` (English and Korean) |
| `src/shared/` | what host, view and analyzer have in common: the languages CodeGraph reads (`langs.ts`), the messages between host and view (`protocol.ts`, `graphpatch.ts`), data as bytes (`pack.ts`), calls between threads (`calls.ts`), tables keyed by names from the code (`table.ts`) | adding a language: [ARCHITECTURE § 10](docs/ARCHITECTURE.md#10-adding-a-language) |
| `src/extension.ts`, `src/cli.ts` | entry points of the extension and of `code-graph` on the command line | |
| `runtime/` | the tracers that run inside the user's program: `c/` (C99 + pthreads, C++11 part), `python/` (standard library only) | no dependencies; with tracing off the program must behave exactly as without them |
| `examples/` | programs to try every feature on, per language: `features/<feature>/` folders with a checklist each, and a few realistic programs — see [examples/README.md](examples/README.md) | every README claim is checked in `test/examples.test.ts`; generic names only |
| `test/` | `node --test` suites, one per area (`analyzer`, `trace`, `live`, `compose`, `timeline` …); `examples.test.ts` runs the examples; `golden.test.ts` against the snapshots in `golden/`; `ui/` the browser tests (own `package.json`, Playwright); `lint/` the cases of the lint rules (wrong on purpose, never compiled) | fixtures written to a temporary folder, with generic names |
| `install.sh`, `build.sh` | for users: build and install the extension, or only build the `.vsix`, through `scripts/dev.mjs` | |
| `scripts/` | `dev.mjs`, the everyday npm commands bundled; `checks.mjs`, the checks before a push; the build (esbuild), the demo page, the release version and notes; `lint/`: `npm run lint`, the repository's lint rules, the baseline of old findings, the counts of what the view draws | |
| `schemas/` | `codegraph.schema.json`, `.codegraph.json` for the editor | keep it in step with `src/core/config.ts` (a test compares their keys) |
| `l10n/`, `package.nls*.json` | Korean strings of the host and of `package.json` | English is the source; add both |
| `media/` | the icons the extension ships | |
| `docs/` | [GUIDE](docs/GUIDE.md), [ARCHITECTURE](docs/ARCHITECTURE.md), [VERSIONING](docs/VERSIONING.md), [ROADMAP](docs/ROADMAP.md) (English and Korean where users read them), `images/` for the README | |
| `.githooks/` | `pre-push`: the push of a commit not checked is stopped, once `./scripts/dev.mjs hooks` turned it on | |
| `.github/` | `workflows/ci.yml` (`test`, `ui`, `lint`) and `workflows/visual.yml` (`visual`), `workflows/perf.yml` (`perf`): the checks every pull request needs; `workflows/platforms.yml`: the same tests on macOS, on Windows and with older Pythons; `workflows/publish.yml`: release on every merge into `main`; `rulesets/main.json`: the protection of `main`; `scripts/changelog-pr.sh`: the changelog commit of a release as a pull request; `ISSUE_TEMPLATE/`, `pull_request_template.md`: the forms, in effect once on `main` | form labels in English and Korean; the languages in them kept in step with `langs.ts` by `test/docs.test.ts` |

- Docker Compose tests: real containers, skipped unless `CODE_GRAPH_DOCKER_TEST=1` and Docker running (set in CI) — `CODE_GRAPH_DOCKER_TEST=1 npm test`
- Tests that time things (`*.timing.test.ts`: the heat checks, the tracer's speed with several threads): run by `npm test` after the others, one at a time (`scripts/test.mjs`), so the other tests are not their load
- The Python the tests trace: the first `python3` on the `PATH`; an older one there (3.8 is the oldest supported) runs the tracer's other way of following a program, `sys.setprofile` instead of `sys.monitoring`
- README GIFs: recorded from code-server with Playwright (drawn cursor, segments cut with ffmpeg, compressed with gifsicle)

## Lint

- `npm run lint`: every lint check, as the `lint` job in CI runs them (`scripts/lint/run.mjs`) — defects only, never style
  - Oxlint (`.oxlintrc.json`): its type-aware rules (TypeScript's types through oxlint-tsgolint) and this repository's rules in `scripts/lint/rules/`, one file each, its header saying the defect it prevents and how to fix what it reports
  - What the code of a folder may import (`no-restricted-imports` in `.oxlintrc.json`, each with its reason): the analyzer nothing of VS Code or the view, the view nothing of the host; processes started by `src/core/exec.ts` and `src/core/shells.ts` alone
  - How much is done for what is shown, and how large the extension is: counts, not times, so the same on every machine (see below)
  - The browser tests' types (`test/ui/tsconfig.json`, after `npm ci` in `test/ui`); `npm run typecheck` checks the rest
  - Ruff (`ruff.toml`) and vermin on the Python tracer and the examples, which run on Python 3.8 and later; ShellCheck on the shell scripts (those Run & Trace writes, `src/core/runtime/shims.ts`, in `npm test`: `test/compose.test.ts`)
  - actionlint and zizmor on the workflows: every action pinned to the commit of its tag, the tag in a comment (`uses: actions/checkout@<commit> # v7`), so a moved tag cannot run other code in a release; no credentials kept after a checkout, except where a step pushes
    - To update an action: `gh api repos/actions/checkout/commits/v7 --jq .sha` says the commit its tag names now; the same commit in every workflow, in one change
  - clang-tidy (`runtime/c/.clang-tidy`) on the C and C++ tracer runtime, on Linux, where its every part builds; the runtime's warnings with strict flags and `-Werror`, by every compiler found, in `npm test` (`test/runtime-hygiene.test.ts`)
  - The Python-side tools at the versions CI uses: `python -m pip install -r scripts/lint/requirements.txt` (clang-tidy too); a tool not installed skipped with a note (a failure in CI)
- TypeScript and oxlint-tsgolint updated together: tsgolint reads the types with a TypeScript of its own, `7.0.2009` made for TypeScript `7.0.2` (checked first by `npm run lint`)
- A thing not to do, once learnt: a check, not a sentence in a comment — the check says why where it is broken
  - A function the Python tracer must not call: an entry in `ruff.toml` (`banned-api`), with the reason
  - A function the C runtime calls in one place alone: an entry in `runtime/c/.clang-tidy` (`CustomFunctions`), with what to call instead
  - Both: a line in `scripts/lint/samples/` that breaks it, marked `reported`; the lint looks that it is found
  - A pattern in TypeScript or JavaScript: a rule of the repository (below); what no reading of the code can tell (the order of locks, a signal in the middle of a probe): a test
- Text of every file (`scripts/lint/text.mjs`): no path of somebody's home folder; an excuse names its rule and says why
  - Your own list of words that must not get out (the names of a private project): one a line in `.git/private-words`, never committed; `./scripts/dev.mjs check` looks for them in the files and in the commit messages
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
- How much is done, counted (`scripts/lint/work.json`), on made-up programs, small and large
  - Before the view (`test/host-work.ts`), in every language: the steps (calls of functions, turns of loops) to read a program, link it, take in a saved file, open it again in another session, see that a compile check has nothing to do, open a run; to place the blocks of a picture and draw its wires; and to draw a thread's swimlane, of a few calls or many
  - On the view's page (the same file), in every language: the steps to show a program, a saved file and what is worked out ahead, and the most done in one go before the page may answer (`src/shared/slices.ts`)
  - In the view (`test/work.ts`): shapes drawn and pixels copied for a still view, a pan, a zoom, the pointer, a selection, a frame of a replay, a slide
  - The extension itself: the size of every file it ships
  - More than counted: a failure — something is done for nothing, or once for everything there is instead of for what changed
  - Less: a failure too, until the count comes down with it — `npm run lint -- --lower-work` (it only lowers)
  - What has to do more: the count raised by hand, the reason in the pull request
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

- From outside: a branch of your fork, the pull request into `main` ([step by step](#your-first-pull-request)); `./scripts/dev.mjs check` before you push
- `main`: changes only through pull requests, merged only with the required checks passed (ruleset `.github/rulesets/main.json`) — no direct push, no force push
- Required checks
  - `test` (`ci.yml`): type check, `npm test` — unit tests, the examples, golden snapshots, Docker Compose — and packaging
  - `lint` (`ci.yml`): `npm run lint` (see Lint)
  - `ui` (`ci.yml`): the circuit view in a browser (`test/ui/*.spec.ts`)
    - `behavior.spec.ts`: levels, opening and closing blocks, details, search, class members, problems, legend, timeline (wheel, scrollbar, seeking, speeds), a workspace over the file limit, the view limit
    - `view.spec.ts`: the same picture with or without a run, live or replayed (blocks in place, the view not moving, one range of wire widths, charges along the call stacks); wiring at every level of every sample (no wire round the picture, wires side by side 6 px apart or more, never on one line); work the view skips (a picture seen before not laid out again, a pan moving what is drawn, charges drawn in a worker and flowing during a pan or zoom, or without a worker not redrawn during one); wires through no block but those holding their ends; the code alone drawing nothing; replay values covering no block; what is drawn shown on whole pixels, in the frame after the hand moved, on a scaled display too; a large view keeping up (the page never held back for 0.1 s); the picture zoomed out the same one, only smaller; the same picture without a worker
  - `visual` (`visual.yml`): screenshots of the view on the base branch and on the pull request, same data and browser, compared pixel by pixel
  - `perf` (`perf.yml`): the view's speed on the base branch and on the pull request, same data, browser and machine, taking turns (`test/ui/perf.mjs`): the main thread's busy share while idle, hovered, panned, zoomed and replaying, the time to pick levels and open blocks, how late a large view follows a drag, a wheel zoom and a click, the timeline of a long run and the lanes of a live one; in the same way, in every language, the time to analyze a workspace, the time to compile-check a program for the first time and after one file has changed, the time from the command to the trace of a small program, and what a call and a message cost a traced program (`test/host-perf.mjs`); what looks slower than the base past the tolerance is measured again, up to four times as often in all, and fails if it still is
- Also run, not required: `Platforms` (`platforms.yml`), `npm test` on macOS and Windows with the runner's own compilers, Python and debuggers, and on Linux with Python 3.8 and 3.11 — what a system cannot do skipped by the tests themselves, with the reason, and the failures listed on the run's page
- Branch up to date with `main` before merging (strict checks): **Update branch** on the pull request, then the checks again
- Merge method: a merge commit or a rebase to keep each commit, squash for a single change
- Another required check: in `.github/rulesets/main.json` and in `checks` of `.github/scripts/changelog-pr.sh`, which reports the checks on a release's changelog pull request (`test/workflows.test.ts` compares the two), then the ruleset applied again (below)
- Repository settings behind it, once by an admin, after `ci.yml`, `visual.yml` and `perf.yml` are on `main` (a required check has to exist before it can be required)

```bash
gh api -X PUT repos/21HoKim/code-graph/actions/permissions/workflow -F can_approve_pull_request_reviews=true  # Publish opens the changelog pull request
gh label create ui-change -R 21HoKim/code-graph --color FBCA04 --description "Intended change in how the circuit view looks"
gh label create perf-change -R 21HoKim/code-graph --color FBCA04 --description "Intended change in how quick CodeGraph is"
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
  - Over its limit (the wheel zoom and the selection in a large view, an analysis, a traced call): no label lifts it; it has to be done at less cost
- Behavior changed (`ui`)
  - The test in `test/ui/` updated with the change, in the same pull request — a test removed only with the feature it checks
- A lint finding (`lint`)
  - The failure: each finding with its rule and how to fix it, also as a note on the line of the pull request
  - Meant: the code fixed; where the rule is wrong about the line, excused there with the reason (see Lint)
  - Old findings fixed: `npm run lint -- --lower-baseline`, the lowered `scripts/lint/baseline.json` committed with the fix

### Before a push

- `./scripts/dev.mjs check`: the jobs of the workflows on your own machine, so that a failure shows there and not in CI (`scripts/checks.mjs`)
  - What is checked: the last commit, in a folder of its own with its packages installed afresh — a file never added shows
  - Which checks: always the type check, the lint and the tests; for a change of more than documents also packaging, `ui` and `visual`; the older Pythons and `perf` for changes that reach them
  - Compared with: the commit where the branch left `main` or `dev`
  - Docker Compose tests: with Docker running; the lint's tools: installed into `out/lint-tools`; the browser: Playwright's, or `CHROMIUM=<path>`
  - What your machine cannot run: listed as left to CI, no failure; macOS and Windows always
  - What passed: noted per content of the commit, so a second run does only what is left, and one after a change only what the change calls for
  - Logs, pictures and numbers: `out/checks/`
- `--only ui,visual`: some of them; `--ui-change`, `--perf-change`: a look or speed meant to change, as the labels in CI
- `./scripts/dev.mjs hooks`, once per clone and only if you want it: git stops the push of a commit whose checks did not pass (`git push --no-verify` passes over it)
- A new job in the workflows: its line in `CHECKS` (`test/checks.test.ts` compares them)

### Running one check by hand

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
node test/host-perf.mjs ../cg-main . out/perf                                                           # and both repositories, built
```
