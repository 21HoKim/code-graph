[![English](https://img.shields.io/badge/Language-English-blue?style=for-the-badge)](README.md)
[![한국어](https://img.shields.io/badge/Language-한국어-red?style=for-the-badge)](README.ko.md)

<p align="center"><img src="media/icon.png" alt="CodeGraph" width="112"></p>

<h1 align="center">CodeGraph</h1>

<p align="center"><b>C, C++, Python 코드를 살아 있는 회로도로 보여 줍니다.</b><br/>
폴더·클래스·함수는 블록, 호출과 스레드는 전선입니다. 깨진 곳은 빨갛게 표시되고,
실행하면 스레드마다 자기 경로가 실제 값을 싣고 빛납니다.</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode"><img src="https://img.shields.io/badge/VS%20Code-마켓플레이스-007ACC?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/21HoKim/code-graph-vscode"><img src="https://img.shields.io/open-vsx/v/21HoKim/code-graph-vscode?style=for-the-badge&label=Open%20VSX&color=C160EF" alt="Open VSX"></a>
  <a href="https://github.com/21HoKim/code-graph/releases"><img src="https://img.shields.io/github/v/release/21HoKim/code-graph?style=for-the-badge&label=release&color=brightgreen" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/21HoKim/code-graph?style=for-the-badge&color=blue" alt="License: MIT"></a>
  <br/>
  <img src="https://img.shields.io/badge/C-A8B9CC?style=for-the-badge&logo=c&logoColor=black" alt="C">
  <img src="https://img.shields.io/badge/C%2B%2B-00599C?style=for-the-badge&logo=cplusplus&logoColor=white" alt="C++">
  <img src="https://img.shields.io/badge/Python-3.8%2B-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.8+">
  <img src="https://img.shields.io/badge/Docker%20Compose-v2-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker Compose v2">
</p>

<p align="center"><a href="docs/GUIDE.ko.md">사용 설명서</a> · <a href="examples/README.ko.md">예시</a> · <a href="CHANGELOG.ko.md">변경 기록</a> · <a href="CONTRIBUTING.ko.md">기여하기</a></p>

![액티비티 바의 CodeGraph를 눌러 회로도를 열면 호출을 따라 전류가 흐름](docs/images/start.gif)

## 설치

| 환경 | 설치 방법 |
| --- | --- |
| **VS Code** | **확장** 뷰에서 **CodeGraph** 검색, 또는 `code --install-extension 21HoKim.code-graph-vscode` ([마켓플레이스](https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode)) |
| **Cursor, VSCodium, Windsurf, Theia** | **확장** 뷰에서 **CodeGraph** 검색, [Open VSX](https://open-vsx.org/extension/21HoKim/code-graph-vscode)에서 설치 |
| **VSIX 파일** | [릴리스](https://github.com/21HoKim/code-graph/releases)마다 `.vsix`가 첨부됩니다. **확장** 뷰의 `…` → **VSIX에서 설치…** |

### 소스에서 설치하기

Git과 Node.js 22 이상이 필요합니다. 먼저 [저장소](https://github.com/21HoKim/code-graph)를 받습니다.

```bash
git clone https://github.com/21HoKim/code-graph && cd code-graph
```

Linux와 macOS에서는 저장소에 있는 두 스크립트 중 하나를 실행합니다.

```bash
./install.sh           # 빌드한 뒤 VS Code에 설치까지
./build.sh             # 패키지만 만들기: code-graph-vscode-<버전>.vsix
```

npm 명령어로 직접 만들 수도 있으며, Windows에서도 같습니다.

```bash
npm ci
npm run package        # -> code-graph-vscode-<버전>.vsix
```

`.vsix`는 저장소 폴더에 버전이 붙은 이름으로 만들어지며, 두 방법 중 하나로 설치합니다.

- **파일로 설치**: **확장** 뷰의 `…` → **VSIX에서 설치…** → 만든 파일 선택
- **명령어로 VS Code에 바로 설치**: `code --install-extension code-graph-vscode-<버전>.vsix --force`

VS Code 창이 열려 있었다면 다시 로드하세요. 코드를 고치려면 [소스에서 빌드하기](#소스에서-빌드하기)를 참고하세요.

## 사용법

1. C, C++, Python 코드가 있는 폴더를 열고 왼쪽 액티비티 바의 **CodeGraph**를 누릅니다.
2. **회로도 열기**: 프로젝트가 블록과 전선으로 표시됩니다.
   - **탐색**: 블록을 누르면 전선에 무엇이 흐르는지 보이고, 더블클릭하면 펼쳐집니다.
   - **단축키**: `1`–`5`로 단계를 바꾸고, `/`로 검색하고, `F`로 화면에 맞추고, `Esc`로 선택을 해제합니다.
   - **핀(P)**: 함수에서 누르면 받는 매개변수와 반환값, 그리고 호출마다 어떤 인자가 어떤 매개변수로 가고 결과가
     어디로 가는지 표시합니다.
   - **외부 통신**: 소켓·HTTP 호출은 **외부** 블록으로 이어지며, 프로그램이 통신하는 호스트와 포트, 각 주소의 출처를
     보여 줍니다.
3. **▶ 실행 & 추적**: 프로그램을 빌드하고 실행합니다.
   - **실시간**: 스레드마다 지금 있는 블록이 빛나고 호출이 전선을 따라 흐릅니다.
   - **재생**: 프로그램이 끝나거나 **■ 멈추기**를 누르면 값까지 담아 재생하고, 크래시가 나면 각 스레드가 어디
     있었는지 보여 줍니다.
   - **발열(♨)**: 실행 시간이 쓰인 곳을 보여 줍니다. CPU를 많이 사용한 함수는 붉게 달아오르고, 대기 시간이 긴
     함수는 파랗게 표시됩니다.
   - **훅**: 함수나 호출 하나에서, 인자에 대한 조건이 맞을 때 실행을 멈춥니다. 인자, 호출 스택, (Python) 지역 변수를
     확인한 뒤 계속하거나, 다음 호출까지 진행하거나, 디버거를 연결할 수 있습니다.
4. **Docker Compose로 실행 & 추적**: 다른 서비스와 연동해야 동작하는 프로그램을 위한 기능입니다. 모든 컨테이너를
   한 타임라인에서 볼 수 있습니다.

리눅스 커널·LLVM 같은 아주 큰 코드도 가볍게 볼 수 있습니다. 소스 파일이 3,000개를 넘으면 폴더 구조 전체를 보여 주고,
더블클릭한 폴더만 그 폴더가 사용하는 헤더·모듈과 함께 분석합니다.

## 예시

아래 내용은 모두 [examples/](examples/README.ko.md)의 프로그램으로 직접 사용해 볼 수 있습니다. C·C++·Python마다 기능별 작은 폴더와
확인할 항목을 정리한 확인표, 그리고 여기 그림에 나오는 프로젝트들이 있습니다.

### make나 CMake로 빌드하는 C++ 프로그램

**▶ 실행**을 누르면 makefile/CMake가 빌드하는 그대로(정의, include·라이브러리 플래그, 실행 위치) 빌드합니다.
`main.cpp` 하나로 프로그램을 여러 개 만들면 어느 것을 실행할지 묻습니다.

![C++ 라우터 실행 & 추적: rx·tx 스레드가 자기 블록을 밝히고 아래 스레드 레인이 재생됨. Ctrl + 휠로 확대하고 스크롤바로 이동](docs/images/run.gif)

### Python

스크립트(또는 `__main__.py`가 있는 패키지)를 열고 **▶ 실행**을 누르세요. 스레드, 스레드 풀, asyncio 태스크가
각자 레인을 가지며, 인자·반환값과 예외가 함께 기록됩니다.

![Python 파이프라인: 펌프 스레드, 디스패처, 풀 워커와 전선 위의 값](docs/images/trace-python.png)

### 네트워크로 통신하는 두 프로그램

Compose 파일은 수정할 필요가 없습니다. 코드를 마운트하든 Dockerfile로 이미지에 복사하든, 내 코드가 들어 있는 서비스는
모두 추적하며 워크스페이스는 변경하지 않습니다.

```yaml
# compose.yaml
services:
  server:
    build: .                          # Dockerfile: COPY . /app, RUN make server
    command: ["./server"]
  client:
    image: gcc:13
    volumes: ["./:/app"]              # 마운트한 뒤 시작할 때 빌드해도 됩니다
    working_dir: /app
    command: sh -c "make client && ./client server:7000"
    depends_on: [server]
```

**Docker Compose로 실행 & 추적**을 누르면 두 컨테이너를 실시간으로 따라갑니다. **■ 멈추기**로 실행을 끝내면, 한 노드가
보낸 요청을 연동 서비스의 핸들러가 받는 장면까지 재생됩니다. VS Code를 컨테이너마다 붙일 필요 없이, 한 번의 실행으로
모든 컨테이너를 원하는 만큼 추적합니다.

![두 컨테이너를 실시간으로 따라가며 컨테이너 카드로 node-b만 보고, 실시간 레인을 되돌려 보고, 스레드 하나를 따라간 뒤 멈추고 재생](docs/images/live.gif)

오른쪽에는 컨테이너마다 카드가 떠서 실행 중인지, 초당 호출 수, 활동 그래프를 보여 줍니다. 카드를 누르면 실시간이든
재생이든 그 컨테이너의 코드와 스레드만 표시됩니다. 회로 아래에는 스레드마다 호출 스택을 그린 레인이 실행을 따라 흘러가고(끌어서
지난 시점을 볼 수 있습니다), 스레드를 누르면 그 스레드만 따라갑니다.

**⧉ 프로세스별로 보기**를 누르면 고른 컨테이너마다 회로도가 하나씩 나란히 열립니다. 함께 재생되며, 각 회로도에는 그
컨테이너에서 실행된 것만 표시됩니다.

![전체 실행과 컨테이너 카드, 그리고 따로 연 node-b와 node-a 창이 함께 재생됨](docs/images/per-container.png)

### 컴파일 오류 및 영향 범위

회로도를 열 때와 저장할 때마다 컴파일 검사를 합니다. 컴파일되지 않는 곳은 빨강, 그곳을 호출하는 곳은 주황으로
표시되고, 그곳을 거쳐야만 닿는 블록은 전류가 끊깁니다.

![깨진 C++: calibrate는 컴파일 안 됨(빨강), read와 main이 영향받음(주황)](docs/images/problems.png)

## 지원 언어 및 플랫폼

| 언어 | 회로도 | 컴파일 검사 | 실행 & 추적 | 외부 통신 (네트워크, 파일) |
| --- | :---: | :---: | :---: | :---: |
| **C** | ✓ | ✓ `gcc` / `clang` | ✓ | ✓ |
| **C++** | ✓ | ✓ `gcc` / `clang` | ✓ | ✓ |
| **Python** 3.8+ | ✓ | ✓ | ✓ | ✓ |

| | Linux | macOS | Windows |
| --- | :---: | :---: | :---: |
| 회로도, 컴파일 검사, 변경 영향, 명령줄 | ✓ | ✓ | ✓ |
| 실행 & 추적: Python | ✓ | ✓ | ✓ |
| 실행 & 추적: C / C++ | ✓ | ✓ | ✓ MinGW-w64 |
| C / C++ 발열(계산·대기 구분), 실행 중 파일·소켓 확인 | ✓ | — | — |
| Docker Compose (Linux 컨테이너) | ✓ | ✓ Docker Desktop | ✓ Docker Desktop |

- **에디터**: VS Code 1.85+([마켓플레이스](https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode)),
  Cursor·VSCodium·Windsurf·Theia는 [Open VSX](https://open-vsx.org/extension/21HoKim/code-graph-vscode)에서 설치합니다
- **자동 인식 빌드**: makefile, CMake, Dockerfile, Compose 파일. 그 밖의 빌드는
  [`.codegraph.json`](#커스텀-빌드-환경-설정-codegraphjson)에 적습니다
- **요구 사항**: 코드를 실행·검사하려면 `gcc`/`clang` 또는 Python 3.8+, 컨테이너는 Docker(Compose v2)가 필요합니다.
  회로도만 볼 때는 아무것도 필요하지 않습니다.
- 시스템별 자세한 내용: [플랫폼별 지원](docs/GUIDE.ko.md#플랫폼별-지원)

## 고급 사용법

### 명령줄(CLI)

`npm run build` 후에는 에디터 없이 스크립트나 CI에서 같은 분석을 실행할 수 있습니다.

```bash
node dist/cli.js path/to/project -o graph.json            # 정적 그래프
node dist/cli.js path/to/project --verify -o graph.json   # + 컴파일 검사, 오류가 있으면 종료 코드 2 (CI)
node dist/cli.js trace path/to/project -o run.json        # 빌드, 실행, 추적
node dist/cli.js trace path/to/project --compose -o run.json   # Compose 프로젝트의 모든 컨테이너
node dist/cli.js impact path/to/project --base main -o impact.json   # 변경 영향 범위 분석
```

모든 옵션: [명령줄](docs/GUIDE.ko.md#명령줄).

### 커스텀 빌드 환경 설정 (`.codegraph.json`)

CodeGraph는 makefile, CMake, Dockerfile, Compose 파일을 자동으로 인식합니다. 그래도 빌드 스크립트, 다른 곳에서 빌드한
프로그램만 실행하는 컨테이너, 예상 밖의 위치에 있는 코드처럼 자동으로 알 수 없는 경우가 있습니다. 이때는 무엇을 찾지
못했는지 알려 주고 워크스페이스 루트에 **`.codegraph.json`**을 만들도록 안내합니다. **CodeGraph: .codegraph.json 만들기 /
열기** 명령으로 직접 만들어도 됩니다. 빠진 항목만 적으면 되며, 에디터가 모든 키를 자동 완성하고 설명해 줍니다.

```jsonc
{
  "run": {
    "build": "./build.sh",               // CodeGraph가 자동 인식하지 못하는 빌드와…
    "program": "out/app",                // …그 빌드가 만드는 프로그램
    "args": ["--port", "7000"]
  },
  "compose": {
    "files": ["deploy/compose.yaml", "deploy/compose.test.yaml"],
    "services": ["server", "client"],                // 추적할 서비스
    "build": { "server": "make -C /app server" },    // 다른 곳에서 빌드한 프로그램만 실행하는 이미지
    "sourcePath": { "client": "/srv/client" }        // 그 컨테이너 안에서 코드가 있는 곳
  }
}
```

![명령 팔레트에서 .codegraph.json 만들기: 모든 키가 주석으로 들어 있고 에디터가 키마다 설명을 보여 줌](docs/images/config.gif)

[사용 설명서](docs/GUIDE.ko.md): 모든 기능·설정·`.codegraph.json` 키, 명령줄, 제한 사항.

## 개발 및 기여하기

### 소스에서 빌드하기

Node.js 22 이상과 npm이 필요합니다. 설치만 하려면 `./install.sh`로 충분합니다([소스에서 설치하기](#소스에서-설치하기)).

```bash
git clone https://github.com/21HoKim/code-graph && cd code-graph
./scripts/dev.mjs      # 의존성 설치, 빌드, 패키징, VS Code에 설치
```

Windows에서는 `node scripts/dev.mjs`로 실행합니다. 코드를 새로 받거나 고친 뒤 다시 실행하고 VS Code 창을 다시 로드하면 반영됩니다. `./scripts/dev.mjs try`는 설치 없이 빌드한 확장으로 예제를 열고, `./scripts/dev.mjs quick`은 타입 검사, 린트, 테스트를 실행합니다. 나머지 옵션은 `--help`에 나옵니다.

직접 실행하려면 다음과 같습니다.

```bash
npm ci                 # 의존성 설치
npm run build          # dist/: 확장, 파싱 워커, 웹뷰, WASM 문법, 런타임 트레이서
npm test               # 단위 테스트, 예제, 골든 스냅샷
npm run package        # -> code-graph-vscode-<버전>.vsix
code --install-extension code-graph-vscode-*.vsix
```

- 설치 없이 써 보기: `code --extensionDevelopmentPath="$PWD" examples/cpp/router` (`npm run watch`를 켜 두면 저장할 때마다 다시 빌드합니다)

### 기여하기

CodeGraph는 오픈소스(MIT)이며 기여를 환영합니다. 버그 제보, 예제, 수정, 새 기능 모두 좋습니다.

- 버그, 틀렸거나 빠진 전선, 제안은 [이슈](https://github.com/21HoKim/code-graph/issues/new/choose)로 알려 주세요. 짧은 예시 코드면 충분하며, 비공개 프로젝트의 코드는 올리지 마세요.
- 처음 기여한다면 [첫 풀 리퀘스트](CONTRIBUTING.ko.md#첫-풀-리퀘스트)의 여섯 단계를 따라 하세요. 포크의 브랜치에서 작업하고, `./scripts/dev.mjs check`를 실행한 뒤 `main`으로 풀 리퀘스트를 엽니다.
- C, C++, Python 중 한 언어에 넣은 기능이나 수정은 해당되는 다른 언어에도 넣고, 넣지 않았다면 이유를 풀 리퀘스트에 적어 주세요.
- 사용자가 알아챌 변경은 두 변경 기록([CHANGELOG.md](CHANGELOG.md), [CHANGELOG.ko.md](CHANGELOG.ko.md))에 한 줄씩 적고, 예제와 테스트에는 범용적인 예시 이름만 사용해 주세요.

잘 쓴 이슈와 풀 리퀘스트의 예시, 폴더 구성, 필수 검사, 릴리스, 모든 검사를 로컬에서 실행하는 방법: [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md).
