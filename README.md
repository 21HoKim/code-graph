[![English](https://img.shields.io/badge/Language-English-blue?style=for-the-badge)](README.md)
[![한국어](https://img.shields.io/badge/Language-한국어-red?style=for-the-badge)](README.ko.md)

<p align="center"><img src="media/icon.png" alt="CodeGraph" width="112"></p>

<h1 align="center">CodeGraph</h1>

<p align="center"><b>See your C, C++ and Python code as a live circuit.</b><br/>
Blocks are your folders, classes and functions; wires are calls and threads. Break something and it turns red;
run it and every thread lights up its own path, carrying real values.</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-007ACC?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/21HoKim/code-graph-vscode"><img src="https://img.shields.io/open-vsx/v/21HoKim/code-graph-vscode?style=for-the-badge&label=Open%20VSX&color=C160EF" alt="Open VSX"></a>
  <a href="https://github.com/21HoKim/code-graph/releases"><img src="https://img.shields.io/github/v/release/21HoKim/code-graph?style=for-the-badge&label=release&color=brightgreen" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/21HoKim/code-graph?style=for-the-badge&color=blue" alt="License: MIT"></a>
  <br/>
  <img src="https://img.shields.io/badge/C-A8B9CC?style=for-the-badge&logo=c&logoColor=black" alt="C">
  <img src="https://img.shields.io/badge/C%2B%2B-00599C?style=for-the-badge&logo=cplusplus&logoColor=white" alt="C++">
  <img src="https://img.shields.io/badge/Python-3.8%2B-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.8+">
  <img src="https://img.shields.io/badge/Docker%20Compose-v2-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker Compose v2">
</p>

<p align="center"><a href="docs/GUIDE.md">Guide</a> · <a href="examples/README.md">Examples</a> · <a href="CHANGELOG.md">Changelog</a> · <a href="CONTRIBUTING.md">Contributing</a></p>

![Click CodeGraph in the activity bar, open the circuit view, current runs along the calls](docs/images/start.gif)

## Install

| Where | How |
| --- | --- |
| **VS Code** | **CodeGraph** in the *Extensions* view, or `code --install-extension 21HoKim.code-graph-vscode` ([Marketplace](https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode)) |
| **Cursor, VSCodium, Windsurf, Theia** | **CodeGraph** in their *Extensions* view, from [Open VSX](https://open-vsx.org/extension/21HoKim/code-graph-vscode) |
| **VSIX file** | a `.vsix` on every [release](https://github.com/21HoKim/code-graph/releases); *Extensions* view → `…` → *Install from VSIX…* |

### From source

Needs Git and Node.js 22 or later. Get the [repository](https://github.com/21HoKim/code-graph) first:

```bash
git clone https://github.com/21HoKim/code-graph && cd code-graph
```

Then, on Linux and macOS, one of the two scripts in it:

```bash
./install.sh           # builds the extension and installs it in VS Code
./build.sh             # only builds the package: code-graph-vscode-<version>.vsix
```

Or the npm commands, the same on Windows:

```bash
npm ci
npm run package        # -> code-graph-vscode-<version>.vsix
```

The `.vsix` is in the repository's folder, with the version in its name, and is installed in one of two ways:

- **As a file**: *Extensions* view → `…` → *Install from VSIX…*, then choose it
- **With a command**, straight into VS Code: `code --install-extension code-graph-vscode-<version>.vsix --force`

Reload the VS Code window if it was open. To change the code, see [Build from source](#build-from-source).

## Usage

1. Open a folder with C, C++ or Python code and click **CodeGraph** in the activity bar.
2. **Open Circuit View**: the project appears as blocks and wires.
   - **Explore**: click a block to see what travels on its wires; double-click it to open it.
   - **Keys**: `1`–`5` change the level, `/` searches, `F` fits the view, `Esc` clears the selection.
   - **Pins (P)**: on a function, shows the parameters it takes and what it returns, and for every call it makes which
     argument goes to which parameter and where the result goes.
   - **Outside**: sockets and HTTP calls lead to the **Outside** block, with the hosts and ports the program talks to
     and where each address comes from.
3. **▶ Run & Trace**: CodeGraph builds the program and runs it.
   - **Live**: every thread lights up the blocks it is in, and calls flow along the wires.
   - **Replay**: when the program ends (or you press **■ Stop**), the run is replayed with the values on the wires; a
     crash shows where each thread was.
   - **Heat (♨)**: shows where the time went. Functions that used a lot of CPU glow red; those mostly waiting turn
     blue.
   - **Hooks**: stop the run at a function or at one call, when a condition on its arguments holds; see the
     arguments, the call stack and (Python) the local variables, then resume, go on to the next call or attach a
     debugger.
4. **Run & Trace with Docker Compose**: for programs that only work together with other services. Every container
   ends up on one timeline.

Very large code bases (the Linux kernel, LLVM) stay light: past 3,000 source files CodeGraph shows every folder and
analyzes the ones you double-click, together with the headers and modules they use.

## Examples

Everything below can be tried on the programs in [examples/](examples/README.md): for C, C++ and Python, one small
folder per feature with a checklist of what to look for, and the projects pictured here.

### A C++ program built with make or CMake

Click **▶ Run**. CodeGraph builds the program the way your makefile or CMake does (defines, include and library
flags, the folder it runs from). If one `main.cpp` goes into several programs, it asks which one to run.

![Run & Trace of a C++ router: the rx and tx threads light up their blocks while the swimlanes below play; Ctrl + wheel zooms in and the scrollbar moves along the run](docs/images/run.gif)

### Python

Open the script (or a package with `__main__.py`) and click **▶ Run**. Threads, thread pools and asyncio tasks
each get a lane, with argument values, return values and exceptions.

![Python pipeline: pump threads, the dispatcher and pool workers, with values on the wires](docs/images/trace-python.png)

### Two programs that talk over the network

Keep your compose file as it is. CodeGraph traces every service that has your code, whether it is mounted or
copied into the image by its Dockerfile, and it does not touch your workspace.

```yaml
# compose.yaml
services:
  server:
    build: .                          # Dockerfile: COPY . /app, RUN make server
    command: ["./server"]
  client:
    image: gcc:13
    volumes: ["./:/app"]              # or mounted, built when it starts
    working_dir: /app
    command: sh -c "make client && ./client server:7000"
    depends_on: [server]
```

Click **Run & Trace with Docker Compose**: the circuit follows both containers live. **■ Stop** ends the run, and the
replay shows one node's request leave and the other node's handler pick it up. You don't need to attach VS Code to
the containers; one run covers all of them, for as long as you let it run.

![Both containers followed live: a card per container, only node-b shown, the live lanes dragged back and one thread followed; then Stop and the replay](docs/images/live.gif)

On the right, a card per container shows whether it runs, its calls per second and its activity; click one to see
only that container's code and threads, live or in the replay. Below the circuit, swimlanes of every thread's stack
scroll along with the run (drag back to look at an earlier moment), and a click on a thread follows only that thread.

**⧉ A view per process** lets you pick containers and opens a circuit for each, side by side. They play together,
and each shows only what ran in its own container.

![The whole run with its container cards, and node-b and node-a in views of their own, replaying together](docs/images/per-container.png)

### Compile errors and their impact

The compile check runs when the view opens and again on every save. What does not compile turns red, its callers
turn orange, and blocks that can only be reached through it get no current.

![Broken C++: calibrate does not compile (red), read and main depend on it (orange)](docs/images/problems.png)

## Supported languages and platforms

| Language | Circuit view | Compile check | Run & Trace | Outside (network, files) |
| --- | :---: | :---: | :---: | :---: |
| **C** | ✓ | ✓ `gcc` / `clang` | ✓ | ✓ |
| **C++** | ✓ | ✓ `gcc` / `clang` | ✓ | ✓ |
| **Python** 3.8+ | ✓ | ✓ | ✓ | ✓ |

| | Linux | macOS | Windows |
| --- | :---: | :---: | :---: |
| Circuit view, compile check, change impact, command line | ✓ | ✓ | ✓ |
| Run & Trace: Python | ✓ | ✓ | ✓ |
| Run & Trace: C / C++ | ✓ | ✓ | ✓ MinGW-w64 |
| Heat (CPU or waiting) for C / C++, files and sockets seen at run time | ✓ | — | — |
| Docker Compose (Linux containers) | ✓ | ✓ Docker Desktop | ✓ Docker Desktop |

- **Editors**: VS Code 1.85+ ([Marketplace](https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode)); Cursor,
  VSCodium, Windsurf and Theia through [Open VSX](https://open-vsx.org/extension/21HoKim/code-graph-vscode)
- **Auto-detected builds**: makefiles, CMake, Dockerfiles, compose files; anything else through
  [`.codegraph.json`](#custom-build-setup-codegraphjson)
- **Requirements**: `gcc` or `clang` and/or Python 3.8+ for running and checking code, Docker with Compose v2 for
  containers. The circuit view itself needs nothing.
- Every detail per system: [Platforms](docs/GUIDE.md#platforms)

## Advanced usage

### Command line (CLI)

The same analysis without an editor, for scripts and CI (after `npm run build`):

```bash
node dist/cli.js path/to/project -o graph.json            # static graph
node dist/cli.js path/to/project --verify -o graph.json   # + compile check, exit code 2 on errors (CI)
node dist/cli.js trace path/to/project -o run.json        # build, run and trace
node dist/cli.js trace path/to/project --compose -o run.json   # every container of a compose project
node dist/cli.js impact path/to/project --base main -o impact.json   # change impact analysis
```

Every option: [Command line](docs/GUIDE.md#command-line).

### Custom build setup (`.codegraph.json`)

CodeGraph detects makefiles, CMake, Dockerfiles and compose files automatically. Some setups are beyond that: a build
script, a container that only runs a program built elsewhere, code in an unexpected place. When CodeGraph runs into
one, it says what it could not find and offers to create **`.codegraph.json`** at the workspace root. You can also
create it yourself with **CodeGraph: Create / Open .codegraph.json**. Write down only what is missing; the editor
completes and explains every key.

```jsonc
{
  "run": {
    "build": "./build.sh",               // a build CodeGraph does not detect…
    "program": "out/app",                // …and the program it makes
    "args": ["--port", "7000"]
  },
  "compose": {
    "files": ["deploy/compose.yaml", "deploy/compose.test.yaml"],
    "services": ["server", "client"],                // which ones to trace
    "build": { "server": "make -C /app server" },    // its image only runs a program built elsewhere
    "sourcePath": { "client": "/srv/client" }        // where the code is in that container
  }
}
```

![Create .codegraph.json from the command palette: every key is commented out, the editor explains each one](docs/images/config.gif)

[Guide](docs/GUIDE.md): every feature, setting and `.codegraph.json` key, the command line, and limitations.

## Development and contributing

### Build from source

Needs Node.js 22 or later and npm. Only to install it, `./install.sh` is enough ([From source](#from-source)).

```bash
git clone https://github.com/21HoKim/code-graph && cd code-graph
./scripts/dev.mjs      # dependencies, build, package, install in VS Code
```

On Windows: `node scripts/dev.mjs`. Run it again after a pull or a change, then reload the VS Code window. `./scripts/dev.mjs try` opens an example with your build without installing it, `./scripts/dev.mjs quick` runs the type check, the lint and the tests, and `--help` lists the rest.

The same by hand:

```bash
npm ci                 # dependencies
npm run build          # dist/: extension, parse worker, webview, WASM grammars, runtime tracers
npm test               # unit tests, examples, golden snapshots
npm run package        # -> code-graph-vscode-<version>.vsix
code --install-extension code-graph-vscode-*.vsix
```

- Try it without installing: `code --extensionDevelopmentPath="$PWD" examples/cpp/router` (`npm run watch` rebuilds on every save)

### Contributing

CodeGraph is open source (MIT), and contributions are welcome: bug reports, examples, fixes and new features.

- Bugs, wrong or missing wires and ideas: [open an issue](https://github.com/21HoKim/code-graph/issues/new/choose). A few lines of made-up code are enough; please post nothing from a private project.
- First time here? Follow the six steps of [Your first pull request](CONTRIBUTING.md#your-first-pull-request): a branch of your fork, `./scripts/dev.mjs check`, a pull request into `main`.
- A feature or fix for one of C, C++ and Python goes to the others it applies to, or the pull request says why not.
- User-visible changes get a line in both changelogs ([CHANGELOG.md](CHANGELOG.md), [CHANGELOG.ko.md](CHANGELOG.ko.md)); examples and tests use generic names only.

Examples of a good issue and pull request, folder layout, required checks, releases and running every check locally: [CONTRIBUTING.md](CONTRIBUTING.md).
