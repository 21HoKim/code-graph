## What and why

<!-- What changes for people using CodeGraph, and why. Generic names only (Customer, Server, f, g …): nothing from private code. -->

## Checklist

- [ ] `npm run typecheck && npm test && npm run lint` passing locally
- [ ] Same change in every language it applies to (C, C++, Python), or why not
- [ ] User-visible change: a line under `## Unreleased` in `CHANGELOG.md` and `CHANGELOG.ko.md`
- [ ] Screens or controls changed: `docs/GUIDE.md` / `docs/GUIDE.ko.md`, UI strings in both languages (`src/webview/i18n.ts`)
- [ ] Analysis or runs changed on purpose: `UPDATE_GOLDEN=1 npm test`, snapshots in `test/golden/` committed and checked in the diff
- [ ] Behavior of the view changed on purpose: `test/ui/behavior.spec.ts` updated
- [ ] Look of the view changed on purpose: pictures in the `visual-report` artifact checked, then the `ui-change` label

<!-- Required before merging: test, lint, ui, visual, perf (CONTRIBUTING.md → Pull requests). -->
