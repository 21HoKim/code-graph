# CodeGraph 사용 설명서

[README](../README.ko.md) · [English](GUIDE.md) · [아키텍처](ARCHITECTURE.md) · [로드맵](ROADMAP.md) · [변경 기록](../CHANGELOG.ko.md) · [버전 번호](VERSIONING.ko.md)

- [설치](#설치)
- [회로도](#회로도)
- [컴파일 검사](#컴파일-검사)
- [변경 영향](#변경-영향)
- [외부 통신](#외부-통신)
- [실행 & 추적](#실행--추적)
- [발열](#발열)
- [Docker Compose](#docker-compose)
- [.codegraph.json](#codegraphjson)
- [명령, 단축키, 설정](#명령-단축키-설정)
- [명령줄](#명령줄)
- [제한 사항](#제한-사항)

## 설치

- **마켓플레이스**: **확장** 뷰에서 **CodeGraph** 검색, 또는 `code --install-extension 21HoKim.code-graph-vscode` 실행([마켓플레이스 페이지](https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode))
- **Cursor, VSCodium, Windsurf, Theia**: **확장** 뷰에서 **CodeGraph** 검색, [Open VSX](https://open-vsx.org/extension/21HoKim/code-graph-vscode) 경유 설치
- **VSIX**: [릴리스](https://github.com/21HoKim/code-graph/releases)마다 `.vsix` 첨부, VS Code **확장** 뷰의 `…` → **VSIX에서 설치…** 메뉴
- **소스에서**:

  ```bash
  git clone https://github.com/21HoKim/code-graph && cd code-graph
  npm ci
  npm run build          # dist/: 확장, 파싱 워커, 웹뷰, WASM 문법, 런타임 트레이서
  npm test
  npx @vscode/vsce package --no-dependencies   # -> code-graph-vscode-<버전>.vsix
  ```

  - 설치 없이 개발 빌드 실행: `code --extensionDevelopmentPath="$PWD" examples/cpp/router`
- **예제 코드**: [examples/](../examples/README.ko.md)
  - C·C++·Python별 기능 폴더(calls, threads, classes, returns, trace, failures, live, problems, heat, outside)와 폴더별 확인표
  - 실제 코드에 가까운 프로그램 몇 개, Docker Compose용 컨테이너 두 개짜리 예제
- **요구 사항**
  - 신뢰하지 않는 워크스페이스: 컴파일 검사·실행 & 추적·변경 영향 비활성(내 컴파일러와 프로그램, 저장소의 git 설정에 적힌 명령을 실행하는 기능)
  - 필요한 도구: `gcc` 또는 `clang`(Linux, macOS, Windows는 MinGW-w64 `gcc`), Python 3.8+, 컨테이너용 Docker(Compose v2)
  - 일부 시스템에서만 되는 기능: [플랫폼별 지원](#플랫폼별-지원)

## 회로도

- **C, C++, Python**: tree-sitter(WebAssembly) 파싱, 네이티브 의존성 0
- **다시 열 때**: 그사이 바뀐 파일만 읽고, 바뀐 파일이 없으면 마지막 회로도를 바로 표시
  - 보관하는 것: 파일마다 읽은 내용, 마지막 회로도, 언어 서버의 답. 위치는 이 컴퓨터에 VS Code가 워크스페이스마다 두는 폴더(사용자 데이터의 `workspaceStorage`), 워크스페이스 안에는 아무것도 남기지 않음
  - 모두 다시 읽기: `CodeGraph: 워크스페이스 다시 분석`
- **언어별 단계**
  - C++: 폴더 → 파일 → 네임스페이스 → 클래스 → 함수
  - C: 파일 → 함수
  - Python: 패키지 → 모듈 → 클래스 → 함수
  - 전선: 보이는 블록 기준 병합, 블록 더블클릭으로 제자리 펼치기
  - 전선과 그 위를 흐르는 점: 블록과 컨테이너 제목 아래로 통과, 흐리게 표시된 블록도 동일
- **C++ 두 가지 묶음**: **파일 기준**(물리 구조), **심볼 기준**(파일과 무관한 네임스페이스 → 클래스 → 메서드)
- **헤더가 소스를 감싸는 배치**(파일 기준, C/C++): `router.cpp`를 자기 헤더 `router.h` 안에 배치
  - 헤더에 선언된 것: 헤더 단계(호출하는 쪽에서 보는 모습, 전선의 도착 지점)
  - 소스에만 있는 것(static 함수, 익명 네임스페이스): 소스 블록 안
  - 소스에만 있는 것이 없는 경우: 별도 소스 블록 생략
  - 끄기: `codeGraph.headerWrapsSource`
- **블록 배지**
  - `↻N`: 양 끝이 모두 블록 안이라 바깥으로 전선이 나가지 않는 호출 수, 클릭 시 그 호출 목록과 코드
  - `+N`: 접힌 블록 안 항목 수, 클릭 시 블록 펼치기
- **상세 패널**
  - 함수: 매개변수·반환 타입 전체, 모든 `return` 문, 들어오고 나가는 호출의 문장 전체(현재 색 테마로 구문 강조, 클릭 시 해당 위치로 이동)
  - 클래스: 멤버 변수, 부모·자식 클래스, 객체 생성 위치, 객체를 참조하는 곳(다른 클래스의 멤버, 매개변수, 반환값)
  - **멤버를 읽고 쓰는 곳** 항목: 멤버별 읽는 함수·쓰는 함수 수
    - 이름만 쓴 경우까지 포함(`cfg.link.peer.port`, `p->len = 0`, `self.port`, 메서드 안의 `port_`), 멤버 타입·부모 클래스 추적
    - 펼치면 해당 줄 목록, 회로에서 해당 함수 강조(파랑 = 읽기, 주황 = 쓰기)
- **핀**(선택한 함수에서 **P**, 블록 위쪽 가장자리의 **⊞**, 상세의 **⊞ 핀 펼치기**): 블루프린트 노드처럼 펼친 함수 블록
  - 왼쪽 입력 핀: `this` / `self`와 모든 매개변수와 타입, 타입 계열별 색(숫자, 문자열, 참·거짓, 컬렉션, 객체)
  - 오른쪽 출력 핀: 반환 타입
  - 코드가 부르는 순서대로 호출마다 한 줄: `lookup(dst = pkt.dst) → int → port` — 인자마다 받는 매개변수(Python 키워드 인자는 이름으로), 반환값, 그 값이 가는 곳(변수, 멤버, `return`)
  - 피호출 함수로 가는 전선은 그 줄 끝의 핀에서 출발, 같은 블록으로 가는 호출은 전선 하나, 실행에서만 본 호출은 마지막(`send(…) → bool ⟲ ×74`), 줄 클릭 시 그 전선 선택
  - 재생: 그 시점 호출의 인자는 입력 핀에, 반환값은 출력 핀에, 스레드 색으로
- **전류**: 호출자 → 피호출자 방향의 인자 흐름, 반대 방향의 주황 반환값 흐름, 블록 클릭 시 전선 내용(`(pkt, 100) ⟲ bool`) 표시
- **정적 스레드 분석**: `std::thread`, `std::async`, `std::jthread`, `pthread_create`, `threading.Thread(target=…)`, `executor.submit`, `asyncio.create_task` 등의 주황 ⚡ 전선
- **연결 신뢰도**: **확정**, **유력**(타입 추론), **추정**(이름만 일치, 점선); 언어 서버가 있으면 추정을 확정으로 보정([언어 서버](#언어-서버))
- **C++ 컴파일러와 같은 해석**: `Router r(cfg_, make_port(port));`는 인자 중 하나라도 값(지역 변수, 멤버, 전역 변수, 열거자, 매크로, 함수)이면 인자로 만든 객체, 안의 이름이 모두 타입이면 함수 선언; 다른 파일에만 선언된 이름은 워크스페이스에서 조회
- **폴더 하나만 보기**: 사이드바의 **폴더만 보기** 입력란(경로 입력, 또는 아래 목록에서 하위 폴더로 이동), 도구 모음의 **📁 워크스페이스 전체 ▾**(워크스페이스 폴더 목록, 입력해서 좁히기), 폴더 상세의 **📁 이 폴더만 보기**, 탐색기에서 폴더 우클릭 **CodeGraph에서 이 폴더 보기**
  - 그 폴더를 워크스페이스처럼 표시: 그 안의 파일, 그 안에 정의된 클래스·함수, 이를 감싸는 네임스페이스·클래스·패키지, 그 사이의 전선, 그 코드가 닿는 외부 대상
  - 다른 폴더의 코드로 가는 전선은 그리지 않음; 함수 상세에는 폴더 밖의 호출자·피호출자도 그대로 표시
  - 폴더 옆 **✕**, 또는 에디터에서 폴더 밖의 파일 보기: 워크스페이스 전체로 복귀
  - 모든 언어에 같은 규칙; 검색·단계·실행 표시는 그려진 범위 기준
- **되돌리기** (도구 모음과 상세 패널 머리의 **←**, 변경 영향 패널의 **끄기** 옆, `Alt`+`←`, `Backspace`, 마우스 뒤로 버튼): 마지막으로 화면을 바꾸기 전의 화면으로 그대로 복귀
  - 화면 바꾸기: 삭제한다면…과 그 **끄기**, git 비교, 폴더 하나만 보기, 단계, 묶음 방식, 배치 방식, 집중, 링크·검색으로 다른 블록 이동, 문제·실행 시간·실행 패널, 데이터 추적, 스레드 선택
  - 복귀 대상: 표시하던 변경 영향, 폴더, 단계·묶음·배치 방식, 펼친 블록, 집중, 선택한 블록·전선, 패널, 스레드, 화면 위치
  - 다른 블록 클릭은 화면 바꾸기가 아님, 다른 패널에서 블록 상세로 넘어가는 것은 화면 바꾸기
- **기타**: 회로/네트워크 배치, 소스로 이동, 커서 따라가기, 저장 시 바뀐 부분만 재분석

| 클래스 단계 (C++) | 네트워크 배치 (Python) |
| --- | --- |
| ![C++ 라우터 클래스 단계: 폴더·파일·네임스페이스 영역](images/circuit-cpp.png) | ![Python 파이프라인 네트워크 배치](images/network-python.png) |

## 언어 서버

- **선택 사항, 필수 아님**: CodeGraph가 코드를 직접 읽고, 추정할 수밖에 없던 곳만 이미 설치된 언어 서버에 물어 전선을 확정
  - C/C++: clangd 또는 Microsoft C/C++, Python: Pylance, Pyright, basedpyright 중 설치된 서버가 VS Code를 통해 응답(별도 설정·설치 없음)
  - 묻는 내용: 이름이 값인지 타입인지(C++의 `T x(a)`), 후보 함수가 여럿일 때 호출이 가는 곳(워크스페이스의 두 프로그램에 같은 이름의 함수, 이름만으로 찾은 호출)
  - 시점: 첫 답을 최대 2초 기다려 처음부터 반영한 회로도 표시, 서버가 색인 중이면 백그라운드에서 몇 차례 다시 묻고 새로운 답이 오면 전선을 다시 그림
  - 저장할 때는 서버를 기다리지 않음: 이미 받은 답은 코드가 옮겨 간 줄을 따라 그대로 유지, 백그라운드에서 다시 질문
  - 보관: 답을 워크스페이스에 저장해 다음에 열 때부터 사용, 그사이 바뀐 파일만 다시 질문
  - 언어 서버가 없을 때: 지금과 같은 회로도, 추정은 점선, 설치할 서버를 한 번 안내
  - `compile_commands.json` 없는 clangd: 한 번 안내(CMake: `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON`, make: `bear -- make`), clangd가 답하지 못한 곳은 CodeGraph 자체 판단 유지
  - 끄기: `codeGraph.languageServer.enabled`, 명령줄은 언어 서버를 쓰지 않음

## 큰 워크스페이스

- **소스 파일이 `codeGraph.maxFiles`보다 많은 워크스페이스**(기본 3,000개, 리눅스 커널·LLVM 규모): 폴더 구조 전체 표시, 고른 폴더만 분석
  - 처음 화면: 맨 위 폴더 블록(`파일 5,231 · 분석 안 함`), 파싱 생략, 시작 방법 안내
  - 폴더 더블클릭, 상세의 **이 폴더 분석** 버튼: 그 폴더 분석 후 펼쳐서 화면에 맞춤
  - 탐색기에서 폴더 우클릭 **CodeGraph에서 이 폴더 보기**(또는 도구 모음의 **📁**): 한도 안이면 그 폴더를 분석하고 그 폴더만 표시([회로도](#회로도))
  - 그 폴더가 include·import 하는 헤더·모듈: 선언만 읽은 점선 블록(`의존성`), 그 안으로 가는 호출은 전체 분석과 같은 해석, 그 파일이 다시 include·import 하는 것은 읽지 않음
  - 읽은 것이 있는 폴더 안의 읽지 않은 폴더·파일: 블록 하나로 묶음(**폴더 12개 더**)
  - 상한 안에 들어가는 동안 여러 폴더 동시 분석: 마지막에 분석한 폴더만 펼치고 나머지는 접음, 새 폴더가 들어가지 않으면 가장 오래된 폴더부터 제외하고 알림에 이름 표시
  - 파일 수가 상한을 넘는 폴더: 분석 대신 펼쳐서 안쪽 폴더 선택(상세의 **분석** 버튼 비활성)
  - 아직 분석하지 않은 파일에서 **회로도에서 보기**: 그 파일의 폴더를 먼저 분석, 폴더가 상한을 넘으면 그 파일만
  - 고른 폴더: 워크스페이스별로 기억
  - 문제 표시, 변경 영향, 실행 & 추적: 분석한 파일 기준
- **가벼운 화면 유지**: 한 번에 그리는 블록 3,000개·전선 10,000개 상한
  - 상한 초과(세밀한 단계, 많이 펼친 블록): 펼친 블록을 안쪽부터, 블록·전선을 많이 품은 순으로 접음, 방금 펼친 블록 밖의 것을 그 안의 것보다 먼저, 방금 펼친 블록 자체는 접지 않음, 접은 수 알림
  - 방금 펼친 블록 하나만으로 상한 초과: 보던 화면 유지, 알림
  - 축소했을 때: 같은 그림을 그대로 작게 표시, 이름·시그니처·배지·점선은 어느 배율에서도 생략하지 않음

## 컴파일 검사

- **실제 툴체인**
  - C/C++: 번역 단위별 `gcc`/`clang -fsyntax-only`(`compile_commands.json`, 없으면 makefile 또는 구성된 CMake 빌드 폴더의 플래그)
    - 빌드 명령이 없는 파일: 빌드 파일이 요구하는 폴더(pkg-config 패키지, `*-config` 도구, include 폴더) 사용; 그래도 못 찾은 헤더는 이 컴퓨터에서 찾아(pkg-config, `/usr/include` 하위 폴더) 다시 검사, 검사 노트에 표시
    - 라이브러리 헤더가 요구하는 헤더가 이 컴퓨터에 없을 때: 깨진 파일이 아니라 `#include` 줄의 경고
    - 빌드가 설정을 정의해야 `#error`를 지나는 파일인데 빌드의 define을 알 수 없을 때: 그 `#error`를 지나는 가장 적은 define으로 검사, 검사 노트에 표시; 다른 설정은 `verify.extraFlags`(`-DB`)로 검사
      - 매크로에 대한 모든 조건: `#ifdef`·`#ifndef`·`#elifdef`, `&&`·`||`·`!`과 함께 쓴 `defined()`, 값(`#if NODE == 2`, `N < 2`), 중첩된 조건문, 한 파일의 여러 가드, 워크스페이스 안팎 헤더의 가드
      - 빌드 파일에 나오는 define 우선(makefile·Dockerfile의 `-DX`, CMakeLists.txt의 `target_compile_definitions`): CodeGraph가 빌드를 읽지 못하는 프로젝트(아직 구성하지 않은 CMake, 이미지 안에서 하는 빌드)
      - 컴파일 명령(compile_commands.json, makefile)의 define은 그대로 사용: `#error`가 속한 조건의 매크로를 정하면 그 `#error`는 오류; 무조건 걸리는 것, 어떤 define으로도 피할 수 없는 것(`#if 1`, `__has_include`)도 항상 오류
  - Python: 파일별 `compile()`, pyflakes가 있으면 정의 안 된 이름까지
  - 시점(`verify.mode`): 회로도를 열 때, 저장한 뒤, 실행하기 전
    - 언제나 마지막 검사 이후(이전 세션 포함) 관련된 것이 바뀐 파일만 검사: 파일 자신, 헤더(시스템 헤더 포함), 플래그, 컴파일러
    - **검증**: 컴파일러를 다시 찾고, 문제가 있는 파일도 다시 검사
- **컴파일러 없이 찾는 문제**: 파싱 오류, 선언만 있고 정의 없는 함수, 호출되는 `NotImplementedError` 스텁, 정의 안 된 Python 이름, 없는 상대 import·로컬 `#include`
- **영향 범위**
  - 깨진 블록: **빨강**
  - 그 블록을 쓰는 호출자: 거리와 함께 **주황**(`⚠ +1`)
  - 깨진 곳을 거쳐야만 닿는 블록: **회색**(전류 차단)
  - 깨진 곳으로 들어가는 전선: 끊김 표시
- **문제 패널**: 오류별 위치, 영향받는 블록 수, 주황 블록의 원인 끊김 경로

## 변경 영향

- **바뀐 코드의 영향 범위를 실행 전에 확인**: 저장된 코드를 git 버전과 함수 단위로 비교
  - 비교 기준: **커밋하지 않은 변경**(HEAD), **이 브랜치와 main**(main에서 분기된 이후의 변경 사항, PR 기준), 그 밖의 브랜치·태그·커밋
  - 도구 모음 **Δ 변경 영향** 또는 `CodeGraph: 변경 영향`, 켜 둔 동안 저장할 때마다 갱신
- **바뀐 코드**(분홍, `Δ`): 내용이 바뀐 함수, 매개변수·반환 타입이 바뀐 함수(`Δ ( )`), 새 함수(`Δ +`), 지워진 함수, 클래스 멤버, Python 모듈·C/C++ 파일의 함수 밖 코드(매크로, 전역 변수, 상수)
  - 변경으로 치지 않는 것: 주석, 줄 바꿈·들여쓰기 같은 모양, Python docstring, 그대로 다른 파일로 옮긴 함수
- **영향받는 곳**: 변경까지 거슬러 가는 전선 수와 함께(`+2`)
  - **끊김**(빨강, `✂`): 지워진 함수나 바뀐 시그니처를 예전 그대로 부르는 호출자, 그 전선은 끊김 표시, 지워지거나 시그니처가 바뀐 메서드를 재정의한 메서드 포함
  - **위험**(주황, `⚠`): 끊긴 블록에 의존하는 모든 곳
  - **동작 변경 가능**(노랑, `~`): 바뀐 코드에 직접·간접으로 의존하는 모든 곳
  - 함께 고친 호출자: 끊김이 아니라 맞춘 것으로 처리
  - 나머지 회로: 흐리게
- **변경 패널**: 바뀐 코드(시그니처는 전후, 지운 함수는 쓰던 곳), 끊김·위험·동작 변경 가능 목록(가까운 순), 영향받는 진입점(`main`, 스레드 진입 함수)
- **삭제한다면**: 함수·클래스 상세의 **삭제한다면…** → 실제 파일은 수정하지 않고, 그 블록을 삭제했을 때 영향을 받는 위치를 미리 표시(클래스는 메서드와 함께)

## 외부 통신

- **프로그램이 통신하는 외부 대상**를 코드에서 찾아 표시: 파일 옆의 **외부** 블록
  - 그 안에 외부 대상마다 블록 하나(파일·모듈보다 한 단계 아래, 또는 더블클릭): 호스트와 포트, URL, 코드가 주소를 정하지 않는 소켓, 파일
  - 초록 점선 전선(**외부 통신**): 외부 대상에 연결·전송·요청하거나 파일에 쓰는 함수에서 외부 대상으로, 외부 대상에서 대기·수락·수신하거나 파일을 읽거나 들어온 연결을 처리하는 함수로
  - **전선 ▾ → 외부 통신**: 표시·숨기기
- **코드를 따라간 소켓·파일**, 만들거나 연 곳부터 쓰는 곳까지: 변수, 생성자에서 채운 멤버, 호출이나 새 스레드의 인자, 대기 소켓에서 수락한 연결, 서버의 핸들러와 라우트
  - 타입도 근거: `tcp::socket&`, `std::ofstream`, `FILE *`로 선언한 매개변수·멤버
  - 소켓 위에 만든 TLS·WebSocket 스트림(`ssl::stream<tcp::socket> tls(std::move(socket), ctx)`, `ctx.wrap_socket(sock)`)과 함수가 반환한 소켓(`fd = dial()`)은 같은 연결로 인식, 그것을 넘겨받은 다른 파일의 함수에서도 동일
  - 클라이언트가 나갈 주소만 정하는 `bind`(포트 0, 또는 그 뒤 연결하는 소켓)는 서버가 아니므로 표시하지 않음
  - 읽기·쓰기(`read(fd, …)`, `out << x`, `f.write(…)`, `json.dump(obj, f)`)는 그 핸들이 무엇인지에 따라 연결: 파일, 소켓, 또는 아무것도 아님(`stdout`, `std::cout`, 문자열 스트림)
- **파일**: 프로그램이 여는 파일마다 블록 하나, 경로는 주소처럼 추적(**코드에 적힌 경로**, 환경 변수로 바뀔 수 있는 기본값, **실행할 때 정해지는 경로**), 읽기·쓰기·둘 다 구분
- **주소의 출처**: 외부 대상 블록 상세에 호스트·포트·URL·경로와 각각이 코드에 적힌 곳까지의 단계(코드 링크 포함)
  - 리터럴, 상수(`#define`, `const`, 모듈 상수), 기본값이 있는 환경 변수(`getenv`, `os.environ.get`), 명령줄 인자와 옵션 기본값(`argv[1]`, `argparse`), 설정 키(`cfg.get("port", 7000)`), 그 값을 넘기는 호출까지 따라간 매개변수, 그 값을 채우는 생성자 호출까지 따라간 멤버
  - 여러 조각으로 만든 값: 이어 붙인 문자열(`root + "/index.html"`, `p += "/x"`, `strcat`), 경로(`fs::path(root) / "conf"`, `os.path.join`, `Path(root) / "x"`), 서식 문자열(`snprintf`, `std::format`, f-string, `str.format`, `%`), 조각마다 따로 추적, 코드가 정하지 않는 조각은 그 조각을 정하는 것으로 표시(`$CACHE_DIR/blob.bin`, `/var/log/day-{day}.log`)
  - 프로그램의 함수가 반환하는 값(`open(data_dir() + "/x")`, `connect(peer())`, `dial(peer())`): 그 함수 안까지 추적, 쌍(`return (host, port)`)은 주소로 인식
  - **코드에 적힌 주소**: 모든 부분이 코드에 적힌 경우
  - **환경 변수·인자로 바뀔 수 있는 기본값**: 환경 변수·인자·설정 키에서 오는 부분, 코드의 기본값으로 표시
  - **실행할 때 정해지는 주소**(점선 테두리): 코드가 정하지 않는 부분(기본값 없는 환경 변수, 다른 곳에서 넘겨받은 소켓)
- **인식하는 API**
  - C/C++: POSIX 소켓(`socket`, `connect`, `bind`, `listen`, `accept`, `send…`, `recv…`)과 그 주소(`inet_pton`, `inet_addr`, `getaddrinfo`, `htons`, `INADDR_ANY`), libcurl(`CURLOPT_URL`)
  - C++: Boost.Asio·독립 Asio(소켓, 억셉터와 거기 묶인 엔드포인트, 리졸버, `connect`·`read`·`write`와 그 `async_` 형태, `read_some`, `send_to`, `receive_from`, 파일), Beast(`tcp_stream`, `websocket::stream`, `http::read`·`http::write`)
  - C/C++ 파일: `fopen`, `open`, `creat`와 그 결과로 하는 읽기·쓰기(`fread`, `fgets`, `fprintf`, `fputs`, `read`, `write` …), `std::ifstream`·`std::ofstream`·`std::fstream`(생성자나 `open`으로 열기, `>>`·`getline`으로 읽기, `<<`로 쓰기)
  - Python: `socket`, `socketserver`, `http.server`, `http.client`, `urllib.request`, `asyncio` 스트림, `requests`, `httpx`, `aiohttp`, `websockets`, Flask·FastAPI 라우트, `uvicorn.run`
  - Python 파일: `open`(`io`, `codecs`, `gzip`, `bz2`, `lzma` 포함), `os.open`, `pathlib.Path`(`read_text`, `write_bytes`, `open` …), 파일 읽기·쓰기(`read`, `write`, `for line in f`, `print(…, file=f)`, `json`·`pickle`·`yaml`·`csv`), 복사·이동(`shutil.copy`, `shutil.move`, `os.rename`)
  - 라이브러리: 모든 언어에서 같은 범주로 인식(외부 대상 블록에 프로토콜 표시: GRPC, ZMQ, MYSQL …)

    | | C / C++ | Python |
    | --- | --- | --- |
    | RPC | gRPC(`CreateChannel`, `ServerBuilder::AddListeningPort`) | gRPC(`insecure_channel`, `secure_channel`, `server.add_insecure_port`) |
    | 메시지 큐 | ZeroMQ(`zmq_connect`·`zmq_bind`, cppzmq `socket_t`), MQTT(Mosquitto, Paho), AMQP(rabbitmq-c) | ZeroMQ(`Context().socket`), MQTT(paho), AMQP(pika, aio-pika) |
    | 데이터베이스 | MySQL·MariaDB, PostgreSQL(`PQconnectdb`), Redis(hiredis), MongoDB, SQLite(파일), soci·POCO Data(이 데이터베이스들을 이름으로 지정), libpqxx, MySQL Connector/C++, redis-plus-plus, mongocxx, Qt SQL(`QSqlDatabase`) | redis, psycopg2·psycopg·asyncpg, PyMySQL·MySQLdb·mysql-connector, pymongo·motor, sqlite3(파일), SQLAlchemy·databases·dataset·records(이 데이터베이스들을 URL로 지정), peewee |
    | HTTP·WebSocket | libcurl(모든 URL 스킴), cpp-httplib, cpprestsdk, POCO(`HTTPClientSession`), Qt(`QNetworkAccessManager`, `QWebSocket`) | urllib3, websocket-client 추가 |
    | 다른 라이브러리의 소켓 | POCO(`StreamSocket`, `ServerSocket`), Qt(`QTcpSocket`, `QUdpSocket`, `QLocalSocket`, `QTcpServer`) | `asyncio` 이벤트 루프(`create_connection`, `create_server`, `create_datagram_endpoint`, `create_unix_connection`) |
    | 기타 프로토콜 | SSH(libssh), libcurl URL의 SMTP·FTP | SMTP(`smtplib`), FTP(`ftplib`), SSH(paramiko, asyncssh) |
    | 파일 | `std::filesystem::copy`, `copy_file`, `rename` | `shutil`, `os.rename`, `os.replace` |

  - 라이브러리가 쓰는 주소 형식: 위 스킴의 URL과 기본 포트(`redis://cache`, `mongodb://db`), `host:port` 대상(`grpc.example:50051`), 연결 문자열(`host=db port=5432`, `host=db;port=3306`), 앞에 이름으로 지정한 데이터베이스(`soci::postgresql`, `"MySQL"`, `"QPSQL"`)나 드라이버를 붙인 URL(`postgresql+asyncpg://`), 파일에 저장하는 데이터베이스는 그 파일로 표시(`sqlite:///state.db`, `soci::sqlite3`, `QSQLITE`)
- **Docker Compose에서**: 환경 변수에서 읽는 주소·경로는 워크스페이스 compose 서비스가 주는 값으로 표시(`environment:`의 맵·목록 형식, `env_file:`, 프로젝트 `.env`로 채운 `${VAR:-default}`)
  - 서비스마다의 값은 외부 대상 블록 상세의 단계로, compose 파일 링크 포함, 서비스마다 값이 다르면 코드의 기본값 유지와 각 값 나열
  - compose 파일은 `docker compose`가 읽는 것, 또는 `.codegraph.json`의 `compose.files`
- **실행으로 확인**: 실행 결과가 있으면(**▶ 실행**, Compose 실행, 불러온 추적 파일) 외부 대상마다 프로그램이 실제로 한 일 표시
  - 실행에서 쓰인 외부 대상: 실선 테두리와 오간 바이트(`5 B`) / 쓰이지 않은 외부 대상: 흐리게 / **실행에서만 보임**(점선 테두리): 코드로는 드러나지 않는 외부 대상(파일에서 읽은 주소, 라이브러리 안에서 맺은 연결 등)
  - 코드가 정하지 않는 주소(`?`): 실행에서 쓰인 주소로 표시, 그 자리에서 주소를 여럿 썼으면(이름마다 다른 파일, 호스트마다 다른 연결) 주소마다 블록 하나
  - **외부** 블록의 목록: 실행에서 쓰인 외부 대상은 ✓와 바이트, 나머지는 *이번 실행에서는 쓰이지 않음*
  - 외부 대상 블록 상세의 **실행에서 확인됨**: 실행 중의 실제 주소(연결한 주소와 그 주소를 찾은 이름, 대기한 포트, 연 경로), 함수별 호출(`connect, send ×3, recv ×3`)과 실패, 보내고 받은 바이트(파일은 쓰고 읽은 바이트), 프로세스, **연결 대상**
  - 전선: 실행에서 쓰인 함수 ↔ 외부 대상 쌍에 불이 들어오고 오간 바이트만큼 굵게, 코드로는 드러나지 않는 쌍은 별도의 점선 전선
  - 연결을 받은 서버(같은 실행의 다른 스레드·프로세스·컨테이너)와 짝짓기: 연결한 주소 기준(서버의 자기 주소, Compose 서비스 이름, 루프백은 같은 컨테이너 안에서만) → 보낸 함수에서 받은 함수로 양방향 전선, 컨테이너와 언어가 달라도 연결(Python 클라이언트, C 서버). 연결 안에서의 바이트 위치로 같은 바이트를 보내고 받은 함수끼리만 정확히 연결, 알 수 없는 경우에는 보낸 함수 모두와 받은 함수 모두를 잇고 *유력*으로 표시(제한 사항)
  - 재생: 나가고 들어오는 데이터가 기록된 시각에 이 전선을 따라 흐름, 한 함수가 1 ms 안에 이어서 주고받은 것은 하나로 표시, 파일은 한 동작의 처음과 마지막 사이를 그 함수의 호출들에 나누어 표시
  - C/C++(Linux)에서 기록: C 라이브러리의 모든 소켓·파일 함수, 프로그램이 불러온 라이브러리(libcurl, 데이터베이스 클라이언트, `std::ofstream`)가 부르는 것까지
  - Python(모든 운영체제)에서 기록: 소켓(`socket`, `ssl`)과 파일(`open`, `os.open`, 이름 바꾸기), Linux에서는 C 컴파일러가 있으면 C 확장(데이터베이스 드라이버, gRPC)의 소켓까지
  - 제외: 시스템과 인터프리터의 파일(`/proc`, `/dev`, `/usr/lib`, `/etc/ssl`, `/etc/resolv.conf`, 표준 라이브러리, 설치된 패키지)
  - `run.captureIo`(기본 켬): 끄면 기록 없음, `run.captureValues`를 끄면 주소와 경로는 빼고 기록

## 실행 & 추적

- **한 번에 진행**: 컴파일 검사 → 빌드(C/C++) → 추적 실행 → 재생, 빌드·링크·실행 실패도 빨간 블록 표시
- **C / C++**
  - 소스 복사본의 함수 본문마다 `{` 줄에 프로브 삽입 → 컴파일러 줄 번호 유지
  - 작은 런타임의 기록 항목: 스레드별 호출, 인자·반환값, `this`·포인터 식별자. 첫 실행 때 한 번만 컴파일하고(2~3초) 이후 모든 프로그램에 다시 사용
  - 다시 실행할 때: 바뀐 내용과 관련된 소스만 다시 컴파일하고 나머지는 그대로 링크
  - 함수의 `return e;`마다 같은 줄에서 값을 기록한 뒤 반환하는 형태로 변환(이동·참조 유지)
  - 크래시(`SIGSEGV`, 잡히지 않은 예외) 시 모든 스레드의 현재 함수 기록
- **프로젝트 방식 그대로의 빌드**
  - makefile·CMake: 프로그램별 소스, 정의(`-DNODE_A`), include·라이브러리 플래그, 실행 위치를 `make -n` 드라이런·CMake 링크 파일에서 수집 → `../cfg` 같은 상대 경로 해석
  - 빌드 시스템 부재: `main`에 필요한 번역 단위를 그래프에서 탐색
  - 링크 시 심볼 누락: 보통 그 심볼을 제공하는 라이브러리(OpenSSL, Boost.JSON, libm …) 추가 후 재시도
  - 실행 시: 링크에 쓴 라이브러리 폴더(`-L`, `-rpath`)를 라이브러리 경로에 추가 → 의존 라이브러리(Boost.JSON → Boost.Container)도 같은 폴더에서 탐색, `-rpath`가 RUNPATH로 기록되는 배포판(Ubuntu, Debian)도 동일
  - 그 밖의 빌드(스크립트, Meson, Bazel …): `.codegraph.json`의 `run.build`·`run.program`, 컴파일러를 전부 감싼 워크스페이스 복사본에서 실행
- **Python**: 표준 라이브러리만 쓰는 트레이서(3.12+는 `sys.monitoring`, 그 전은 `sys.setprofile`), 워크스페이스 코드의 호출·반환·예외, 값, 객체 식별자를 스레드별 기록
- **실시간**
  - 회로: 스레드별 현재 호출 스택을 스레드 색으로 강조, 방금 일어난 호출의 전선 흐름과 불린 블록의 깜빡임, 바쁜 함수에 방금 받은 호출 수(`+120`)
  - 아래 막대: 스레드, 시간, **■ 멈추기** 버튼, 스레드별 호출 스택 레인
  - 레인 끌기·Shift + 휠: 지난 시점 보기 / **⏭ 현재 시점** 버튼·더블클릭: 다시 따라가기
  - 스레드 클릭(칩이나 레인의 이름): 회로에서 그 스레드만 추적, 지나간 길은 켜진 채 유지, 다시 클릭 시 모든 스레드로 복귀
  - 블록·전선 클릭: 업데이트가 와도 선택 유지, 그 블록의 활동(그 안의 스레드, 그 전선의 호출, 호출 수)만 표시, Esc나 빈 곳 클릭 시 전체로 복귀
  - 실행 기간: 프로그램 종료 또는 멈추기 버튼까지(`run.timeoutSeconds`로 제한 가능, 기본값 0 = 무제한)
  - 멈춘 뒤: 그때까지의 기록 전부 유지, 바로 재생
  - 실행 중에 다시 실행: 진행 중이던 프로그램을 끝내고 새 실행으로 교체
- **실행 종료 판정**: C, C++, Python, 로컬 실행과 컨테이너 모두 같은 기준 — **충돌**(`SIGSEGV` 같은 오류, 처리되지 않은 예외), **실패**(0이 아닌 종료 코드, 메모리 부족 때의 `SIGKILL`처럼 오류도 중지도 아닌 신호), **중지**(■ 멈추기, 취소, `SIGTERM` / `SIGINT` / `SIGHUP`, 서비스의 `stop_signal`), **시간 초과**, 정상 종료
  - 오래 실행 시: 재생은 처음 `run.maxEvents`개 호출만 자세히, 실시간 보기는 끝까지 표시
- **프로그램의 모든 프로세스**, C·C++·Python 모두 동일(Linux, macOS): `fork`로 만든 프로세스마다 자기 추적, 같은 타임라인에 표시
  - 만들어질 때 진행 중이던 호출 안에서 이어짐, 그 호출은 부모의 것이라 한 번만 집계
  - 어떻게 끝나도 온전한 추적: `exit`, `_exit`, `quick_exit`, 중지, 다른 프로그램으로 바뀜(`exec`)
  - 프로세스가 여럿이면 [Compose 실행](#docker-compose)의 컨테이너처럼 카드와 스레드 레인, **⧉ 프로세스별로 보기**
  - 뒤에서 계속 실행되는 프로세스(데몬)도 실행의 일부: 그것까지 끝나거나 ■ 멈추기를 누를 때까지 실행, 중지는 모든 프로세스에 전달
- **재생**
  - 스레드 레인의 재생, 탐색, 한 단계씩 넘기기
  - 속도: 1× = 실제 시간(300초 실행은 300초 동안 재생), 10초보다 짧은 실행은 재생이 10초 이상 걸리도록 느린 배속(0.5× … 0.0001×)으로 시작
  - 스레드별 호출 스택 블록의 스레드 색 강조, 전선을 따라 달리는 펄스(재생 배속과 관계없이 초당 500픽셀 이하, 한 전선에서 바로 잇따른 호출은 하나로 표시), 블록으로 들어가는 값
  - 블록 모양의 뜻(범례에도 표시): 스레드 색 테두리 = 지금 스레드가 이 안에 있음(호출 스택 위, 자기가 호출한 함수를 기다리는 중일 수도 있음), 채워진 블록 = 자기 코드를 실행 중(가장 안쪽 함수), 깜빡임 = 방금 호출됨(호출마다 한 번, 계속 불리는 함수는 계속 깜빡임), 모두 시간·CPU가 아님 → 시간은 **♨ 발열**
  - 한 번도 실행 안 된 블록: 흐리게 / 실행해야 드러나는 호출(가상 함수, 콜백): 새 전선
  - 블록·전선을 선택한 동안: 그 호출만 펄스와 값 표시, 나머지(전선, 컨테이너)는 흐리게
  - 스레드 칩(아래 막대·블록 상세): 선택한 블록 대신 그 스레드가 지나간 길 강조, 전선은 스레드 색, 다시 누르면 모든 스레드
  - 재생 위치 막대·위쪽 시간 눈금 끌기: 그 시점으로 이동 / 다른 곳 끌기: 보이는 구간 이동
  - 시간 눈금: 레인을 스크롤해도 맨 위에 고정(실시간 레인도 동일)
  - 확대 시 레인 아래 가로 스크롤바
  - Shift + 휠(아래: 뒤쪽, 위: 앞쪽)·트랙패드 가로 스크롤: 좌우 이동
  - 휠: 레인 위아래 스크롤 / Ctrl(⌘) + 휠·핀치: 포인터 위치 기준 확대·축소
  - 클릭: 그 시점으로 이동, 호출 위에서는 그 블록 선택 / 더블클릭: 전체 보기
  - 회로도의 Shift + 휠: 같은 방향 좌우 이동
  - 왼쪽 아래 범례: 스레드별 색(8개까지, **+N개 더** 버튼으로 전체 목록 휠 스크롤), 회로를 가리면 범례 제목 클릭으로 접기
- **데이터 추적**: 여러 스레드가 쓰는 객체 목록(모든 스레드의 같은 `Router`, `PacketQueue`, `ringbuf_t*`), 하나를 고르면 그 객체가 거쳐 간 함수의 순서대로 강조

| C++ 라우터 실행 & 추적 | 세 스레드가 공유하는 링 버퍼의 경로 |
| --- | --- |
| ![rx·tx 스레드가 자기 블록을 밝히고 값이 전선을 탐](images/trace-cpp.png) | ![producer, consumer, main을 거치는 링 버퍼](images/data-trail.png) |

## 발열

- **실행 시간이 쓰인 곳을 추측이 아닌 측정으로**: 실행 뒤 도구 모음 **♨ 발열**
  - 모든 호출의 시간 측정, 추적 오버헤드 제외: 추적기가 스스로 잰 시간과, 그 밖에 호출마다 드는 비용(실행하는 동안과 끝날 때 그 컴퓨터에서 측정)
  - 끝날 때까지 실행 중이던 호출(■ 중지나 시간 제한으로 멈춘 서버): 그 시점까지 계산
  - 부하가 높은 컴퓨터(빌드, 다른 프로그램 실행 중): 스레드가 CPU를 기다린 시간만큼 추적 오버헤드를 늘려 계산, 비율은 프로그램 자체의 것으로 유지(Linux)
- **실행 시간 대비 비율, 고정 단계**: 블록이 실행 시간 중 차지한 비율만큼 달아오름 — 1%, 3%, 10%, 25%, 50% 이상, 1% 미만은 표시 없음
  - 추적 오버헤드를 뺀 실행 시간 기준: 추적은 프로그램을 느리게 함(C보다 Python이 훨씬 더), 그래서 실행 시간에서도 그 비용 제외
  - 가장 뜨거운 함수 대비가 아닌 고정 비율: 같은 색은 어느 실행에서나 같은 비율, 병목이 없는 실행은 발열 없음
  - 스레드는 동시에 실행: 비율의 합이 100% 초과 가능(한 큐에서 기다리는 스레드 4개: 최대 400%)
- **측정 기준**: **자기 시간**(기본, 호출한 함수를 뺀 함수 자체의 시간 — 시간이 실제로 쓰이는 곳), **누적 시간**(호출한 함수까지 포함한 호출 전체 — 이 함수를 호출하는 비용, 이때 전선은 그 호출들의 시간), **CPU**
- **계산 중인지 기다리는 중인지**: 블록 위쪽 가장자리에 자기 시간 중 CPU 시간(진한 부분: CPU, 옅은 부분: 대기), 자기 시간 대부분이 대기(입출력, 락, 큐, sleep, Python GIL)인 블록은 빨강이 아닌 파랑
  - CPU 시간: Python은 호출마다, C/C++는 스레드마다 5 ms 간격으로 읽음(Linux)
- **발열 패널**: 가장 뜨거운 함수(비율, 시간, 호출 수, 호출당 시간, CPU·대기), **주요 병목 경로**(각 스레드 시작점에서 시간이 가장 많이 드는 호출을 따라 그 시간을 실제로 쓰는 함수까지), 가장 뜨거운 파일, 측정 방식
- **블록 상세**: 자기 시간·누적 시간, CPU·대기, 호출 수, 가장 긴 호출, 이 함수를 호출하는 곳과 이 함수가 호출하는 함수(시간 많은 순)
- **컨테이너**: 안에 든 코드의 비율을 제목 줄에 표시(`♨ 42%`)

## 훅

- **원하는 곳에서 실행 정지**, 상태를 본 뒤 이어서 실행: 실행 전이나 실행 중에 설정(실행 중인 프로그램에 바로 적용)
  - 함수: 상세 정보 → **훅** → **● 훅 추가**, 블록에 빨간 점 표시
  - 호출 하나: 전선 상세 정보 → 호출 옆 **○ 훅**, 전선에 점 표시, 그 호출자에서 온 호출만 정지
  - 인자에 대한 조건(선택), 두 언어 표기 모두 사용 가능: `n > 100`, `name has "admin"`, `"admin" in name`, `len(buf) >= 1024 && !done`, `p == NULL`, `x == None`, `a < 0 or b < 0`
  - 입력하는 동안 검사: 읽을 수 없는 위치, 인자가 아닌 이름(항상 빈 값)도 안내
  - 체크 상자로 끄기(훅은 유지, 정지 안 함), 조건 클릭으로 수정, `CodeGraph: 모든 훅 삭제`
- **정지 시**: 프로그램 전체 정지(그 스레드는 훅에서, 다른 스레드는 다음 호출이나 반환에서), 회로도를 앞으로 표시
  - 회로도 위 막대: 스레드, 정지 위치와 이유(훅의 조건), 호출 인자, 호출 스택, Python은 워크스페이스 프레임별 지역 변수
  - 회로도: 멈춘 블록에 스레드 이름과 함께 강조, 다른 스레드의 블록은 점선
  - **▶ 계속**(또는 `CodeGraph: 훅에서 멈춘 스레드 계속 실행`): 모든 스레드 이어서 실행
  - **⤼ 다음 호출까지**: 그 스레드만 다음 호출까지 진행한 뒤 다시 정지, 다른 스레드는 정지 유지
  - **디버거 연결**(이 컴퓨터의 C/C++): CodeLLDB 또는 C/C++ 확장을 프로세스에 연결, 여기서 계속하기 전에 디버거에서 continue 또는 detach
- **정지한 시간**: 어느 호출의 시간에도 미포함(발열, 재생, `run.timeoutSeconds`), 정지 횟수와 시간은 실행 결과 안내에 표시
- **C, C++, Python 모두 동일**, 이 컴퓨터와 Docker Compose 모두 지원(추적 중인 컨테이너가 함께 정지), 훅을 건 호출의 인자는 `run.captureValues`가 꺼져 있어도 읽음

## Docker Compose

- **Docker Compose로 실행 & 추적**: 워크스페이스 Compose 프로젝트를 이미지·네트워크·고정 주소·헬스체크 그대로 실행
  - 추적 프로세스별 추적 파일 → 한 시계로 병합, 컨테이너별 스레드 레인
  - 모든 빌드는 추적용 복사본에서 진행(워크스페이스 원본 유지), 종료 후 프로젝트 내림
  - 이미 실행 중인 프로젝트: 실행 중인 프로그램에는 추적을 붙일 수 없음(프로브는 컴파일 때 들어가고 추적기는 프로그램과 함께 시작) → 확인 후 컨테이너를 추적을 켜서 다시 만들고, 추적이 끝나면 원래대로 다시 시작(추적이 띄운 서비스는 제거, 나머지는 원래 컨테이너 유지)
  - 다른 프로젝트나 직접 띄운 컨테이너가 프로젝트에 필요한 컨테이너 이름·호스트 포트(포트 범위 포함)를 쓰거나, 이 컴퓨터의 프로그램이 그 포트를 쓰는 경우: 빌드 전에 멈출 대상과 함께 안내
  - 서비스의 `stop_signal`: `SIGTERM`과 같은 중지로 처리, 충돌 아님
- **프로세스 카드**: 프로세스가 여럿일 때 실시간 보기·재생 모두 회로 오른쪽에 프로세스별 카드, 이름은 컨테이너 이름(`api`, 한 컨테이너에서 여럿 실행되면 `api/server#12`)
  - 내용: 실행 중·종료 상태, 최근 1초의 초당 호출 수(실시간), 호출·스레드 수, 활동 그래프
  - 재생: 같은 내용을 재생 위치 기준으로(그때까지의 호출 수, 살아 있는 스레드, 그 시점의 초당 호출 수, 활동 그래프의 재생 위치 표시), 재생 전에는 실행 전체
  - 클릭: 그 프로세스만 표시(다른 프로세스 코드는 흐리게, 레인은 그 프로세스 스레드만)
  - Ctrl(⌘) + 클릭: 선택 추가·제외 / 하나만 보일 때 다시 클릭: 전체로 복귀
  - **⧉** 버튼: 별도 창 열기(실행 중에도 가능)
  - 실시간 보기에서 고른 선택의 재생 유지
- **프로세스별 회로도**: **⧉ 프로세스별로 보기** 버튼(툴바, 실행 요약) 또는 **CodeGraph: 프로세스별로 회로도 열기** 명령
  - 프로세스 목록(스레드·호출 수, 종료 상태)에서 체크한 것만 회로도 옆에 하나씩 열기
  - 각 창: 그 프로세스의 스레드·호출·데이터만, 같은 시계로 함께 재생
  - 실행 요약의 프로세스 이름 클릭: 그것 하나만 열기
  - 컨테이너마다 VS Code를 붙일 필요 없이 Compose 실행 한 번으로 전체 추적
  - 다른 곳에서 쓴 추적 파일(기계·컨테이너별 하나): **추적 파일 불러오기…** 명령으로 여러 개 선택 → 한 타임라인으로 병합

![node-b와 node-a를 나란히, 함께 재생](images/per-container.png)

- **Compose 파일 선택**: 워크스페이스 루트의 `compose.yaml` / `docker-compose.yml`(`.yml`·`.yaml` 모두)과 override 파일, `docker compose`와 같은 방식
  - 다른 파일: `.codegraph.json`의 `compose.files`(와 `profiles`)
- **추적 대상 서비스**: 컨테이너 안에 워크스페이스의 C, C++, Python 소스가 있는 서비스

| 서비스 상황 | CodeGraph 처리 |
| --- | --- |
| 워크스페이스나 그 안의 폴더 마운트(`- ./:/app`) | 그 자리에 추적용 복사본 마운트, 시작 시 빌드(`make`, CMake, 스크립트)는 컴파일러 래퍼 경유 |
| 워크스페이스로 이미지를 빌드하고 Dockerfile이 소스 복사(`COPY . .`, `COPY src/ /app/src/`, `RUN --mount=type=bind`) | 추적용 복사본으로 이미지 재빌드, 빌드 단계마다 첫 복사 바로 앞에 래퍼 삽입(멀티 스테이지 포함) |
| CodeGraph가 알 수 없는 위치의 코드 | `.codegraph.json`의 `compose.sourcePath` |
| 다른 곳에서 빌드한 프로그램만 실행 | `compose.build`: 서비스 명령 전 컨테이너에서 실행할 명령 |
| 소스 부재(데이터베이스, 프록시) | 그대로 실행 |

- **추적 컨테이너 안의 래퍼**
  - `PATH`의 C/C++ 컴파일러 전부(`gcc`, `g++-12`, `clang++-17`, 크로스 컴파일러, 전체 경로로 준 `CC`/`CXX`, 앞에 붙인 `ccache`)
  - Python 인터프리터, 다른 방식으로 시작한 Python 프로세스(전체 경로, gunicorn, multiprocessing 자식)는 `sitecustomize`로 추적
- **컨테이너가 통신하는 외부 대상**: 추적 프로세스마다 파일과 소켓을 로컬 실행과 똑같이 기록(**외부 통신**의 *실행으로 확인*)
  - 컨테이너에서 다른 컨테이너로 가는 연결: 그 연결을 받은 서버와 짝지음(서버 컨테이너의 주소, 서비스 이름) → 언어가 달라도 클라이언트 함수에서 서버 함수로 전선
  - Python 서비스의 C 확장이 쓰는 소켓: 이미지에 C 컴파일러가 있을 때만(slim Python 이미지에는 없음: Python 자체 소켓만)
  - 경로는 워크스페이스 기준: 컨테이너 안에서 추적 코드 폴더 아래의 파일은 워크스페이스 경로로 표시
- **실행 기간**: 실시간 추적, 추적 컨테이너가 모두 끝나거나 **■ 멈추기** 버튼까지
  - `timeoutSeconds` 제한: 처음 추적된 프로그램 기준
  - 이미지 빌드·컨테이너 안 빌드 시간: `startTimeoutSeconds`(600초)
- **추적된 프로그램 없이 끝난 서비스**: 실행 요약에 이유와 `.codegraph.json`에 적을 항목 표시

| 메모 | 적을 항목 |
| --- | --- |
| 워크스페이스 마운트·이미지 복사 모두 부재 | `compose.sourcePath`: 그 컨테이너의 코드 위치 |
| 컨테이너 안 컴파일 0건 | `compose.build`: 빌드 명령, 예: `make -C /app server`(makefile이 `/usr/bin/g++`처럼 전체 경로로 부를 때도 `make CXX=g++ …`) |
| 워크스페이스 Python 코드 미실행 | 코드가 다른 곳에 있으면 `compose.sourcePath` |
| 워크스페이스의 Compose 파일 부재 | `compose.files` |

![각자 Compose 네트워크 안의 두 노드: node-b의 serve 스레드가 node-a의 메시지를 검증하는 동안 node-a의 reader가 응답을 기다림](images/compose-trace.png)

## .codegraph.json

- 용도: 필요할 때만 워크스페이스 루트에 두는 파일, CodeGraph가 자동으로 알 수 없는 것만 기록
- 우선순위: 같은 VS Code 설정보다 우선, 명령줄도 같은 파일 사용
- **CodeGraph: .codegraph.json 만들기 / 열기** 명령: 모든 키가 주석 처리되고 감지한 값이 예시로 들어간 시작 파일 생성
- 형식: 주석 가능한 JSON, 에디터의 모든 키 자동 완성·설명

| 키 | 뜻 |
| --- | --- |
| `run.entry` | 실행 대상: `main()`이 있는 C/C++ 파일, Python 스크립트·패키지 |
| `run.target` | makefile/CMake가 그 진입점으로 여러 프로그램을 만들 때의 선택 |
| `run.args`, `run.cwd`, `run.env` | 인자, 실행 폴더(기본: 빌드가 프로그램을 두는 곳), 추가 환경 변수 |
| `run.build`, `run.program` | CodeGraph가 자동 인식하지 못하는 빌드 명령과 그 결과 프로그램(워크스페이스 기준) |
| `run.buildFlags`, `run.linkFlags` | 추가 컴파일 플래그(`-DDEBUG`), 추가 라이브러리(`-lssl`) |
| `run.timeoutSeconds` | 프로그램 정지 시간(그때까지의 추적 유지), 0 = 종료나 멈추기 버튼까지 |
| `compose.files`, `compose.profiles` | 순서대로 쓸 Compose 파일, 켤 프로필 |
| `compose.services` | 추적 서비스(기본: 워크스페이스 소스가 있는 모든 서비스) |
| `compose.build` | 서비스별: 서비스 명령 전 그 컨테이너에서 실행할 명령 |
| `compose.sourcePath` | 서비스별: 그 컨테이너의 워크스페이스 위치 |
| `compose.env` | 서비스별: 추적 실행에 더할 환경 변수(예: `CXX`) |
| `compose.timeoutSeconds`, `compose.startTimeoutSeconds` | 프로그램 실행 시간(0 = 멈출 때까지), 이미지·컨테이너 안 빌드 시간 |

```jsonc
{
  "run": { "entry": "src/main.cpp", "target": "node-b", "args": ["--verbose"] },
  "compose": {
    "files": ["compose.yaml", "compose.test.yaml"],
    "profiles": ["test"],
    "build": { "gateway": "cmake -B /src/build /src && cmake --build /src/build" },
    "sourcePath": { "worker": "/opt/worker" },
    "env": { "gateway": { "CXX": "g++-12" } }
  }
}
```

## 명령, 단축키, 설정

| | |
| --- | --- |
| `CodeGraph: 회로도 열기` | 워크스페이스 분석 후 회로도 열기(컴파일 검사 포함) |
| `CodeGraph: 회로도에서 보기` | 현재 파일로 이동(탐색기·에디터 우클릭 메뉴, 상태 표시줄) |
| `CodeGraph: CodeGraph에서 이 폴더 보기` | 그 폴더만 표시(탐색기에서 폴더 우클릭, 명령 팔레트에서는 현재 파일의 폴더); `codeGraph.maxFiles`를 넘는 워크스페이스에서는 그 폴더 분석도 함께 |
| `CodeGraph: 회로도에서 이 폴더 분석` | `codeGraph.maxFiles`를 넘는 워크스페이스에서 다음에 분석할 폴더 지정, 전체 그림에서 펼침(명령 팔레트에서는 현재 파일의 폴더) |
| `CodeGraph: 검증 (컴파일 검사)` | 즉시 재검사(툴바 **✓ 검증** 버튼) |
| `CodeGraph: 변경 영향` | git 버전 대비 바뀐 코드와 그 영향 범위(툴바 **Δ 변경 영향** 버튼) |
| `CodeGraph: 실행 & 추적` | 빌드, 실행, 재생(툴바 **▶ 실행** 버튼) |
| `CodeGraph: Docker Compose로 실행 & 추적` | 서비스별 컨테이너 추적과 함께 Compose 프로젝트 실행 |
| `CodeGraph: 프로세스별로 회로도 열기` | 현재 추적의 프로세스 선택 → 하나씩 회로도로 나란히, 함께 재생 |
| `CodeGraph: 실행 멈추고 추적 보기` | 진행 중인 실행 종료(실시간 막대의 **■ 멈추기** 버튼)와 기록 재생 |
| `CodeGraph: 훅에서 멈춘 스레드 계속 실행` | 훅에서 멈춘 모든 스레드 이어서 실행(정지 막대의 **▶ 계속** 버튼) |
| `CodeGraph: 모든 훅 삭제` | 워크스페이스의 훅 전부 삭제 |
| `CodeGraph: .codegraph.json 만들기 / 열기` | 커스텀 빌드·실행 환경용 프로젝트 설정 |
| `CodeGraph: 추적 파일 불러오기…` | 명령줄·트레이서가 쓴 추적 파일 열기, 여러 개 선택 시 한 타임라인으로 병합 |
| 블록 클릭 / 더블클릭 | 전선 보기 · 펼치기 또는 소스로 이동 |
| 블록 / 전선 마우스 오버 | 소스 미리보기(현재 색 테마로 구문 강조): 정의 첫 줄들 · 호출한 줄 |
| `Ctrl`+클릭 (`⌘`+클릭) · `F12` / `Enter` | 코드로 이동: 블록은 정의, 전선은 호출한 줄 |
| `1`…`5` · `/` · `F` · `P` · `Esc` | 단계 · 검색 · 화면 맞춤 · 선택한 함수의 핀 · 해제 |
| `Alt`+`←` · `Backspace` | 이전 화면으로 되돌리기 |
| `Space` · `←` `→` | (추적이 있을 때) 재생/일시정지 · 이전/다음 호출 |

- 설정(`codeGraph.*`)
  - 회로도: `defaultLevel`, `layout`, `flow.mode`, `flow.maxParticles`, `showGuessedLinks`, `followCursor`, `exclude`, `maxFiles`, `cpp.includePaths`, `analysis.workers`
  - 언어 서버: `languageServer.enabled`
  - 컴파일 검사: `verify.mode`(`onOpenAndSave` · `onOpen` · `manual`), `verify.cc`, `verify.cxx`, `verify.python`, `verify.extraFlags`, `verify.useCompileCommands`, `verify.editorDiagnostics`, `verify.timeoutSeconds`
  - 실행 & 추적: `run.entry`, `run.args`, `run.cwd`, `run.env`, `run.buildFlags`, `run.linkFlags`, `run.useBuildSystem`, `run.target`, `run.timeoutSeconds`, `run.maxEvents`, `run.captureValues`, `run.captureIo`
  - Docker Compose: `run.compose.file`, `run.compose.services`, `run.compose.startTimeoutSeconds`, `run.compose.docker`

## 명령줄

```bash
node dist/cli.js path/to/project -o graph.json            # 정적 그래프
node dist/cli.js path/to/project --verify -o graph.json   # + 컴파일 검사, 오류가 있으면 종료 코드 2 (CI)
node dist/cli.js trace path/to/project -o run.json -- --program --args
node dist/cli.js trace path/to/project --target node-b -o run.json   # makefile이 만드는 프로그램 중 하나
node dist/cli.js trace path/to/project --compose [파일…] [--profile P] [--service S] -o run.json
node dist/cli.js impact path/to/project --base main --merge-base -o impact.json   # 브랜치의 변경 영향
node dist/cli.js path/to/linux --only drivers/net/ethernet/intel -o intel.json   # --max-files를 넘는 워크스페이스의 폴더 하나
# src/main.cpp · main(): exit 0 · 6 threads · 1657 calls · 15 shared objects · 1008 ms traced
# hot (self time, share of the run): net::PacketQueue::pop 390%, mostly waiting · …
# talked to: client tcp 198.51.100.20:7000 ↑1.2 KB ↓840 B · server tcp *:7000 ↑840 B ↓1.2 KB · file cfg/node.conf (r) ↓96 B · …
```

- `trace`: 확장과 같은 `<프로젝트>/.codegraph.json` 사용, 명령줄 옵션 우선, 요약 뒤에 가장 뜨거운 함수, 전체 프로파일은 JSON의 `prof`
  - 이어서 실행이 쓴 파일과 소켓을 많이 쓴 순으로(`talked to:`), 함수별 호출과 바이트는 JSON의 `io`, `--no-io`는 기록 안 함
  - Ctrl+C: ■ 멈추기처럼 프로그램을 멈추고 그때까지의 기록 유지, 한 번 더 누르면 바로 종료
  - 빌드한 결과(추적기, 추적 코드를 넣은 프로그램의 소스)와 `--verify`가 파일마다 찾은 결과: 다음 실행을 위해 사용자 캐시 폴더에 보관(`~/.cache/code-graph`, macOS `~/Library/Caches/code-graph`, Windows `%LOCALAPPDATA%\code-graph\Cache`), 환경 변수 `CODE_GRAPH_CACHE`로 다른 폴더 지정, 빈 값으로 두면 보관 안 함
- `impact`: git 작업 트리에서 `--base`(기본 HEAD) 대비 변경과 영향 범위 요약, `--merge-base`는 그 브랜치에서 분기된 지점과 비교, `-o`는 JSON
- `--only 경로`(여러 번 가능): 그 폴더·파일과 그것이 include·import 하는 헤더·모듈만 분석, 나머지 파일은 경로만(JSON의 `partial`), `--only` 없이 `--max-files`(기본 5,000개)를 넘으면 경로만 쓰고 안내 출력

## 플랫폼별 지원

- **모든 시스템**(Linux, macOS, Windows): 회로도, 컴파일 검사, 변경 영향, 핀, 코드에서 찾은 외부 통신, 명령줄, Python 프로그램의 실행 & 추적
- **시스템에 따라 다른 것**(모두 실행 & 추적):

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| C/C++ 프로그램 추적(호출, 값, 스레드, 실시간 보기, 재생, 충돌) | ✓ | ✓ | ✓ MinGW-w64 |
| C/C++: 각 스레드를 시작한 스레드와 함수 | ✓ | ✓ | 코드로 추정 |
| C/C++: 스레드 이름 | ✓ | ✓ | `thread-N` |
| 발열의 계산·대기 구분: C/C++ | ✓ | —(발열 패널에 안내) | —(발열 패널에 안내) |
| 발열의 계산·대기 구분: Python | ✓ | ✓ | ✓ |
| 부하가 높은 컴퓨터에서의 발열 보정: 스레드의 CPU 대기 시간만큼 추적 오버헤드 보정 | ✓ | — | — |
| 외부 통신 실행으로 확인: C/C++ 파일·소켓 | ✓ | —(실행 결과 안내에 표시) | —(실행 결과 안내에 표시) |
| 외부 통신 실행으로 확인: Python 소켓·파일 | ✓ | ✓ | ✓ |
| 외부 통신 실행으로 확인: Python C 확장의 소켓 | ✓(C 컴파일러 필요) | — | — |
| 링크의 라이브러리 폴더를 실행할 때 찾기 | `LD_LIBRARY_PATH` | `DYLD_LIBRARY_PATH` | — |
| CodeGraph가 읽지 못하는 빌드(`run.build`) | ✓ | ✓ | —(POSIX 셸 필요) |
| 훅: C/C++ 프로그램 정지, 다음 호출까지, 인자 | ✓ | ✓ | ✓ MinGW-w64 |
| 훅: Python 프로그램 정지, 다음 호출까지, 인자, 지역 변수 | ✓ | ✓ | ✓ |
| 훅: 멈춘 C/C++ 프로그램에 디버거 연결 | ✓(gdb, lldb) | ✓(lldb) | ✓(gdb) |

- **Docker Compose**: 프로그램이 Linux 컨테이너에서 실행되므로 어느 시스템에서든(macOS·Windows는 Docker Desktop) Linux 열의 기능을 모두 사용
- **변경마다 확인**: 테스트가 Linux, macOS, Windows에서 실제 프로그램을 빌드·추적·정지하고 디버거를 연결(GitHub 러너의 gcc·clang, Apple clang, MinGW-w64 gcc), 위 표의 ✓는 그 확인을 거친 항목
- **Linux가 아닌 곳**: 없는 기능은 오류 없이 빠짐, CPU 시간을 재지 못하면 발열 패널이, C/C++ 프로그램의 파일·소켓을 기록하지 못하면 실행 결과 안내가 알려 줌

## 제한 사항

- **회로도**: 매크로 미전개, 템플릿 미인스턴스화, 가상 함수·콜백은 선언된 대상으로 연결(실제 대상은 추적으로 확인)
  - 선언에 끼어든 매크로(`static int __init setup(void)`, `class EXPORT Shape`, `int total_ GUARDED_BY(mu_);`)는 건너뛰고 읽음, 매크로가 통째로 만드는 함수(`TEST(Shape, Area) {…}`)는 미표시
  - 문장 중간을 가르는 `#if`는 한 갈래만, 그 밖의 `#if`는 모든 갈래를 읽음
- **새 문법**: 파서가 아직 모르는 문법도 읽음: Python 3.13 타입 매개변수 기본값, C++20 모듈, C++23 명시적 객체 매개변수와 `if consteval`, C23 `_BitInt`·`auto`·`#embed`. 그 밖에 파서보다 새로운 문법은 컴파일 검사 전까지 문법 문제로 보일 수 있음
- **실행 & 추적**
  - 자동 인식 빌드: makefile(기본 목표의 `make -n`), CMake, 그 밖은 `run.build` 필요
  - 프로그램 실행: stdin 미연결
  - Windows의 중지: 프로그램이 끝나기 전에 신호를 받을 수 없어 50 ms마다 확인하는 파일로 요청, 2.5초 안에 멈추지 않으면 강제 종료
  - 빌드가 워크스페이스 코드로 만드는 공유 라이브러리: 그 안의 프로브는 라이브러리를 불러온 프로그램 쪽 추적기를 부르므로 추적 중인 프로그램에서만 추적됨(Linux는 약한 참조, macOS는 불러올 때 찾도록 링커에 지정)
  - C/C++ 반환값 미기록: 코드에 적히지 않은 반환 형식(`auto`, `decltype(auto)`, 템플릿 매개변수), `return {…};`, C에서 값으로 반환하는 구조체
  - Python 3.12 이전: 호출을 끝낸 예외의 종류는 처리되지 않은 예외일 때만 표시(인터프리터가 알려 주지 않음)
  - 프로세스: 이 컴퓨터에서 실행하면 처음 1,000개까지. 다른 프로그램으로 바뀌었거나 강제로 끝난(`SIGKILL`, 마지막 호출도 빠짐) 프로세스, macOS와 musl(Alpine)에서 `main`에서 반환하거나 `exit`를 부른 C/C++ 자식은 어떻게 끝났는지 알 수 없음
  - 추적 중인 프로그램이 시작한 프로그램(`exec`, `posix_spawn`, `subprocess`): 프로브를 넣어 빌드한 것만 추적(자기 자신, `run.build`의 다른 프로그램, Docker Compose에서는 워크스페이스의 모든 프로그램)
  - 정적으로 링크한 C/C++ 프로그램: 다른 프로그램으로 바뀐 자식의 추적에는 끝 기록 없음
- **훅**
  - 시스템 호출(읽기, sleep, 락) 중이거나 추적하지 않는 코드(라이브러리) 안의 스레드는 다음 추적 호출·반환까지 계속 실행
  - 여러 프로세스는 약 50 ms 차이 안에서 정지(각자 50 ms마다 훅을 읽음), 추적하지 않는 컨테이너는 계속 실행
  - C/C++: 문자열은 처음 255바이트로 비교
  - `has` / `in`: 문자열만, `len`: 문자열과 컨테이너(Python, C++ 표준 컨테이너)
  - 디버거: 이 컴퓨터의 C/C++만(컨테이너, Python 제외), 디버거가 붙잡은 프로세스는 continue 전까지 훅을 읽지 않음, Windows의 C/C++ 확장은 `PATH`의 `gdb` 사용(없으면 `miDebuggerPath` 지정)
- **Docker Compose**
  - makefile이 컴파일러를 전체 경로(`/usr/bin/g++`)로 부르면 래퍼 우회(`compose.build`에 `make CXX=g++ …`)
  - 워크스페이스 밖 빌드 컨텍스트의 이미지: 재빌드 대상 아님
- **식별자 = 주소**: Python·C 할당기가 해제된 객체의 주소를 재사용하면 긴 경로에서 두 객체 혼동 가능
- **추적 비용**: 워크스페이스 함수 호출마다 Python 약 3~4µs(3.8은 7µs까지), C/C++ 약 0.5µs, `run.maxEvents` 초과 시 호출 횟수와 시간만 기록(약 1µs(3.8은 2µs), 0.2µs)
- **발열**: 아주 짧은데 아주 자주 불리는 함수는 근삿값(Python은 호출당 수백 ns 이내, C/C++는 몇 ns, 최적화 없이 빌드한 C++는 조금 더), C/C++의 CPU 시간은 표본 측정이라 5 ms보다 짧은 호출에서는 대략적이고 Linux 밖에서는 측정 없음
- **큰 워크스페이스**: `codeGraph.maxFiles`를 넘는 폴더는 한 번에 분석하지 않음(안쪽 폴더 선택), 의존성이 다시 include·import 하는 것은 읽지 않아 그 안에서 일어나는 호출은 미추적, `codeGraph.maxFiles`를 수만 개로 올리면 리눅스 커널·LLVM 규모에서 전체 분석이 메모리 부족에 이를 수 있음, 명령줄의 `trace`·`impact`는 처음 찾은 소스 파일 5,000개까지(넘으면 경고)
- **외부 통신, 실행으로 확인**
  - C/C++: Linux에서만, 정적 프로그램은 제외(C 라이브러리 함수를 찾을 동적 로더가 없음), io_uring, 직접 부르는 `syscall()`, 메모리에 매핑한 파일(`mmap`)은 안 보임, C++ 스트림은 libstdc++의 파일 위 일반 문자 스트림(`std::ofstream`, `std::ifstream`, `std::cout`)만 세고 와이드 스트림(`std::wofstream`), libc++(`-stdlib=libc++`), 프로그램이 직접 만든 버퍼 위의 스트림, `-static-libstdc++`는 세지 않음, 컴파일러가 인라인으로 펼치는 `*_unlocked` stdio는 파일은 표시하지만 그 바이트는 세지 않음, 생성자에 처음 적힌 초기화보다 먼저 초기화되는 멤버의 파일·연결은 생성자를 부른 함수 몫으로 집계
  - Python: asyncio는 Linux·macOS의 기본 이벤트 루프만(Windows의 proactor 루프는 바이트를 함수가 아닌 루프 몫으로 집계), C 확장이 직접 여는 파일(sqlite3 데이터베이스)은 안 보임, C 확장의 소켓은 Linux에서 C 컴파일러가 있을 때만
  - 연결과 서버의 짝짓기는 주소 기준: 주소를 바꾸는 프록시·NAT를 거친 연결은 짝짓지 못함
  - 보낸 것을 어느 함수가 받았는지 정확히 알 수 없어 합계로 짐작하고 유력으로 표시하는 경우: 한쪽만 복호화한 바이트로 세는 TLS(Python `asyncio` 스트림의 TLS), 여러 프로세스가 한 연결에 동시에 쓰기, 프로그램이 시작할 때 이미 열려 있던 연결, 프로세스 하나에서 함수가 65,536번 넘게 바뀌거나 연결이 16,384개를 넘을 때, 데이터그램이 사라지거나 순서가 바뀔 수 있는 UDP
  - 프로세스마다 외부 대상 2,048개(C/C++는 함수·스레드·동작·외부 대상 조합 8,192개도)를 넘으면 그 호출은 보관하지 못한 것으로만 집계
- **외부 통신, 코드 분석**: 라이브러리 클래스의 메서드는 지역 변수, 파일의 변수, 매개변수, 클래스 멤버의 선언 타입으로 인식(타입 별칭이나 다른 클래스에서 상속한 멤버는 제외), 함수가 반환하는 값은 주소·경로가 되는 첫 반환문만 추적(문자열, 경로, 엔드포인트, 쌍, C/C++의 다른 반환 타입은 코드에 적힌 값·상수·환경 변수·인자일 때만)

- 기여: 언제든 환영, [CONTRIBUTING.ko.md](../CONTRIBUTING.ko.md) 참고
- 라이선스: MIT © 김호 (21HoKim), 서드파티 구성 요소는 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
