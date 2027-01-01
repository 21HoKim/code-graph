# 기여하기

[English](CONTRIBUTING.md) · [README](README.ko.md) · [사용 설명서](docs/GUIDE.ko.md) · [아키텍처(영문)](docs/ARCHITECTURE.md) · [예시](examples/README.ko.md)

- CodeGraph: [MIT 라이선스](LICENSE)의 오픈소스, 크고 작은 모든 기여 환영
- 사용 언어: 이슈와 풀 리퀘스트 모두 한국어나 영어 중 편한 쪽

| 하려는 일 | 시작하는 곳 |
| --- | --- |
| 오류 제보 | **버그** 양식으로 [이슈](#이슈) 작성 |
| 틀렸거나 빠진 블록·전선 제보 | **잘못된 회로도** 양식으로 [이슈](#이슈) 작성, 코드 몇 줄이면 충분 |
| 기능 제안 | **제안** 양식으로 [이슈](#이슈) 작성, 이미 검토 중인 것은 [로드맵(영문)](docs/ROADMAP.md) |
| 문구나 번역 수정 | 바로 [풀 리퀘스트](#첫-풀-리퀘스트) |
| 버그 수정, 예제나 테스트 추가 | 바로 [풀 리퀘스트](#첫-풀-리퀘스트), 처음 해 볼 만한 일은 [`good first issue`](https://github.com/21HoKim/code-graph/labels/good%20first%20issue)나 [`help wanted`](https://github.com/21HoKim/code-graph/labels/help%20wanted) 라벨이 붙은 이슈 |
| 큰 기능, 구조 변경 | 작업 전에 설계를 합의하도록 이슈 먼저 |
| 언어 추가 | 이슈 먼저, 그다음 [ARCHITECTURE § 10(영문)](docs/ARCHITECTURE.md#10-adding-a-language) |

- 필요할 때 찾아볼 내용: [개발 환경](#개발-환경), [저장소 구성](#저장소-구성), [린트](#린트), [릴리스](#릴리스), [필수 검사](#풀-리퀘스트), [일부러 실패하는 검사](#일부러-실패하는-검사)

## 첫 풀 리퀘스트

Git, Node.js 22(CI와 같은 버전)와 npm, 그리고 결과를 볼 VS Code가 필요합니다. 컴파일러나 인터프리터가 없는 언어의 테스트는 건너뛰며, CI가 대신 실행합니다.

1. GitHub에서 저장소를 포크하고, 포크를 클론한 뒤 `main`에서 브랜치를 만듭니다.

   ```bash
   git clone https://github.com/<you>/code-graph && cd code-graph
   git switch -c fix/import-alias
   ```

2. 고치기 전에 먼저 실행해 봅니다(Windows: `node scripts/dev.mjs try`).

   ```bash
   ./scripts/dev.mjs try              # 빌드한 뒤, 그 빌드로 예제를 VS Code 창에서 열기
   ```

3. 코드를 고칩니다. 어디를 보고 무엇을 함께 넣을지는 [풀 리퀘스트에 담을 내용](#풀-리퀘스트에-담을-내용)에 있습니다.
4. 고치기 전에는 실패하는 테스트를 추가하고, 작업하는 동안에는 그 테스트만 실행합니다.

   ```bash
   npm test -- --test-name-pattern="import alias"
   ```

5. 커밋한 뒤, 푸시하기 전에 그 커밋으로 풀 리퀘스트의 검사를 실행합니다.

   ```bash
   ./scripts/dev.mjs check            # CI가 실행하는 검사 중 내 컴퓨터에서 가능한 것 모두
   ```

6. 푸시한 뒤 `main`으로 풀 리퀘스트를 엽니다. 양식에 무엇을 왜 바꿨는지, 어떻게 확인했는지 적습니다.

- 그다음 진행
  - 풀 리퀘스트에서 검사 실행, 첫 기여는 관리자가 시작해 줄 때까지 GitHub가 대기시킬 수 있음
  - 실패한 검사: 로그나 요약에 달라진 내용 표시, 검사별 대처는 [일부러 실패하는 검사](#일부러-실패하는-검사)
  - 라벨(`ui-change`, `perf-change`): 관리자가 지정, 의도한 모양·속도 변경은 풀 리퀘스트에 적는 것으로 충분
  - 끝나지 않았거나 막힌 작업: 질문을 적은 초안(draft) 풀 리퀘스트

## 이슈

- 이슈 하나에 문제나 제안 하나, 작성 전 [열린 이슈와 닫힌 이슈](https://github.com/21HoKim/code-graph/issues?q=is%3Aissue) 검색
- 사용 설명서의 [제한 사항](docs/GUIDE.ko.md#제한-사항): 이미 알려진 한계와 이유
- **비공개 내용 금지**: 이슈는 공개. 비공개 프로젝트의 코드, 이름, 경로, 주소, 화면 대신 같은 문제가 보이는 가장 짧은 예시 프로그램(`Server`, `Customer`, `f`)
  - 그래프·추적 JSON에는 파일 경로, 이름, 기록된 값이 포함되므로 예시 프로그램의 것만 첨부
- 제목: 위치 먼저, 그다음 일어나는 일

| 이렇게 쓰는 대신 | 이렇게 |
| --- | --- |
| `안 됩니다` | `실행 & 추적: 표준 입력을 읽는 프로그램이 끝나지 않음` |
| `Python 버그` | `Python: 딕셔너리로 부른 메서드에 전선이 없음` |
| `UI 개선` | `회로도: 파일 이름으로도 검색` |

바로 작업을 시작할 수 있는 제보(지어낸 예시):

````markdown
제목: C++: 참조 멤버를 통한 호출에 전선이 없음

코드(main.cpp, 프로그램 전체):

```cpp
struct Server { void start() {} };
struct App { Server& server; void run() { server.start(); } };
int main() { Server s; App{s}.run(); }
```

기대한 모습: `App::run` → `Server::start` 전선
실제 모습: `App::run`에 전선 없음
CodeGraph 0.7.0, VS Code 1.105, Ubuntu 24.04, g++ 13
````

## 풀 리퀘스트에 담을 내용

- 풀 리퀘스트 하나에 주제 하나, 리팩터링과 동작 변경은 분리
- 변경과 같은 풀 리퀘스트에 함께 넣을 것

| 변경 | 코드 | 테스트 | 함께 넣을 것 |
| --- | --- | --- | --- |
| 한 파일 안에서 찾는 블록·전선 | `src/core/analysis/extract/` | `test/analyzer.test.ts` | 해당하는 `examples/<language>/features/` 폴더의 코드 한 줄과 README 점검 항목 |
| 여러 파일에 걸친 호출 연결 | `src/core/analysis/link/` | `test/analyzer.test.ts` | 위와 같음 |
| 네트워크·파일 API(**외부 통신**) | `src/core/analysis/extract/net-*.ts`, `src/core/analysis/outside/` | `test/outside.test.ts` | |
| 컴파일 검사 | `src/core/verify/` | `test/compilecheck.test.ts`, `test/preproc.test.ts`, `test/buildflags.test.ts` | |
| 워크스페이스를 열거나 파일을 저장할 때 읽고 보관하고 보내는 것 | `src/core/workspace/` | `test/workspace.test.ts` | |
| 편집기 안에서 확장이 하는 일: 명령, 파일 저장, 회로도 열기와 닫기 | `src/extension.ts`, `src/host/` | `test/extension.test.ts`: 빌드한 확장을 VS Code 대역(`test/vscode.ts`)으로 실행 | |
| 실행 & 추적, 추적기 | `src/core/runtime/`, `runtime/` | `test/trace.test.ts`, 추적이 프로그램 동작을 바꾼 경우 `test/unchanged.test.ts` | |
| 회로도 화면 | `src/webview/` | `test/projection.test.ts`와 관련 테스트, 클릭 동작은 `test/ui/behavior.spec.ts` | 변경 전후 그림 |
| 화면의 문구 | `src/webview/i18n.ts`, `l10n/`, `package.nls*.json` | `test/strings.test.ts`(이미 있음) | 영어와 한국어 |
| 예제 | `examples/<language>/features/<feature>/` | `test/examples.test.ts` | README 점검 항목, 스냅샷(`UPDATE_GOLDEN=1 npm test`) |
| 문서 | `*.md` | `test/docs.test.ts`(이미 있음) | 한국어 파일(`*.ko.md`)이 있으면 그 파일도 |

- **모든 언어**: C, C++, Python 중 하나에 넣은 기능이나 수정은 해당하는 다른 언어에도 적용, 아니면 풀 리퀘스트에 이유 기재(예: C++에만 있는 네임스페이스)
- **범용적인 이름만**: 예제, 테스트, 주석, 커밋, 메시지에는 지어낸 이름(`Server`, `Customer`, `f`)만 사용, 비공개 프로젝트의 코드 금지
- **사용자가 알아챌 변경**: 두 변경 기록의 `## Unreleased` 아래 한 줄(작성 방식: [릴리스](#릴리스)), 설명서에 나오는 내용이면 설명서([영어](docs/GUIDE.md), [한국어](docs/GUIDE.ko.md))도 수정
- 드러난 한 경우만이 아니라 같은 종류의 모든 경우에 대한 원인 수정
- 새 연결 규칙: 예제(기능 폴더의 코드 한 줄이나 테스트의 짧은 코드)와 테스트 검증
- 불확실한 연결: 지어내지 않고 `guess`로 표시, 분석기가 근거를 댈 수 없는 연결 금지
- 계측기 변경: 줄 번호 유지(프로브는 `{`와 같은 줄)와 `test/trace.test.ts`의 테스트
- 화면 문구: `src/webview/i18n.ts` 경유(영어 + 한국어)
- 한국어 문구(화면 문구, `*.ko.md`): 전체 합니다체, 짧은 라벨은 명사, `i18n.ts`와 한국어 설명서에서 이미 쓰는 용어 사용
- 한국어를 모르는 경우: 영어만 작성하고 풀 리퀘스트에 기재, 한국어는 관리자가 추가
- README 이외의 문서: 변경 기록처럼 명사구로 끝나는 목록

## 커밋과 제목

- 브랜치: `fix/…`, `feat/…`, `docs/…` 뒤에 몇 단어(`fix/import-alias`)
- 커밋과 풀 리퀘스트의 제목: 영역, 콜론, 이제 달라진 사실 순서 — 변경 기록이 없는 릴리스는 커밋 제목을 노트로 쓰므로 영어로 작성
  - 영역: 언어(`Python`), 제품의 부분(`Circuit view`, `Run & Trace`, `Outside`, `Heat`), 또는 `Docs`, `Tests`, `Lint`, `CI`
  - 이슈 번호와 `feat:` / `fix:` 접두어 불필요, 이슈는 설명에 기재(`Closes #123`)
  - 확인: `./scripts/dev.mjs check`, 훅을 켰다면 푸시 전에도
- 커밋 본문: 이유와 diff만으로 알기 어려운 내용, 작은 변경은 생략
- 테스트까지 포함해 따로 설 수 있는 단계마다 커밋 하나

| 이렇게 쓰는 대신 | 이렇게 |
| --- | --- |
| `fix bug` | `Python: a call through an import alias gets its wire` |
| `Update cpp.ts` | `C++: overloads told apart by the number of arguments` |
| `WIP`, `review comments` | 원래 속한 커밋에 합치거나, 내용을 담은 제목으로 작성 |

바로 검토할 수 있는 설명(지어낸 예시):

```markdown
## What and why

Python에서 import 별칭을 통한 호출(`import shop.pricing as p` 뒤의 `p.tax()`)에 전선이 없었습니다. 별칭을 파일
맨 위에서만 찾고 함수 안의 import에서는 찾지 않았기 때문입니다. 이제 둘 다 읽습니다.

Closes #123

## How it was checked

- 새 테스트: `test/analyzer.test.ts`의 `import alias inside a function`, 고치기 전에는 실패
- `examples/python/features/calls`를 열어 `main` → `tax` 전선 확인
- C와 C++: import 별칭이 없어 해당 없음, `using` 선언은 별도 테스트가 있음
- 확인하지 못한 것: Windows
```

## 개발 환경

```bash
npm ci
npm run build      # 또는 `npm run watch`
npm test
npm run lint       # 린트(아래 "린트" 참고)
```

- 위 명령을 묶은 스크립트(`scripts/dev.mjs`, Windows에서는 `node scripts/dev.mjs`), `package-lock.json`이 바뀌었으면 npm 패키지부터 설치:

```bash
./scripts/dev.mjs                  # 빌드, 패키징, VS Code에 설치 (--editor codium: 다른 에디터)
./scripts/dev.mjs package          # .vsix만 만들고 설치 방법 안내 (./build.sh가 실행하는 단계)
./scripts/dev.mjs quick            # 지금 파일 그대로 타입 검사, 린트, 테스트
./scripts/dev.mjs check            # 마지막 커밋으로 풀 리퀘스트의 모든 검사("푸시하기 전" 참고)
./scripts/dev.mjs hooks            # 한 번만: `check`를 통과하지 않은 커밋의 푸시를 git이 중단
./scripts/dev.mjs try              # 빌드한 뒤 설치 없이 예제 열기 (--folder <path>: 다른 폴더)
./scripts/dev.mjs check install    # 여러 단계, 처음 실패한 곳에서 중단
```

- 설치 없이 소스에서 확장 실행(`npm run build`로 다시 빌드한 뒤 그 창을 다시 로드):

```bash
code --extensionDevelopmentPath="$PWD" examples/cpp/router
```

- 그다음 명령 팔레트에서 **CodeGraph: 회로도 열기** 실행
- 에디터 설정과 디버그 구성(`.vscode/`): 개인 설정, 저장소에 미포함
- VS Code 없이:

```bash
node dist/cli.js examples/python/pipeline -o out/graph.json        # 분석만
node dist/cli.js examples/cpp/features/problems --verify -o out/broken.json  # + 컴파일 검사
node dist/cli.js trace examples/cpp/router -o out/run.json        # 실행 & 추적
npm run demo                                                      # out/demo.html — 예시 데이터와 추적이 든 웹뷰
node scripts/build-demo.mjs out/page.html en out/graph.json:Pipeline out/run.json:Router   # 같은 페이지를 직접 분석한 결과로
```

## 저장소 구성

| 폴더 | 내용 | 규칙 |
| --- | --- | --- |
| `src/core/` | 분석기와 VS Code 없이 실행되는 모든 것, 폴더별: `analysis/`(언어마다 한 파일인 `extract/`의 추출기, C/C++ 이름과 라이브러리 API의 `cppnames.ts`, 네트워크·파일 API의 `net-*-apis.ts`, `link/`의 링커, 변경 영향), `workspace/`(워크스페이스 하나에 대한 이 모든 일, 자기 스레드에서 확장의 요청에 응답), `verify/`(컴파일 검사), `runtime/`(실행 & 추적: 빌드, 실행, 추적 모델, 실시간, 발열), `docker/`(Compose, Dockerfile), `source/`(패널과 미리보기에 보이는 코드), `config.ts` | `vscode` import 금지: CLI, 워커 스레드, 테스트에서 실행, 언어에 따라 다른 것은 계열별 파일(`link/`, `verify/checkers/`, `runtime/runners/`)에, 그 옆의 파일은 공용 |
| `src/host/` | VS Code 쪽: 명령, 회로도 패널, 실행 & 추적과 안내 메시지, 프로젝트 설정 | |
| `src/webview/` | 회로도: 투영, 배치, 그리기, 타임라인, 실시간 레인, 컨테이너 카드. `main.ts`가 앱이고 큰 영역은 `details.ts`, `replay.ts`, `heatpanel.ts`, `tooltip.ts`(앱의 메서드, docs/ARCHITECTURE.md 참고) | 브라우저 코드, Node API 금지, 화면 문구는 `i18n.ts`(영어와 한국어) |
| `src/shared/` | 호스트, 화면, 분석기가 함께 쓰는 것: CodeGraph가 읽는 언어(`langs.ts`), 호스트와 화면 사이의 메시지(`protocol.ts`, `graphpatch.ts`), 데이터의 바이트 변환(`pack.ts`), 스레드 사이의 호출(`calls.ts`), 코드의 이름을 키로 쓰는 표(`table.ts`) | 언어 추가: [ARCHITECTURE § 10(영문)](docs/ARCHITECTURE.md#10-adding-a-language) |
| `src/extension.ts`, `src/cli.ts` | 확장과 명령줄 `code-graph`의 진입점 | |
| `runtime/` | 사용자 프로그램 안에서 실행되는 추적기: `c/`(C99 + pthreads, C++11 부분), `python/`(표준 라이브러리만) | 의존성 금지, 추적을 끄면 추적기가 없을 때와 똑같이 동작 |
| `examples/` | 모든 기능을 언어별로 써 보는 프로그램: 점검 목록이 있는 `features/<feature>/` 폴더와 실제 코드에 가까운 프로그램 몇 개 — [examples/README.ko.md](examples/README.ko.md) 참고 | README의 모든 설명을 `test/examples.test.ts`에서 검사, 범용적인 이름만 사용 |
| `test/` | 영역마다 하나인 `node --test` 모음(`analyzer`, `trace`, `live`, `compose`, `timeline` …), 예제를 실행하는 `examples.test.ts`, `golden/`의 스냅샷과 비교하는 `golden.test.ts`, 브라우저 테스트 `ui/`(별도 `package.json`, Playwright), 린트 규칙의 사례 `lint/`(일부러 틀린 코드, 컴파일하지 않음) | 임시 폴더에 쓰는 범용적인 이름의 픽스처 |
| `install.sh`, `build.sh` | 사용자용: `scripts/dev.mjs`로 확장을 빌드해 설치, 또는 `.vsix`만 생성 | |
| `scripts/` | 자주 쓰는 npm 명령을 묶은 `dev.mjs`, 푸시 전 검사 `checks.mjs`, 빌드(esbuild), 데모 페이지, 릴리스 버전과 노트, `lint/`: `npm run lint`, 저장소의 린트 규칙, 예전 지적의 기준선, 화면이 그리는 양의 기록 | |
| `schemas/` | 에디터에서 `.codegraph.json`을 돕는 `codegraph.schema.json` | `src/core/config.ts`와 일치 유지(테스트가 키 비교) |
| `l10n/`, `package.nls*.json` | 호스트와 `package.json`의 한국어 문구 | 원문은 영어, 둘 다 추가 |
| `media/` | 확장에 들어가는 아이콘 | |
| `docs/` | [GUIDE](docs/GUIDE.ko.md), [ARCHITECTURE(영문)](docs/ARCHITECTURE.md), [VERSIONING](docs/VERSIONING.ko.md), [ROADMAP(영문)](docs/ROADMAP.md)(사용자가 읽는 문서는 영어와 한국어), README용 `images/` | |
| `.githooks/` | `pre-push`: `./scripts/dev.mjs hooks`로 켠 뒤, 검사하지 않은 커밋의 푸시 중단 | |
| `.github/` | 모든 풀 리퀘스트에 필요한 검사 `workflows/ci.yml`(`test`, `ui`, `lint`), `workflows/visual.yml`(`visual`), `workflows/perf.yml`(`perf`), 같은 테스트를 macOS, Windows, 이전 Python에서 실행하는 `workflows/platforms.yml`, `main`에 병합할 때마다 릴리스하는 `workflows/publish.yml`, `main` 보호 규칙 `rulesets/main.json`, 릴리스의 변경 기록 커밋을 풀 리퀘스트로 올리는 `scripts/changelog-pr.sh`, `main`에 올라간 뒤 적용되는 양식 `ISSUE_TEMPLATE/`, `pull_request_template.md` | 양식의 라벨은 영어와 한국어, 양식의 언어 목록과 `langs.ts`의 일치는 `test/docs.test.ts`가 확인 |

- Docker Compose 테스트: 실제 컨테이너 사용, `CODE_GRAPH_DOCKER_TEST=1`과 실행 중인 Docker가 없으면 건너뜀(CI에는 설정됨) — `CODE_GRAPH_DOCKER_TEST=1 npm test`
- 시간을 재는 테스트(`*.timing.test.ts`: 발열 검사, 여러 스레드에서의 추적기 속도): `npm test`가 다른 테스트를 마친 뒤 하나씩 실행(`scripts/test.mjs`), 다른 테스트의 부하를 받지 않음
- 테스트가 추적하는 Python: `PATH`의 첫 `python3`, 이전 버전(3.8이 지원하는 가장 오래된 버전)이면 `sys.monitoring` 대신 `sys.setprofile`로 프로그램을 따라가는 방식 실행
- README의 GIF: Playwright로 code-server를 녹화(그려 넣은 커서, ffmpeg로 자른 구간, gifsicle로 압축)

## 린트

- `npm run lint`: CI의 `lint` 작업과 같은 모든 린트 검사(`scripts/lint/run.mjs`) — 결함만 대상, 코드 스타일은 제외
  - Oxlint(`.oxlintrc.json`): 타입을 읽는 규칙(oxlint-tsgolint를 통한 TypeScript 타입)과 `scripts/lint/rules/`의 저장소 자체 규칙. 규칙마다 한 파일이며, 머리말에 막으려는 결함과 고치는 방법 기재
  - 폴더별로 import할 수 있는 것(`.oxlintrc.json`의 `no-restricted-imports`, 각각 이유 기재): 분석기는 VS Code와 화면 코드 금지, 화면은 호스트 코드 금지, 프로세스 시작은 `src/core/exec.ts`와 `src/core/shells.ts`에서만
  - 보이는 것을 만드는 데 든 작업량과 확장의 크기: 시간이 아닌 개수이므로 어느 컴퓨터에서나 같은 값(아래 참고)
  - 브라우저 테스트의 타입(`test/ui/tsconfig.json`, `test/ui`에서 `npm ci` 실행 후), 나머지는 `npm run typecheck`가 검사
  - Python 3.8 이상에서 실행되는 Python 추적기와 예제에 Ruff(`ruff.toml`)와 vermin, 셸 스크립트에 ShellCheck(실행 & 추적이 만드는 스크립트 `src/core/runtime/shims.ts`는 `npm test`의 `test/compose.test.ts`에서)
  - 워크플로에 actionlint와 zizmor: 옮겨진 태그가 릴리스에서 다른 코드를 실행하지 못하도록 모든 액션을 태그의 커밋에 고정하고 태그는 주석으로 표시(`uses: actions/checkout@<commit> # v7`), 푸시하는 단계 외에는 체크아웃 뒤 자격 증명을 남기지 않음
    - 액션 갱신: `gh api repos/actions/checkout/commits/v7 --jq .sha`로 태그가 지금 가리키는 커밋 확인, 모든 워크플로에 같은 커밋을 한 번에 적용
  - C·C++ 추적기 런타임에 clang-tidy(`runtime/c/.clang-tidy`), 모든 부분이 빌드되는 Linux에서 실행. 엄격한 플래그와 `-Werror`로 보는 런타임의 경고는 `npm test`(`test/runtime-hygiene.test.ts`)에서 찾은 모든 컴파일러로 확인
  - Python으로 설치하는 도구는 CI와 같은 버전: `python -m pip install -r scripts/lint/requirements.txt`(clang-tidy 포함), 없는 도구는 안내와 함께 건너뜀(CI에서는 실패)
- TypeScript와 oxlint-tsgolint는 함께 갱신: tsgolint는 자체 TypeScript로 타입을 읽음, `7.0.2009`는 TypeScript `7.0.2`용(`npm run lint`가 가장 먼저 검사)
- 하면 안 되는 것을 알게 되면 주석의 문장이 아니라 검사로 작성 — 이유는 어긴 곳에서 검사가 설명
  - Python 추적기가 호출하면 안 되는 함수: `ruff.toml`의 `banned-api`에 이유와 함께 추가
  - C 런타임이 한 곳에서만 호출하는 함수: `runtime/c/.clang-tidy`의 `CustomFunctions`에 대신 호출할 함수와 함께 추가
  - 두 경우 모두: 규칙을 어기는 줄을 `scripts/lint/samples/`에 추가하고 `reported`로 표시, 린트가 실제로 지적되는지 확인
  - TypeScript, JavaScript의 패턴: 저장소 자체 규칙(아래). 코드를 읽어서는 알 수 없는 것(잠금 순서, 프로브 도중의 시그널): 테스트
- 모든 파일의 텍스트(`scripts/lint/text.mjs`): 누군가의 홈 폴더 경로 금지, 예외 표시에는 규칙과 이유 필수
  - 밖으로 나가면 안 되는 나만의 단어 목록(비공개 프로젝트의 이름 등): `.git/private-words`에 한 줄에 하나, 커밋되지 않음. `./scripts/dev.mjs check`가 파일과 커밋 메시지에서 확인
- 규칙이 틀린 지적: 그 줄에 이유와 함께 예외 표시
  - TypeScript, JavaScript: `// oxlint-disable-next-line <rule> -- <reason>`, 더는 필요 없는 예외는 실패
  - Python: `# noqa: <code> - <reason>`, 버전 확인 뒤 새 Python에서만 실행되는 줄은 `# novermin - <reason>`
  - C, C++: `// NOLINT(<check>): <reason>`, 매크로 안에서는 `/* NOLINT(<check>): <reason> */`
  - 워크플로: `# zizmor: ignore[<audit>] <reason>`
- 여러 줄에서 틀리는 규칙: 줄마다 예외를 두지 않고 규칙을 고치거나 끔
- 예전 지적(`scripts/lint/baseline.json`): 고칠 때까지 규칙과 파일별로 개수 기록
  - 기록보다 많으면 실패, 그 파일에서 해당 규칙의 지적 표시
  - 기록보다 적어도 개수를 낮출 때까지 실패 — `npm run lint -- --lower-baseline`(낮추기만 가능)
  - 기존 코드가 걸리는 새 규칙: 규칙을 켜는 풀 리퀘스트에서 한 번 `npm run lint -- --baseline-rule <rule>`
- 하는 일의 양(`scripts/lint/work.json`): 작은 프로그램과 큰 프로그램을 만들어 세는 방식
  - 화면 이전(`test/host-work.ts`), 모든 언어: 프로그램 읽기, 연결, 저장한 파일 반영, 다음 세션에서 다시 열기, 컴파일 검사에서 바뀐 파일이 없음을 확인하기, 실행 기록 열기에 드는 단계(함수 호출과 반복 횟수), 그림의 블록을 배치하고 전선을 그리는 단계, 그리고 호출이 적거나 많은 스레드의 레인을 그리는 단계
  - 회로도 페이지(같은 파일), 모든 언어: 프로그램과 저장한 파일을 표시하고 다음에 볼 것을 미리 계산하는 단계, 그리고 페이지가 응답하기 전에 한 번에 하는 가장 긴 일(`src/shared/slices.ts`)
  - 화면(`test/work.ts`): 멈춘 화면, 이동, 확대, 마우스 올리기, 선택, 재생 한 프레임, 화면 전환에서 그린 도형과 복사한 픽셀의 수
  - 확장 자체: 배포하는 파일마다의 크기
  - 기록보다 많으면 실패 — 필요 없는 일을 하거나, 바뀐 것 대신 전체를 다시 한다는 뜻
  - 기록보다 적어도 개수를 낮출 때까지 실패 — `npm run lint -- --lower-work`(낮추기만 가능)
  - 더 많은 일을 해야 하는 경우: 개수를 직접 올리고 이유는 풀 리퀘스트에 기재
- 저장소의 새 규칙: `scripts/lint/rules/`의 파일, `scripts/lint/plugin.mjs`와 `.oxlintrc.json`의 줄, `test/lint/<rule>.ts`의 사례(걸려야 하는 줄 끝에 `// reported`, `test/lint-rules.test.ts`가 검사)
- 언어: 언어 이름(`codegraph/lang-branch`)이나 파일 확장자(`codegraph/file-ending`)로 판단 금지 — 대신 `src/shared/langs.ts`의 행을 참조하거나, 컴파일러가 빠짐을 찾아 주는 표(`Record<Lang, …>`, `Record<Family, …>`) 사용. 두 규칙 모두 이름과 확장자를 그 파일에서 읽음
  - 언어나 계열의 이름을 딴 파일(`python.ts`, `net-cpp.ts`): 그 언어와 그 파일을 이름으로 다룰 수 있음
- `npx oxlint --fix`: Oxlint의 안전한 자동 수정, 주석이 사라질 수 있으므로 커밋 전에 diff 확인
- 에디터: 원하면 같은 `.oxlintrc.json`을 읽는 Oxc 확장 사용

## 릴리스

- 계기: 확장을 바꾸는 `main` 병합(`src/`, `runtime/`, `media/`, `package.json`, …) → `.github/workflows/publish.yml`
  - 테스트 후 VS Code 마켓플레이스 게시, `.vsix`를 첨부한 GitHub 릴리스
  - 그다음 변경 기록 커밋("Unreleased"를 버전으로 변경)을 별도 풀 리퀘스트로 올리고, 검사가 통과하면 워크플로가 병합(`.github/scripts/changelog-pr.sh`)
- 문서만 바꾼 푸시: 릴리스 없음, README 변경은 다음 릴리스 때 또는 수동 실행(**Actions** → **Publish** → **Run workflow**)으로 반영
- **변경 내용은 변경과 함께 기록**: [CHANGELOG.md](CHANGELOG.md)와 [CHANGELOG.ko.md](CHANGELOG.ko.md)의 `## Unreleased` 아래 한 줄
  - `### Added` / `### Changed` / `### Fixed`(추가 / 변경 / 수정) 아래, 사용자가 이해하는 말로 작성
  - 방식: 명사구로 끝나는 중첩 목록(한국어는 명사로 끝냄, 문장으로 풀어 쓰지 않음), 한국어에는 기울임꼴 금지 — 화면의 이름은 굵게 쓰고 명사를 이어 씀
  - 릴리스 때: 해당 절이 노트가 되고 이름이 버전으로 바뀜(`scripts/release-notes.mjs`), 기록이 없으면 커밋 제목 사용
- 버전: `scripts/release-version.mjs` — 최근 릴리스의 다음 PATCH
  - 새 MINOR나 MAJOR: `package.json`에 지정(`npm version minor --no-git-tag-version`)한 뒤 푸시
  - 각 자리의 뜻: [docs/VERSIONING.ko.md](docs/VERSIONING.ko.md)
- 로그인: 마켓플레이스 Trusted Publishing(GitHub OIDC), 저장소에 토큰 없음
  - 게시자 `21HoKim`의 정책: 소유자 `21HoKim`, 저장소 `code-graph`, 워크플로 `publish.yml`

## 풀 리퀘스트

- 외부 기여: 포크의 브랜치에서 `main`으로 풀 리퀘스트([단계별 안내](#첫-풀-리퀘스트)), 푸시 전 `./scripts/dev.mjs check`
- `main`: 필수 검사를 통과한 풀 리퀘스트로만 변경(규칙 `.github/rulesets/main.json`) — 직접 푸시와 강제 푸시 금지
- 필수 검사
  - `test`(`ci.yml`): 타입 검사, `npm test` — 단위 테스트, 예제, 골든 스냅샷, Docker Compose — 와 패키징
  - `lint`(`ci.yml`): `npm run lint`(린트 참고)
  - `ui`(`ci.yml`): 브라우저에서 본 회로도(`test/ui/*.spec.ts`)
    - `behavior.spec.ts`: 단계, 블록 열고 닫기, 상세, 검색, 클래스 멤버, 문제, 범례, 타임라인(휠, 스크롤바, 이동, 속도), 파일 수 제한을 넘는 워크스페이스, 화면 표시 제한
    - `view.spec.ts`: 실행이 있든 없든, 실시간이든 재생이든 같은 그림(블록 위치 유지, 화면 이동 없음, 전선 굵기 범위 하나, 호출 스택을 따라가는 전하), 모든 예시의 모든 단계에서 배선(그림을 빙 도는 전선 없음, 나란한 전선은 6 px 이상 떨어지고 한 줄에 겹치지 않음), 화면이 생략하는 작업(본 적 있는 그림은 다시 배치하지 않음, 이동은 이미 그린 그림을 옮기는 것으로 처리, 전하는 워커에서 그려 이동·확대 중에도 흐르고 워커가 없으면 그동안 다시 그리지 않음), 양 끝을 담은 블록 외에는 통과하지 않는 전선, 코드만 볼 때는 아무것도 그리지 않음, 블록을 가리지 않는 재생 값, 그린 그림은 배율이 있는 화면에서도 온전한 픽셀 위에 손을 움직인 다음 프레임에 표시, 큰 화면의 반응(페이지가 0.1초 이상 멈추지 않음), 축소해도 크기만 작아진 같은 그림, 워커가 없어도 같은 그림
  - `visual`(`visual.yml`): 기준 브랜치와 풀 리퀘스트의 화면을 같은 데이터와 브라우저로 찍어 픽셀 단위로 비교
  - `perf`(`perf.yml`): 기준 브랜치와 풀 리퀘스트의 화면 속도를 같은 데이터, 브라우저, 컴퓨터에서 번갈아 측정(`test/ui/perf.mjs`): 가만히 있을 때, 마우스를 올릴 때, 이동·확대·재생할 때 메인 스레드의 사용 비율, 단계를 고르고 블록을 여는 시간, 큰 화면이 끌기, 휠 확대, 클릭을 따라오는 지연, 긴 실행의 타임라인과 실시간 실행의 레인. 같은 방식으로 모든 언어에서 워크스페이스를 분석하는 시간, 프로그램을 처음 컴파일 검사하는 시간과 파일 하나가 바뀐 뒤 다시 검사하는 시간, 명령부터 작은 프로그램의 추적 결과까지 걸리는 시간, 추적 중인 프로그램의 호출 하나와 메시지 하나에 드는 비용(`test/host-perf.mjs`). 허용 범위를 넘어 기준보다 느려 보이면 모두 합쳐 네 배까지 더 측정하고, 그래도 느리면 실패
- 필수가 아닌 검사: `Platforms`(`platforms.yml`), 러너의 컴파일러·Python·디버거로 macOS와 Windows에서, Python 3.8과 3.11로 Linux에서 `npm test` 실행 — 시스템이 할 수 없는 것은 테스트가 이유와 함께 스스로 건너뛰고, 실패는 실행 페이지에 나열
- 병합 전 `main`의 최신 상태 반영(엄격한 검사): 풀 리퀘스트의 **Update branch** 버튼, 그다음 검사 다시 실행
- 병합 방식: 커밋을 각각 남기려면 병합 커밋이나 리베이스, 변경이 하나면 스쿼시
- 필수 검사 추가: `.github/rulesets/main.json`과, 릴리스의 변경 기록 풀 리퀘스트에 검사 결과를 알리는 `.github/scripts/changelog-pr.sh`의 `checks`에 추가(`test/workflows.test.ts`가 둘을 비교)한 뒤 규칙 다시 적용(아래)
- 뒷받침하는 저장소 설정: `ci.yml`, `visual.yml`, `perf.yml`이 `main`에 올라간 뒤 관리자가 한 번 실행(검사가 있어야 필수로 지정 가능)

```bash
gh api -X PUT repos/21HoKim/code-graph/actions/permissions/workflow -F can_approve_pull_request_reviews=true  # Publish가 변경 기록 풀 리퀘스트를 열 수 있게 함
gh label create ui-change -R 21HoKim/code-graph --color FBCA04 --description "Intended change in how the circuit view looks"
gh label create perf-change -R 21HoKim/code-graph --color FBCA04 --description "Intended change in how quick CodeGraph is"
gh api -X POST repos/21HoKim/code-graph/rulesets --input .github/rulesets/main.json                          # main 보호
```

- `main.json` 변경이 `main`에 올라간 뒤: 관리자가 기존 규칙에 적용(`POST`를 다시 하면 규칙이 하나 더 생김)

```bash
id=$(gh api repos/21HoKim/code-graph/rulesets --jq '.[] | select(.name | startswith("main:")).id')
gh api -X PUT "repos/21HoKim/code-graph/rulesets/$id" --input .github/rulesets/main.json
```

### 일부러 실패하는 검사

- 분석이나 실행 결과가 달라짐(골든 스냅샷)
  - 실패 내용: 스냅샷 파일과 달라진 줄(`-` 사라짐, `+` 새로 생김)
  - 의도한 변경: `UPDATE_GOLDEN=1 npm test` 후 `test/golden/`의 파일을 함께 커밋 — 풀 리퀘스트의 diff에서 달라진 내용 확인
- 모양이 달라짐(`visual`)
  - 실행 요약: 달라진 장면, `visual-report` 아티팩트: 장면마다 전, 후, 차이
  - 의도한 변경: 풀 리퀘스트에 `ui-change` 라벨 → `visual`이 다시 실행되어 통과, 차이는 계속 나열
- 느려짐(`perf`)
  - 실행 요약: 기준과 풀 리퀘스트의 장면별 수치, `perf-report` 아티팩트: 같은 내용의 JSON
  - 의도한 변경(시간이 드는 기능): 풀 리퀘스트에 `perf-change` 라벨 → `perf`가 다시 실행되어 통과, 수치는 계속 나열
  - 한계 초과(큰 화면의 휠 확대와 선택, 분석, 추적 중인 호출): 라벨로도 통과 불가, 더 적은 비용으로 하도록 수정 필요
- 동작이 달라짐(`ui`)
  - 같은 풀 리퀘스트에서 `test/ui/`의 테스트도 수정 — 테스트 삭제는 검사하던 기능을 없앨 때만
- 린트 지적(`lint`)
  - 실패 내용: 지적마다 규칙과 고치는 방법, 풀 리퀘스트의 해당 줄에도 표시
  - 대처: 코드 수정, 규칙이 그 줄에서 틀렸다면 이유와 함께 예외 표시(린트 참고)
  - 예전 지적을 고친 경우: `npm run lint -- --lower-baseline`, 낮아진 `scripts/lint/baseline.json`을 수정과 함께 커밋

### 푸시하기 전

- `./scripts/dev.mjs check`: 워크플로의 작업을 내 컴퓨터에서 실행, 실패를 CI보다 먼저 확인(`scripts/checks.mjs`)
  - 검사 대상: 마지막 커밋, 별도 폴더에 받아 패키지를 새로 설치 — 추가하지 않은 파일이 있으면 드러남
  - 검사 종류: 타입 검사, 린트, 테스트는 항상. 문서 이외의 변경에는 패키징, `ui`, `visual`도 실행. 이전 Python과 `perf`는 관련된 변경에만 실행
  - 비교 기준: 브랜치가 `main`이나 `dev`에서 갈라진 커밋
  - Docker Compose 테스트: Docker가 실행 중일 때. 린트 도구: `out/lint-tools`에 설치. 브라우저: Playwright의 브라우저 또는 `CHROMIUM=<경로>`
  - 내 컴퓨터에서 할 수 없는 검사: 실패가 아니라 CI에 맡긴 항목으로 표시. macOS와 Windows는 항상 CI
  - 통과한 검사: 커밋 내용별로 기록, 다시 실행하면 남은 것만 검사, 고친 뒤에는 고친 내용에 해당하는 것만 다시 검사
  - 로그, 그림, 수치: `out/checks/`
- `--only ui,visual`: 일부만 실행. `--ui-change`, `--perf-change`: 의도한 모양·속도 변경, CI의 라벨과 같은 역할
- `./scripts/dev.mjs hooks`: 원하는 경우에만 클론마다 한 번, 검사를 통과하지 않은 커밋의 푸시를 git이 중단(`git push --no-verify`로 건너뛰기)
- 워크플로에 새 작업을 넣을 때: `CHECKS`에 한 줄 추가(`test/checks.test.ts`가 비교)

### 검사 하나씩 직접 실행

- 저장소 루트에서 실행, Playwright용 Chromium은 한 번만 설치(`test/ui`에서 `npx playwright install chromium`)

```bash
npm run typecheck && npm test        # test (Docker Compose 부분: CODE_GRAPH_DOCKER_TEST=1)
npm run lint                         # lint (python -m pip install -r scripts/lint/requirements.txt 한 번)
UPDATE_GOLDEN=1 npm test             # 의도한 변경 뒤 test/golden/ 다시 쓰기

npm run demo                         # out/demo.html — 브라우저 테스트가 여는 페이지
(cd test/ui && npm ci && npx playwright test)        # ui (`npx playwright test --ui`: 한 단계씩)

# visual: main을 워크트리에 받아 빌드, 두 페이지 모두 이 체크아웃의 데이터로 만들어 찍고 비교
git worktree add ../cg-main main && (cd ../cg-main && npm ci && node scripts/build.mjs)
node test/ui/build-page.mjs ../cg-main out/visual/before.html
node test/ui/build-page.mjs . out/visual/after.html
node test/ui/visual.mjs shoot out/visual/before.html out/visual/before
node test/ui/visual.mjs shoot out/visual/after.html out/visual/after
node test/ui/visual.mjs compare out/visual/before out/visual/after out/visual/report   # → out/visual/report/index.html
(cd test/ui && node perf.mjs ../../out/visual/before.html ../../out/visual/after.html ../../out/perf)   # perf: 같은 두 페이지
node test/host-perf.mjs ../cg-main . out/perf                                                           # 그리고 빌드된 두 저장소
```
