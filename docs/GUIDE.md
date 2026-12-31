# CodeGraph guide

[README](../README.md) · [한국어](GUIDE.ko.md) · [Architecture](ARCHITECTURE.md) · [Roadmap](ROADMAP.md) · [Changelog](../CHANGELOG.md) · [Versions](VERSIONING.md)

- [Install](#install)
- [The circuit view](#the-circuit-view)
- [Compile check](#compile-check)
- [Change impact](#change-impact)
- [Outside](#outside)
- [Run & Trace](#run--trace)
- [Heat](#heat)
- [Docker Compose](#docker-compose)
- [.codegraph.json](#codegraphjson)
- [Commands, keys and settings](#commands-keys-and-settings)
- [Command line](#command-line)
- [Limitations](#limitations)

## Install

- **Marketplace**: **CodeGraph** in the *Extensions* view, or `code --install-extension 21HoKim.code-graph-vscode` ([Marketplace page](https://marketplace.visualstudio.com/items?itemName=21HoKim.code-graph-vscode))
- **Cursor, VSCodium, Windsurf, Theia**: **CodeGraph** in their *Extensions* view, installed from [Open VSX](https://open-vsx.org/extension/21HoKim/code-graph-vscode)
- **VSIX**: a `.vsix` on every [release](https://github.com/21HoKim/code-graph/releases); VS Code *Extensions* view → `…` → *Install from VSIX…*
- **From source**:

  ```bash
  git clone https://github.com/21HoKim/code-graph && cd code-graph
  npm ci
  npm run build          # dist/: extension, parse worker, webview, WASM grammars, runtime tracers
  npm test
  npx @vscode/vsce package --no-dependencies   # -> code-graph-vscode-<version>.vsix
  ```

  - Development build without installing: `code --extensionDevelopmentPath="$PWD" examples/cpp/router`
- **Something to try it on**: [examples/](../examples/README.md)
  - Per-feature folders for C, C++ and Python (calls, threads, classes, returns, trace, failures, live, problems, heat, outside), each with a checklist
  - A few realistic programs, including two containers for Docker Compose
- **Requirements**
  - Untrusted workspaces: compile check, Run & Trace and Change impact off (they run your compiler, your program and the commands named in the repository's git settings)
  - Tools: `gcc` or `clang` (Linux, macOS; MinGW-w64 `gcc` on Windows), Python 3.8+, Docker with Compose v2 for containers
  - What works only on some systems: [Platforms](#platforms)

## The circuit view

- **C, C++ and Python**: parsed with tree-sitter (WebAssembly, no native dependencies)
- **Opened again**: only files that changed since are read, and with none changed the last circuit is there at once
  - Kept for that: what was read of each file, the last circuit, the answers of language servers; on this machine, in the folder VS Code has for the workspace (`workspaceStorage` in its user data), nothing in the workspace itself
  - Everything read again: `CodeGraph: Re-analyze Workspace`
- **Levels per language**
  - C++: Folder → File → Namespace → Class → Function
  - C: File → Function
  - Python: Package → Module → Class → Function
  - Wires lifted to the visible blocks and merged; double-click to open a block in place
  - Wires and the charges on them pass under blocks and container titles, hidden there, faded blocks included
- **Two groupings for C++**: *Files* (physical), *Symbols* (namespaces → classes → methods across files)
- **A header holds its source** (Files grouping, C/C++): `router.cpp` inside `router.h`, the header it implements
  - Header declarations at the header level (what callers see, where their wires arrive)
  - Source-only items (static helpers, an anonymous namespace) inside the source block
  - A source with nothing of its own: not drawn
  - Off: `codeGraph.headerWrapsSource`
- **Block badges**
  - `↻N`: calls starting and ending inside the block (no wire out); click for the list with code
  - `+N`: items in a closed block; click to open it
- **Details panel**
  - Function: every parameter and the return type in full, each `return` statement, the whole statement of each call in and out (colour theme; click to open)
  - Class: members, base and derived classes, where objects are created, where they live (members of other classes, parameters, return values)
  - *Where members are read and written*: number of functions reading and writing each member
    - Through member types and base classes (`cfg.link.peer.port`, `p->len = 0`, `self.port`, a bare `port_` in a method)
    - Opened: those lines listed, the functions lit up on the circuit (blue reads, orange writes)
- **Pins** (**P** on a selected function, the **⊞** on its top edge, or **⊞ Pins** in its details): the function block opened like a blueprint node
  - Input pins on the left: `this` / `self` and every parameter with its type, coloured by family (number, text, true / false, collection, object)
  - Output pin on the right: the return type
  - A row per call, in the order the code makes them: `lookup(dst = pkt.dst) → int → port` — each argument with the parameter it goes to (Python keywords by name), what comes back, where it goes (a variable, a member, `return`)
  - The wire to a callee leaves from the pin at the end of its row; calls to one block joined to one wire; calls only a run showed last (`send(…) → bool ⟲ ×74`); click a row for its wire
  - Replay: the arguments of that moment's call on the input pins, the value returned on the output pin, in the thread's colour
- **Current**: arguments from caller to callee, return values back in amber; click a block for what travels on its wires (`(pkt, 100) ⟲ bool`)
- **Threads, statically**: `std::thread`, `std::async`, `std::jthread`, `pthread_create`, `threading.Thread(target=…)`, `executor.submit`, `asyncio.create_task` and more as orange ⚡ wires
- **Link confidence**: *exact*, *likely* (type inference), *guess* (name only, dashed); a language server, when you have one, makes guesses exact ([Language servers](#language-servers))
- **Read as C++ reads it**: `Router r(cfg_, make_port(port));` is an object built from its arguments when one of them is a value (a local, a member, a global, an enumerator, a macro, a function), a declaration of a function when every name in it is a type; names only another file declares looked up in the workspace
- **One folder alone**: the sidebar's **Show one folder** box (type a path, or walk the folders listed under it), the toolbar's **📁 Whole workspace ▾** (a list of the workspace's folders, typed to narrow), **📁 Show only this folder** in a folder's details, or **Show Folder in CodeGraph** on a folder in the explorer
  - The folder drawn as if it were the workspace: its files, the classes and functions defined there, the namespaces, classes and packages holding them, the wires between them, the Outside endpoints its code reaches
  - Wires to code elsewhere not drawn; a function's details still list its callers and callees outside the folder
  - **✕** beside the folder, or a file outside it shown from the editor: the whole workspace again
  - Same for every language; search, levels and the run on what is drawn
- **Back** (**←** in the toolbar and at the head of the details panel, beside **Hide** in the changes panel, `Alt`+`←`, `Backspace`, the mouse's back button): the view before the last change of view, as it was
  - A change of view: a what-if and its **Hide**, a comparison with git, one folder alone, a level, the grouping, the layout style, a focus, a jump to another block from a link or the search, the problems, heat or run panel, a data trail, a thread chosen
  - Brought back: the change impact shown, the folder, the level, grouping and style, the blocks open, the focus, the selected block or wire, the panel, the thread, the camera
  - A click on another block is not a change of view; leaving another panel for a block's details is
- **Other**: circuit and network layouts, jump to source, follow the cursor, re-analysis of only what changed on save

| Class level (C++) | Network layout (Python) |
| --- | --- |
| ![Class level of a C++ router: zones for folders, files and namespaces](images/circuit-cpp.png) | ![Python pipeline in network layout](images/network-python.png) |

## Language servers

- **Optional, never required**: CodeGraph reads the code itself; where it had to guess, it asks the language server you already have, and the wires become exact
  - C/C++: clangd or Microsoft C/C++; Python: Pylance, Pyright or basedpyright; whichever is installed answers, through VS Code (nothing configured, nothing installed by CodeGraph)
  - What it asks: whether a name is a value or a type (`T x(a)` in C++), and where a call goes when several functions could be meant (a name defined in two programs of the workspace, a call by name only)
  - When: the first answers waited for up to 2 s, so the circuit opens with them; a server still indexing is asked again a few times in the background, and the wires are redrawn when it says something new
  - Saving never waits for a server: what it said before stays, on the lines the code is on now, and is asked again in the background
  - Kept: the answers saved with the workspace and used from the next opening on, for the files that have not changed since (a changed file is asked again)
  - Without one: the circuit as before, the guesses dashed; a notice once naming what to install
  - clangd without `compile_commands.json`: a notice once (CMake: `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON`; make: `bear -- make`), CodeGraph's own reading kept where clangd has none
  - Off: `codeGraph.languageServer.enabled`; the command line never asks one

## Large workspaces

- **More source files than `codeGraph.maxFiles`** (3,000 by default; the Linux kernel, LLVM): every folder shown, the folders picked analyzed
  - At first: the top folders as blocks (`5,231 files · not analyzed`), nothing parsed, a notice on how to start
  - Double-click a folder, or **Analyze this folder** in its details: that folder analyzed, then opened and framed
  - **Show Folder in CodeGraph** on a folder in the explorer (or **📁** in the toolbar): that folder analyzed when it fits under the limit, and drawn alone ([The circuit view](#the-circuit-view))
  - Headers and modules it includes or imports: read for what they declare (dashed blocks, `dependency`), calls into them resolved as in a whole analysis; what they include or import in turn not read
  - In a folder holding something read: its folders and files with nothing read gathered in one block (**12 more folders**)
  - Several folders together while they fit under the limit: the one analyzed last open, the others folded; the oldest left out when a new one does not fit, named in a notice
  - A folder with more files than the limit: opened instead, to pick a folder inside it (its **Analyze** button disabled)
  - **Show in Circuit View** on a file not analyzed yet: its folder analyzed first, or the file alone when the folder is over the limit
  - The folders picked: remembered per workspace
  - Problems, change impact and Run & Trace: on the files analyzed
- **A picture kept light**: at most 3,000 blocks and 10,000 wires drawn at once
  - Over that (a fine level, many blocks open): open blocks folded from the inside out, the ones holding the most blocks and wires first; those apart from the block just opened before those inside it, never that block itself; a notice with how many
  - The block just opened too big by itself: the picture on screen kept, with a notice
  - Zoomed out: the same picture, only smaller; names, signatures, badges and dashes stay at every scale

## Compile check

- **Your real toolchain**
  - C/C++: `gcc`/`clang -fsyntax-only` per translation unit, flags from `compile_commands.json` (or the makefile, or a configured CMake build folder)
    - Without a build command for a file: the folders the build files ask for (pkg-config packages, `*-config` tools, include folders); a header still not found looked up on this machine (pkg-config, a folder below `/usr/include`) and the file checked again, said in the check's notes
    - A header a library's header needs that is not on this machine: a warning on the `#include` line, not a broken file
    - A file that stops with `#error` unless the build defines a configuration, when the build's defines are unknown: checked with the fewest defines that get past it, said in the check's notes; `verify.extraFlags` (`-DB`) checks another
      - Any condition on macros: `#ifdef` / `#ifndef` / `#elifdef`, `defined()` with `&&`, `||` and `!`, values (`#if NODE == 2`, `N < 2`), nested chains, several guards at once, guards in headers in or outside the workspace
      - Defines the build files mention first (`-DX` in a makefile or Dockerfile, `target_compile_definitions` in CMakeLists.txt), for a project whose build CodeGraph cannot read (CMake not configured yet, a build inside an image)
      - A compile command's own defines (compile_commands.json, the makefile) used as they are: when they set a macro of the `#error`'s own condition, the `#error` counts; an unconditional one, or one no define avoids (`#if 1`, `__has_include`), always does
  - Python: `compile()` per file, plus pyflakes undefined names when installed
  - When (`verify.mode`): on opening the view, after a save and before a run
    - Always only the files that something has changed for since they were last checked, in an earlier session too: the file itself, a header (the system's too), its flags, the compiler
    - **Verify**: the compilers looked for anew, and files with problems checked again
- **Without a compiler**: parse errors, functions declared but never defined, called `NotImplementedError` stubs, undefined Python names, missing relative imports and local `#include`s
- **Impact**
  - Broken block: **red**
  - Dependent callers: **orange** with their distance (`⚠ +1`)
  - Blocks only reachable through a break: **grey** (no current)
  - Wire into a break: cut
- **Problems panel**: each error with its line, the number of affected blocks, the path to the break for an orange block

## Change impact

- **What a change reaches, before you run it**: the code as saved, compared with a git version, function by function
  - Against: **uncommitted changes** (HEAD), **this branch against main** (from where it left main: what a pull request into it changes), or any branch, tag or commit
  - Toolbar **Δ Changes** or `CodeGraph: Change Impact`; updated on every save while it is on
- **What changed** (pink, `Δ`): a function rewritten, with new parameters or return type (`Δ ( )`), new (`Δ +`), removed; a class's members; a Python module's or a C/C++ file's code outside its functions (macros, globals, constants)
  - Not a change: comments, layout, a Python docstring, a function moved to another file unchanged
- **What it reaches**, with the number of wires back to the change (`+2`)
  - **Cut** (red, `✂`): an unchanged caller of something removed, or of a new signature, as it is written still → the wire into it cut; overrides of a removed or re-signed method too
  - **At risk** (orange, `⚠`): everything depending on a cut block
  - **May behave differently** (yellow, `~`): everything depending, directly or not, on changed code
  - A caller changed along with the function: taken as adapted, not cut
  - The rest of the circuit fades
- **Changes panel**: the changes (with the signature before and after; for a removed function, who used it), then cut, at risk and may behave differently, nearest first, and the entry points reached (`main`, thread entry functions)
- **What if it were removed**: **If removed…** in a function's or class's details → the same view as if it were gone, nothing changed on disk (a class goes with its methods)

## Outside

- **What the program talks to beyond itself**, found in its code: a block **Outside** beside the files
  - Inside it, one block per endpoint (one level below File / Module, or with a double-click): a host and port, a URL, a socket whose address the code does not give, a file
  - Dashed green wires (**talks outside**): from the functions connecting, sending, requesting or writing to an endpoint; from an endpoint to the functions listening, accepting, receiving, reading or handling what comes in
  - **Wires ▾ → talks outside**: shown or hidden
- **A socket or a file followed through the code**, from where it is made or opened to where it is used: a variable, a member set in a constructor, an argument of a call or of a new thread, a connection accepted from a listening socket, a server's handlers and routes
  - Types tell too: a parameter or a member declared `tcp::socket&`, `std::ofstream`, `FILE *`
  - A TLS or WebSocket stream made over a socket (`ssl::stream<tcp::socket> tls(std::move(socket), ctx)`, `ctx.wrap_socket(sock)`) and what a function returns (`fd = dial()`) are the same connection, also in a function of another file that is handed it
  - A `bind` that only picks the address a client connects from (port 0, or a socket that then connects) serves nothing: no endpoint
  - A read or a write (`read(fd, …)`, `out << x`, `f.write(…)`, `json.dump(obj, f)`) goes to what its handle turns out to be: a file, a socket, or nothing (`stdout`, `std::cout`, a string stream)
- **Files**: each file the program opens, its path followed like an address (**path in the code**, a default the environment may change, **path decided at run time**), read, written or both
- **Where the address comes from**: an endpoint's details give its host, port, URL or path, each with the steps back to where it is written, linked to the code
  - Literals, constants (`#define`, `const`, module constants), environment variables with their defaults (`getenv`, `os.environ.get`), command-line arguments and option defaults (`argv[1]`, `argparse`), configuration keys (`cfg.get("port", 7000)`), parameters followed to the calls giving them, members to the constructor calls setting them
  - Built from parts: joined strings (`root + "/index.html"`, `p += "/x"`, `strcat`), paths (`fs::path(root) / "conf"`, `os.path.join`, `Path(root) / "x"`), formats (`snprintf`, `std::format`, f-strings, `str.format`, `%`), each part followed like a whole; a part the code does not give shown by what decides it (`$CACHE_DIR/blob.bin`, `/var/log/day-{day}.log`)
  - What a function of the program returns (`open(data_dir() + "/x")`, `connect(peer())`, `dial(peer())`): followed into it, a pair (`return (host, port)`) as an address
  - **Address in the code**: every part written in the code
  - **A default the environment or arguments may change**: a part from an environment variable, an argument or a configuration key, shown with the code's default
  - **Address decided at run time** (dashed border): a part the code does not give (an environment variable without a default, a socket handed in from elsewhere)
- **Recognised**
  - C/C++: POSIX sockets (`socket`, `connect`, `bind`, `listen`, `accept`, `send…`, `recv…`) and their addresses (`inet_pton`, `inet_addr`, `getaddrinfo`, `htons`, `INADDR_ANY`), libcurl (`CURLOPT_URL`)
  - C++: Boost.Asio and standalone Asio (sockets, acceptors and the endpoints they are bound to, resolvers, `connect` / `read` / `write` and their `async_` forms, `read_some`, `send_to`, `receive_from`, files), Beast (`tcp_stream`, `websocket::stream`, `http::read` / `http::write`)
  - C/C++ files: `fopen`, `open`, `creat` and the reads and writes on what they return (`fread`, `fgets`, `fprintf`, `fputs`, `read`, `write` …), `std::ifstream` / `std::ofstream` / `std::fstream` (opened by their constructor or `open`, read with `>>` and `getline`, written with `<<`)
  - Python: `socket`, `socketserver`, `http.server`, `http.client`, `urllib.request`, `asyncio` streams, `requests`, `httpx`, `aiohttp`, `websockets`, Flask and FastAPI routes, `uvicorn.run`
  - Python files: `open` (`io`, `codecs`, `gzip`, `bz2`, `lzma` too), `os.open`, `pathlib.Path` (`read_text`, `write_bytes`, `open` …), reads and writes on a file (`read`, `write`, `for line in f`, `print(…, file=f)`, `json` / `pickle` / `yaml` / `csv`), copies and moves (`shutil.copy`, `shutil.move`, `os.rename`)
  - Libraries, by the same categories in every language (the endpoint shows the protocol: GRPC, ZMQ, MYSQL …)

    | | C / C++ | Python |
    | --- | --- | --- |
    | RPC | gRPC (`CreateChannel`, `ServerBuilder::AddListeningPort`) | gRPC (`insecure_channel`, `secure_channel`, `server.add_insecure_port`) |
    | Message queues | ZeroMQ (`zmq_connect` / `zmq_bind`, cppzmq `socket_t`), MQTT (Mosquitto, Paho), AMQP (rabbitmq-c) | ZeroMQ (`Context().socket`), MQTT (paho), AMQP (pika, aio-pika) |
    | Databases | MySQL / MariaDB, PostgreSQL (`PQconnectdb`), Redis (hiredis), MongoDB, SQLite (a file); soci and POCO Data (any of these by name), libpqxx, MySQL Connector/C++, redis-plus-plus, mongocxx, Qt SQL (`QSqlDatabase`) | redis, psycopg2 / psycopg / asyncpg, PyMySQL / MySQLdb / mysql-connector, pymongo / motor, sqlite3 (a file); SQLAlchemy, databases, dataset, records (any of these by URL), peewee |
    | HTTP and WebSocket | libcurl (any URL scheme), cpp-httplib, cpprestsdk, POCO (`HTTPClientSession`), Qt (`QNetworkAccessManager`, `QWebSocket`) | also urllib3, websocket-client |
    | Sockets of other libraries | POCO (`StreamSocket`, `ServerSocket`), Qt (`QTcpSocket`, `QUdpSocket`, `QLocalSocket`, `QTcpServer`) | `asyncio` event loops (`create_connection`, `create_server`, `create_datagram_endpoint`, `create_unix_connection`) |
    | Other protocols | SSH (libssh); SMTP and FTP through libcurl URLs | SMTP (`smtplib`), FTP (`ftplib`), SSH (paramiko, asyncssh) |
    | Files | `std::filesystem::copy`, `copy_file`, `rename` | `shutil`, `os.rename`, `os.replace` |

  - Addresses as these libraries write them: URLs of every scheme above with their default ports (`redis://cache`, `mongodb://db`), a `host:port` target (`grpc.example:50051`), a connection string (`host=db port=5432`, `host=db;port=3306`), the database named before it (`soci::postgresql`, `"MySQL"`, `"QPSQL"`) or by a URL with its driver (`postgresql+asyncpg://`); a database kept in a file shown as that file (`sqlite:///state.db`, `soci::sqlite3`, `QSQLITE`)
- **Under Docker Compose**: an address or a path read from the environment takes the value the workspace's compose services give it (`environment:` as a mapping or a list, `env_file:`, `${VAR:-default}` from the project's `.env`)
  - Every service's value as a step of the endpoint's details, linked to the compose file; services giving different values: the code's default kept, each value listed
  - Compose files as `docker compose` reads them, or the ones `.codegraph.json` names (`compose.files`)
- **Confirmed by a run**: once there is a run (**▶ Run**, a Compose run, a loaded trace), what the program did at each endpoint
  - Used in the run: solid border and the bytes it moved (`5 B`) / not used: faded / **only the run found it** (dotted border): an endpoint the code does not show, such as an address read from a file or a connection made inside a library
  - An address the code does not give (`?`): the block takes the address the run used; several addresses there (a file per name, a connection per host): a block for each
  - The **Outside** block's list: ✓ and the bytes for an endpoint the run used, *Not used in this run* for the others
  - An endpoint's details, **Seen in the run**: the address as it ran (the address reached and the name looked up for it, the port served on, the path opened), each function's calls (`connect, send ×3, recv ×3`) and failures, the bytes sent and received (written and read for a file), the processes, **Other end of its connections**
  - Wires: the function ↔ endpoint pairs the run used lit, thicker with the bytes they moved; a pair the code does not show: a dotted wire of its own
  - A connection paired with the server that took it (another thread, process or container of the run): by the address it reached (the server's own addresses, its Compose service name; loopback only within one container) → a wire from the function that sent to the function that received, in both directions, across containers and languages (a Python client, a C server). Exactly the functions that sent and received the same bytes, by their place in the connection; where that cannot be told, every sender is wired to every receiver and the wire says *likely* (Limitations)
  - Replay: what goes out and what comes in flows along these wires as it happens, at the times recorded; moves of one function less than 1 ms apart are one, and for files, between the first and the last time of an operation, its calls are spread over the calls of the function that made them
  - Recorded in C/C++ on Linux: every socket and file function of the C library, also when a library the program loads calls it (libcurl, a database client, `std::ofstream`)
  - Recorded in Python on every system: sockets (`socket`, `ssl`) and files (`open`, `os.open`, renames); on Linux also the sockets of C extensions (database drivers, gRPC), when a C compiler is at hand
  - Left out: files of the system and the interpreter (`/proc`, `/dev`, `/usr/lib`, `/etc/ssl`, `/etc/resolv.conf`, the standard library, installed packages)
  - `run.captureIo` (on by default): off, nothing recorded; with `run.captureValues` off, the addresses and paths are left out

## Run & Trace

- **One click**: compile check → build (C/C++) → traced run → replay; build, link and runtime failures as red blocks
- **C / C++**
  - Copied sources with one probe per function body on the line of the `{` → unchanged compiler line numbers
  - Small runtime recording per-thread calls, argument and return values, `this` and pointer identities; compiled at the first run (2–3 s) and kept for every program after it
  - Run again: only the sources that a change is about compiled again, the others linked as they are
  - Each `return e;` of a function rewritten on its own line to record the value on the way out (moves and references kept)
  - On a crash (`SIGSEGV`, an uncaught exception): the function every thread was in
- **Built the way your project builds it**
  - Makefile or CMake: each program's sources, defines (`-DNODE_A`), include and library flags and run folder from a `make -n` dry run or CMake's link files → relative paths like `../cfg` resolved
  - No build system: the units `main` needs, found from the graph
  - Missing symbols at link time: retry with the libraries that usually provide them (OpenSSL, Boost.JSON, libm, …)
  - At run time: the link's library folders (`-L`, `-rpath`) on the library path → dependencies loaded from there too (Boost.JSON → Boost.Container), also where `-rpath` is written as RUNPATH (Ubuntu, Debian)
  - Other builds (a script, Meson, Bazel…): `run.build` and `run.program` in `.codegraph.json`, run in a traced copy with every compiler wrapped
- **Python**: standard-library tracer (`sys.monitoring` on 3.12+, `sys.setprofile` before) recording calls, returns, exceptions, values and object identities per thread, workspace code only
- **Live**
  - Circuit: each thread's current call stack lit in its colour, the latest calls pulsing along their wires and blinking the blocks they call, recent call counts on busy functions (`+120`)
  - Bottom bar: threads, time, **■ Stop**, swimlanes of every thread's stack scrolling with the run
  - Drag back or Shift + wheel: an earlier moment / **⏭ Now** or double-click: follow again
  - Thread click (chip or name in the lanes): only that thread followed in the circuit, its path kept lit; click again for all threads
  - Block or wire click: kept selected through the updates, with only its activity (the threads in it, the calls along its wires, its call counts); Esc or a click on empty space: everything again
  - Duration: until the program ends or Stop (`run.timeoutSeconds` for a limit; 0, the default, none)
  - After Stop: everything recorded kept, replay right away
  - Started again while it runs: the program in progress is ended, and the new run takes its place
- **How a run ended**, the same for C, C++ and Python, on this machine or in a container: **crashed** (a fault such as `SIGSEGV`, an uncaught exception), **failed** (an exit code other than 0, or a signal that is neither a fault nor a stop, such as `SIGKILL` when memory runs out), **stopped** (■ Stop, a cancel, `SIGTERM` / `SIGINT` / `SIGHUP`, a service's `stop_signal`), **timed out**, or ended normally
  - Long runs: first `run.maxEvents` calls in detail in the replay, the whole run in the live view
- **Every process of the program**, the same for C, C++ and Python (Linux, macOS): one made by `fork` has a trace of its own, on the same timeline
  - It goes on in the calls it was made in; these are its parent's, and are counted once
  - Its trace is whole however it ends: `exit`, `_exit`, `quick_exit`, a stop, or another program in its place (`exec`)
  - Several processes: a card each, their threads as lanes, **⧉ A view per process**, as for the containers of a [Compose run](#docker-compose)
  - One that goes on in the background (a daemon) is part of the run, which lasts until it has ended too, or until ■ Stop; a stop reaches every process of the run
- **Replay**
  - Thread swimlanes with play, scrub and step
  - Speed: 1× is real time (a 300 s run plays in 300 s); a run shorter than 10 s starts slowed down so its replay lasts at least 10 s (0.5× … 0.0001×)
  - Blocks on each thread's call stack in the thread's colour, pulses along the wires (at most 500 pixels a second at any replay speed; calls right after each other on a wire share one), values riding into blocks
  - What a block's look means (also in the legend): outlined in a thread's colour — a thread is in it now (on its call stack, maybe waiting for what it called); filled — running its own code (the innermost function); a blink — called just now, one blink per call, so a busy function keeps blinking. None of them is time or CPU: that is **♨ Heat**
  - Blocks that never ran: faded / calls only the run revealed (virtual dispatch, callbacks): wires of their own
  - A selected block or wire: only its calls pulse and show their values; everything else dimmed (wires, containers)
  - Thread chip (bottom bar or a block's details): that thread's path lit, its wires in its colour, in place of a selected block; click it again for every thread
  - Drag the playhead or time axis: scrub / drag elsewhere: move the view
  - Time axis: stays on top while the lanes scroll (live lanes too)
  - Scrollbar under the lanes when zoomed in
  - Shift + wheel (down: later, up: earlier), sideways trackpad scroll: move sideways
  - Wheel: scroll the lanes / Ctrl (⌘) + wheel, pinch: zoom around the pointer
  - Click: jump there, on a call: its block selected / double-click: whole run
  - Circuit: Shift + wheel moves sideways the same way
  - Legend (bottom left): each thread's colour (eight; *+N more* for all, scrolled with the wheel); click its title to fold it
- **Data tracking**: objects used by several threads listed (the same `Router`, `PacketQueue`, `ringbuf_t*` in every thread); click one to light up every function it passed through, in order

| Run & Trace of a C++ router | Data trail of a ring buffer shared by three threads |
| --- | --- |
| ![rx and tx threads light up their blocks, values ride on the wires](images/trace-cpp.png) | ![The ring buffer followed through producer, consumer and main](images/data-trail.png) |

## Heat

- **Where a run's time went**, measured rather than guessed: toolbar **♨ Heat** once a run is there
  - Every call timed, the tracer's own cost taken out: what it times of itself, and what a call costs beyond that (measured on your machine, during the run and at its end)
  - Calls still running at the end (a server stopped with ■ Stop or a time limit) count up to then
  - A busy machine (a build, other programs): the tracer's cost grows with the time each thread waited for a CPU, so the shares stay those of the program (Linux)
- **Shares of the run, at fixed levels**: a block glows by the share of the run it took — 1%, 3%, 10%, 25%, 50% and over; under 1%, nothing
  - Of the run without the tracer: tracing slows a program down (Python's much more than C's), so its cost is taken out of the run's length too
  - Not relative to the hottest function: the same colour means the same share in every run, and a run with no bottleneck shows no heat
  - Threads run side by side: shares add up to more than 100% (four threads waiting in one queue: up to 400%)
- **Measured as**: **Self** (the default: the function's own time, the functions it calls left out — where time is spent), **Total** (its calls with everything they call — what calling it costs; wires then carry the time of their calls), **CPU**
- **Computing or waiting**: CPU time within a block's own time along its top edge (solid: CPU, pale: waiting); a block whose own time is mostly waiting (I/O, a lock, a queue, sleeping, Python's GIL) is drawn blue, not red
  - CPU time: Python, per call; C/C++, read every 5 ms per thread (Linux)
- **Heat panel**: the hottest functions (share, time, calls, time per call, CPU and waiting), **where the time goes** (from where each thread starts, the call taking the most time, down to the function that spends it), the hottest files, how it was measured
- **A block's details**: its own and total time, CPU and waiting, calls, the longest call; who calls it and what it calls, most time first
- **Containers**: the share of the code inside them in their title bar (`♨ 42%`)

## Hooks

- **A run stopped where you choose**, to look and then go on: set before a run or during one (a run in progress takes a change at once)
  - On a function: its details → **Hooks** → **● Add hook**; a red dot on its block
  - On one call: a wire's details → **○ Hook** beside a call; the dot on the wire, only calls from that caller stop
  - A condition on the call's arguments (optional), in the spelling of either language: `n > 100`, `name has "admin"`, `"admin" in name`, `len(buf) >= 1024 && !done`, `p == NULL`, `x == None`, `a < 0 or b < 0`
  - Checked as it is typed: where it cannot be read; names that are not arguments (always empty) said too
  - Switched off with its box (kept, no stop); click its condition to change it; `CodeGraph: Remove All Hooks`
- **A stop**: the whole program stops (the thread at its hook, every other thread at its next call or return), and the circuit comes forward
  - Bar over the circuit: the thread, where and why (its hook's condition), the call's arguments, its call stack; Python: each workspace frame's local variables
  - Circuit: the stopped block glowing with the thread's name; blocks of the other threads dashed
  - **▶ Resume** (or `CodeGraph: Resume the Threads Stopped by Hooks`): every thread goes on
  - **⤼ To next call**: that thread alone goes on to its next call and stops there; the others stay stopped
  - **Attach debugger** (C/C++ on this machine): CodeLLDB or the C/C++ extension attaches to the process; continue or detach there before resuming here
- **Time stopped**: in no call's time (heat, replay, `run.timeoutSeconds`); the run's notes say how often and how long
- **The same in C, C++ and Python**, on this machine or in Docker Compose (every traced container stops together); a hooked call's arguments read even with `run.captureValues` off

## Docker Compose

- **Run & Trace with Docker Compose**: the workspace's compose project with its own images, network, fixed addresses and healthchecks
  - One trace per traced process, merged on one clock, each container's threads as lanes
  - Workspace untouched: everything built from a traced copy, project taken down at the end
  - A project already running: a running program cannot be traced in place (its probes are compiled in, the tracer starts with it), so after asking, its containers are recreated with tracing and, when the trace is done, started again as they were (the services the trace started removed, the others keep their containers)
  - Containers of another project, or started by hand, holding a container name or host port the project needs (port ranges included), or a program on this machine listening on one of those ports: said before anything is built, with what to stop
  - A service's own `stop_signal`: a stop like `SIGTERM`, not a crash
- **Process cards**: one card per process on the right of the circuit, live and in the replay, when there are several; named after its container (`api`, or `api/server#12` where several ran in it)
  - Contents: running or how it ended, calls per second over the last second (live), calls and threads, activity line
  - Replay: the same at the playhead (calls so far, threads alive, calls per second around that moment, a mark on the activity line); the whole run before it starts
  - Click: only that process (others' code dimmed, only its threads in the lanes)
  - Ctrl (⌘) + click: add or remove / click the only one shown: all again
  - ⧉: own view, also while live
  - Choice carried over from the live view into the replay
- **One circuit per process**: **⧉ A view per process** (toolbar, run summary) or *CodeGraph: Open a View per Process*
  - Process list (threads, calls, how each ended); ticked ones opened beside the circuit, one view each
  - Each view: only that process's threads, calls and data; one shared clock, playing together
  - A process's name in the run summary: just that one
  - One Compose run traces them all, no VS Code attached to each container
  - Trace files written elsewhere (one per machine or container): **Load Trace File…** with several selected → one timeline

![node-b and node-a side by side, playing together](images/per-container.png)

- **Which compose files**: `compose.yaml` / `docker-compose.yml` (`.yml` / `.yaml` variants) at the workspace root plus its override file, as `docker compose` reads them
  - Others: `compose.files` (and `profiles`) in `.codegraph.json`
- **Which services are traced**: those whose container has some of the workspace's C, C++ or Python sources

| the service… | what CodeGraph does |
| --- | --- |
| mounts the workspace or a folder of it (`- ./:/app`) | traced copy mounted there instead; a build at start (`make`, CMake, a script) through the compiler wrappers |
| builds its image from the workspace, Dockerfile copying sources in (`COPY . .`, `COPY src/ /app/src/`, `RUN --mount=type=bind`) | image rebuilt from the traced copy, wrappers added before the first copy of each build stage (multi-stage included) |
| has the code somewhere CodeGraph cannot tell | `compose.sourcePath` in `.codegraph.json` |
| only runs a program built elsewhere | `compose.build`: a command run in the container before its own |
| has none of the sources (a database, a proxy) | run as it is |

- **Wrappers in a traced container**
  - Every C/C++ compiler on `PATH` (`gcc`, `g++-12`, `clang++-17`, cross compilers, `CC`/`CXX` by full path, `ccache` in front)
  - Every Python interpreter; Python processes started some other way (full path, gunicorn, multiprocessing children) traced by a `sitecustomize`
- **What the containers talk to**: each traced process's files and sockets, as in a local run (**Outside**, *Confirmed by a run*)
  - A connection from one container to another: paired with the server that took it (the server container's addresses, its service name) → a wire from the client's function to the server's, whatever their languages
  - Sockets of a Python service's C extensions: when its image has a C compiler (a slim Python image has none: Python's own sockets only)
  - Paths as the workspace's: a file under the traced code's folder in a container shown by its path in the workspace
- **Duration**: followed live, until every traced container has ended or **■ Stop**
  - `timeoutSeconds`: counted from the first traced program
  - Image builds and in-container builds: `startTimeoutSeconds` (600 s)
- **Service without a traced program**: the run summary with the reason and the `.codegraph.json` key that fixes it

| note | write |
| --- | --- |
| *neither mounts the workspace nor copies it into its image* | `compose.sourcePath`: where the code is in that container |
| *it compiled nothing in its container* | `compose.build`: the build command, e.g. `make -C /app server` (also when the makefile calls `/usr/bin/g++` by full path: `make CXX=g++ …`) |
| *no workspace Python code ran in it* | `compose.sourcePath` if its code is elsewhere |
| *no compose file in the workspace* | `compose.files` |

![Two nodes in their own Compose network: node-b's serve thread verifies node-a's message while node-a's reader waits](images/compose-trace.png)

## .codegraph.json

- Optional, at the workspace root: only what CodeGraph cannot find out by itself
- Precedence: over the matching VS Code setting; read by the command line too
- **CodeGraph: Create / Open .codegraph.json**: a starter with every key commented out and the detected values as examples
- Format: JSON with comments, every key completed and explained in the editor

| key | meaning |
| --- | --- |
| `run.entry` | what to run: a C/C++ file with `main()` or a Python script / package |
| `run.target` | which program, when the makefile / CMake makes several from the entry |
| `run.args`, `run.cwd`, `run.env` | arguments, the folder to run in (default: where the build puts it), extra environment |
| `run.build`, `run.program` | a build CodeGraph does not read by itself and the program it makes (workspace-relative) |
| `run.buildFlags`, `run.linkFlags` | extra compile flags (`-DDEBUG`), extra libraries (`-lssl`) |
| `run.timeoutSeconds` | program stopped after this long (the trace so far kept); 0 = when it ends, or Stop |
| `compose.files`, `compose.profiles` | compose files in order, profiles to enable |
| `compose.services` | services to trace (default: every service with workspace sources) |
| `compose.build` | per service: a command run in its container before its own command |
| `compose.sourcePath` | per service: where the workspace is in its container |
| `compose.env` | per service: extra environment for the traced run (e.g. `CXX`) |
| `compose.timeoutSeconds`, `compose.startTimeoutSeconds` | how long the programs run (0 = until Stop); time for image and in-container builds |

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

## Commands, keys and settings

| | |
| --- | --- |
| `CodeGraph: Open Circuit View` | workspace analyzed, view opened (compile check included) |
| `CodeGraph: Show in Circuit View` | focus on the current file (explorer / editor context menu, status bar) |
| `CodeGraph: Show Folder in CodeGraph` | only that folder drawn (explorer context menu on a folder; from the palette, the folder of the current file); a workspace over `codeGraph.maxFiles`: the folder analyzed too |
| `CodeGraph: Analyze Folder in Circuit View` | a workspace over `codeGraph.maxFiles`: the folder analyzed next and opened in the whole picture (from the palette: the folder of the current file) |
| `CodeGraph: Verify (compile check)` | check again now (toolbar **✓ Verify**) |
| `CodeGraph: Change Impact` | what changed against a git version, and what it reaches (toolbar **Δ Changes**) |
| `CodeGraph: Run & Trace` | build, run and replay (toolbar **▶ Run**) |
| `CodeGraph: Run & Trace with Docker Compose` | the compose project with its services traced in their containers |
| `CodeGraph: Open a View per Process` | processes of the current trace picked; one circuit each, side by side, playing together |
| `CodeGraph: Stop Run and Show the Trace` | end of the run in progress (the live bar's **■ Stop**), replay of what it recorded |
| `CodeGraph: Resume the Threads Stopped by Hooks` | every thread a hook stopped goes on (the stop bar's **▶ Resume**) |
| `CodeGraph: Remove All Hooks` | the workspace's hooks removed |
| `CodeGraph: Create / Open .codegraph.json` | project settings for unusual setups |
| `CodeGraph: Load Trace File…` | a trace written by the CLI or the tracers; several at once on one timeline |
| click / double-click a block | its wires · open it, or jump to the source |
| hover a block / wire | source in your colour theme: the definition's first lines · the line of the call |
| `Ctrl`+click (`⌘`+click) · `F12` / `Enter` | jump to the code: a block's definition · a wire's call |
| `1`…`5` · `/` · `F` · `P` · `Esc` | levels · search · fit · pins of the selected function · clear |
| `Alt`+`←` · `Backspace` | back to the view before ([Back](#the-circuit-view)) |
| `Space` · `←` `→` | (with a trace) play / pause · previous / next call |

- Settings (`codeGraph.*`)
  - View: `defaultLevel`, `layout`, `flow.mode`, `flow.maxParticles`, `showGuessedLinks`, `followCursor`, `exclude`, `maxFiles`, `cpp.includePaths`, `analysis.workers`
  - Language servers: `languageServer.enabled`
  - Compile check: `verify.mode` (`onOpenAndSave` · `onOpen` · `manual`), `verify.cc`, `verify.cxx`, `verify.python`, `verify.extraFlags`, `verify.useCompileCommands`, `verify.editorDiagnostics`, `verify.timeoutSeconds`
  - Run & Trace: `run.entry`, `run.args`, `run.cwd`, `run.env`, `run.buildFlags`, `run.linkFlags`, `run.useBuildSystem`, `run.target`, `run.timeoutSeconds`, `run.maxEvents`, `run.captureValues`, `run.captureIo`
  - Docker Compose: `run.compose.file`, `run.compose.services`, `run.compose.startTimeoutSeconds`, `run.compose.docker`

## Command line

```bash
node dist/cli.js path/to/project -o graph.json            # static graph
node dist/cli.js path/to/project --verify -o graph.json   # + compile check, exit code 2 on errors (CI)
node dist/cli.js trace path/to/project -o run.json -- --program --args
node dist/cli.js trace path/to/project --target node-b -o run.json   # one of the makefile's programs
node dist/cli.js trace path/to/project --compose [FILE…] [--profile P] [--service S] -o run.json
node dist/cli.js impact path/to/project --base main --merge-base -o impact.json   # change impact of a branch
node dist/cli.js path/to/linux --only drivers/net/ethernet/intel -o intel.json   # one folder of a workspace over --max-files
# src/main.cpp · main(): exit 0 · 6 threads · 1657 calls · 15 shared objects · 1008 ms traced
# hot (self time, share of the run): net::PacketQueue::pop 390%, mostly waiting · …
# talked to: client tcp 198.51.100.20:7000 ↑1.2 KB ↓840 B · server tcp *:7000 ↑840 B ↓1.2 KB · file cfg/node.conf (r) ↓96 B · …
```

- `trace`: `<project>/.codegraph.json` read as in the extension; command-line options take precedence; the hottest functions after the summary, the full profile in the JSON (`prof`)
  - Then the files and sockets the run used, busiest first (`talked to:`); their calls and bytes per function in the JSON (`io`); `--no-io`: not recorded
  - Ctrl+C stops the program as ■ Stop does, and what it recorded is kept; once more ends everything at once
  - What was built, the parts of the tracer and the program's own sources with probes, and what `--verify` found in each file: kept for the next time in the user's cache folder (`~/.cache/code-graph`, macOS `~/Library/Caches/code-graph`, Windows `%LOCALAPPDATA%\code-graph\Cache`), or in the one the environment variable `CODE_GRAPH_CACHE` names; set but empty: not kept
- `impact`: in a git work tree, the changes against `--base` (default HEAD) and what they reach; `--merge-base` compares with where the branch left it; `-o` writes JSON
- `--only PATH` (repeatable): those folders or files analyzed with the headers and modules they include or import, every other file by its path (`partial` in the JSON); over `--max-files` (5,000 by default) without `--only`: the paths only, and a hint

## Platforms

- **On every system** (Linux, macOS, Windows): the circuit view, compile check, change impact, pins, Outside found in the code, the command line, Run & Trace of Python programs
- **What depends on the system**, all in Run & Trace:

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| C/C++ programs traced (calls, values, threads, live view, replay, crashes) | ✓ | ✓ | ✓ MinGW-w64 |
| C/C++: which thread and function started each thread | ✓ | ✓ | guessed from the code |
| C/C++: thread names | ✓ | ✓ | `thread-N` |
| Heat, computing or waiting: C/C++ | ✓ | — (said in the heat panel) | — (said in the heat panel) |
| Heat, computing or waiting: Python | ✓ | ✓ | ✓ |
| Heat on a busy machine: tracing's cost stretched by the time threads waited for a CPU | ✓ | — | — |
| Outside confirmed by a run: C/C++ files and sockets | ✓ | — (said in the run's notes) | — (said in the run's notes) |
| Outside confirmed by a run: Python's sockets and files | ✓ | ✓ | ✓ |
| Outside confirmed by a run: sockets of Python's C extensions | ✓ (with a C compiler) | — | — |
| The link's library folders found when the program runs | `LD_LIBRARY_PATH` | `DYLD_LIBRARY_PATH` | — |
| A build CodeGraph does not read (`run.build`) | ✓ | ✓ | — (needs a POSIX shell) |
| Hooks: C/C++ programs stopped, one step, arguments | ✓ | ✓ | ✓ MinGW-w64 |
| Hooks: Python programs stopped, one step, arguments, local variables | ✓ | ✓ | ✓ |
| Hooks: a debugger attached to a stopped C/C++ program | ✓ (gdb, lldb) | ✓ (lldb) | ✓ (gdb) |

- **Docker Compose**: its programs run in Linux containers, so from any system (Docker Desktop on macOS and Windows) they get the Linux column
- **Checked on every change**: the tests build, trace, stop and attach to real programs on Linux, macOS and Windows (GitHub's runners: gcc and clang, Apple clang, MinGW-w64 gcc); a ✓ above is one of those
- **Elsewhere than Linux**: what is missing is left out, never an error — the heat panel says when CPU time is not measured, a C/C++ run's notes say when its files and sockets are not recorded

## Limitations

- **Static view**: macros not expanded, templates not instantiated; virtual dispatch and callbacks resolved to the declared target (real ones in a trace)
  - A macro in a declaration (`static int __init setup(void)`, `class EXPORT Shape`, `int total_ GUARDED_BY(mu_);`) is read past; a function that a macro writes whole (`TEST(Shape, Area) {…}`) is not shown
  - An `#if` in the middle of a statement is read with one of its branches, every other one with all of them
- **Newer syntax**: read even where the parsers do not know it yet: Python 3.13 type parameter defaults, C++20 modules, C++23 explicit object parameters and `if consteval`, C23 `_BitInt`, `auto` and `#embed`; other syntax newer than the parsers may show as a syntax problem until the compile check runs
- **Run & Trace**
  - Builds read: makefiles (the default goal's `make -n`), CMake; others through `run.build`
  - Programs run without stdin
  - Stop on Windows: no signal reaches a program there before it is ended, so it is asked through a file it checks every 50 ms, and ended 2.5 s later if it has not stopped
  - Shared libraries the build makes of the workspace's code: their probes call the tracer in the program that loads them, so they are traced in a traced program only (on Linux weak references, on macOS left by the linker to be found when loaded)
  - C/C++ return values not recorded for return types the code does not spell out (`auto`, `decltype(auto)`, a template parameter), for `return {…};`, and in C for structs returned by value
  - Python before 3.12: which exception ended a call is told only when no one catches it (the interpreter does not say)
  - Processes: the first 1,000 of a run on this machine. How one ended is not known when it became another program or was killed (`SIGKILL`: its last calls are missing too), nor, for a C/C++ child that returns from `main` or calls `exit`, on macOS and with musl (Alpine)
  - Programs that the traced one starts (`exec`, `posix_spawn`, `subprocess`): traced when they are built with the probes themselves (this program again, the others of a `run.build`; under Docker Compose every program of the workspace)
  - A C/C++ program linked statically: a child that becomes another program keeps its trace without an end
- **Hooks**
  - A thread in a system call (a read, a sleep, a lock) or in code not traced (a library) goes on until it next reaches a traced call or return
  - Several processes stop within about 50 ms of each other (each reads the hooks every 50 ms); containers not traced keep running
  - C/C++: strings compared on their first 255 bytes
  - `has` / `in`: text only; `len`: text and containers (Python; C++ standard containers)
  - Debugger: C/C++ on this machine only (not in containers, not Python); a process held by the debugger reads no hooks until it continues; the C/C++ extension on Windows finds `gdb` on the `PATH` (`miDebuggerPath` otherwise)
- **Docker Compose**
  - Compiler called by full path in a makefile (`/usr/bin/g++`): wrappers bypassed (`compose.build` with `make CXX=g++`)
  - Image built from a context outside the workspace: not rebuilt
- **Identities = addresses**: an address reused by Python or the C allocator after a free may mix two lifetimes in a long trail
- **Tracing cost**: about 3–4 µs per Python call in workspace code (up to 7 µs with Python 3.8), 0.5 µs per C/C++ call; beyond `run.maxEvents`, call counts and times only, for about 1 µs (up to 2 µs) and 0.2 µs
- **Heat**: very short functions called very often are approximate (Python: within a few hundred ns per call; C/C++: a few ns, a few more for C++ built without optimization); C/C++ CPU time is sampled, rough for calls shorter than 5 ms and not measured outside Linux
- **Large workspaces**: a folder over `codeGraph.maxFiles` not analyzed at once (a folder inside it picked instead); what a dependency includes or imports in turn not read, so calls made inside it not followed; `codeGraph.maxFiles` raised to tens of thousands: a whole analysis that can run out of memory on code the size of the Linux kernel or LLVM; `trace` and `impact` on the command line: the first 5,000 source files, with a warning beyond
- **Outside, confirmed by a run**
  - C/C++: Linux only; not in static programs (no dynamic loader to find the C library's functions); io_uring, raw `syscall()` and memory-mapped files (`mmap`) not seen; C++ streams counted for libstdc++'s narrow streams on a file (`std::ofstream`, `std::ifstream`, `std::cout`), not wide streams (`std::wofstream`), libc++ (`-stdlib=libc++`), streams on a buffer of the program's own or `-static-libstdc++`; `*_unlocked` stdio the compiler inlines: the file shown, those bytes not counted; a member set before the constructor's first written initializer: its file or connection counted for the function that called the constructor
  - Python: asyncio with its default event loop on Linux and macOS (the proactor loop of Windows: bytes counted for the loop, not the function); files a C extension opens itself (sqlite3's database) not seen; sockets of C extensions only on Linux with a C compiler at hand
  - A connection paired with its server by address: through a proxy or a NAT that changes the address, left unpaired
  - Who received what a function sent, not told exactly, so shown as likely from the totals: TLS counted decrypted at one end only (Python's `asyncio` streams over TLS), several processes writing to one connection at once, a connection already open when the program started, more than 65,536 changes of function or 16,384 connections in a process; UDP, since datagrams may be lost or overtake each other
  - Per process, beyond 2,048 endpoints (C/C++: or 8,192 rows of function, thread, operation and endpoint): the calls counted as not kept
- **Outside, in the code**: a library class's methods known by the declared type of a local, a variable of the file, a parameter or a member of the class (not through a type alias or a member inherited from another class); what a function returns followed into it for its first return of an address or a path (a string, a path, an endpoint, a pair; in C/C++ any other return type only for a value written, a constant, the environment or an argument)

- Contributions: welcome, see [CONTRIBUTING.md](../CONTRIBUTING.md)
- License: MIT © 김호 (21HoKim); third-party components in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
