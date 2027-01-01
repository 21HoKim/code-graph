<!--
Title: the area, a colon, what is true now. Example: "Python: a call through an import alias gets its wire"
Write in English or Korean. A filled-in example: CONTRIBUTING.md, "Commits and titles".
한국어로 작성해도 됩니다. 작성 예시: CONTRIBUTING.ko.md의 "커밋과 제목"
Generic names only (Customer, Server, f): nothing from private code. / 비공개 코드의 이름이나 내용은 적지 마세요.
-->

## What and why

<!-- What changes for people using CodeGraph, and why. / 사용자에게 무엇이 달라지는지, 이유는 무엇인지 -->

Closes #

## How it was checked

<!-- New tests, what you opened and looked at, a picture before and after for the view, and what you did not check. -->
<!-- 새 테스트, 직접 열어 확인한 것, 화면 변경은 전후 그림, 확인하지 못한 것 -->

## Checklist

<!-- Delete the lines that do not apply. / 해당하지 않는 줄은 지우세요. -->

- [ ] `./scripts/dev.mjs check` passing on the last commit (what it left to CI: said above)
- [ ] Something learnt not to do: a lint rule or a test, not only a comment
- [ ] Same change in every language it applies to (C, C++, Python), or why not
- [ ] What a user notices: a line under `## Unreleased` in `CHANGELOG.md` and `CHANGELOG.ko.md`, and the guide (`docs/GUIDE.md`, `docs/GUIDE.ko.md`)
- [ ] New or changed words on the screen: English and Korean
- [ ] Analysis or runs changed on purpose: `UPDATE_GOLDEN=1 npm test`, the snapshots in `test/golden/` read in the diff
- [ ] Behavior of the view changed on purpose: the test in `test/ui/` updated
- [ ] Look or speed of the view changed on purpose: said above, for the `ui-change` or `perf-change` label (set by a maintainer)

<!-- Required before merging: test, lint, ui, visual, perf. What to do when one fails: CONTRIBUTING.md, "Checks that fail on purpose". -->
