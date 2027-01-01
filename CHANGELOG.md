# Changelog

- Releases: every extension change pushed to `main` published automatically as the next patch version (from 0.2.1)
- Writing: each change recorded under **Unreleased** (Added / Changed / Fixed) → the version's section and its [release notes](https://github.com/21HoKim/code-graph/releases) at release time
- Korean: [CHANGELOG.ko.md](CHANGELOG.ko.md)
- Version numbers: [docs/VERSIONING.md](docs/VERSIONING.md)

## Unreleased

### Added
- Back in the circuit view (**←** in the toolbar and the details panel, beside **Hide** in the changes panel, `Alt`+`←`, `Backspace`, the mouse's back button): every change of view (a what-if, a comparison, a level, grouping or style, a focus, a jump to another block, the problems, heat or run panel, a data trail, a thread) keeps the view it leaves, brought back as it was with its panel, selection and camera
- Change impact: what a change reaches before anything runs (toolbar **Δ Changes**, `CodeGraph: Change Impact`, `node dist/cli.js impact`)
  - The code as saved compared with a git version, function by function: uncommitted changes, this branch since it left main, or any branch, tag or commit
  - Changed: rewritten, new parameters or return type, new, removed; class members; a module's or a C/C++ file's code outside its functions — not comments, layout or docstrings
  - Reached, with the wires back to the change: cut (an unchanged caller of something removed or re-signed, its wire cut), at risk (above a cut), may behave differently (above changed code); the entry points reached
  - What if it were removed: from a function's or class's details, nothing changed on disk
  - Kept up to date on every save while it is on
- Heat: where a run's time went (toolbar **♨ Heat** after a run)
  - Every call timed by both runtimes, the tracer's own cost taken out — what it times of itself, and per call what it does not, calibrated on the machine at the end of each run; calls still running when a run is stopped count up to then
  - Blocks glow by their share of the run without the tracer, at fixed levels (1%, 3%, 10%, 25%, 50%), not relative to the hottest function; containers show the share of the code inside them
  - Self, total or CPU time; time spent mostly waiting (I/O, locks, queues, sleeping) drawn blue, CPU and waiting along a hot block's top edge (CPU per call in Python, sampled every 5 ms per thread in C/C++ on Linux)
  - Heat panel: the hottest functions, where each thread's time goes, the hottest files, how it was measured; a block's details: its time, who calls it and what it calls, most time first
  - Command line: the hottest functions after `trace`, the full profile in the JSON
- Outside: what a program talks to beyond itself, found in its code (a block **Outside** beside the files)
  - One block per endpoint (a host and port, a URL, a socket whose address the code does not give, a file); dashed green wires from the functions connecting, sending, requesting or writing, and to the functions listening, accepting, receiving, reading or handling what comes in
  - Sockets and files followed through variables, members, call and thread arguments and accepted connections, and known by their declared types (`tcp::socket&`, `std::ofstream`, `FILE *`); a read or a write goes to what its handle turns out to be (`std::cout`, `stderr` and string streams left out)
  - TLS and WebSocket streams made over a socket, and connections functions return, followed as the same connection, across files and in every language
  - Library objects (a database session, an HTTP client) known as class members, parameters and variables of a file, not only as locals
  - A `bind` that only picks a client's own address (port 0, a socket that then connects) not shown as a server
  - Files read, written or both, their paths followed like addresses
  - Addresses followed through literals, constants, environment variables, command-line arguments and options, configuration keys, parameters and members; each step linked to the code in an endpoint's details
  - Addresses and paths built from parts (`root + "/index.html"`, `os.path.join`, `fs::path(root) / "x"`, `snprintf`, f-strings), each part followed, and what a function of the program returns (`open(data_dir() + "/x")`, `dial(peer())`)
  - How sure: an address in the code, a default the environment or arguments may change, or an address decided at run time
  - C/C++: POSIX sockets, libcurl, Boost.Asio and Asio (sockets, acceptors, resolvers, endpoints, their `async_` calls, files), Beast (`tcp_stream`, `websocket::stream`, `http::read` / `http::write`); files through `fopen` / `open` and C++ file streams
  - Python: `socket`, `socketserver`, `http.server`, `http.client`, `urllib.request`, `asyncio`, `requests`, `httpx`, `aiohttp`, `websockets`, Flask, FastAPI, uvicorn; files through `open`, `pathlib.Path`, and `json` / `pickle` / `yaml` / `csv` on a file
  - Libraries in every language by the same categories, the protocol on the endpoint: RPC (gRPC), message queues (ZeroMQ, MQTT, AMQP), databases (MySQL / MariaDB, PostgreSQL, Redis, MongoDB, SQLite), HTTP (cpp-httplib, cpprestsdk, POCO, Qt, urllib3), other protocols (SMTP, FTP, SSH), Qt and POCO sockets, asyncio event loops, file copies and moves
  - Addresses as libraries write them: URLs of their schemes with default ports, `host:port` targets, connection strings (`host=db port=5432`, `host=db;port=3306`)
  - Databases a library is told to use by name or by URL, in every language: soci, POCO Data, libpqxx, MySQL Connector/C++, redis-plus-plus, mongocxx and Qt SQL in C++; SQLAlchemy, databases, dataset, records and peewee in Python; a database kept in a file shown as that file (`sqlite:///state.db`, `soci::sqlite3`, `QSQLITE`)
  - Under Docker Compose: an address or a path read from the environment shown with the value the compose services give it (`environment:`, `env_file:`, `.env`), each service's value linked in the details
  - A default behind a variable read from the environment (`h ? h : "10.0.0.7"`, `os.environ.get("X") or "…"`), a Unix socket's path copied into its address
- Outside, confirmed by a run: the files and sockets a run used, on the endpoints found in the code (`codeGraph.run.captureIo`, on by default; `--no-io` on the command line)
  - An endpoint the run used: solid border and the bytes it moved; in its details the address as it ran, each function's calls and failures, the bytes each way, the processes, the other end of its connections. One it did not use: faded. One only the run found (an address read from a file, a connection made inside a library): dotted
  - Wires the run used lit, as thick as their bytes; pairs the code does not show drawn as wires of their own
  - One block per address the run used where the code gives none, instead of one `?` for all of them
  - Replay: data flowing out to the endpoints and in from them, as it happened
  - A connection paired with the server that took it, across threads, processes and the containers of a Compose run, whatever their languages: a wire from the function that sent to the function that received, in both directions
  - Which function received what: told by the place of the bytes in each connection, so a server that sends two kinds of messages is wired to the function that reads each, not both to both; estimated from the totals, and marked likely, where that cannot be told (UDP, one end decrypted only)
  - C/C++ (Linux): every socket and file function of the C library, also when a library the program loads calls it (C++ file streams, libcurl, database clients)
  - Python: sockets, TLS sockets and files on every system; on Linux with a C compiler at hand, the sockets of C extensions (database drivers, gRPC) too
  - Files of the system and the interpreter left out; addresses and paths left out with `run.captureValues` off
  - Command line: the files and sockets after `trace` (`talked to:`), calls and bytes per function in the JSON (`io`)
- What works on which system: a table in the guide (Linux, macOS, Windows), linked from the README; a C/C++ run elsewhere than Linux says in its notes that the files and sockets it uses are not recorded
- Pins: a function block opened like a blueprint node (**P** on a selected function, the **⊞** on its edge, or **⊞ Pins** in its details)
  - Input pins for `this` / `self` and the parameters, an output pin for the return type, coloured by the family of the type
  - A row per call: the arguments bound to the callee's parameters (Python keywords by name), what comes back and where it goes (`lookup(dst = pkt.dst) → int → port`, `→ return`)
  - The wire to each callee leaves from the pin of its row; calls only a run showed listed after the others
  - Replay: the arguments of the moment's call on the input pins, the value returned on the output pin
  - Where a call's value goes is read by every extractor with the same rule (a declaration, an assignment, `return`)
- Run & Trace (C, C++): return values recorded, as Python's already were — on the output pin of a block with pins, on the wires back (⟲) and in a call's details
  - Each `return e;` of a function rewritten on its own line to record the value on its way out; a local is still moved or elided, a reference stays one
  - Not recorded: return types the code does not spell out (`auto`, `decltype(auto)`, a template parameter), `return {…};`, and in C structs returned by value
- Large workspaces analyzed a folder at a time: more source files than `codeGraph.maxFiles` (3,000 by default; the Linux kernel, LLVM) and the whole tree is still shown
  - At first every folder as a block (`5,231 files · not analyzed`), nothing parsed
  - Double-click a folder, **Analyze this folder** in its details, or **Show Folder in CodeGraph** in the explorer: that folder analyzed, opened and framed
  - Headers and modules it includes or imports read for what they declare (dashed blocks, `dependency`), calls into them resolved as in a whole analysis
  - Several folders together while they fit under the limit, the oldest left out first (named in a notice); the folders picked remembered per workspace
  - In a folder holding something read, its folders and files with nothing read in one block (**12 more folders**)
  - A folder over the limit opened instead, to pick one inside it; **Show in Circuit View** on a file not analyzed yet: its folder analyzed first
  - Same for C, C++ and Python: includes and imports resolved by the same linker
  - Command line: `--only PATH` (repeatable); over `--max-files` without it, the paths only and a hint
- One folder alone: the toolbar's **📁** folder list, **Show only this folder** in a folder's details, or **Show Folder in CodeGraph** on a folder in the explorer
  - The folder drawn as if it were the workspace: its files, what is defined there and what holds it, the wires between them, the Outside endpoints it reaches; **✕** for the whole workspace again
  - Same for C, C++ and Python; a workspace over `codeGraph.maxFiles`: the folder analyzed too
- Language servers: what the analysis had to guess asked of the language server already installed, and the wires made exact (optional, never required)
  - C/C++: clangd or Microsoft C/C++; Python: Pylance, Pyright or basedpyright; whichever is installed answers, through VS Code
  - What is asked: whether a name is a value or a type (C++ `T x(a)`), where a call goes when several functions could be meant
  - The first answers waited for a moment (2 s at most), so that the circuit opens with them; a server still indexing asked again a few times, the wires redrawn when it says something new
  - A save waits for no server: what one said stays, on the lines the code is on now, and is asked again in the background; kept with the workspace for the next time it is opened
  - Without one: the circuit as before and a notice once naming what to install; clangd without `compile_commands.json`: a notice once on how to make one
  - Off: `codeGraph.languageServer.enabled`; the command line never asks one
- Hooks: a run stopped at a function, or at one call (a wire), when a condition on the call's arguments holds
  - Set from a function's or a wire's details, before a run or during one; red dots on the circuit; conditions checked as they are typed, in the spelling of either language (`n > 100 && name has "admin"`, `x == None`, `p != NULL`)
  - A stop holds the whole program (the other threads at their next call or return) and brings the circuit forward: the thread, its arguments, its call stack and, in Python, each frame's local variables
  - Resume, go on to the next call (that thread alone), or attach CodeLLDB or the C/C++ debugger to a stopped C/C++ process
  - The time stopped counts in no call's time, nor in the time limit
  - The same in C, C++ and Python, on this machine and in Docker Compose (every traced container stops together); commands `CodeGraph: Resume the Threads Stopped by Hooks`, `CodeGraph: Remove All Hooks`
- Windows and macOS checked on every change: the tests build, trace, stop and debug real C, C++ and Python programs there as on Linux (workflow `Platforms`), what a system cannot do skipped with its reason
  - Python 3.8, the oldest supported, and 3.11 the same way on Linux (before: only the newest)
  - Windows: C and C++ programs traced and stopped by hooks, built with MinGW-w64 `gcc` (before: untested); `gdb` attaches to a program a hook stopped
  - macOS: `lldb` (CodeLLDB) attaches to a program a hook stopped (before: untested)
- `install.sh` and `build.sh` in the repository: the first builds the extension from source and installs it in VS Code, the second only builds the `.vsix`; the README has the same with npm commands

### Changed
- Pulses along the wires, in a replay and a live run: slow enough to follow with the eye
  - Never faster than 500 pixels a second, however long the wire, and over the part of it in view (before: every wire in the same 0.45–0.7 s, so up to 2,000 pixels a second on long ones)
  - Calls close together on one wire are pulses apart from each other, at full strength however many there are, and each keeps its thread's colour where several share a wire (before: dimmed, and white where they met)
  - A call shorter than a frame of the replay: its charges stay for a quarter of a second, as in a live run; a jump to another moment takes the pulses of the one before away
- Run & Trace on this machine: every process of the program is traced, C, C++ and Python alike, on one timeline with a card and a view for each, as the containers of a Docker Compose run
  - One that goes on in the background (a daemon) is followed to its end, or to ■ Stop, and a stop reaches every process of the run (before: only the one started; a child holding its output kept the run waiting)
  - The view per container is now called **A view per process**; a thread stopped by a hook says which process it is in
- `code-graph trace`: Ctrl+C stops the program and keeps what it recorded (before: both ended, with nothing written)
- The workspace read, linked and compiled on a thread of its own, no longer on the one VS Code has for all extensions together: completions, formatting and saving go on while CodeGraph works
  - A file saved: that thread held for 1.3–2.1 s in a workspace of 2,761 files of Python and 0.9–1.2 s in one of 761 files of C → 0.02 s at most, and the circuit up to date sooner (1.8–2.8 → 0.8–1.0 s, 1.4–1.7 → 0.5–0.6 s)
  - The circuit opened: held for 3.9 → 0.2–0.4 s, at most 0.08 s at a time (before: 2.6 s); with the compile check, in the workspace of C, 13.3 → 1.3 s
  - The graph handed to the view as bytes, a third of the size: VS Code's window hardly stands still for it (the workspace of Python: 0.8 → 0.08 s)
  - The files of the workspace looked for again only when some may have come or gone, no longer at every save
- Run & Trace on that thread too: completions, formatting and saving go on while a program is made ready and runs, and while its trace is read
  - The thread of all extensions held by a run for 1.4–1.8 → 0.04–0.11 s with a C program of 240 files and 80,000 calls, for 1.2 → 0.01–0.03 s with one of Django and 100,000 calls; at most 0.02 s at a time (before: 0.5 and 0.8 s)
  - A finished run in the view 0.02–0.03 s after its trace was read (before: 0.4–0.5 s), as 2–5 MB of bytes instead of 26–33 MB of text; what a call passed and gave back is read when it is looked at
  - The page takes a run in a few milliseconds at a time, as it does a graph
- Run & Trace of C and C++: a traced program runs closer to its own speed
  - A call recorded in detail costs half (C 900 → 460 ns, C++ 820 → 420 ns), one past `run.maxEvents`, only counted, a third less (236 → 167 ns)
  - Threads that call the same functions at the same time no longer wait for each other: 1,360 → 165 ns for a counted call with four of them, as each thread counts for itself
  - No longer a limit of 65,536 pairs of caller and callee, past which the wires of a run showed too few calls
- Run & Trace of Python: a traced program runs closer to its own speed
  - A call recorded in detail costs a third (Python 3.13: 10.8 → 3.3 µs, 3.8: 16.3 → 6.6 µs), one past `run.maxEvents`, only counted, little more than a quarter (3.3 → 0.9 µs, 5.5 → 2.2 µs)
  - A program of Django that takes 0.3 s: 1.3 s traced with every function of Django's own (before: 3.7 s), 0.4 s with those of the program alone (0.65 s)
  - The length of a function no longer adds to what a call of it costs (Python 3.12 and later; one of 100 instructions: 1.5 µs more)
- Run & Trace starts and ends sooner, in every language: what was built stays for the next run, and only what a change is about is built again
  - The parts of the tracer that a compiler has to build: once, for every program (before: at each run of a C or C++ program)
  - A C or C++ program: only the sources compiled again that something has changed for. With nothing changed, one of 240 files of C runs 0.2 s after the command (before: 3.7–4.2 s, every time), one of 101 files of C++ 0.3 s (16 s)
  - From the second run on, a C program of 14 lines is built, run and its trace read in 0.05 s (before: 2.4 s), one of C++ in 0.13 s (3.7–4.2 s), one of Python in 0.06 s (0.16 s). The tracer itself now takes 6 ms of a small C program's time to begin and end (before: 69), and about 50 ms in Python (150–200)
  - On the command line, from the command to the trace: C 2.7 → 0.25 s, C++ 4.0 → 0.4 s, Python 1.1 → 0.2 s
  - The first run: the tracer built beside the program (C++ 3.7–4.2 → 2.5 s)
  - Built again when something it was made of has changed: a source, a header of the workspace or the system, the command, the compiler, the extension
  - Kept in the folder VS Code has on this machine for the workspace, on the command line in the user's cache folder or in the one `CODE_GRAPH_CACHE` names, until it was not used for 30 days
- The compile check does only what is due, and what it found stays for the next session (before: every file compiled each time a workspace was opened, a setting of the check changed or a program was run)
  - With nothing changed it is over in 0.01 s before a run, in 0.04 s in a workspace opened again: 240 files of C took 1.1–1.4 s each time, 101 files of C++ 8–9 s
  - So the C++ program that has not changed is run, from the command to its trace, in 0.4 s (before: 8.4 s), the one of C in 0.6 s (1.7 s)
  - A file is checked again when something has changed that it was checked with, whoever changed it: the file, a header (one of the system's too), its flags, the compiler
  - **Verify** looks for the compilers anew and checks files with problems once more; the problems panel says how many were checked this time
  - On the command line too: what `--verify` finds is kept in the user's cache folder, or in the one `CODE_GRAPH_CACHE` names
- The editor goes first while compilers and interpreters check or build: during the first check of 101 files of C++ the thread of all extensions is late by less than half as much (1.2–1.5 → 0.5–0.7 s in all), and the check takes as long as before
- Linux: compilers and git started by small shells, no longer by VS Code's large process of extensions itself, whose threads all stood still for 5–12 ms at each start
  - The first compile check of a workspace: 240 files of C 2.2 → 1.4 s, 443 files of C 5.3 → 4.5 s (445 compilers started in 0.03 s, before: 2.2 s)
  - The same for the first build of a C or C++ program, and for the files that change impact asks git for
- A workspace opened again is not read again: what was read of its files, what language servers said and the last graph stay from one session to the next, in the folder VS Code has on this machine for the workspace
  - Nothing changed since: the circuit there 0.9 s after it was asked for in a workspace of 2,761 files of Python (before: 6.5 s, every time), 0.6 s in one of 761 files of C (5.2 s)
  - Files changed since: only those read, and the circuit shown once, up to date (with one of them 2.1 s and 1.4 s)
  - After an update of the extension, or where what was kept is damaged: read as if for the first time
  - The first time too: the files read while the view is still starting
- Circuit view of a large workspace: the page takes in a new graph a few milliseconds at a time, between everything else it has to do, and no longer stands still for it
  - A file saved: the page held for 0.5 s at a time, and again while it rested → 0.02 s, or 0.06 s where the browser clears its memory (a workspace of 2,761 files of Python); 0.2 → 0.05 s (761 files of C)
  - Only what the saved file holds is worked out again
  - A click on a type that many classes hold: its details at once (before: 1.5–4.4 s in the workspace of C, 0.3 s in that of Python)
  - A folder shown alone, another grouping, a comparison with git: worked out while the view can still be used, then shown at once
- Circuit view drawn on canvases by a web worker, no longer as elements of the page: a frame costs what changed in it, not what the whole picture holds, so a large view keeps up like a small one. The same look, text sharp at every scale
  - Pan and zoom: what is drawn moves with the hand in the next frame, and is drawn again at its new scale when a zoom pauses (large view, a wheel notch at a time without a GPU: 154 → 41 ms behind the hand)
  - Dashed wires (`#include`, `import`) as light to draw as solid ones (a view of 1,500 wires, half of them dashed, at each new scale without a GPU: 253 → 56 ms)
  - Replay: only the blocks a call touches drawn again (the page's main thread busy 45% → 25% on a small program), a picture in every frame however large the view is
  - A block clicked: marked at once, the rest dimmed after it, the page free meanwhile; nothing drawn anew for the details that open beside the view
  - Opening and closing blocks, another level: the same slide, drawn from the two pictures instead of from every block
  - Where no worker can draw: the page draws the same picture, a few milliseconds at a time
- Circuit view laid out in a web worker, the wires as well as the blocks, and nothing laid out twice: the page is never held for it (before: up to 0.7 s at each change of a view of 700 blocks, 1.4 s at 2,900)
  - A picture seen before is there in the turn it is asked for: a block closed and opened again, a level come back to (700 blocks, function level: 700 → 17 ms; 2,900 blocks: 1,420 → 87 ms)
  - What may be asked for next is laid out ahead while the view rests: the other levels, and the block the pointer is on, opened or closed
  - A block opened or closed in a large view: the largest folder of 2,900 blocks closed 2.2 → 0.85 s for the first time, then at once
- Circuit view: what stays with the page when the view changes, while everything that moves waits for it, 2 to 7 times shorter (a program of 2,900 blocks and a run of 100,000 calls: 44–62 → 7–11 ms a change)
  - What a level or an opened block shows, and the run on it, worked out once and kept
  - A run opened: the page held half as long (100,000 calls: 240 → 130 ms), and no longer for seconds where calls are thousands deep (20,000: 2.9 s → 12 ms)
- Circuit view: the blocks placed by CodeGraph itself, no longer by a general graph library, each container in the shape of the screen instead of one long strip. The whole of a view is smaller, so its blocks and texts are larger when all of it is in view, and its wires shorter; wires cross about as often as before
  - The whole of LevelDB in view: twice as large at its file level, 1.6 times at its function level, with wires 26% and 39% shorter; a view of 90 files with 1,524 wires four times as large
  - Placed and wired in less time: a program of 60 functions 170 → 22 ms, LevelDB's function level (2,300 blocks) 1.4 → 0.6 s, Django's (3,000 blocks) 1.6 → 0.3 s
  - A block opened or closed, or a file saved: all other blocks keep their columns and their order in them
  - A wire into the container below goes straight down, under its title bar, not round its side
  - The extension 1.6 MB smaller without the library
- Circuit view: the way of every wire found along the free lines between the blocks, the wires of a block together, at every size of the view. Large views are easier to follow, and no wire passes a block (before: the search for a way gave up in large views; at LevelDB's function level 1,489 of 3,423 wires went through blocks)
  - Fewer crossings, per wire: 21 → 9.5 at LevelDB's class level, 30 → 16 at its function level, 113 → 31 at Redis's
  - Found in less time: 420 → 165 ms for 730 blocks, 800 → 475 ms for 2,300, 5.3 → 2.4 s for 3,000 with 9,700 wires
  - Blocks that move apart for the wires between them stay in their rows and columns
  - Wires only a run found: beside the others as far as there is room, and by another way near by where there is none
- Swimlanes, in the replay's timeline and in a live run: only the lanes in view drawn, and a row costs the pixels it is wide, not the calls in it. The same look
  - A long run: 100,000 calls drawn again in 7 ms (before: 55), a million in 14 ms (before: 680), zoomed into a thousandth of them in under 1 ms
  - A live run of 24 threads with 20 minutes of it in view: 27 ms an update, four times a second (before: 850 ms, longer than the time between two)
  - The playhead alone drawn in a frame of a replay, not a canvas as high as the lanes of all threads
  - The calls of the selected block, in white, over the others: no longer covered where many calls share a pixel
  - Live run, zoomed out: the labels of the time axis with room between them, no longer written over one another
- Circuit view: one wire pattern for every wire, however many there are. Views of more than 140 wires or 160 blocks, the class and function levels of most projects, used to switch to a simplified wiring, with wires leaving and entering on any side; now every wire leaves on the right and comes in on the left (bottom and top on a tall screen), turns next to a block, and shares a trunk with the other wires of its block
  - No wire across the block it starts or ends at
  - Network layout: the same, instead of straight lines across the blocks in a large view; bends that no longer swing out past the picture
  - The "compact wiring" note in the status bar and the notice about simplified wiring removed
- Circuit view zoomed out: the same picture, only smaller, like a sheet of paper seen from farther away. Signatures, tags and badges used to disappear below 50%, block names and dashes below 24%, and some names were enlarged
- The CodeGraph sidebar redone: **Open Circuit View** on top, a **Show one folder** box (type a path or walk the folder list below it, which shows the folders inside the one typed with their file counts; ↑ ↓, Tab, Enter; a folder dialog) and **Verify** / **Run & Trace** (and **Run with Docker Compose**) with one line each. Buttons other places already have left it: Show Current File (editor title bar, status bar, explorer), Create .codegraph.json and Load Trace File… (the sidebar's **⋯** menu)
- Charges on the wires are drawn in a web worker on an OffscreenCanvas: with charges flowing, the page's thread does no drawing for them (idle 0%, hovering and panning as light as without them) and they keep flowing at the display's frame rate during a pan or zoom. Where no worker can draw, they are drawn on the page as before
- Charges on the wires flow only while a run is followed live or replayed (`codeGraph.flow.mode` `run`, the new default; the Flow button and `all` keep them on for the code alone). The code alone stays still and the view does no work while nothing changes: before, the charges alone kept a quarter to half of the main thread busy, and hovering cost up to three times as much
- The circuit the same with or without a run, live or replayed
  - Calls and blocks only a run found (a call the analysis missed, an address the program used) no longer move the circuit: the blocks stand where the code alone puts them, the wires a run found are drawn around them, and what it talked to outside stands beside the circuit
  - The view no longer refits when a run starts, ends or is closed: the picture stays where it was on screen
  - Wires as thick as what went along them against the busiest wire in view, in one range (1.2–2.6 px): a run's thousands of calls no longer draw wires up to 6 px wide
  - Charges during a live run and a replay under way flow along the wires of the threads' call stacks at that moment, the same in both; the Flow button no longer brings every wire back mid-replay
- Wiring at the class and function levels as tidy as at the file level
  - Wires sent around the whole picture (a call back to a helper placed earlier, `log` called from every class) drawn the shortest way between their two blocks that passes no block (C++ router sample, class level: the longest wire 6,013 → 1,937 units, none around the picture)
  - Wires sharing a stretch of the same line moved apart, so each can be followed (up to 8 lanes, a bigger bundle drawn as one cable)
- Speed
  - Moving charges drawn 30 times a second at a lower resolution (half on a HiDPI screen), not while panning or zooming (the last frame moves with the circuit): measured without a GPU on a view of 800 wires (CPU slowed 4×), the page's main thread busy a third less when idle, panning about 2.5× faster and zooming about 1.5×
  - Opening a block, closing it and opening it again: laid out once, the pictures seen lately kept
  - Replay: no layout forced every frame by the timeline's scrollbar and the pins' values; only the blocks whose thread changed are restyled
- READMEs reordered for a first-time reader: install, usage, examples, platforms, then the command line, `.codegraph.json` and how to build and contribute
- Korean UI and documents: one formal writing style and consistent terms throughout (workspace, return value, external endpoint, auto-detected builds, maximum files analyzed)
- Large workspaces
  - A picture over 3,000 blocks or 10,000 wires: open blocks folded from the inside out until it fits, the busiest first, the block just opened kept, with a notice; one still too big not drawn, the picture on screen kept — wires counted as well as blocks (before: only more than 6,000 blocks refused)
  - The note on a large view's fast layout and simplified wiring only when it has wires (not over the folders of a workspace not analyzed yet)
  - Linking much faster: finding what the program talks to (Outside) no longer scans the whole workspace for each call, file and class; about 10× on a workspace of a few thousand files, results unchanged
  - Files read about twice as fast in every language: each node of a syntax tree fetched from the parser once and kept while the file is read (240 files of C++: 320 → 135 ms; 500 KB of Python: 510 → 230 ms), results unchanged
  - Moving charges drawn more sparsely while a view full of wires makes them slow, so panning and clicks stay smooth; charges off screen not drawn; small views look the same
  - Panning and zooming smooth on large views: the picture already drawn is moved and scaled while the movement lasts, and drawn again sharp once it pauses (a moment of blur while zooming); about 8 → 40 frames a second panning and 3 → 50 zooming a view of 600 blocks and 3,000 wires
  - Hovering a container lights its header instead of its outline, which redrew everything inside it on every move
  - Compact wiring of large views: wires go around the blocks in their way instead of straight across them, where a simple path does (wires passing a block: 81% → 4% at Redis's file level, 83% → 22% at Django's)
  - Cut wires' sparks under the same particle budget as the other charges: a view with thousands of them (a workspace with many problems) took seconds a frame
  - Linking large workspaces: Python imports of modules outside the workspace no longer scan every module (about 25 s → 2 s on 10,000 files); C files skip gathering `using namespace` from their headers when no file has one
  - Saving a file: the view gets what changed instead of the whole graph (a workspace of 2,800 files: 0.03 MB instead of 38 MB, which was serialized, copied and read again on every save), and a picture that did not change is not laid out again (0.6–0.8 s at the file level of such a workspace); linking about 8% faster
  - Linking, done again at every save: 761 files of C 0.85 → 0.23 s, 2,761 files of Python 1.4 → 0.6 s, results unchanged. Sockets and files followed only through the calls that can hand them on, no longer through every call of the program
  - Many small programs in one workspace, alike in the names of their files and functions (exercises, examples, tests): linked in time that grows with their number, no longer with its square (1,000 programs: C 0.8 → 0.05 s, C++ 1.4 → 0.1 s, Python 0.15 → 0.05 s)
- Stop on Windows: asked through a file the program checks every 50 ms, so its trace is written to the end and the run shows as stopped, as a stop signal does elsewhere (a process ended from outside writes nothing there); ended 2.5 s later if still running

### Fixed
- Calls between functions, and what they talk to
  - Python: modules in folders without an `__init__.py` not found by imports, so calls into them were missing
  - C++: `::send(…)` in a method `send` led to the method itself; a name written from the global scope now means only what is there
  - C and C++: a `static` function, or one in an anonymous namespace, was found from other source files too; now it is only its own file's, unless another file includes that source
  - A call of a function or class of the file's own, with others of its name in other files, was only likely (every language); now it is exact
  - C and C++: with several definitions of a function (each program of a workspace has its own `run`), every declaration went to the first one; now each goes to the nearest
  - C and C++: several functions or classes of one name were numbered over the whole workspace, so one that came or went renamed the others, and what was kept for them was lost. They are now known by their file. The names of these change once with this version: what was pinned or hidden of them has to be set again
  - A socket or a file made in the `return` statement itself (`return socket.create_connection(…)`, `return fopen(…)`, `return std::ofstream(path)`) not followed to the caller (every language)
  - A listening socket that another function returned or handed over: the connections accepted on it also shown at an unknown address (every language)
- Problems in a header shown at the file that includes it, or at no file: in a workspace opened through a link whose build names the header by its real path, and with gcc before 13 on Windows, which writes the names of headers in small letters
- Change impact in an untrusted workspace: off, as compile checks and runs are (git runs commands that a repository's own settings name)
- Folders of the workspace whose names begin with two dots (`..data`): Compose services that mount them traced, include folders of `compile_commands.json` found
- Run & Trace with Docker Compose: a run stopped while its images are built no longer starts the project; containers that are up left alone when Compose does not answer what is running
- Run & Trace of a program that makes processes
  - C and C++: a child made by `fork` wrote into its parent's trace, a second copy of what the parent had not written yet included, so calls appeared twice and lines ran into each other; now each process has a trace of its own, as in Python
  - A process that ended by `_exit`, `_Exit` or `quick_exit`, or became another program (`exec`), left a trace without its end: no heat, no totals, calls missing. The same in Python for a child that ends in the middle of its parent's calls
  - A daemon that closes every descriptor closed the trace too, and what was recorded then went into the next file it opened. The program now also gets the descriptor numbers it gets without tracing
  - What a child did inside a call its parent had made was shown outside of any call
  - Under Docker Compose too: how a C/C++ process that is not its container's main one ended was not known, a process that had ended before the stop was shown as stopped, and processes of one container that share a server showed it once each
  - Files and sockets: a connection still open in a program that starts another (`subprocess`, `posix_spawn`) was forgotten, and what went through it afterwards shown as another connection's
  - Hooks did not stop a C/C++ child
- Run & Trace of a program with several threads
  - Python: calls were counted too low while threads ran at the same time (1–15% of a function's), the interpreter setting a thread aside in the middle of counting; now each thread counts for itself
  - C and C++: past `run.maxEvents` calls, a wire showed only those recorded in detail, and heat took too little out for what tracing cost; now every call, whichever thread made it
  - C and C++: what a thread runs as it ends to clean up its own data was missing (`pthread_key_create`) or, on Windows, shown as a new thread's (C++ `thread_local`)
  - C and C++: a program that starts one thread after another kept 21 KB of memory for each of them (over 80 KB on Windows), and those past the 1,024th were missing from the live view, from a crash's stacks and, if they still ran at the end, from the trace; now a thread that has ended leaves nothing in memory, and any number of them is recorded
- Run & Trace of a program that runs for long, in every language: what the view shows of it live was added to its trace five times a second, so that the trace grew by over 1 GB an hour in a large program, until it could not be read when the program ended. Now each process keeps the latest picture of itself in a small file of its own; processes too short-lived for the view to see are shown too, with all their calls
- Run & Trace, in every language: a process that was running when a run was stopped could be shown as ended by itself, since the two moments were compared by clocks that never go quite alike. Which processes have ended is now looked at as the run is stopped
- Run & Trace of C and C++
  - A `return` right behind the `{` of its function (`int size() {return n;}`) spoiled the copy with probes, and all functions of that file were missing from the run
  - With `run.build` or Docker Compose, files outside the workspace that a link in it leads to could be overwritten by their copies with probes; now nothing but the traced copy is written to
  - What runs before `main` (objects outside of functions, constructor functions) could run in another order each time, as the program was linked in the order in which its sources happened to be compiled
- Heat, in every language: what tracing costs a call was measured once, after the run, and most of what it cost beyond that stayed in functions called very often, as a processor goes faster at one moment and slower at the next. Now the run itself tells how much longer it took
  - A program of C that calls a function doing next to nothing 2,000,000 times takes 5 ms without the tracer: shown as 6 ms (before: 26). One that calls 3,000 functions at random takes 41 ms: 49 (94). A search tree in Python takes 29 ms: 38 (64)
- Run & Trace of Python: the whole trace was lost when an exception's message or a file's name held what is no character (a name that is not UTF-8), and a small list of large texts was written out in full at every call for the 60 characters shown of it
- Run & Trace of C and C++: a long text could be cut in the middle of a character, shown as `�`
- Run & Trace of a C program with a part in C++ that nothing in its code names, only the link (a function called through a pointer): it did not link, for want of the C++ library
- Run & Trace of C and C++ on macOS: calls were timed in whole microseconds, so one shorter than that took no time or a thousand nanoseconds. Now by the clock Python programs are timed by there too, which counts in steps of 42 ns or less
- Files and sockets of a run: bytes only looked at (`MSG_PEEK`) counted a second time when they were read
- Circuit view: the badge that a check, a build or a run is under way (**Running**) lay over buttons of the toolbar; now it stands in its place among them
- Circuit view: a search being typed was lost when a file was saved
- C++ program run without probes when a function returning a pointer says `return 0;`, `return (0);` or `return NULL;`
- Long addresses and paths of Outside endpoints ran past the edge of their blocks
- A run of programs in several languages (Docker Compose): all of them were shown by the rules of one. Beside a C++ program, an exception a Python program catches counted as a failure; beside a Python one, a C program's crash was missing from the failures and its text had no quotes. Now each program is shown by its own language, in runs saved earlier too
- Data trail: an object a Python method runs on counted twice per call; the one a C++ method runs on was called `self`, now `this`
- Replay: C and C++ text that starts with a quote was shown without the quotes around it
- Replay: a click on a call where the playhead stands did not select its block, as a click on any other call does
- Run & Trace of C++: a function of the program's own, declared `extern "C"` under the name of a file or socket function (`getline`, `dup2`), could be called by the libraries the program loads, only when traced; now left to the program, as in C. A function's details say `extern "C"`
- Problems panel: what was checked names only the languages that have files, instead of "0 Python files" in a C++ project
- Compile check: what was shown of a file could be out of date, or missing
  - Of two files saved one shortly after the other, the first kept the problems it had had, as its check was given up for that of the second
  - A file changed by another program (git, a generator) kept its problems until a run, **Verify** or the next session. Now it is checked with the next save, whichever file that is of
  - On a system that speaks another language than English, a header in a folder that only the build adds was not looked for, as gcc says in that language that it is missing, and the file showed as broken. The same for the builds of Run & Trace
  - A Python file nested too deeply for Python itself (a sum of thousands of terms, as generators write them) left all Python files unchecked. Now it shows that problem, and the others are checked
  - Python on Windows: files whose path has letters beyond ASCII were not checked
- Compile check: a Python interpreter that ends before it has read which files to check (a broken install, a stand-in that only prints a hint) raised an error of its own (`write EPIPE`) in a workspace with many Python files; now the check's notes say what the interpreter said, and C and C++ are checked as usual
- Files ending in `.c++`, `.h++`, `.ipp` and `.inl` were analyzed but not watched: a change made outside the editor showed only after the next analysis. **Show in Circuit View** was missing for them and for `.pyi` in the explorer's menu
- Details panel and Change impact, C++ and C: a digit separator (`1'000`) was taken for the start of a character, and a quote inside a raw string (`R"(…)"`) for its end. The code shown for a call then ran on into the statements below it, a changed comment counted as a change, and a change behind a raw string could go unseen
  - A statement holding a text over several lines (a raw string, Python's `"""…"""`) was shown cut off at its first line
- Circuit view, C++: in a file that defines methods apart from their class (`void Router::start() {…}`), a `using namespace` of an included header was not seen, so calls through it were drawn as guesses, or led to a function of the same name in another namespace
- C and C++ code that writes macros into its declarations (operating systems, Qt, Windows headers, most libraries): the function, class or member at such a macro was missing or went by the macro's name, with a false syntax problem beside it. Now the macros are read past, as a compiler does, by what the files define them as or how they are written, in the circuit and in Run & Trace. On Abseil: 7,606 → 15,093 functions found, files with a false problem 639 → 139; on Qt's base modules 23,750 → 38,904 and 1,185 → 415
  - Attributes, qualifiers and annotations (`static int __init setup(void)`, `int total_ GUARDED_BY(mu_);`, `char data[] __counted_by(n);`, `_In_ HANDLE file`), export macros and calling conventions (`class EXPORT Shape`, `BOOL WINAPI Open(…)`), lines of nothing but macros (`Q_OBJECT`, `NO_COPY(Shape)`)
  - Macros around a type, a name or the parameters: `API(int) start(void)`, `int NS(scan)(int a)`, `int deflate OF((stream *s))`
  - `#if` in the middle of a statement: several of them in one file, one within an expression or around the head of a function lost the function, or the rest of the file; now read with the branch a build takes. Lines like `#include "table.inc"` and `#define` among the values of an array too
- C++: conversion operators (`operator bool()`), friend functions defined in a class and functions with their name in parentheses (`int (max)(int a, int b)`) were missing from the circuit, functions that return a pointer to a function went by a piece of their type
- C and C++: types of parameters, members and return values held attributes, comments or a piece of the name (`int n [[maybe_unused]]`), and members had lost their `const`; now the type alone, as declared
- Run & Trace of C++: a method defined outside its class whose declaration CodeGraph does not see was taken for one with a `this`; if it was `static`, its file was built without tracing
- Change impact, C and C++: `static` functions with overloads, and names defined in several files, showed as removed and added when their file was only renamed
- Live view: a thread running an overloaded function was called after its parameters (`string)`) instead of the function
- Focus: a container counted calls and problems of functions that are not in the picture, depending on what had been shown before; now the blocks that are left show what they show in the whole picture
- Run & Trace started again while a program was running: the folder that program ran in was emptied under it, and the live view of the new run ended as soon as the old one did. Now the program in progress is ended first, and the views follow the new run alone
- Hooks: a hook taken away right before **Resume** could stop the program once more (C, C++, Python), as the run was told only once the editor had stored the change. Now it is told at once
- A circuit view closed and opened again after a run showed the run, but no longer what had failed in it
- **Load Trace File** with a file no tracer wrote: shown as a run without calls. Now it is refused by its name, and the trace shown before stays
- A circuit view closed and opened again showed files saved in between as they had been, until the next save
- A circuit view opened by **Show in Circuit View** or **Show Folder in CodeGraph**, with the code analyzed before: the file or folder was not brought into view
- Problems of files saved while no circuit view was open: not checked again when one was opened
- Circuit view just opened: the red dots of hooks and the errors the editor shows came only when the compile check of the whole workspace was over
- A folder of a large workspace picked while it was still analyzed for the first time: taken in only at the next analysis
- **Verify** with no circuit view open: the compile check ran twice
- Compilers, interpreters and build tools, wherever CodeGraph runs one
  - Text beyond ASCII in long output (a path in Korean, a quoted line) came out damaged here and there, and a problem in such a file could go missing
  - One stopped, or at its time limit, was still waited for while something it had started went on
- `codeGraph.cpp.includePaths`: a change of the setting had no effect until VS Code was started again
- Circuit view: zooming a large view with the mouse wheel stood still for seconds at every notch. The picture is drawn again at each new scale, and see-through wires with arrowheads and long dashed wires were by far the slowest part of it. Drawn in forms that cost little now, looking the same: 1,500 wires without a GPU, 1.4–5 s → about 0.1 s
- Circuit view: text blurred after a pan on a display scaled to 125% or 150%, or with a touchpad, until the next zoom; a pan now ends on whole pixels of the screen
- Run & Trace: a program stopped at an unlucky moment (**■ Stop**, the time limit, a `SIGTERM`) crashed, hung until it was killed, or left a trace without its last calls and its end, as the stop had landed while the tracer was recording a call. Now one thread ends the trace once the others are out of its way: the run ends at once, whatever it was doing, with everything recorded (C, C++, Python)
  - A program that waits for the stop signal itself (`sigwait`, `signalfd`) was ended before it could shut down, the signal taken by a thread of the tracer's; now it gets the signal as it does untraced
- Run & Trace of C and C++: a program that passes a `const char *` that is no text (a number kept in a pointer, a buffer without its closing 0) crashed only when traced, the tracer reading it as text; now recorded as an address
- Run & Trace of Python: a program with several threads ran 4 to 7 times slower than with one, its threads handing the tracer's lock to each other at every call, and took seconds to end; now as fast as with one (17,000 → 83,000 calls a second with 4 threads)
- Run & Trace of Python: a program did not end as it does alone. What `sys.exit("message")` says was not shown, the program's own `sys.excepthook` was not called, and functions registered with `atexit` were missing from the trace; now the interpreter ends the program itself, and the trace after it
  - An exception whose own text fails (its `__str__` raises) reached the program as that other error
- Run & Trace of Python: threads that ran one after another were shown as one, under the name of the first; now each on its own. A thread that ends by `sys.exit()` is no longer a failure
- Run & Trace on Python 3.8–3.11: a call that an exception ended was shown as returning `None`; now as ended by an exception. Its type is not told there, unless no one catches it
- Run & Trace on Python before 3.12: a comprehension was shown as a function of its own (`<listcomp>`) and counted as one more call of the function it is written in; before 3.11, methods and nested functions without what holds them (`run` for `Pipeline.run`). Now the same as on the newest
- The pipeline and threads examples did not run on Python 3.8, the oldest supported
- A trace with many exceptions took long to open, the time growing with the square of their number (100,000 exceptions: 19 s → 0.3 s)
- Run & Trace of C and C++: a program that builds without a warning could fail to build once traced, the tracer adding warnings of its own to a strict build with `-Werror` (`-Wold-style-cast`, `-Wuseless-cast`, `-pedantic` in C89 and C++98, Clang's `-Weverything`, `-Wglobal-constructors` from Clang 21 on), and C++98/03 code did not build at all (`nullptr`). Now the tracer adds no warning in any standard from C89 and C++98, with GCC or Clang
- Run & Trace of C and C++: a program that crashed inside the C library's heap (memory freed twice, a block overrun that `malloc` or `free` reports) hung until the time limit instead of ending with the crash, and a stop that came while the program was in `malloc` or `free` hung until the program was killed 2.5 s later (2 stops in 3 for a program that allocates all the time). Ending the trace no longer touches the heap: the run ends at once, with the crash or the stop recorded
- Run & Trace of C and C++: a program ended by a trap instruction came back with no crash and with the calls still in memory lost (an empty trace for a short run). A failed check runs one: `__builtin_trap()` on ARM, the heap's own checks on macOS on Apple silicon (memory freed twice), an `int3`, `__debugbreak()` on Windows. Now a crash like any other, recorded as `SIGTRAP` with every thread's stack
- Run & Trace with the project's own build (`.codegraph.json` `run.build`): where the folder Run & Trace works in had a space in its path, as VS Code's own storage on macOS has (`Application Support`), the build compiled nothing through CodeGraph and the program ran untraced; now every path in the scripts that wrap the compilers is quoted
- Run & Trace of Python in a container: an interpreter option holding a space (`-W "ignore:a message"`) was split into words, and Python took a piece of it for the script to run; now each option and argument reaches the interpreter as it was given
- Run & Trace with Docker Compose: a service named like a built-in property of objects (`constructor`, `toString`, `__proto__`) was left out of the traced run or took settings it was never given; now every service name is read as written
- Change impact: a Python line ending in a long run of spaces took seconds to compare, the time growing with the square of its length; now it grows with the length
- Analysis of a Docker Compose project: an env file line with a long run of spaces and a carriage return in its value took minutes to read, the time growing with the cube of its length, and its variable was then left out; now it is read at once and kept
  - Long lines of compose files, compiler and linker output and source files, which could take time growing with the square of their length, are read in time that grows with their length too
- Outside: an address or a path formatted with a `*` width or precision (`"%0*d"`, `"%.*s"`) took the width for the value, and each later argument the one before it; now a `*` takes an argument of its own (C, C++, Python's `%`)
- Wires no longer go far round to reach their block: a wire that ran down a column of blocks and back up, or round the whole picture, takes the shortest way that passes no block when there is one (both wirings, every level and language)
- The circuit view no longer redraws itself a moment after it opens: the language server's first answers are waited for (up to 2 s) and drawn in the first picture, and its answers are kept for the next session while the files they are about have not changed, so a reopened workspace opens on its final picture; answers that come later (a server still indexing) still redraw the wires
- Outside, confirmed by a run: bytes went uncounted, or to the wrong function, whenever a program wrapped its files and sockets in its own objects. They now count for the function that hands them over, however it is wrapped (every language)
  - C: stdio one character at a time and by format (`fputc`, `getc`, `fscanf`, `printf`, `dprintf` …), vectored and batched calls (`preadv`, `sendmmsg`, `splice`, `copy_file_range`), temporary files (`tmpfile`, `mkstemp`, `O_TMPFILE`); a buffer flushed later by `fclose` or `exit` no longer counts for whoever closes it
  - C++: libstdc++ streams (`<<`, `>>`, `write`, `getline` … on `std::ofstream`, `std::ifstream`, `std::fstream`, `std::cout`) count for the function writing to the stream, not the one whose `close` or destructor flushes it; a file or connection opened in a constructor's member initializer list belongs to that constructor
  - Python: a file's bytes are counted (`open`, `os.fdopen`, `pathlib`, `tempfile`, `shutil`, `io.FileIO`, the `os` descriptor functions), each once whatever layers it goes through; asyncio streams and protocols count for the coroutine or protocol method, not the event loop
  - C and Python: an event loop's send or receive on a socket a function found not ready counts for that function
- Circuit view: wires running side by side were drawn on top of each other or a few pixels apart, at the class and function levels above all. Every straight stretch of a wire now has a track of its own, 6 px from the wires beside it and from the blocks it passes (both the full and the compact wiring, every language); where a channel between blocks has no room for its wires, the blocks past it move apart, counting only the wires the code draws, so a run never moves a block
- Circuit view: in large views some wires still passed through blocks, the search for a way around them running out of time; it is about three times faster and now draws them all
- Circuit view: **Fit** cut off the edges of a very large view (thousands of blocks, or a narrow window); the view now zooms out until all of it can be seen
- Circuit view: dragging a large, zoomed-in view lagged behind the pointer; the whole picture was drawn again whenever the hand paused for a moment. A pan now only moves the picture drawn (it is drawn again only for a new zoom scale)
- Circuit view: a new picture (another level or style, an update after a save) replaced the open problems, change impact, heat, run or data trail panel with the selected block's details, or closed it; now only a block's or a wire's own details are drawn again
- Circuit view: wires drawn around the blocks (the compact wiring, a wire only a run found, a shorter way for a long wire) went through containers that hold neither end, such as another folder or file; now a wire goes into no block but those holding its ends, and two wires are moved apart only where neither then passes a block
- Replay: values over a block covered the blocks and container titles around it; now put above, below or beside it where nothing is covered, else not shown
- Replay started before the first call: it showed nothing for seconds (an interpreter's start-up slowed down); now it starts just before that call
- Run & Trace with Docker Compose while the project was already running: after the trace the whole project was taken down, the stack that ran before gone; now the services that ran are started again as they were
  - Containers of another project, or started by hand, holding a container name or host port the project needs: `docker compose up` failed halfway after the build; now said before anything is built, with the container in the way
- C and C++ code whose configuration a build define picks, shown as broken although it builds and runs
  - `#if defined(A) … #elif defined(B) … #else #error "…" #endif`: the compile check ran without the build's defines, so the `#error` fired; now, when no compile command sets them, the file is checked with the fewest defines that get past it (said in the check's notes, `verify.extraFlags` checks another), and an `#error` the build's own defines reach still counts
  - Any condition on macros (`#ifndef`, `&&` / `||` / `!`, values like `NODE == 2`), nested chains, several guards in a file, guards in headers in or outside the workspace; defines the build files mention tried first
  - Branches that each open the same block (`#ifdef X  if (a) {  #else  if (b) {  #endif`) read as a syntax error, and the function lost from the view: the file is read again with one branch of each chain (the first ones, else the last ones)
  - Files with Windows line endings (CRLF) read as the others
  - `node dist/cli.js --verify` now takes the makefile's flags too when there is no compile_commands.json, as the extension does
- A build CodeGraph does not read (`run.build`) on macOS: programs linked with an option only GNU ld knows (`--dynamic-list`), so the link failed
- Shared libraries a traced build makes of the workspace's code, which call the program's tracer: on macOS Apple's linker refused them, and on Linux so did a library linked with `-z defs` / `--no-undefined`; a library made with `-dynamiclib` or `-bundle` got a tracer of its own
  - Now the probes are left to be found when the library is loaded: weak references on Linux, named to Apple's linker one by one (`-U`) on macOS; a library made with any of those options is one
- Workspaces over `codeGraph.maxFiles`: an arbitrary part of their files analyzed without a word, the rest missing from the view and every call into it unresolved
  - Now the whole tree shown and the folders picked analyzed (see Added); a whole analysis of the Linux kernel ran out of memory and LLVM's graph was too big to send to the view, which picking folders avoids
  - Command line `trace` and `impact`: more than 5,000 source files analyzed in part without a word; now a warning
- Syntax newer than the parsers read as errors: valid code shown as a syntax problem (in Python everything depending on the file then marked affected), and at times a whole function lost
  - Python 3.13 type parameter defaults (`class Registry[T: Entity = Entity]:`, PEP 696): a large Python 3.13 project showed 3 files broken and hundreds of blocks affected
  - C++20 modules (`export module m;`, `import std;`, `export` before declarations), C++23 explicit object parameters (`void f(this S& self)`) and `if consteval` (a function with `if !consteval` was lost); C23 `_BitInt(N)` (a function returning one was lost), `auto x = …;`, `#embed`
  - Now read as the language reads it, the same way in every language: where the parse fails on such syntax, it is rewritten in place into code of the same structure the parser reads, every line and column kept; code the parsers read is not touched, and a real error beside it is still reported
- Heat (C, C++): short functions called very often showed hotter than they are: what recording their arguments and return value costs, and writing their first calls' events, stayed in their time
  - The calibration times a function that takes an argument and returns it, its events not written and then written, doing the same work as the program's calls, as the Python tracer already did; calls whose events were written lose what those cost
  - A function called a million times: about 1.5% of the run → 0.8% (C++), 1.2% → 0.4% (C); the heat checks of the tests failed now and then on a busy machine
  - The calibration's function compiled with the program, by its compiler and with its flags: C++ built without optimization calls the probes' wrappers for real, which a calibration built optimized with the runtime did not count; that function at about 0.5% instead of 0.8% (C++ at `-O0`), C unchanged
- C++: a thread started as `std::thread t(worker, std::ref(items));` (or any `T t(…)` with a call such as `std::ref(x)` or `make(x)` among its arguments) had no ⚡ wire. The grammar reads such a line as the declaration of a function; it is now read as C++ reads it, a variable built from those arguments, whenever one of them cannot be a parameter declaration (a call, a variable in reach or an element of one such as `argv[1]`, a function of the file, a library function such as `std::ref` or `std::move`)
  - Objects built that way (`Router r(cfg, make_port(port));`) are wires too, and the calls among their arguments
- Wires showed through blocks: a block faded by a run or a selection is see-through, and the wires behind it — many in the compact wiring of large views, which runs wires straight across blocks — showed through; the charges flowing on the wires were drawn over every block
  - Wires and charges now pass under blocks and container titles, hidden there
- Live runs: a block clicked during a run lost its light at the next update, a few times a second
  - It stays selected, with only its activity: the threads in it, the calls along its wires, its call counts; Esc or a click on empty space for everything again
  - Replay alike: only its calls pulse and show their values
  - A thread or container chosen in a replay stays lit when the circuit is laid out again (another level, a block opened)
- Replay: 1× played any run in about 15 s, whatever its length — a 300 s recording went 20 times faster than real time, and even 0.1× was faster than real time
  - 1× is real time; a run shorter than 10 s starts slowed down (down to 0.0001×) so its replay lasts at least 10 s
  - Speeds from 0.0001× to 100×
- Run & Trace (C++): an object passed by value showed as `null` among a call's values; it shows `{…}`
- Run & Trace (C, C++): two functions defined on one line (`void a() {} void b() {}`) were one function in the run, the calls, values and threads of one shown as the other's
- Replay: a selected block left wires bright — calls seen only at run time, wires carrying time with Heat on — and open containers barely dimmed
  - Everything outside the selection is dimmed alike: wires of every kind, containers with their titles
- Replay: a thread chip did nothing while a block was selected, so choosing a thread seemed to light nothing, at the class level especially
  - A thread chip (bottom bar or details) lights that thread's path, its wires in the thread's colour, in place of a selected block, wire or followed object; again: every thread
- Replay: container cards stood still at the end of the run while it played
  - They follow the playhead: calls so far, threads alive, calls per second around that moment, running until the container's last call; a mark on the activity line; the whole run before the replay starts
- Swimlanes (replay and live): the time axis scrolled away with the lanes
  - It stays on top of the lanes in view, like an editor's ruler; dragging it still scrubs
- Run and replay: blocks glowing on and off read like a heat warning without saying what they measured
  - One look, one meaning: outline in the thread's colour = a thread is in it now; filled = running its own code; a blink = called just now (one per call, so a busy function keeps blinking); time per function stays with **♨ Heat**
  - Legend: a section saying so, with a hint on each line
- Container cards: the same size while a live run's numbers change (a row wrapped onto a second line only for some numbers, so the cards grew and shrank with every update, most often in Korean)
  - One line per row; a number too long for the card: in full in its tooltip
  - Calls per second over the last second instead of the last quarter second, on the state row
  - Numbers row: calls first, then threads
- A C, C++ or Python file whose functions or methods are named like built-in object properties (`constructor`, `toString`, `valueOf`) failed to analyze, or could be read as a library call
  - Cause: the tables of library calls were looked up by the name written in the code, built-in properties included
  - Now only the tables' own rows count, in every extractor
  - The same for class members: a C++ call on a receiver named like one (`toString.run()` in a method) stopped the whole analysis
  - Every table keyed by names from the code the same way: class fields, imported names, the compose files' keys (a field or a variable named `constructor` or `__proto__` gave a wrong type)
- C++: `T x(a)` read as the declaration of a function when its arguments were members of the class, variables of the file or of a header, enumerators or macros (`Router r(cfg_);` in a method), so the object built had no wire
  - Now read with C++'s own rule: a declaration only when every name in it is a type; names declared in another file looked up in the workspace, functions by their full name too (`Router r(net::init);`), those it does not declare asked of a language server
- Run & Trace: how a run ended decided in one place, the same for C, C++ and Python, on this machine or in a container
  - A cancelled run, a program ended by `SIGHUP` and a service with its own `stop_signal` showed as failed or crashed; now stopped
  - Crashes (faults such as `SIGSEGV`) stay crashes whoever stopped the run
  - A fault where the tracer sees none (in a C extension of Python) and a kill from outside (`SIGKILL` when memory runs out) showed no ending on this machine and an exit code (139, 137) in a container; now a crash, and *ended by SIGKILL*, in both
  - A Python program that an uncaught exception ended: a crash with the exception's type, as in C++, instead of exit code 1
  - A program stopped from outside no longer said to be stopped at the time limit, nor one whose ending is not known to have ended normally
- Heat on a busy machine (a build, other programs): short functions called very often showed hotter than they are, as the tracer's cost was measured on a CPU to itself while the program's calls waited their turn
  - The cost now stretched by the time each thread waited for a CPU, from the scheduler's own account (Linux); the heat checks of the tests run on their own, without retries
- Two definitions of the same name on one line: a run's calls given to the first one; now told apart by their column
- Two programs of one workspace each defining the same function: a call to it shown as exact though one was picked; now likely, and asked of a language server
- Docker Compose: a program on this machine listening on a port the project publishes, or another container's port range, let `docker compose up` fail after the build; now said before anything is built
- Compile check: a file whose library header includes another header from a folder the real build adds (`/usr/include/<lib>`, through pkg-config, a `*-config` tool or CMake) showed as broken, `fatal error: x.h: No such file or directory`, though the build compiles it; now the same folders the build uses, for C and C++ alike
  - Commands the build files run for flags (`pkg-config --cflags`, `mysql_config --cflags`, `` `…` `` and `$(…)` in a makefile recipe) run as the build runs them; packages CMake's `pkg_check_modules` and Meson's `dependency()` name, and include folders the build files write out, for files without a build command
  - A configured CMake build folder without `compile_commands.json` read through its generator (Ninja, makefiles)
  - A header still not found with CodeGraph's own command looked up on this machine (a pkg-config package, a folder below the compiler's own) and the file checked again; noted in the check's notes
  - Not on this machine at all and asked for by a library's header: a warning on the workspace's `#include` line, not a broken file; with the build's own command, an error on that line
  - Errors in a library's headers shown on the workspace line that includes them, instead of line 1 (compile check, Run & Trace, Docker Compose builds)
- Run & Trace (C/C++, Linux): a shared library the build makes of the workspace's code crashed a program that loads it without the tracer (a tool the build runs, a plugin host) on its first traced call; now it runs untraced there
- Hooks: after **Resume**, the threads that had stopped with the hooked one stopped again at their next call or return, until the view saw the hooked thread go (C, C++, Python): the panel showed them stopped once more, and they went on up to 0.2 s later
  - Now a pause let go holds no one from that moment, in the runtimes and in the view; one step still keeps the other threads stopped
- Hooks (Python): the hooks' own files (the control file, the events) listed among the files the program used
- CMake built with Ninja and a `compile_commands.json` (`CMAKE_EXPORT_COMPILE_COMMANDS`): no program found in the build, so Run & Trace could not use it
  - The links now read wherever the generator writes them: link scripts, Ninja's commands, the makefiles' own rules (CMake on Windows)
- Paths a tool prints resolved through a link (a workspace opened through a symbolic link, macOS's `/var` → `/private/var`): the files the build compiles and the files a Python run used not matched to the workspace's
- Docker Compose on macOS and Windows: a host port another program holds on one address not seen before `docker compose up`
- Windows (MinGW-w64)
  - A C/C++ crash on any thread but the first not recorded: the C library's fault handlers belong to one thread there; now seen on every thread
  - Objects not followed from call to call: addresses written without `0x` there
  - CMake builds: no program found (objects and libraries in response files, `.exe` names, links in the makefiles' rules, `cd /d`); compile commands with `\` in their paths split as escapes
  - A link's library folders (`-LC:\lib`) cut at the drive's colon
  - The C/C++ tracer did not compile (POSIX signals, `gethostname`)
- macOS and Windows: C/C++ processes without their program's name (a run of several processes, a debugger attaching); the C/C++ extension's debugger now given the program's path, which it requires
- macOS: the C/C++ tracer did not build where warnings are errors (`-Wall -Werror`): its CPU sampler, used on Linux only, unused there

## 0.6.0

### Added
- [examples/](https://github.com/21HoKim/code-graph/tree/main/examples) in the repository
  - Per-feature folders for C, C++ and Python (calls, threads, classes, returns, trace, failures, live, problems), each with a checklist
  - Realistic example programs (formerly `samples/`)
- Container cards: one card per container on the right of the circuit, live and in the replay, when there are several
  - Contents: running or how it ended, threads, calls, calls per second, activity
  - Click: only that container's code and threads / Ctrl (⌘) + click: add or remove
  - ⧉: own view, also while live (that view follows its container live)
  - Choice carried over from the live view into the replay
- Live view: swimlanes of every thread's stack, scrolling with the run
  - Drag back or Shift + wheel: an earlier moment / *Now*: follow again
  - Thread click: only that thread followed in the circuit
- Timeline: horizontal scrollbar under the swimlanes when zoomed in
  - Thumb = part of the run in view; drag, or click beside it for one view's width
- Legend: folds to its title (click *Legend*), stays folded
  - More than eight threads: *+N more* for the full list inside the legend, scrolled by the wheel
  - Wheel over the legend or the container cards: scrolls them instead of zooming the circuit

### Changed
- Timeline wheel
  - Wheel: swimlanes up and down
  - Ctrl (⌘) + wheel, trackpad pinch: zoom around the pointer
  - Shift + wheel reversed: down = later (right), up = earlier (left)
- Circuit: Shift + wheel moves sideways with any mouse (down = right); before, only when the browser turned it into a sideways scroll, zoom otherwise
- *A view per container*: a list of containers (threads, calls, how each ended) instead of opening all at once; only the ticked ones opened, each in its own column beside the circuit

### Fixed
- C++: threads started without `std::`
  - `thread(&Server::run, this).detach()` under `using namespace std;` (in the file, the function, or an included header)
  - After `using std::thread;`, through `using Worker = std::thread;` or `namespace b = boost;`
  - `std::thread t(worker);` (read as a variable, not a function), `std::thread t{worker};`
  - Thread members started in a constructor's initializer list (`: rx_(&Router::rxLoop, this)`) or a default member initializer
  - `emplace_back` into a vector of `std::jthread`
  - A bare `thread` the file never brings in: a guess
- C++: calls and types through `using ns::f;`, a namespace alias (`namespace io = lib::net;`), a `using namespace` inside a function or in a header — exact links instead of name matches; `Router r(cfg);` counted as creating a `Router`
- Python: thread and task APIs imported under another name (`from threading import Thread as T`, `from asyncio import create_task as spawn`)
- Run & Trace (C/C++): each thread's parent and starting function recorded by the run itself instead of guessed
  - `pthread_create`, C11 `thrd_create`, `std::thread`, `std::async`
  - Lanes branching off the right thread; ⚡ wires even when the analysis cannot tell the function (a function pointer)
  - Python threads: starting function recorded as well
  - Statically linked programs: the guess as before
- Run & Trace (C/C++): an object a thread receives as `void*` named by the type another function gives it (`struct counter*`)
- Run & Trace with Docker Compose: a container ended by **■ Stop** or the time limit shown as stopped, not as a failure with exit code 143 (`SIGTERM` of `docker stop`; also 130 and 137)
- Run & Trace (C/C++): no lost trace lines when a busy thread's buffer fills up in the middle of a call
- Timeline: speed list readable in every theme (the open list used the theme's text colour on the system's background, only the chosen speed visible)

## 0.5.11

### Added
- Class details: *Where members are read and written* — number of functions reading and writing each member
  - Chains through member types and base classes (`cfg.link.peer.port`, `p->len = 0`, `self.port`, a bare `port_` in a method)
  - Opened: those lines listed, the functions lit up in the circuit (blue reads, orange writes)
- Python: `self.cfg = cfg` gives the member the type of the parameter (or local)
- Timeline: swimlanes dragged sideways to move the view, Shift + wheel as well (down: earlier, up: later)
  - Playhead and time axis: drag to scrub, click to jump, as before

### Changed
- No jumps when opening or closing a block or changing the level or focus
  - Clicked block in place; other blocks sliding and resizing to their new places
  - Opening items growing out of their block, closing items folding into it
  - Wires fading in once everything has arrived
  - Off under the system's reduced-motion setting
- While playing: no jump back to the playhead after moving the view; play or a click to follow again

### Fixed
- Class details (Python): types looked up through the file's imports, same-named classes in different modules kept apart
  - `from .models import Config`, `from .legacy import Config as LegacyConfig`, `import legacy as old` → `old.Config`, imports under `if TYPE_CHECKING:`, `Optional[Config]`, `Config | None`, `"Config"`
- Class details (C/C++): a struct defined with the same name in two files resolved to the one of the file writing the type (or a header it includes)
  - `typedef struct buffer buffer_t;`, `typedef Packet Datagram;`, `using Frame = Packet;`: the class even when defined in another file
- *Where it returns*: only the function's own `return` statements, none from a lambda or local class inside it
  - Example: a `void` function holding `[] { return g(); }` → no return
- A `return` over several lines or in a one-line block (`if (ok) { return g(a, b); }`): shown whole, from `return` to its own `;`

## 0.5.10

### Added
- Open VSX release: installable from the extension view of Cursor, VSCodium, Windsurf and Theia

## 0.5.9

### Changed
- Reworded 0.5.8 notes

## 0.5.8

### Added
- Class details: under each class holding it as a member, where that class goes on to (classes holding it, functions taking it)
  - Example: a chain like `Address` → `Customer.address` → `Order.customer`, followed upwards

### Fixed
- *Held as a member by*, *Taken as a parameter by*, *Returned by*: partly qualified types (`billing::Customer` inside `shop`)
  - Names looked up from the scope they are written in → same-named classes in different namespaces (`billing::Address`, `shipping::Address`) kept apart

## 0.5.7

### Added
- Python classes: every `self.x = …` attribute listed as a member, typed when the value or annotation tells
- C: `typedef struct ringbuf {…} ringbuf_t;` name counted as the struct → functions taking `ringbuf_t*` under *Taken as a parameter by*

### Fixed
- C/C++ members: declared type kept (`int* data`, `char name[16]`; the `*`, `&` and `[N]` were dropped)

## 0.5.6

### Added
- `↻N` on a block (calls staying inside it): click for the details panel with those calls and their code
- `+N` on a closed block: click to open it
- Signature box: the language's own syntax (`int lookup(uint32_t dst)`, `def f(x: int) -> str`) in theme colours, a class's member list as well

### Changed
- Collapse button of an open block: larger square with a light shade
- No tooltip over an open block's empty area, header buttons or badges

### Fixed
- Code snippet at an `#include` line no longer running on to the next `;`

## 0.5.5

### Added
- **A header holds its source** (Files grouping, C/C++): `router.cpp` inside `router.h`
  - Header declarations at the header level (where callers' wires arrive) / source-only items inside the source
  - Off: `codeGraph.headerWrapsSource`
- Function details: every `return` statement and the whole statement of each call in and out, as code
- Class details: members, base and derived classes, where objects are created, where they live (members of other classes, parameters, return values)

### Changed
- Wire labels placed clear of blocks and titles; a small `⋯` on wires too short for a label

### Fixed
- Parameter and return types no longer cut at 40/32 characters

## 0.5.4

### Fixed
- Tooltip no longer growing while the pointer trembles over a block near the edge of the view
  - Fixed where it first appeared; left of or above the pointer when there is no room

## 0.5.3

### Changed
- Source preview in about a quarter of a second
  - Grammars loaded when the view opens; plain lines first if a hover comes earlier

### Fixed
- Coloured preview in WSL, SSH and container windows (Dark+ / Light+ when the theme's files are on the other machine)
- Renamed built-in themes recognised
- Theme in use reported in the *CodeGraph* output

## 0.5.2

### Changed
- More search keywords: codegraph, visualizer, code map, graph view, diagram, call hierarchy…

## 0.5.1

### Added
- Block hover: source preview (comment above, header, first lines) in theme colours / wire hover: the line of the call
- `Ctrl`+click (`⌘`+click) or `F12`: a block's definition or a wire's call site

### Changed
- Wire labels and replay values cut at 32 characters (addresses keep both ends), the rest in the tooltip

## 0.5.0

- **Live**: Run & Trace and Run & Trace with Docker Compose following the program while it runs
  - Each thread lit where it is now, calls flowing along the wires, busy functions with their recent call counts
  - Every container followed live, in its own colours
- No time limit on runs: until the program ends or **■ Stop** in the live bar (or *CodeGraph: Stop Run and Show the Trace*)
  - Stop keeps everything recorded, the replay follows
  - `run.timeoutSeconds` for a limit
- A container kept from an earlier run no longer linking a tracer runtime from an older CodeGraph version

## 0.4.1

- **A view per container**: after a Compose run (or several trace files loaded at once), one circuit per container side by side
  - Each with only what ran in that container, all playing on one clock
- Run & Trace: the link's library folders on the library path, so a library found there loads its dependencies from there too
  - Fix for `error while loading shared libraries: libboost_container…` with `-Wl,-rpath` (written as RUNPATH by most distributions)
  - In containers: the compiler wrapper writes `-rpath` as RPATH for the same reason
- A program failing here in a workspace with a compose file: a button to run the Compose project instead

## 0.4.0

**Traces your setup as it is**
- Docker Compose: every service whose container has your sources traced
  - Mounted (`- ./:/app`) or copied by its Dockerfile (`COPY`, multi-stage builds, `RUN --mount=type=bind`)
  - Such images rebuilt from the traced copy with compiler wrappers added right before the first copy, layers above kept cached
  - Services without your code (databases, proxies) run as they are
- Traced containers: every C/C++ compiler on `PATH` wrapped (`g++-12`, `clang++-17`, cross compilers, `CC`/`CXX` by full path, `ccache` in front)
- Python traced however it starts: by name, full path, through gunicorn, as a multiprocessing child; a forked process with a trace of its own
- Several compose files, the override file and profiles; trace files named `<host>-<pid>` so replicas do not collide

**`.codegraph.json` for unusual setups**
- One file at the workspace root for what CodeGraph cannot find out by itself
  - Build script (`run.build` + `run.program`, run in a traced copy with every compiler wrapped), the program, its arguments and folder
  - Compose files and profiles, services to trace, a build to run in a container first (`compose.build`), the code's path in a container (`compose.sourcePath`)
- Run not possible to set up: what is missing, with an offer to create the file
- **CodeGraph: Create / Open .codegraph.json**: a starter file with what was detected
- Completion and explanations for every key in the editor; the file read by the CLI too

**Fixes**
- Python scripts in containers: interpreter wrapper argument order
- A CMake build folder copied into the traced copy no longer building back into the workspace

**Docs**
- README reduced to usage, examples and GIFs; the rest in [docs/GUIDE.md](docs/GUIDE.md)

## 0.3.0

**Run & Trace builds your program the way your project does**
- Makefiles (`make -n` dry run) and CMake (`compile_commands.json` + link files): each program's sources, defines, include and library flags, and run directory
  - `-DNODE_A`, `-lssl -lcrypto -lboost_json` and relative paths like `../../cfg` working as is
  - One `main.cpp` in several programs: a choice (or `codeGraph.run.target`)
  - Compile check with the same flags
- Link missing symbols: retry with the libraries that usually provide them (OpenSSL, Boost.JSON, libm, …, `-L` for libraries under `/opt`)
- Failed link: a few lines on `main` instead of hundreds of linker messages

**Run & Trace with Docker Compose**
- The workspace's compose project run with its images, network and healthchecks
  - Services mounting the workspace build a traced copy inside their containers (compiler shims on `PATH`, no project changes)
  - Every container's threads merged into one timeline on a common clock; run summary with how each container ended
  - In the CodeGraph panel, the command palette and the CLI (`trace --compose`)
- `samples/net-pair`: a client and a server on their own Compose network

**Other**
- Stop at the time limit no longer shown as a failure
- Traces record their clock, process id and program name; `{pid}` in `CODE_GRAPH_TRACE` for one file per process

## 0.2.1

- CodeGraph icon in the activity bar: a panel with a button per step (open the circuit, show the current file, compile check, Run & Trace, load a trace) and a short guide; re-analyze from its title bar
- Published on the VS Code Marketplace as `21HoKim.code-graph-vscode`

## 0.2.0

**Compile check — only what is broken turns red**
- Real toolchain check: `gcc`/`clang -fsyntax-only` per translation unit (`compile_commands.json` aware), Python `compile()` + pyflakes undefined names
  - On open and on save (affected units only), or manually
- Static problems without a compiler: parse errors, declared-but-undefined functions, called `NotImplementedError` stubs, undefined Python names, missing relative imports and local includes
- Impact overlay
  - Broken blocks red, dependent callers orange by distance, blocks only reachable through a break grey
  - Cut wires with a break mark where the current sparks out
  - Problems panel with impact paths
- Optional language-server errors, off in untrusted workspaces; CLI `--verify` (exit code 2 on errors)

**Run & Trace — threads, data and crashes**
- Python tracer (`sys.monitoring` / `sys.setprofile`) and C/C++ source instrumentation with a small runtime
  - Per-thread calls, argument (and Python return) values, object identities, uncaught exceptions, crash stacks
- Build of the translation units `main` needs; build, link and runtime failures in red
- Replay
  - Thread swimlanes with play / scrub / step, glowing call stacks, thread-coloured pulses, values riding into blocks
  - Unexecuted code faded, runtime-only wires, solo a thread
  - Run summary with the thread tree and objects shared between threads, data trail for any object
- CLI `trace`: a replayable trace; `Load Trace File…` to open it

**Other**
- Abstraction levels per language: Namespace only with C++, File → Function for C, Package → Module → Class → Function for Python
- Broken C++/Python samples; C++ router sample with real payloads and loopback traffic

## 0.1.0

- First release: static circuit view for C, C++ and Python
- Five abstraction levels, files/symbols grouping, circuit/network layouts
- Electric flow animation (arguments forward, return values backward)
- Static thread-spawn detection (std::thread, std::async, pthread_create, threading, executors, asyncio)
- Confidence levels for every link; search, focus, follow-cursor, incremental re-analysis, CLI
