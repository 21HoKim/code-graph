# Architecture

- Three parts
  - **Extension host**: Node, inside VS Code
  - **Core**: no VS Code dependency (the same code in the CLI and the tests)
  - **Webview**: the circuit drawing
- **Runtime** tracers: inside the user's program during Run & Trace
- Long work on no thread the editor needs: the workspace's code read, linked, compiled and run on a thread of its own (see "The workspace's thread"), the circuit laid out and drawn by workers of the view (§ 4)

**Extension host** (`src/extension.ts`, `src/host/`)

| file | role |
| --- | --- |
| `extension.ts` | commands, file watcher, cursor follow, status bar |
| `host/home.ts` | the activity bar sidebar (page: `webview/home.ts`): the main actions, the folders holding source code for the folder box, what the page may run |
| `host/service.ts` | the workspace as the extension has it: its source files found, what the views need asked of its thread, the latest results; over `codeGraph.maxFiles`, the folders analyzed (kept in the workspace state) |
| `host/panel.ts` | webview panel: content security policy, messages, the analysis started with the panel, what the view is opened for (a file, a folder) brought into it once it has a graph, verify on open and on save |
| `host/run.ts` | Run & Trace: what to run is asked, checked, and given to the workspace's thread; the views follow the run, and are shown what came of it |
| `host/hooks.ts` | hooks kept in the workspace state, the run in progress following them (`followHooks`), resume / one step / a debugger attached to a stopped C/C++ process |
| `host/langserver.ts` | the language servers installed, asked through VS Code's commands (none required) what the workspace's thread puts to them; what a user without one is told |
| `host/project.ts` | run options from the VS Code settings and `.codegraph.json`, the *Create .codegraph.json* command |
| `host/theme.ts` | the colour theme the editor shows, found among the installed extensions' themes, for the source preview's colours |

**Core** (`src/core/`, by folder)

| file | role |
| --- | --- |
| **workspace/** | *a workspace's source files and all that is worked out of them, as the extension asks for it, on a thread of its own* |
| `workspace/api.ts` | what the extension asks of the workspace (`WorkspaceCalls`, with `RunCalls` for its programs), and the workspace of the extension (`EditorCalls`) |
| `workspace/workspace.ts` | the answers: files read when they changed, the graph linked and given as what changed, guesses put to language servers, the compile check, the build's programs, change impact, the export |
| `workspace/runs.ts` | the workspace's programs: which there are, one of them built and run at a time, its hooks, and the trace of the last run as the view takes it |
| `workspace/thread.ts`, `workspace/remote.ts` | the thread it runs on, and the extension's end of the line to it |
| `workspace/folders.ts` | the folders of a workspace, and the paths of their files in the graph |
| `workspace/kept.ts` | what a session leaves to the next one: what was read of each file, what language servers said, the last graph, what compile checks found (see "A workspace opened again") |
| `workspace/store.ts` | the files it is written to, in a folder the editor has for the workspace: rows of pieces, each with a digest, so that one cut off or damaged is not taken for whole |
| **analysis/** | *reading the code: per-file facts, the linked graph, change impact* |
| `analysis/pool.ts`, `analysis/parseWorker.ts` | file parsing on worker threads, a batch of files at a time; what is kept for the next session comes from them as bytes, read back when it is needed |
| `analysis/extract/` | tree-sitter (WebAssembly) syntax trees → per-file facts (`cpp.ts` for C and C++, `python.ts`); `cppnames.ts`: meaning of a C/C++ name, table of library names; `net-cpp.ts`, `net-python.ts`: socket, HTTP, server and file calls with what the function tells of their sockets and addresses, the APIs they know in `net-cpp-apis.ts`, `net-python-apis.ts`; `newer-syntax.ts`: what the grammars do not know, read as the language reads it; `macros.ts`: the macros in C/C++ declarations, read past |
| `analysis/link/` | facts of all files → one `CodeGraph`, plus problems found without a compiler and the questions for a language server (what it had to guess): `index.ts` links what is the same for every language, `draft.ts` holds the graph in the making and its lookups, `cc.ts` and `python.ts` say what a name means in the files of a family of languages (`rules.ts`: what a family has to answer); `namesakes.ts`, `paths.ts`: of things that share a name, the one nearest to the place that names it |
| `analysis/ids.ts` | ids of entities (§ 2): made here, and followed here when a file is renamed; no other place takes one apart |
| `analysis/langserver.ts` | questions and answers of a language server, editor-free: what a name is (value or type), where a call goes; `AnswerBook`, kept across saves and sessions, `askInRounds` |
| `analysis/outside/` | the network and file facts of all files → endpoints outside the program (servers, clients, files) and `net` wires to and from them, each address or path followed back to where it is written: `index.ts` makes them, `handovers.ts` follows a socket or a file from function to function, `results.ts` through what functions return; `program.ts` is the linked program as they ask about it, `places.ts` the parameters, variables and members that can hold one |
| `analysis/urls.ts` | addresses as libraries write them: URLs and schemes, `host:port`, connection strings, databases named by a library, file databases |
| `analysis/analyze.ts` | file walk, `compile_commands.json`, cache by modification time and size, which another session can be given (`onRead`, `restore`); partial analysis of a workspace over the limit (`analyzePartial`) |
| `analysis/folders.ts` | the folders holding source code with their file counts, the folders inside one, folders matching what is typed, a typed path made a workspace path |
| `analysis/partial.ts` | a workspace over the limit: workspace paths, which folders fit under it (newest first), which dependencies are read (most used first) |
| `analysis/preproc.ts` | C/C++ conditional compilation read from the text (`#if` expressions evaluated as the preprocessor does): the fewest defines that get past a configuration guard's `#error` for the compile check; for the parser, which chains cut a statement and the branch to read of each |
| `analysis/changes.ts` | what changed since a git version, entity by entity (base versions parsed and linked with the rest of the workspace) |
| `analysis/impact.ts` | a change set → changed / cut / at risk / may behave differently blocks, cut wires; "what if this were removed" |
| `analysis/lookup.ts` | what is looked up in a graph again and again: files by path, entities by id and scope, relations by their ends; worked out once for a graph |
| `analysis/model.ts` | shared types |
| `analysis/graphfile.ts` | a graph as it is written to a file: format 1 (`docs/VERSIONING.md`), whatever the graph is held as |
| **verify/** | *the compile check and what it breaks* |
| `verify/checks.ts`, `verify/checkers/` | the compile check (`CompileChecks`): what is due checked, what is known of the other files kept, all of it together; in `checkers/` what a check is for a family (`cc.ts`: `gcc`/`clang -fsyntax-only`, `python.ts`: `compile()`; `checker.ts`: what a family has to answer) |
| `verify/toolchain.ts` | the compilers and the interpreter that there are, for the check and for Run & Trace |
| `verify/compilercalls.ts` | calls of C and C++ compilers whose outcome is kept, a check's and a build's: which files were read for it, and what else decides what comes of it (`Compilers`) |
| `verify/compiler.ts` | C/C++ compilers: what each language's files are compiled as, what a compiler prints read into problems |
| `verify/health.ts` | diagnostics → broken / affected / unpowered blocks, cut wires |
| `verify/buildinfo.ts` | the project's programs from `make -nBwk` / CMake (its link scripts, Ninja's `-t compdb`, or a dry run of its makefiles, which keep the links in their rules on Windows); response files (`@file`), `.exe` names, Windows paths; libraries behind undefined symbols |
| `verify/buildflags.ts` | include folders and flags the build gives a file without a build command: flag queries (`pkg-config`, `*-config`), build files, headers looked up on this machine |
| **runtime/** | *Run & Trace: build, run, the trace and what it shows* |
| `runtime/instrument.ts` | a C or C++ source with one probe per function body, each `return e;` recording its value |
| `runtime/tracedsources.ts`, `runtime/functiontable.ts` | the workspace's C and C++ files with probes in them, for a build to read: each copy made once and kept while what it was made of is the same (`TracedSources`); their functions by the numbers the probes call them (`FunctionTable`) |
| `runtime/runner.ts`, `runtime/runners/` | Run & Trace of a program on this machine: the programs of the workspace, one of them run under its tracer, its trace read; in `runners/` how a family's program is made ready (`cc.ts`: the instrumented build, `units.ts`: its units, compiled where something has changed for them; `python.ts`: the interpreter with the tracer; `launcher.ts`: what a family has to answer) |
| `runtime/program.ts` | a program run with every process it starts, to its end, the time limit or a stop that reaches all of them (`runProgram`) |
| `runtime/buildcache.ts`, `runtime/runtimeparts.ts`, `runtime/buildfolder.ts` | what compilers made for a run, kept for the next one while nothing it was made of has changed (`BuildCache`); the parts of the runtime that are built, kept so; the folder a workspace's programs are built in, for one build at a time |
| `runtime/shims.ts`, `runtime/mirror.ts` | the `/codegraph` folder (compiler and Python shims, entrypoint, runtime); the traced copy |
| `runtime/trace.ts` | trace format and parser → `RunTrace` (calls per thread, values, shared objects, the profile with tracing's cost taken out) |
| `runtime/values.ts` | what the calls of a run passed and gave back, as the view gets it: one text of each call, read when the call is looked at |
| `runtime/processes.ts` | the traces of a run's processes: which files they are, what each process is called, how they are read together (`readProcesses`) |
| `runtime/merge.ts` | traces of several processes on one clock (`mergeTraces`), and one process's part of such a trace (`processTrace`) |
| `runtime/live.ts` | a run followed while it runs: the stacks and counts of each process, from the picture its runtime writes every 200 ms |
| `runtime/ending.ts` | how a run ended (crash, failed, stopped, timed out, ok) from its exit code, signal and the stop signals, the same for every language and for a process or a container |
| `runtime/heat.ts` | profile → time per function as shares of the run, fixed heat levels, callers and callees by time, where each thread's time goes |
| `runtime/runio.ts` | a run's files and sockets (the trace's `io` record) → endpoints with their calls and bytes per function, connections paired with the server that took them, the Outside endpoints marked with what the run saw |
| `runtime/ioflow.ts` | the order of the bytes of a run's connections → which function received what another one sent |
| `runtime/hooks.ts` | hooks: conditions read into postfix (`parseCondition`) and decided (`evalCondition`, the reference the runtimes follow), the control file (`controlText`), hooks placed on a run's functions (`placeHooks`) |
| `runtime/pauses.ts` | a run's hooks from the viewer's side (`PauseSession`): the control file written, the runtimes' events read, which threads are stopped where |
| **docker/** | *Docker Compose and Dockerfiles* |
| `docker/compose.ts` | Run & Trace with Docker Compose: services to trace, override file, trace collection |
| `docker/composeenv.ts` | the environment Compose gives each service (`environment:`, `env_file:`, `.env`), read without Docker |
| `docker/dockerfile.ts` | where a Dockerfile copies and builds workspace files; the traced Dockerfile |
| **source/** | *source text for the panels and the hover preview* |
| `source/syntaxtree.ts` | the syntax tree of a file as the extractors and the instrumenter walk it: tree-sitter's nodes, each made once and keeping what it was asked, so that going over a file again costs next to nothing |
| `source/lexical.ts` | comments, text literals and the code between them, for every language and without a parser (`LEXIS`): what the next file, the comparison of code with an older version of it, `newer-syntax.ts` and `macros.ts` read text by |
| `source/snippets.ts` | the details panel's code: the whole statement a call sits in, every `return` of a function |
| `source/peek.ts` | the hover preview's lines: the comment above a definition, its header and the start of its body, or the line of a call |
| `source/highlight.ts` | syntax colours for those lines in the user's colour theme (TextMate grammars + the theme JSON), HTML out; no VS Code API, the host hands the theme over |
| `source/themefile.ts` | a VS Code colour theme file with its `include` chain merged, plus the user's token colour customizations |
| `source/fallbacktheme.ts` | Dark+ / Light+ token colours for when the theme in use cannot be read (a theme installed on the other side of a remote) |
| **(root)** | |
| `config.ts` | `.codegraph.json`: JSON with comments, merged over the VS Code settings |
| `files.ts` | files one build, run or session leaves to the next: how a file is (time, size, inode), written so that nobody reads half of one, cleared away when they were not used for a month |
| `digest.ts` | a few letters that stand for plain data: where they are the same, so is the data |
| `exec.ts` | a tool (a compiler, an interpreter, a build command) run to its end: what it said, how it ended, no longer than it may take; asked to say it in English where it is read here (`inEnglish`) |
| `shells.ts` | the same for a tool that is run for each file (`runOften`), started by small shells: on Linux, every process that VS Code's large one starts itself holds all its threads for milliseconds. What they run gets the processors that the editor leaves |
| `giveway.ts` | long work of a thread of Node's, a few milliseconds at a time between everything else it has to do (the page's way: `webview/giveway.ts`) |
| `several.ts` | several processes or questions under way at a time (compilers, a language server) |
| `paths.ts` | a path as the workspace spells it (`spelledUnder`): tools print paths resolved through links (macOS's `/var` → `/private/var`, a workspace opened through a link) or with `/` on Windows, matched back to the workspace's files; a file named by where a link leads, or in other letters (`namedByTools`) |

**Runtime tracers** (`runtime/` at the repository root, shipped as source; not `src/core/runtime/`)
- `python/cg_tracer.py`: standard library only
- `python/cg_start.py`: starts it where something can be kept between runs, compiled by the first of them only (the interpreter compiles a script at each start)
- `python/sitecustomize.py`: tracer start in every Python process of a traced container
- `c/cg_trace.h` + `c/cg_trace.c`: C99 and pthreads
- `c/cg_count.c`: what is counted of the calls (a table per thread, their sum), part of `cg_trace.c`
- `c/cg_io.c`: the C library's socket and file functions wrapped (Linux), part of `cg_trace.c` or built alone as `libcg_io.so` for Python processes
- `c/cg_io_cxx.cpp`: libstdc++'s stream calls counted for the function that makes them, part of `cg_trace_cxx.cpp`
- `c/cg_hook.c`: hooks (read the control file, stop threads, conditions), part of `cg_trace.c`
- `c/cg_proc.c`: the program's processes (a forked child, the ways a process ends or becomes another program), part of `cg_trace.c`
- `c/cg_trace_cxx.cpp`: uncaught C++ exceptions

**Webview** (`src/webview/`)

| file | role |
| --- | --- |
| `tree.ts` | containment tree (files or symbols, plus the Outside container), what a file holds taken from the tree before when a save did not change it |
| `projection.ts` | tree + level → visible blocks and merged wires; open containers folded to keep a picture under the view limit |
| `views.ts` | the tree of a graph for how it is grouped, and what each state of the view shows, kept: a level or a block come back to is not worked out again |
| `painting.ts` | what is painted of a picture laid out: its blocks and wires with what is marked on them, what flows along the wires; made before the picture goes on the screen |
| `giveway.ts` | when the page goes on with long work: between everything else it has to do (§ 3, Cost) |
| `home.ts`, `home.css` | the sidebar page: open the view, a folder box (type a path, walk the folders inside it, show one alone), Verify and Run & Trace |
| `folderscope.ts` | the view of one folder: the part of the graph living in a workspace folder (files, symbols defined there and what holds them, relations between them, outside endpoints they reach), the folders to pick from |
| `layout/` | where every block and wire stands, worked out in a web worker (its files below) |
| `ahead.ts` | what may be asked for next, laid out while the view rests: the block under the pointer opened or closed, the other levels |
| `overlay.ts` | problems → red / orange / grey blocks and cut wires; change impact → changed / cut / at risk / may behave differently, the rest faded; heat → blocks, containers and wires by their share of a run |
| `traceview.ts` | trace → what ran in each picture, time queries, data trails |
| `iotimes.ts` | when a run's data went out to the outside and came in, in time order, for the replay |
| `timeline.ts` | thread swimlanes: scrub, play, step |
| `livelanes.ts` | swimlanes of a live run from the sampled stacks; following now until moved |
| `lanes.ts` | what both kinds of swimlanes share: the stretch of time in view, the lanes in view and their canvas |
| `lanerows.ts` | the rows of a lane, a depth of the call stack each: how a call, a sample or a million of them become pixels |
| `procbar.ts` | container cards (live and replay), shown containers |
| `scene/` | the circuit, drawn on canvases by a web worker (its files below) |
| `offpage.ts` | canvases handed to a painter in a web worker, or drawn on by the same painter on the page where none can start; the worker's side of it |
| `pins.ts` | a function block with its pins: parameters in, the return value out, a row per call (arguments bound to parameters, what comes back, where it goes), and where each row's wire leaves |
| `flow.ts` | canvas layer: moving charges, replay pulses, drawn by a web worker of their own (`flow-worker.ts`) |
| `currents.ts` | what flows along each wire of a picture, in columns: what the charges are told of it |
| `flow-engine.ts` | what draws the charges, in the worker or on the page (sprites, culling, particle budget, frame rate) |
| `viewport.ts` | pan, zoom, pinch, tap |
| `wheel.ts` | wheel and trackpad rules shared by the circuit and the timeline (Shift + wheel, Ctrl + wheel, sideways scrolls) |
| `usage.ts` | type names → classes (scopes, imports, includes): where the objects of every class live |
| `members.ts` | where the members of every class are read and written, from the functions' member chains |
| `main.ts` | the `App`: state, host messages, the pipeline (project → sheet → layout → draw), toolbar and legend, view changes, the replay loop; the areas below are its methods, kept in files of their own and installed on its prototype (`this` is the App) |
| `details.ts` | (App) selection and the details panel: functions, classes, member uses, calls inside, outside endpoints, problems, change impact, the code asked from the host |
| `replay.ts` | (App) a run on the circuit: live view, container cards, swimlanes, replay (play, seek, step), threads and containers chosen, views of other containers kept in step, data trails |
| `heatpanel.ts` | (App) heat on the circuit and in its panel, the run summary |
| `hookpanel.ts` | (App) hooks set from a function's or a wire's details, their dots on the circuit, the bar of a stopped run (threads, arguments, stacks, Python locals; resume, one step, debugger) |
| `folderview.ts` | (App) the folder shown alone: the toolbar's folder picker, leaving it, a folder over the analysis limit analyzed when picked |
| `tooltip.ts` | (App) hover tooltip with its source preview (asked from the host, cached), keyboard shortcuts |
| `common.ts` | helpers the view's files share: the webview API, `h()`, wire colours from the theme, edge kind icons |
| `i18n.ts` | the view's strings in English and Korean (`ko` typed by `en`, so a missing key fails the type check), `t()` |
| `modules.d.ts` | type declarations of what the page imports that is not TypeScript: `*.css` and `?worker` (a worker's code as text) |

The circuit's layout (`src/webview/layout/`); how it works: § 4

| file | role |
| --- | --- |
| `model.ts`, `labels.ts` | what a layout is asked for and what it gives back; the texts on the blocks and the room they take |
| `sheet.ts` | what is laid out, and where everything came to stand, as plain lists of numbers: what goes to the worker and back, and tells two pictures apart |
| `layouts.ts` | the page's side: asks for a layout, keeps those made, has others made ahead |
| `maker.ts`, `queue.ts`, `worker.ts` | the worker that lays out (or the page, where none can start), what is asked of it, one after the other in slices, the one waited for first |
| `layout.ts` | a sheet laid out: the blocks, then the wires |
| `place.ts`, `frames.ts` | the blocks placed, container by container; what a container holds as blocks and the nets between them, and where nets cross its sides |
| `layers.ts`, `columns.ts`, `rows.ts` | the three steps for each container: which blocks come before which; the columns they stand in; their order in a column and how far down each is |
| `places.ts` | where the blocks came to stand, those the code has kept for the pictures of the same code with a run |
| `wires.ts` | the wires of a sheet from the first drawing to their tracks: those of the code, then those only a run found |
| `ways.ts` | a map of where wires can run: the free lines beside the blocks and where they cross |
| `nets.ts` | the way of each wire along that map, those that share an end with a common trunk |
| `stretches.ts`, `cables.ts`, `jogs.ts` | the wires as straight stretches that move on their own; which of them are drawn as one line, and their order on it; needless steps taken out |
| `tracks.ts`, `lanes.ts`, `moves.ts` | wires side by side kept apart, and room made for them; the order of the wires and block edges across a channel that both rest on; the blocks that move on for it |
| `obstacles.ts`, `order.ts` | which blocks a path passes; lists of numbers sorted, grouped and searched |

The circuit's drawing (`src/webview/scene/`); how it works: § 4, Drawing

| file | role |
| --- | --- |
| `picture.ts`, `wire.ts` | the picture as plain data, made on the page from the projection, the layout and the overlays: places in typed arrays, texts cut to fit, looks as numbers into tables |
| `labels.ts` | where the labels on lit wires and the marks of hooks go |
| `pick.ts` | what is under the pointer, asked of the picture |
| `scene.ts` | the page's side, the view's handle on the drawing: tells the engine what to show, moves the canvases with a pan or zoom |
| `messages.ts`, `worker.ts` | what the page tells the engine, and the worker it runs in |
| `engine.ts` | what each frame draws: the sheet, and over it only the places that changed (calls, call stacks, values, the pointer) |
| `sheets.ts` | the picture drawn in memory, a few milliseconds at a time: the screen with some room around it, and a small map of all of it |
| `fronts.ts` | the canvases on the page: two that take turns, and the map under them |
| `paint.ts` | a part of the picture on a canvas, from the grid of dots up: `zones.ts`, `wires.ts`, `blocks.ts`, `pinned.ts` (the inside of a block with pins), `marks.ts`, `values.ts` draw one kind of thing each |
| `dashes.ts` | dashed wires: filled with a tile that has the dashes on it, as light as a line without any |
| `theme.ts`, `color.ts`, `looks.ts` | the colours and fonts of `style.css` read for the canvases, mixed as CSS mixes them, and those of threads; how each kind of block and wire is painted in every state |
| `prepared.ts`, `surface.ts` | what all drawings of a picture share, worked out once; canvases and their contexts |
| `motion.ts`, `slide.ts` | opening, closing, another level: where everything goes, and each moment of it drawn |

**Command line** (`src/cli.ts`)
- The core without VS Code, for scripts, CI and the tests: `<dir>` (static graph, `--verify`, `--only`), `trace` (build, run, trace; `--compose`), `impact` (change impact against a git version)
- Reads the same `.codegraph.json` as the extension; options on the command line win

**Shared** (`src/shared/`, used by the host, the core and the view)

| file | role |
| --- | --- |
| `langs.ts` | the languages and their families, a row each: what the rest of the code has to know of them (§ 10) |
| `protocol.ts` | the messages between the extension host and the webview |
| `graphpatch.ts` | a graph on its way to the view, as what changed since the one it holds (see "Opening the view") |
| `pack.ts` | plain data as bytes, for another thread, the view or a file: a list of objects field by field, each text once |
| `calls.ts` | calls from one thread to another that read like calls of functions, also of the parts of an interface, with progress and a signal to stop |
| `slices.ts` | long work that gives way every few tenths of a millisecond (a generator), done at once where nothing waits (`atOnce`), or once for an object whoever asks for it (`onceFor`) |
| `table.ts` | tables keyed by names from the code (see the end of this document) |

**Opening the view**

1. `host/service.ts`: the source files listed (`findFiles`), again only when some may have come or gone, and given to the workspace's thread with the settings (`analyze`); those that changed parsed on worker threads of its own (`extract/`)
   - Started with the panel, while its page is still loaded; the page gets the graph as soon as both are there, and all else after it (the last check's problems, a run, the changes, hooks)
   - A file or folder to bring into view waits for the graph: a view knows none of them before
2. `link/`: names resolved across files, endpoints outside the program (`outside/`) → `CodeGraph`, asked for by the panel and posted to the webview
   - As bytes (`pack`): about a third of the size of its JSON and quicker to read, handed from thread to thread and to the view without a copy. The host's thread only passes them on
   - Each graph numbered; after the first, what changed since the one the view holds (`sendGraph`: entities, relations and files as runs of the view's items kept and new items, everything else whole), or the whole graph when most of it changed. A save in a workspace of 2,800 files: 33 kB instead of 11 MB
   - The view rebuilds the graph from its own (`receiveGraph`), equal to the one sent; told by a graph it does not hold (reloaded in between) → `needGraph`, the whole graph again
   - What only the workspace uses (the questions for language servers) is not sent
   - The view takes in one after the other what the host sends (`inTurn`), a graph in slices: all that a picture of it needs is worked out while the one before is still shown and used, then the graph changes at once (§ 3, Cost)
3. Compile check (`verify/checks.ts`) in the background, of what has changed since the last one → diagnostics posted; impact computed in the webview (`health.ts`), repaint
4. Run & Trace (`host/run.ts` → `workspace/runs.ts` → `runner.ts`) → `RunTrace` posted as bytes, replayed by the webview on the same graph

**The workspace's thread** (`src/core/workspace/`)

- Why: every extension runs on the one thread of the extension host; one that links a large workspace there for a second at each save holds up completions, formatting and the save itself for as long
- Two interfaces in `api.ts`, `WorkspaceCalls` (asked by the extension) and `EditorCalls` (asked by the workspace): functions of one value that answer later. `talk` (`shared/calls.ts`) carries the calls over, so that who calls does not see that there is a thread
  - Something new to do with the code: a line in `WorkspaceCalls`, a function of `Workspace`, called by the host like any other
  - Beside the value a `With`: a function to hear of the progress, a signal to stop
- `Workspace` knows of no thread and no editor: most tests call it directly, some through `RemoteWorkspace`
- The files linked in the order of their paths: the same graph in whatever order they were found, saved or made
- Asked to read while it reads (saves one after the other): the newest reading counts, and all who asked get what it gave
- After 20 s with nothing to parse one parse worker is kept for the next save, and the others end
- Should it end (out of memory with a very large workspace): what it was asked fails, the editor goes on, and the next thing asked starts it anew
- The host keeps what only it can do: finding files, settings, language servers, the views

**A run** (`workspace/runs.ts`)

- Why there: a program is made ready from the whole graph (which files it needs, a probe in each function), and its trace is a hundred thousand calls to read. The extension host only passes on what it is told and shown
- One at a time: another run cancels the one in progress, and starts once that one's programs have ended, as both are built in the same folder. The views follow the newest (`host/run.ts`, `follow`)
- Told while it goes on (`RunNews`): a line of its log, how far the build is, the latest calls of its threads (§ 7), where threads are stopped by a hook. Hooks set meanwhile, also while it waits for the one before, count
- Its trace stays there as the bytes the view gets (`trace`), a copy for each view that opens; for the view of one process, that process's part. What the extension says of it comes with the end of the run (`Recorded`: threads, calls, processes)
- The values of the calls are most of a trace, and a view shows those of a few calls: each call's are one text, read when it is looked at (`values.ts`). 100,000 calls of a Python program: 5 MB instead of 33, 30 ms to read instead of 480
- Saves are answered while a program is made ready or a trace is read: every few milliseconds, between two files or after a few hundred lines, the work gives way (`core/giveway.ts`)
- Should the thread end, the program ends with it: the extension's end knows its process (`HostCalls.running`), and stops it with all it started; the same when the editor closes
- Whether the workspace is trusted is asked in the host, before anything is run (`host/run.ts`, `host/project.ts`, `host/panel.ts`); git counts: a repository's settings name commands it runs (`core.fsmonitor`, filters)

**A workspace opened again** (`workspace/kept.ts`)

- Why: reading and linking a workspace takes seconds, and most of its files are as they were when it was closed
- Kept on the user's machine, in the folder the editor has for the workspace (`storageUri`), nothing among its files. Without one (a window with no folder): nothing is kept
  - `files`: what was read of each file, with the file's time and size. The bytes a parse worker hands over are written as they are, batch by batch (`BATCH`), at the end of what is there; of a file read more than once the last counts, and once most of it is of how files were before, it is written anew (`tidy`)
  - `language-servers`: what they said (§ 2), with an id that changes when something else is said
  - `graph`: the last graph, written when the session ends (`close`, called from `deactivate`, which the editor waits for)
  - `compile-checks`: what compile checks found, with all it came of (§ 5), added after each. The CLI keeps this one too (`--verify`), in the user's cache folder
- Opened again: a file whose time and size are the same is not read
  - The kept graph has a digest of all it was linked from: the folders, include folders and Compose's environment, the files with time and size, the part read of a workspace over the limit, the answers of language servers. The digest is the same now → it is the graph: nothing is read, linked or asked before it is shown
  - What the first save needs is got ready afterwards, a little at a time: the graph and what was read as objects, a parse worker
  - Another digest → the files that changed are read, all is linked, and the graph is shown once, as it will stay. The old one is not shown meanwhile: it would change under the hand
- Not used: what another version of the extension made (`versionOf`: its scripts and parsers), and whatever follows a damaged piece. Then the files are read as if nothing was kept
- Nothing about it knows a language: it is plain data, whatever a language's extractor says of a file
- Tests: `test/workspace.test.ts` (the graph is always the one reading all the files at once gives), `test/extension.test.ts` (the built extension from opening to closing, with a stand-in for VS Code: `test/vscode.ts`)

## 1. Extraction (per file)

- `extract/*`: walk of a tree-sitter syntax tree, recording **what is written**, no resolution
- What a grammar does not know (`parseNewer`, `extract/newer-syntax.ts`): read as the language reads it instead of as errors
  - Newer syntax: Python 3.13 type parameter defaults (PEP 696); C++20 modules (`export`, `module`, `import`), C++23 explicit object parameters and `if consteval`; C23 `_BitInt(N)`, `auto`, `#embed` (C++26 too)
  - What the preprocessor makes of C and C++ before a compiler reads it: macros in declarations, `#if` in the middle of a statement, other preprocessor lines there (`#include "table.inc"` among the values of an array)
  - Where the parse fails, an entry for the syntax rewrites it in place into code of the same structure the grammar reads, of the same length (spaces for what is left out: a default, a module declaration, a macro), every line and column kept; the file parsed again, the new tree kept when less of the file is lost (the places that failed, and code left out), and the entries asked again about what still fails
  - `misread`: what a grammar reads without an error as something the language does not mean (`class EXPORT Shape {…}` as a function) counts as failed
  - Code a grammar reads is never touched: an entry stops applying once its grammar learns the syntax (each says where the grammar's own support stands); a real error beside it still reported
- Macros in C/C++ declarations (`extract/macros.ts`): a declaration has one type and declares one name, so a word more than that is a macro
  - `macrosOf`: of all ways to pick the type and the name, the one that costs least — whose other words look like macros and whose picked ones do not (`macroLike`: what the file defines a word as, else how it is written: `__init`, `EXPORT_API`, `_In_`)
  - The macros become spaces: attributes, qualifiers, export macros, calling conventions, lines of nothing but macros; of one around a type, a name or the parameters (`API(int)`, `NS(scan)(int a)`, `OF((int a))`) only what it stands around stays
  - Every kind of declaration the same way: functions, variables, parameters, classes with their members and access specifiers, enumerators, declarators behind a struct's `}`
  - A word that does not look like a macro: taken out before a keyword of the type alone, where no other word can stand (`local int n;`); `int x y;` stays the error it is
- `#if` in C and C++: a grammar reads all branches of a chain, as long as each stands on its own; one that cuts a statement (`splitChains`: a branch opens or closes a bracket of the code around it) is read with one branch and without its directives
  - `branchesToRead`: the branch with the most code; of branches about as long the one a build takes, its condition evaluated with the file's own defines; chains with the same condition decided together. Where something still fails, the `#else` branches, and the way kept that loses less
- `RawEntity`
  - Namespaces: implicit in `scope`
  - Classes: with bases and field types
  - Functions: params, return type, flags, `qualifier` for out-of-line definitions (`void Router::start()`), `rets` (lines of the function's own `return` statements, via `ownReturns` in `extract/common.ts`)
- `RawCall`
  - Call *form*: `plain`, `qualified`, `member`, `super`, `new`
  - Receiver path; receiver type when locally inferable (parameters, `auto x = new T`, `T x(…)`, `make_unique<T>`, `x = Foo()`, `with Foo() as x`, `for (auto& x : container)`)
  - Argument texts (Python keywords as `name=value`, unpacked ones as `*xs` / `**kw`)
  - `into`: where the value goes in the caller — the variable or member it is stored in (`n`, `cfg.port`, `self.sock`), or `return` when handed straight back (`intoOf` in `extract/common.ts`, given each language's declarations, assignments and the wrappers a value passes through: parentheses, `await`, casts)
  - *Spawn* flag (a function reference handed to a thread/task API) or *instantiation* flag
- `MemberUse` per function (`uses`)
  - Member chains read or written by the body (`cfg.link.peer.port`, `p->len = 0`, `this->x`, a bare member name in a method, `self.x`)
  - Base type when a typed parameter or local
  - Each step's class worked out in the view (`members.ts`) from member types — nothing resolved here
- `#include` / `import` statements
- C/C++ `typedef` / `using` names for a class (`typedef struct buffer buffer_t;`) → aliases of that class in the linker (same file first, then included files, then files including it)

**Names as the compiler sees them** (`extract/cppnames.ts`)
- Per scope (file, namespace, class body, function, block): the `using namespace X;`, `using X::y;`, `namespace A = B::C;`, `using T = X;` / `typedef X T;` passed so far
- `CppNames`: meaning of a written name
  - `thread` after `using namespace std;` or `using std::thread;` → `std::thread`
  - `io::post` after `namespace io = boost::asio;` → `boost::asio::post`
  - `Worker` after `using Worker = std::thread;` → `std::thread`
- Library names: full names looked up in **one table**, `CPP_LIBRARY`
  - Thread types, task functions, C thread functions with the argument position of the function, `make_unique` & co., `bind`, wrapper and container types, functions whose call is a value (`std::ref`, `std::move` …)
  - New library API: a new row in that table
- A name declared by the file itself: the file's own, not the library's
- Bare `thread` / `async` the file never brings in: recorded with `assumed`
  - Kept when an included header has `using namespace std;`
  - Dropped when the workspace defines that name
  - Otherwise a guess
- Workspace names: namespace aliases and `using` type names resolved in the extractor
- `using ns::f;`, `using namespace` inside a function: carried with the call as `usingNames`, tried by the linker right after the class's own methods

**Forms read as C++ reads them**
- `T t(a, f(b));` inside a function (`std::thread t(worker, std::ref(items));`, `Router r(cfg, make_port(port));`): a function declaration in the grammar, which cannot look names up. C++ makes it a function declaration only when every name in it is a type; the extractor applies that rule name by name (`ctorArgs`, `itemKind` in `cpp.ts`)
  - A named parameter (`int n`), `const`, `*`, `&`: a declaration
  - One value among the items: a variable built from them. Values: parameters and locals, members of the method's class (declared anywhere in the file), variables outside functions, enumerators, macros, functions, library functions whose call is a value (`std::ref`), an element of a value (`argv[1]`)
  - Types: classes, enums, `typedef` and `using` names of the file; every name a type → a declaration
  - Names the file does not declare (a member declared in a header, a global of another file): a thread type is enough, otherwise left to the linker as `RawCall.maybeTypes` (§ 2)
  - The file's names collected before it is read (`fileNames`), as C++ sees a class's members declared below a method; kept as `FileFacts.typeNames` / `valueNames` for the files including it
  - Calls among the items (`make_port(port)`) are calls of the function
- `T t{…}`: a construction too
- Thread members started in a constructor's initializer list: confirmed by the member's declared type
- Default member initializer (`std::thread tx_{&Pool::txLoop, this};`): recorded for the class, run by its constructors

**Python**: same approach through imports — an API recognised under its imported name (`from threading import Thread as T`, `import asyncio as aio`)

**Caching and workers**
- Facts local to one file → cache by `mtime + size`, one file re-extracted on save
- Extraction in `worker_threads` (`pool.ts`), one tree-sitter instance per worker
- `.h` files: C++ grammar when they contain C++-only syntax, C grammar otherwise

**Inputs for the static problem checks**
- Unreadable parts (outermost tree-sitter `ERROR` / `MISSING` nodes)
- Python: names bound per file, wildcard imports, `if __name__ == "__main__"` guards

## 2. Linking (whole workspace)

- `link/`: entities built, relations resolved; what a name means by the rules of its family of languages (`cc.ts`, `python.ts`), everything else once for all of them (`index.ts`)
- Identity rules (`ids.ts`)

| entity | id |
| --- | --- |
| C/C++ namespace | `cc:ns:<qname>` (anonymous namespaces file-local: `…@<file>`) |
| C/C++ class | `cc:<qname>`; `…@<file>` when several files define the same name |
| C/C++ function | `cc:<qname>`; overloads `cc:<qname>(<param types>)`; `static`/anonymous, or several definitions → `…@<file>` |
| Python module / package | `py:mod:<path>` / `py:pkg:<dir>` |
| Python class / function | `py:<path>:<local qname>` |

- C and C++ share the `cc:` space → `extern "C"` declarations in a header and definitions in a `.c` file merged into one entity
- Header declarations and out-of-line definitions merged by qualified name and parameter types (fallback: arity)
- Several definitions of one function: a declaration belongs to the one in its file, else in a file that includes it, else the nearest by path
- A `static` function, and what is in an anonymous namespace: seen by its own source file only (by all when it is in a header or in a source that another file includes)
- A Python module: found by the path of its file, with or without an `__init__.py` in the folders on the way (PEP 420); relative imports from the folder of the file
- Resolution order for a call (C++; Python analogous with LEGB scopes, imports, re-exports through `__init__.py`, `self`/`cls`, `super()`)
  1. Methods of the enclosing class and its bases (`plain` calls)
  2. Enclosing namespace chain, inner to outer (+ anonymous namespaces of the same file)
  3. `using namespace` directives of the file and of the headers it includes (directly or not)
  4. Receiver type → class → methods of the class and its bases (`member` calls; field types, container element types, `this->x`)
  5. Qualified names relative to the namespace chain, or `Class::method`; from `::` on, the global scope alone
  6. Unique name in the workspace → **likely**; several candidates → nearest by file (same file, header/source pair, included, same directory) → **guess**
- No guesses for calls into `std::`/`boost::` or methods of known non-workspace types
- Common container/stdlib method names (`push_back`, `append`, `get`, …): never matched by name alone
- Type names in members, parameters and return types (class panel's *where its objects live*): same lookup in `webview/usage.ts`
  - Python: through the file's imports (`FileInfo.names`, filled by the linker: `from .models import Config as Settings`, `import legacy as old` → `old.Config`)
  - C/C++: from the writing scope outwards
  - Several classes still sharing the name: the writing file first, then a file it includes, then a file including it
- Spawns via containers (`workers_.emplace_back(&Router::txLoop, this)`): confirmed against the field's declared type (`std::vector<std::thread>`), dropped when the field is known not to hold threads
- C++ `T x(a, f(b))` with names the file could not tell (`maybeTypes`, § 1): decided with the workspace's names (`builtOrDeclared`)
  - A data member of the caller's class or a base, a function, a variable, enumerator or macro of a header → a value: an object built
  - A class, `typedef` or `using` name of the workspace for each → a declaration, no call
  - A name the workspace does not declare (a library's): taken for a value, the call at most **likely**, and a question for a language server
- Several definitions of the same function (two programs of one workspace each defining `send`): the nearest picked, at most **likely**; the one in the calling file is the one meant, **exact**
- Same-line definitions (`int a() { … } int b() { … }`): `Loc.col` (the definition's column) tells them apart, for the probes of `instrument.ts` too

**What it costs** (every file is linked again at each save, and when a language server says something new)
- A name that many have (`main` in every program, `init` in every file, `util.h` in every project): the one meant looked up by what it has in common with the place that names it, never searched for among all of them
  - `Namesakes`: entities by file, by their file's name (a header and its source) and by folder; the overloads that take as many arguments
  - `Nearest`: the file or module whose path has the longest beginning in common
  - Otherwise twice as many programs in a workspace take four times as long
- Sockets and files followed from where they are made: only the calls that can hand a known one on, or return it, are looked at (`HandOvers`, § 9)
- Tables made when first asked for: a program costs what is looked up in it
- Held to it: the steps to link programs of two sizes in every language, some of them talking to the outside, and small programs that share every name, to give the view their graph, and to do both again when a file is saved, counted in `npm run lint` (`test/host-work.ts`, `test/programs.ts`, `scripts/lint/work.json`); `test/namesakes.test.ts`: looked up the same as searched for

**Guesses and language servers** (`langserver.ts`, `workspace/workspace.ts`, `host/langserver.ts`)
- The syntax tree first; the first graph shown once the files are read and the first round of answers is in, or `FIRST_ROUND_MS` (2 s) has passed (`askInRounds`), so that the view opens on the picture it keeps rather than redrawing it a moment later. A save waits for no server: what was said before stands (below)
- What a server could tell more exactly, as `CodeGraph.questions`
  - `kind`: is this name a value or a type (C++ `T x(a)` above)
  - `target`: where does this call go (a **guess**, several definitions, a call it found nothing for while the workspace has the name)
  - What a server said of a file before it changed, to be confirmed
  - At most `MAX_QUESTIONS` put per round and `AT_ONCE` (4) at a time, the same for every language: the server has the user's completions to answer too
- Host: the questions put to whichever language server is installed, through VS Code's commands, none named in the asking code
  - `kind`: semantic tokens (`vscode.provideDocumentSemanticTokens`), the token type at the name (`class`, `struct`, `enum`, `type`, `typeParameter` → type; `variable`, `parameter`, `property`, `enumMember`, `function`, `method`, `macro` → value)
  - `target`: `vscode.executeDefinitionProvider` at the name's column; a place inside the workspace → the innermost function or class defined or declared there, **exact**; outside it (a library) → no workspace target
  - No answer yet (a server still indexing): asked again after 3 s, 10 s and 30 s, then no more until the file changes (`AnswerBook.next`); a save of another file does not start that again
  - Answers that say something new → the workspace linked again (the facts cached), and the view told what changed; answers that say what was known → nothing
- Answers in `AnswerBook`, per file, with the content hash the file had (`FileFacts.hash`)
  - A file saved unchanged keeps them; so does a changed one until a server says them anew, or a save would turn its exact wires into guesses and back: each call and definition is found again where it is now (`Changes`: a definition by its name, a call by its name, the function it is in and which one of that name it is there)
  - A call into a file that changed is asked about again only when that file defines something else than it did
  - A file that changed between two sessions: what it held before is not known, so its answers and those about calls into it are forgotten
  - Kept for the next session (`workspace/store.ts`, `toJSON` / `restore`), taken back before the first link: a workspace opened again draws its answered picture at once
- No server for a language, the CLI, `codeGraph.languageServer.enabled` off: the syntax tree's reading alone, as before
- Told to the user once: a language server for C/C++ or Python makes the wires exact; clangd without `compile_commands.json` reads files without the build's flags
- Same for every language: a new language needs no code here, only its server's extension ids in `SERVERS` (to tell the user what to install)

**Partial analysis** (a workspace with more source files than the limit)

- Trigger: more source files than `codeGraph.maxFiles` (CLI: `--max-files`, or `--only`)
- Every source file listed (paths only, no `stat`): the whole tree drawn, nothing parsed yet
- `partial.ts` `planPartial`: the folders picked, newest first, while they fit under the limit together; a folder over it by itself, or once the newer ones fill it, dropped (named in `partial.dropped`)
- `analyze.ts` `analyzePartial`
  - The planned files parsed; `link/` `fileDependencies`: what they include or import, among all listed paths
  - Those dependencies parsed too, the most used first, up to the limit; what they include or import not followed
  - Linked with every other file as path-only facts: a file node for each, `FileInfo.partial` = `dependency` / `skipped`
  - Problems: only those of the files analyzed; no "declared but never defined" check (the definition may be in a file not read)
- Host: the folders analyzed in the workspace state; `analyzePath` from the view or the palette command, refused over the limit; a folder shown alone (Folder view, §3) with nothing analyzed in it analyzed when it fits
- View (`main.ts`): the folder analyzed last revealed (its ancestors open, the other parts folded, a level re-picked unless one was chosen); double-click or **Analyze** on a `skipped` block → `analyzePath`
- Same for every language: include resolution for C/C++, import resolution for Python, through the same linker

## 3. Projection (abstraction levels)

- Containment tree built in the webview
  - **files**: `dir / file / namespace / class / function`
    - Entity placed in the file of its *definition*; logical ancestors as per-file fragments (`router.cpp | net | Router | start`)
    - Class fragment outside the class's own file: flagged `fragment` (dashed)
  - **symbols**: `namespace / class / function`, merged across files (C/C++ globals in `(global)`)
- Levels per language present
  - *Namespace*: only with C++
  - C: functions grouped by file
  - Python-only workspace: folders and files as *packages* and *modules* (folders with `__init__.py`)
- Single-child chains of folders or namespaces compacted (`include/net`, `net::core`)
- Container or block at level *L*
  - **Container**: rank below *L*, or rank *L* with nodes of the same kind inside (nested folders, namespaces, classes)
  - **Block**: otherwise
  - User override per node (double-click), stored as `expand`/`collapse` sets
- Wires
  - Every relation endpoint mapped to its nearest visible ancestor (`rep`)
  - Both endpoints in the same block → the block's *internal* count (↻ badge)
  - Parallel relations of the same kind between two blocks → one wire with `count`, best confidence, the underlying relations (details panel)
  - `#include` / `import` wires: between blocks only, not containers
- *Folder view* (`state.folder`, `folderscope.ts`): the tree built from `folderGraph(graph, folder)` instead of the whole graph, so levels, search, layout and the run's overlay see only that folder
  - A file by its path; a symbol by the file of its definition (else its declaration); a namespace, class, package or module that holds a kept symbol kept around it; relations with both ends kept; Outside endpoints a kept relation reaches
  - Only the tree is cut: `App.graph` stays whole (details list callers and callees outside the folder; problems, change impact, runs read every file)
  - Left for the whole workspace when the folder holds no source file any more, when a file or path outside it is asked for (`focusFile`, `revealPath`, a part analyzed elsewhere)
  - From the host: the explorer command `codeGraph.showFolder` → `showFolder` message (held until the first graph)
- *Focus*: k-hop neighbourhood of a node plus ancestors; *hide guesses*: confidence filter before lifting
- *Cost*: worked out on the page, where whatever moves waits for it, so it goes by numbers and not by names, does again only what changed, and holds the page for 5 ms at a time
  - `ViewTree.walk`: the nodes of the tree in the order of a walk, each with its place and the place after the last node inside it. A block stands for one stretch of the walk, so a view is one pass over it, and what stands for the end of a relation is a look-up in a list
  - The ends of the relations: found in the tree once for a tree and a graph (`endsIn`), whatever the views of them. Folding a picture that is too large goes by these numbers too; blocks and wires with names are made once, of the picture that fits
  - A save: what every other file holds is taken from the tree before (`Held`), as the view's own entities stay the same objects (`graphpatch.ts`)
  - A state seen before, or laid out ahead (`ahead.ts`): kept (`Views`), up to 60,000 blocks and wires
  - *Slices*: work that grows with the workspace is a generator that gives way every few tenths of a millisecond (`STEP` in each file). Whoever runs it decides when to stop: `inSlices` every 5 ms for what is waited for, `whenIdle` in the background for work ahead, `atOnce` in tests and where the work is known to be done
    - `scheduler.postTask` and not idle callbacks: these come once a frame or every 50 ms, and work that takes 0.3 s would take 3 s
  - *Ready first, then the change*: a new graph, folder, grouping, comparison or picture has everything worked out in slices before anything changes (`App.ready`, `toShow`, `Paintings`). The change itself is one step, as if all had been done at once, and finds it kept (`onceFor`); if something else changed meanwhile, what is missing is worked out there
  - Look-ups for a click (who calls it, where a type is used, what goes on inside a block): tables of the whole graph made once (`analysis/lookup.ts`, `usage.ts`, `members.ts`), while the view rests, and no search through it at each click
  - Held to it, in every language and two sizes: the steps of the page to show a graph, one saved, and what is worked out ahead, and the most in one slice ("steps that hold the page, at most"), counted in `npm run lint` (`test/host-work.ts`)
- View limit (`VIEW_LIMIT`: 3,000 blocks, 10,000 wires; measured, a bigger picture stalls the view for seconds)
  - `fitted`: open containers holding no open container folded, the most blocks and wire ends first, as many per round as the excess needs; those apart from the block just opened first, never it or its ancestors
  - Still over: the picture on screen kept (`main.ts`)
- Workspace analyzed in part (`CodeGraph.partial`)
  - Each node marked by what it holds: something analyzed (no mark), only dependencies (`dependency`), nothing read (`skipped`)
  - A marked node: a block at every level, opened only on request (`isOpen`)
  - In a folder holding something read: its folders and files with nothing read under one node (`rest:<folder>`)
  - Headers and sources paired among the analyzed files only

## 4. Layout and rendering

- **Placement** (`layout/place.ts`): the blocks first, the wires around them afterwards (`layout/wires.ts`); one way for every size of the view, level and language
  - *Frames* (`layout/frames.ts`): one per container and one for the picture, with the blocks in it as plain boxes and the *nets* between them (the wires that leave a block at one place, which share a trunk). A net that leads on into another container crosses its side at a *port*, known to the frames on both sides of it
  - Layers (`layout/layers.ts`): which blocks come before which, so that most of what the wires stand for leads on the way the signal flows
    - A wire counts for the calls in the code behind it (`Sheet.weight`), the same whether a block is closed or open: opening one does not turn the picture round
  - Columns (`layout/columns.ts`): a layer that is too tall split into columns next to each other, small layers next to each other put in one. How tall a column may get is tried out: a frame that fits its place, with few wires that come back round and few that pass a column
  - Rows (`layout/rows.ts`): a row kept free wherever a net passes a column
    - Order: column by column, through the frame and back, by where the links from the column before lead; then neighbours that change places where fewer links cross. The order with the fewest crossings kept
    - Place: a whole column at a time to where its links are bent the least, all together, in that order and with room between the blocks
  - Gone over from the inside out (what a container holds gives it its size and says where nets cross its sides) and from the outside in (told where its nets lead to), twice
  - Blocks no wire goes to: in rows of their own, below the others; what only a run found: beside the circuit, which stands the same with and without it
  - A picture that follows another at the same level (`SheetOptions.after`: a block opened or closed, the code changed a little) keeps its order: the blocks in both stay in their columns, in their order down these (`Standing`)
    - A new block: between the columns its wires come from and lead to (`columnsNow`), and in its column where they want it
    - A container placed afresh where its old columns cost over one and a half times the best (`KEPT`), or most of what it holds is new
  - A run moves no block, whatever pictures were seen before it: the places of the blocks the code has are kept by the part of the sheet that places them (`PlacesKept`), and only what the run found is placed, beside them
- **One wire pattern** (`layout/wires.ts`), whatever the size of the view, the level and the language: no limit past which wires are drawn another way
  - Out of a block on the side the signal flows to, into the other on the side it flows from (right and left; bottom and top on a tall screen); a wire from outside the program: that of one going out, turned
  - *Free lines* (`layout/ways.ts`): one beside each side of every block, `GAP` (9 px) from it, and one out of every place where wires leave a block or come into one, each as far as nothing is in its way, on through the borders of containers. Wires run along these only, so none passes a block, however large the picture is
    - Blocks above each other share the line beside them, next to the widest, up to `NEAR` (60 px) from the others: their wires turn at one place, and there are fewer ways to look at
    - Found by a sweep over one container at a time, from the inside out: time in step with the blocks
    - Title bars: no line across runs in one; lines down pass under them, so a wire into the container below goes straight down and not round its side
  - *Nets* (`layout/nets.ts`): the wires that share an end drawn together, the nearest first, each the cheapest way to that end or to where another of the net runs already. So the wires of a block share a trunk and part where they have to
    - A way costs its length, a price for each turn (`TURN_COST`, 60 px), a quarter of that for each other net it crosses, and three times its length where it goes out past its two blocks
    - The search: A* from crossing to crossing, its bound the distance and the turns still needed. Of ways that cost the same, the one that turns as soon as it can: wires turn next to blocks, and most crossings are never looked at
    - No limit on the search: what it costs is counted (below)
  - Steps taken out (`layout/jogs.ts`): where a wire goes over to the next line and nothing keeps it from going straight on
- **Wire tracks** (`layout/tracks.ts`, `layout/lanes.ts`), every level, size and language
  - Every straight stretch of a wire moved across its direction to a track: `WIRE_GAP` (6 px) from the wires beside it and from the blocks it passes, as near as it can stay to where it was drawn
    - The stretches and the block edges beside them ordered across the direction; neighbours kept apart by separation constraints found by a sweep, placed by least squares (Dwyer, Marriott and Stuckey, "Fast Node Overlap Removal", 2005, `satisfy`)
    - A wire's end slides along its block's side; a pin's row stays
  - *Cables* (`layout/cables.ts`): the wires leaving one block together, or coming into one together, are one line there and move as one, as far as only they run on it; any others on the same line get a track each, in the order that makes the fewest crossings where they turn off (`untangle`)
  - Room made first (`makeRoom`, `layout/moves.ts`): where the constraints cannot all hold (longest paths through them), what is past the channel moves on, by no more than the longest chain of short channels needs
    - The blocks of a container in one row or column by as much, so they stay in line; a leaf keeps its size, a container grows; more ends than a leaf's side holds share what there is
    - Only the wires that place the blocks counted, and drawn before the wires only a run found: the code alone, a live run and its replay show the blocks in the same place
  - Wires only a run found: laid on a map of the finished picture, joining the trunks there (`Nets.adopt`); no block moves for them, so all in a channel share its room. Where that is too little, going there costs more and they are laid again, twice at most (`Nets.avoid`): those with another way near by take it
  - Above 6,000 blocks: refused, with a hint to focus or pick a coarser level
- Styles
  - Circuit: orthogonal routing (RIGHT on wide screens, DOWN on tall ones)
  - Network: the same wires pulled taut (`taut`: corners a wire can do without left out), bent wide at the rest
- All of it in a web worker created from a blob (no workers from resource URLs in VS Code webviews), the page free meanwhile
  - What crosses over is a *sheet* (`layout/sheet.ts`): blocks and wires as typed arrays, no graph and no texts
  - Where no worker can start: the same code on the page, 8 ms at a time
- No picture laid out twice (`Layouts`): kept by its sheet, so a block closed again, a level come back to, or a save that changes nothing on screen is there in the turn it is asked for
  - Ahead of being asked (`ahead.ts`), while nothing else is laid out: the block the pointer rests on, opened or closed, and the other levels once a picture has been still for a moment (not during a live run, which may add to the code at any time)
  - Held to it: the steps to place the blocks and to draw the wires, counted in `npm run lint` (`test/host-work.ts`, `scripts/lint/work.json`), `test/layouts.test.ts`, and in a browser `test/ui/view.spec.ts`
- What is left to the page when the view changes: what it shows (§ 3), its sheet, and once it is laid out what is painted of it (`painting.ts`): the run on it (§ 7), problems or change impact, the picture as data and what flows along its wires (`Currents`). In slices, before the picture before goes; held to it by the steps counted in `npm run lint` ("steps of the page to show it")
- Drawing (`scene/`): canvases drawn on in a web worker, not elements of the page
  - Why: with an element for every line of every block, whatever changed on the screen cost what the whole picture holds (77,000 elements for 2,900 blocks): style, layers, hit testing and painting go over all of them, in a browser with a graphics card too. A frame now costs what changed in it
  - The page makes the picture as data (`pictureOf`) and says what is selected, lit or under the pointer; the engine draws. No element per block: a click asks the picture what is there (`pick.ts`)
  - A pan or zoom draws nothing: the page moves and scales the canvas that is there, in the next frame, whatever the engine is doing
    - The canvas has 128 px of room around the screen; before that runs out, or when a zoom pauses, a new sheet is drawn on the other *front* and shown in the frame that puts it in its place
    - The *map*, the whole picture in 1.5 megapixels, lies under the front, for where a quick pan or zoom goes past it
  - A sheet is drawn once for a scale, in slices of a few milliseconds with frames in between: the screen first, the room around it once nothing moves; what it shares with the sheet before is copied
    - The screen gets smaller, as when the details open beside the view: the sheet stays as it is, up to twice the size it needs; larger: only what comes into view is drawn
  - A run: the places of the blocks that changed drawn again from the sheet, a few of them in a frame, however many blocks there are
  - Wires pass under blocks: they go to a canvas of their own first, what lies under a block or a title bar is cut out of it, so a see-through block shows no wire behind it
  - A new picture (a block opened or closed, another level, focus): the clicked block kept in place on screen, then a slide (`motion.ts`)
    - Staying blocks and containers moved and resized from their old boxes, new ones grown out of their ancestor's old box, vanishing ones folded into their ancestor's new one, the wires faded in at the end
    - No animation under `prefers-reduced-motion`
  - Zoomed out: the same picture, only smaller, like a sheet of paper seen from farther away; no level of detail, nothing hidden or enlarged at any scale
  - Whole pixels of the screen: a pan moves the picture by them, a sheet lies on them, so text stays sharp on a display scaled to 125% or 150%
  - The look: colours and fonts stay in `style.css` (`--cc-…`, which follow the editor's theme), how a state is painted in `looks.ts`
  - Held to it: how much is drawn for a pan, a frame of a replay, a selection, … counted in `npm run lint` (`test/work.ts`, `scripts/lint/work.json`) and `test/engine.test.ts`; the times in a browser by `test/ui/view.spec.ts` and `test/ui/perf.mjs`; the lint rule `codegraph/redraw-cost` (no shadows, filters or masks on many things) and no use of the page in what a worker runs (`.oxlintrc.json`)
- **Pins** (`pins.ts`): a function block opened like a blueprint node, at the user's request (`UIState.pins`)
  - `blockPins`: input pins (`this` / `self`, the parameters), the output pin (the return type), a row per call site of the block's outgoing wires, calls to one block together, in the order the first of each is made; calls only a run showed (no call site) last; at most 12 rows, the rest counted
  - `bindArgs`: arguments bound to the callee's parameters by position, Python keywords by name; nothing after an unpacked argument
  - `pinGeometry`: the block's size and where each pin sits, given to the layout
  - Layout: calls come in at the title, each wire leaves from the row of its first call (`Sheet.entry`, `Sheet.row`): the placement and the wires go by these points
  - Replay: the arguments of the function's last call begun at that moment, the value returned once it has (`TraceModel.lastCallOf`)
- Flow layer: one `<canvas>` above the circuit's (pointer-events: none)
  - Each wire sampled into a polyline with cumulative lengths
  - Particles: pre-rendered radial-gradient sprites, `drawImage` in additive mode
  - Global particle budget scaling the spacing, off-screen wires culled, loop stopped while the document is hidden
  - Charges erased over the same boxes after each frame (`destination-out`): they go under blocks like their wires
  - `FlowLayer.pulse(edgeId, colour)`: single charges for calls, live and in a replay; their speed on screen and the gap between two on a wire are the engine's
- **The way back** (`viewhistory.ts`, `history.ts`): one mechanism for every view, no Back button of a mode's own
  - `VIEW_CHANGES`: the App methods that change the view, wrapped once on the prototype (`installHistory`); the outermost call compares the view before and after it (`snapshotView`, the camera aside) and keeps the view before when they differ
  - `SELECTIONS` (`select`, `selectEdge`): kept only when they leave a panel other than a block's or a wire's, so clicks do not fill the history
  - A snapshot: the change impact lens (what-if block, or the comparison with git, which the host is asked to resume), the folder shown alone, level, grouping, style, open and folded blocks, focus, selection, heat, the panel (`panelShown(kind, ref)`, called by every panel once drawn), the thread chosen, the camera
  - `goBack` restores one under `restoring`, so what it calls keeps nothing; at most 50 views, cleared with a new workspace or sample
  - A new mode: its method in `VIEW_CHANGES`, its panel in `PanelKind` / `showPanel`
  - After a new picture `reselect` lights the selection again and draws its details only when they are the panel open, so a redraw never replaces another panel

## 5. Problems: compile check and impact

- Diagnostic sources (`Diagnostic {file, line, severity, source, message, target?}`)

| source | from |
| --- | --- |
| `syntax` | tree-sitter parse failure (file level, coarse; dropped once a compiler/interpreter checked the file) |
| `incomplete` | called C/C++ functions declared but never defined; called, non-overridden `raise NotImplementedError` stubs |
| `python` | undefined names on unresolved calls, missing relative imports; `compile()` + pyflakes results |
| `compiler` | `gcc`/`clang -fsyntax-only` per translation unit (`verify/checkers/cc.ts`), or the instrumented build |
| `linker` | undefined references from the Run & Trace link, mapped back to the declaration |
| `runtime` | uncaught exceptions, crashes (from a trace) |
| `editor` | optional: errors from VS Code language servers |

- `checks.ts`, `checkers/`
  - What is due and no more: what was found in a file holds as long as nothing it came of has changed, whoever changed it, and in the next session too. So a check after a save, before a run and in a workspace opened again are the same thing
    - What it is checked with (`Checking.as`): the command, the version of the compiler or the interpreter, what compilers read of the environment
    - Every file that was read for it (`Found.read`), the system's headers too: gcc and clang list them (`-MD`; `compilercalls.ts`). With a compiler that does not, every C and C++ file of the workspace counts
    - Where a header was looked for that is missing (`Found.missed`): once it is there, the file is checked again. A new header with the name of another counts for those that read that one, as it may be found first
    - Not noticed: a new file outside the workspace that is found before one that was read
    - **Verify** asks the tools anew which they are, and checks again what has problems
  - One at a time: asked for again meanwhile, it begins no more files, the newest goes on from there, and all who asked get what that one gives
  - A family after the other, each using the whole machine: a compiler for each C/C++ unit, an interpreter for every 100 Python files, up to 8 at a time, all of them behind the editor when processors are shared out (`behind` in `exec.ts`). A file that ends its interpreter has a problem of its own, and the others are checked without it
  - `compile_commands.json` entries reused (without `-o`, `-c`, `-M*`)
  - Never in an untrusted workspace (a compile database can name any command)
  - Held to it: `test/compilecheck.test.ts` (after any change it says what a check of everything anew says, and checks no more than it has to), the steps to see that nothing is due counted in `npm run lint` (`test/host-work.ts`), and in every language the time of a check at first and after one file has changed in `test/host-perf.mjs`
- `health.ts`
  - Each diagnostic attached to the innermost entity whose definition contains its line (whole-file errors such as a `SyntaxError`: the file)
  - **broken**: entities with errors (plus everything in a file that does not parse)
  - **affected**: reverse BFS over dependency relations (call, spawn, instantiate, inherit, include, import) — callers of something broken, with distance and the path back to the cause
  - **unpowered**: functions unreachable from the entry points (`main`, `__main__` guards) once broken blocks stop the current
  - **cut** wires: into a broken block; **dead** wires: no current
- `overlay.ts`: lift to the projection — only the broken block itself red, counts on containers

## 6. Change impact

- `changes.ts` (host, CLI): what changed against a git version
  - Changed files: `git diff --name-status -M --relative <base>` plus untracked files; only C, C++ and Python sources of the analysis
  - Base: `HEAD`, any commit / branch / tag, or `git merge-base HEAD <branch>` (what a branch changes, as its pull request would show)
  - Base version of each changed file (`git show <base>:./<path>`) parsed (`ParseJob.text`) and linked with today's other files (`AnalysisSession.linkWith`) → the base graph
  - Entities of the changed files compared by id (Python ids and file-local C/C++ names follow renamed files)
    - Only today: `added` · only before, nowhere today: `removed`, with its users in the base graph still in the workspace (`callers`)
    - Parameters (types; Python: names too) or return type different: `signature`, before and after
    - Definition's code different: `body` — comments, whitespace, a Python docstring and string-free layout ignored (`normalize`), string literals and Python indentation kept
    - Classes: members; Python modules and C/C++ files: the code outside their functions and classes (`f:<path>` for C/C++)
  - Multi-root workspaces: each folder in its own work tree, paths with the folder prefix
- `impact.ts` (view, CLI): how far a change set reaches, breadth-first over the dependency relations (call, spawn, instantiate, inherit, include, import), the nearest and most severe cause winning
  - **cut**: unchanged users of a removed entity (from the base graph) and unchanged callers of a new signature (their wire cut); overrides of a removed or re-signed method
  - **risk**: above a cut block · **behavior**: above changed code
  - A caller changed with its callee: taken as adapted
  - Entry points (`entry`, `threadEntry`) among the changed and reached
  - `whatIfRemoved`: one block (a class with its methods) as removed, its users from today's graph — no git
- Host: `CircuitPanel.showChanges` (base picked once, recomputed after every analysis), view: `buildImpactOverlay` instead of the problems overlay while on

## 7. Run & Trace

**Trace format** (`code-graph-trace/1`, JSON lines, written by both runtimes)

```jsonc
{"k":"h","schema":"code-graph-trace/1","lang":"cpp","clock":"ns","pid":4242,"mono":…,"wall":…,"exe":"node-b"}
{"k":"t","id":2,"t":120934,"parent":1,"by":4,"name":"thread-2"}      // thread first seen: started by thread 1 in fid 4
["c",121003,2,7,"0x7ffd…",[["pkt","o","0x7ffd…","0x7ffd…"]]]       // call: t, thread, fid, this, args
["r",121550,2,7]                                                      // return (Python: + value)
["x",130002,3,9,"SIGSEGV","segmentation fault …",0]                  // exception / crash in fid (type null: not told, Python before 3.12)
{"k":"stack","th":3,"fids":[0,4,9]}                                   // every thread's stack at a crash
["e",140002,2]                                                        // thread ended
{"k":"agg","threads":[[2,…]],"edges":[[4,7,2,99],…]}                  // what a thread did, once it (or the trace) has ended: its time (§ 8), caller → callee calls, past the event cap too
{"k":"agg","calls":[[7,99],…]}                                        // complete counts past the event cap
{"k":"prof","fns":[[7,99,…]],"edges":[…],"cpu":true,"cal":[33,66]}    // time per function (§ 8)
{"k":"io","eps":[["tcp","client","198.51.100.20:7000","db","172.18.0.3","",""],…],"rows":[[7,2,"send",0,3,96,…]],"ips":[…],"lost":0,
 "conns":[[0,"172.18.0.4:41200","198.51.100.20:7000",120,0,0,4,1,118200],…],"flow":[[1,0,7,2,3,96,121003,124500],…]}
                                                                      // files and sockets per function, thread, operation (§ 9)
{"k":"exc","t":…,"th":1,"type":"ValueError","msg":"…","frames":[[0,21],[1,16]],"uncaught":true}  // Python: an exception no one caught
{"k":"end","t":…,"events":…,"dropped":0,"exit":1,"crash":"ValueError"} // the last record; how it ended: Python, `stopped` for a stop
```

- `lang`: the program's language. A run of several programs keeps each one's (`TraceProcess.lang`), and what is said of a call is said by the language of its thread's program (`langOfThread`): text in quotes or as written, the object a method runs on, a failure called by its signal or its type
- Functions: numbered (C, C++: `FunctionTable`, in no order and with gaps, as a function keeps its number from one build to the next), or named by the trace (`f` records: file, line, name; Python) — `FamilyTraits.functions`
- Values: `[kind, repr, identity?, size?]`, kinds `i d b s n c o` (int, float, bool, string, null, container with size, object/pointer)
- Identities (`id()` in Python, addresses in C/C++, `this`/`self`): the basis of data tracking
- Counts: every call, whichever thread made it and however many are recorded in detail. Each thread counts for itself, and nothing is kept of one that has ended: a program may start any number of them (`test/trace.test.ts`, *threads*). A killed program's threads have no counts: their calls are those recorded (`recordedEdges`)

**Python** (`runtime/python/cg_tracer.py`, stdlib only)
- Script run with `runpy`
- `sys.monitoring` callbacks (3.12+): `PY_START`, `PY_THROW` and `PY_UNWIND` of all code, `PY_RETURN`, `PY_YIELD` and `PY_RESUME` of the program's functions alone (`Tracer.watch`)
  - Code outside the workspace: `DISABLE` on its first start → no cost for libraries afterwards, except where an exception passes through them (those two events cannot be turned off)
- Before 3.12: `sys.setprofile`, set by each thread for itself. It tells `None` both for a call that returns `None` and for one an exception ends: the instruction the frame stands at tells them apart (`_raised`), and a generator that goes on from a call (`_goes_on`). Which exception it was is not told: `x` records without a type, named from the traceback when no one catches it
- `threading.Thread.start` / `_bootstrap_inner` wrapped: thread names, parents, the workspace function calling `start()`, uncaught errors (`_invoke_excepthook`; the program's own `threading.excepthook` stays as it is). A number per thread that starts: the interpreter's identifiers are used again
- What a call costs the program is what the two callbacks do, one as it begins and one as it ends (`Tracer.callbacks`). In Python every look-up counts there (about 1 µs for both together, `test/host-perf.mjs`):
  - The calls one function makes to another are a row (`_Row`: counts, times, the callee's number and the names of its arguments), found by one look-up in the row of the function that calls. The key is the `id` of the code called: a code object itself hashes and compares by all it holds
  - An open call is a tuple: its row, the thread's clocks when it began, the call around it. A thread that the calls of another library go on in ends those inside first (`Tracer.astray`)
  - What there is to do besides counting is one number of each thread (`_Thread.extra`): events, hooks, waiting. Whoever changes any of that tells every thread (`Tracer.tell`)
  - An event is put together as text, its values too (`_VALUES`): `json.dumps` takes six times as long. Of a value only what is shown is looked at, however large it is
- Events without a lock (`Tracer.write`, `Tracer.say_begin`): each thread appends to one list, written out by whoever finds it full. With a lock taken for every event, a thread set aside while it holds it leaves the others handing the lock and the interpreter to each other at every call (4–7× slower with 4 threads, `test/threads.timing.test.ts`)
- Counts without one either, so none is shared: a thread set aside between reading a count and writing it would take back what the others counted meanwhile. Each thread has a state of its own (`_Thread`), added up at the end; an event's number is taken in one step (`itertools.count`)
- A thread that has ended: written and forgotten once another one has its identifier (`Tracer.gone`), as the interpreter may run something in it until then (the destructor of what `threading.local` held)
- The interpreter ends the program itself (`main`, `start_auto`): what `sys.exit` was given to say, an uncaught exception through `sys.excepthook` without the tracer's own frames, threads and `atexit` functions; the trace ends last, in the `atexit` function registered first
- Functions of the interpreter it replaces (`_stand_in`): bound methods, which behave as the C functions do (kept in a class, pickled, copied, asked for their signature), so libraries that use them in other ways than a call go on working
- Function ids → entities by file + definition line, then qualname, then the enclosing function (generator expressions, lambdas)
- The same functions whichever Python runs them: a comprehension is part of the function it is in, as the interpreter has it since 3.12 (before, a function of its own: no id, `Tracer.fid`); the full name (`Class.method`), which the interpreter tells since 3.11, is the analysed function's before (`EntityLocator.qualname`)
- Files and sockets (`_Io`, § 9): `open` / `io.open`, `os.open`, `os.rename` / `os.replace`, the methods of `socket.socket` and `ssl.SSLSocket`, `getaddrinfo` wrapped, counted per function, thread, operation and endpoint
  - File objects: `open` builds its layers (raw, buffered, text) from counting subclasses of `io`'s classes, and `io.FileIO` is replaced by the raw one, so `os.fdopen`, `pathlib`, `tempfile` and `shutil` files count too; only the outermost layer a call enters counts (a thread-local guard), so a text write is not counted again by the buffer below
  - Descriptor functions: `os.read` / `write` and their `p…` / `…v` forms, `sendfile`, `copy_file_range`, `splice`; a descriptor's endpoint from where it was opened, otherwise `/proc/self/fd` (a deleted temporary file: `(temporary)`)
  - Event loops: a socket call that finds nothing ready (`BlockingIOError`) leaves its function waiting on that socket, and the loop's later send or receive there counts for it; asyncio's selector transports and `StreamReader` count for the protocol method or the coroutine that asked (`act` / `unact`, with `libcg_io.so` told through `cgio_quiet` / `cgio_moved`), patched when asyncio is first imported (`_after_import`)
  - Wrappers rather than audit hooks: a hook sees a call before it happens, neither its result (bytes, the accepted peer) nor its failure
  - `libcg_io.so` preloaded (Linux, built where a C compiler is at hand): it counts every socket of the process instead, those of C extensions (database drivers, gRPC) too; the tracer starts it (`cgio_start`) and writes the function running on each thread into its slots as calls begin and end
- The program runs as it would alone: under `-W error -X dev` (every warning an error, development mode's checks on) a traced program prints the same, warns of nothing and has every function recorded, with every Python version found (`test/runtime-hygiene.test.ts` runs `test/hygiene/user.py`)

**C/C++** (`instrument.ts` + `runtime/c`)
- Sources and headers that a build may read copied byte-exact (latin1) into the extension's storage
- One statement after each function body's `{`, on the same line:

```cpp
int Router::route(const Packet& pkt) { ::cgt::scope cgt_s_(12u, this); ::cgt::arg("pkt", pkt, 1); (void)cgt_at(12u); …
```

- C: `__attribute__((cleanup))` for the exit event; headers included by C files keep the C form
- A constructor with a member initializer list: the entry moved into the first written initializer's argument (`(cgt_enter(fid, this), ::cgt::arg(…)…, (void)cgt_at(fid), <argument>)`), so the files and connections members open as they are built belong to the constructor; the body's scope then only leaves (`::cgt::scope cgt_s_(fid, this, ::cgt::entered())`); `cgt_leave` also pops frames above it that never left (an initializer that threw)
- The function's own `return e;` statements replaced on their lines (`returnEdits`), so the value is recorded on its way out:

```cpp
CGT_RETURN(0, (a + b));      // binds the value, cgt::ret, returns it as it was (a reference stays one)
CGT_RETURN_NAME(0, result);  // `return x;`: records x, then `return x;` as written (still moved or elided)
do { int cgt_r_ = (n * 2); cgt_ret_i((cgt_ll)(cgt_r_)); return cgt_r_; } while (0);  // C, the declared type
```

  - Left as written: no value (`void`, constructors), return types not spelled out (`auto`, `decltype(auto)`, a template parameter: the value may be `void`), `return {…};`, a preprocessor line inside the value; in C, types without a summary (structs by value)
  - Lambdas and local classes inside keep their own returns (`ownReturnNodes`, shared with the extractors)
- Parsed as the analysis parses them (`parseNewer`), so what is a function is the same in both; what is written into the copies is the file's own text
  - What the macros of a head stand for is looked up in the workspace (`HeadMacros`): a `constexpr` or a `static` behind one counts as if it were written there; in C, a pointer's returns are left as written when a macro of the head is not known (it may be a `const`)
  - A head with an `#if` in it: its call recorded, its arguments and return value not, as they are those of one branch
- Skipped: constexpr functions, coroutines, function-try-blocks, bodies whose `{` an `#if` chain begun before it holds
- `cg_trace.h` force-included (`-include`), no added `#include`
  - ELF: every probe called through a weak reference test (an always-inlined wrapper per probe), so a shared library with probes loaded by a program without the runtime runs untraced instead of crashing
  - The program's own flags stay, so the header and the probes add no warning to a build that has none, in every standard from C89 and C++98, under GCC's and Clang's strictest warnings (`test/runtime-hygiene.test.ts` compiles `test/hygiene/` with and without the tracer): C++ casts only where a strict build allows them, `cgt_ll` / `cgt_ull` instead of `long long`, no macro that names itself, a function without `this` entered as `::cgt::scope cgt_s_(fid)` (no `nullptr` before C++11)
- `cgt_at(fid)` after the arguments: where a hook stops the call (one load and a branch when the function has no hook)
- `cgt::arg` / `cgt::ret`: value classification with templates — numbers and strings by value, containers by size, references, pointers and `this` by address, other objects by value as `{…}`; one classification for both, written to an argument or to the return value
  - A `const char *` need not be text (a number kept in a pointer, a buffer without its 0): the system is asked page by page what can be read (`cgt_readable`); what cannot is recorded as an address
- Runtime (`cg_trace.c`)
  - Per thread a buffer, a shadow stack and the counts of the calls it made (`cgt_ts`); those of a thread that has ended serve the next one
  - The same object for every program: it does not know how many functions there are, their numbers have 24 bits (`CGT_FNS`, the last ones the calibration's)
  - Counts (`cg_count.c`): each thread's own, a row per caller → callee that it alone writes, since a count that threads share goes from one processor to the next at every call. A function's and the process's are sums of them (`cgt_sum`), made for the live picture and at the end; a thread that ends leaves its counts to `g_counted`. Their memory is the system's, not the heap's, which may be the program's own and traced
  - A line is put together where it lies in the thread's buffer (`cgt_write_at`, `cgt_say…`), without `printf`, and counts as written with its last byte
  - A thread's end (`cgt_thread_exit`): after the destructors of its data (`pthread_key_create`, `thread_local`), which are the program's calls too — in the third round of the keys' destructors, on Windows on the loader's word (`cgt_on_detach`)
  - A return value kept with the frame it belongs to until the call's exit event, which carries it (`["r", t, th, fid, value]`); its cost counted as tracer overhead
  - Whole lines appended to the trace under one mutex (a full buffer keeps the line being written)
  - On a fault (`SIGSEGV`, `SIGBUS`, `SIGFPE`, `SIGILL`, `SIGTRAP`) or `SIGABRT`: every thread's stack written before re-raising; `SIGTRAP` is a trap instruction, which a failed check runs (`__builtin_trap()` on ARM, the heap's checks on macOS on Apple silicon)
  - Windows: faults come as exceptions, seen on every thread by a filter for the whole process (`cgt_on_fault`, after the program's own handlers): the C library's `SIGSEGV`, `SIGILL` and `SIGFPE` handlers belong to the thread that set them there; a breakpoint exception (`__debugbreak()`, an `int3`) is recorded as `SIGTRAP` (it reaches the filter only with no debugger attached); the process then ends with the exception's code, as it would untraced
  - Addresses written `0x…` on every system (`CGT_PTR`; `%p` writes none with MinGW), so identities read the same
- `cg_trace_cxx.cpp`: type and `what()` of an uncaught exception
- `pthread_create` defined by the runtime
  - Weak, exported with `--dynamic-list`, real one via `dlsym(RTLD_NEXT)` (`-ldl` on Linux)
  - The program's own calls and those of loaded libraries (`std::thread`, `std::async` in libstdc++) → thread start through a trampoline
  - glibc's C11 `thrd_create` (not through `pthread_create`): a trampoline of its own
  - Trampoline: starting thread and the function on top of its shadow stack → the new thread's record
  - Without `CODE_GRAPH_TRACE`: straight pass-through
  - Static programs (no lookup of the real function): runtime built with `-DCGT_NO_INTERPOSE`, inferred parents (see Model)
- Files and sockets (`cg_io.c`, included by `cg_trace.c`; Linux, § 9)
  - The C library's socket and file functions (`connect`, `accept`, `send…`, `recv…`, `read`, `write`, `open`, `fopen`, `fwrite`, `fprintf`, `getaddrinfo` …, glibc's `__*_chk` forms) defined weak and exported with the same `--dynamic-list` (`dynamicList()` in `shims.ts`) → calls of the program and of the libraries it loads (libstdc++ streams, libcurl, database clients) pass through them
  - Each call goes on to the real function (`dlsym(RTLD_NEXT)`) with the same arguments, result and errno; what it did is counted per (function on top of the thread's shadow stack, thread, operation, endpoint) in fixed tables, written once at the end
  - A failed call's address or path is read only where the system says it can be (`cgt_io_reads`): the call may have failed for that
  - Descriptors followed from `socket` / `open` / `accept` to their endpoints, `dup` and `close` included
  - A workspace C function named like one of them (its own `send`): left out of the list (`ownStandIns`), so it stays the program's
  - Buffered streams counted where the program hands bytes over: stdio one character at a time and by format (`fputc`, `getc`, `fscanf`, `printf`, `dprintf` …) through `cgt_io_stream_begin` / `_end`, which subtract what the C library flushes or reads ahead on that descriptor later (per-descriptor credit), so `fclose` or `exit` flushing a buffer counts nothing twice
  - C++ streams (`cg_io_cxx.cpp`, included by `cg_trace_cxx.cpp`; libstdc++): the `std::ostream` / `std::istream` members and free operators (`<<`, `>>`, `write`, `put`, `get`, `getline`, `read` …) defined by their mangled names and exported with the same list (`IO_STREAM_FUNCTIONS`); a call measures its stream buffer's pending bytes before and after and counts the difference on the file's descriptor for the calling function; left out with `-static-libstdc++` and static programs (`-DCGT_NO_INTERPOSE`)
  - Event loops: a call that finds a descriptor not ready (`EAGAIN`) leaves its function waiting there; the next successful move in that direction counts for it
  - Temporary files (`O_TMPFILE`, `tmpfile`, `mkstemp`): the endpoint `<folder>/(temporary)`; descriptors 0–2 not followed
  - The same file built alone (`-DCGT_IO_STANDALONE -shared -fPIC`): `libcg_io.so`, sockets only, for Python processes

**Building it like the project does** (`buildinfo.ts`)
- Makefile: dry run with `make -nBwk` (every command of the default goal, with "Entering directory" lines)
- CMake: `compile_commands.json` plus `CMakeFiles/<target>.dir/link.txt`
- Compiler, `ar` and link commands grouped into programs: an executable link with the compile commands of its objects, archives and shared libraries the project builds itself
- Per program: per-source compile flags (`-D`, `-I`, `-std` …), link flags (`-L`, `-l`, `-Wl,…`, `-pthread`), link directory (where `make run` would start it)
- Compile check: the same flags when there is no `compile_commands.json`
- A CMake build folder configured without `compile_commands.json`: commands from its generator (Ninja `-t compdb`, or a dry run of the generated makefiles plus `link.txt`)
- Flag queries in recipes (`` `pkg-config --cflags x` ``, `$(mysql_config --cflags)`), left by make to the shell: run (`askFlags`) and put in their place (`expandFlagQueries`); only commands that print flags (`isFlagQuery`), anything else dropped

**Flags for files without a build command** (`buildflags.ts`, compile check and Run & Trace alike, C and C++)
- From the build files (`buildFileFlags`): pkg-config packages (`pkg-config`, CMake `pkg_check_modules` / `pkg_search_module`, Meson `dependency()`) and `*-config` tools run here, up to 8 at a time; include folders written out (`-I…`, `include_directories`) kept where they exist
- A header still not found (`compileFindingHeaders`): looked up on this machine, a pkg-config package whose include folders hold it (its whole `--cflags`) first, then a folder one level below a folder the compiler searches; checked again, at most 8 rounds. Units that look for the same header in the same folders look once (`Searches`)
- Still missing, in a library's header: a warning on the workspace `#include` that leads there (`placeElsewhere`) — the build gives that folder some way not read here, so it says nothing about the workspace's code. With the build's own command (`compile_commands.json`, make, CMake) nothing is looked up, and it stays an error: that build fails the same way
- The include chain the compiler prints (`parseCompilerOutput`: gcc innermost first, clang outermost first) places any error in an outside file on the workspace line that includes it
- Python has no counterpart: its check compiles each file without importing anything, so a module path the build adds cannot make a file look broken

**Build and run** (`runner.ts`; the build: `runners/cc.ts`, `runners/units.ts`)
- Sources: the program's sources when the entry file belongs to one (user's choice when several do)
- Otherwise: the translation units `main` needs (`selectUnits`)
  - Closure over call / spawn / instantiate / inherit relations: a unit brings all it defines, a header only what is used of it, as compilers leave out the rest. Of a class that is made or inherited: every method defined in a unit, and what a header defines that is there with each object (constructors, destructors, virtual methods)
  - Units with another `main` excluded
  - `compile_commands.json` flags when present
- Instrumented copy failing to compile: unit rebuilt untouched (not traced)
- Linked in the order the sources are in, whichever was compiled first: C++ makes the objects outside of functions in that order
- Link retries
  - Workspace units defining the missing symbols
  - Then the libraries that usually provide them (`guessLibraries`: OpenSSL, Boost, libm, … with `-L` for e.g. `/opt/boost-1.87/lib` when found)
  - Still missing: one line on `main`
- Compile check before any build, of what has changed since the last one
- The runtime's own parts (`runtimeparts.ts`: `cg_trace.c`, `cg_trace_cxx.cpp`; for Python `libcg_io.so`): the same for every program, so built once and kept, beside the program's units where they have to be built
  - Which of them a program needs decided at each link: a unit in C++ may be one that only a missing symbol leads to
- A program run again is built again only as far as something has changed for it (`RunInput.buildDir`: a folder for each workspace, where the extension keeps what belongs to one, on the command line in the user's cache folder)
  - The copies with probes (`TracedSources`): a copy holds while its file says the same, the workspace defines the macros in the heads of its functions as it did, and the graph gives the same answers about them. A function keeps its number while its copy stays, so a change to one file leaves the other copies as they are, and what was compiled of them
  - Copied for a unit before it is compiled: its file and all that its includes may mean, by their names. A compiler that read a file where it is, having found no copy (a macro named it), is called again with the copy there
  - The objects (`BuildCache`), as the runtime's parts
  - One build at a time in the folder (`buildFolder`): it touches a mark there every 10 s. Another one meanwhile builds in a folder of its own, all anew; a mark whose process is gone, or that was not touched for a minute, counts for nothing
  - A program built again has to be the one that would be built anew, with nothing compiled that the change is not about (`test/rebuild.test.ts`)
- What compilers made, kept between runs (`BuildCache`): the runtime's parts in the extension's folder for all workspaces, on the command line in the user's cache folder (`CODE_GRAPH_CACHE`)
  - Made again after a change of the command, the compiler (`--version`), what compilers read of the environment (`CPATH`, `SDKROOT` …) or a file that was read, system headers included: gcc and clang list them (`-MD`), and each is known by its time, size and inode
  - What another compiler makes: made anew each time
  - Each file under a name never used again, the note that tells of it written after it: right however many processes use the folder, and whenever one of them ends
  - Not noticed: a new header of the system that is found before one that was read. One of the workspace is, as a program's units say which of its files have the names that were asked for (`Compile.also`)
  - Cleared away: all but the four commands used last of each source, and what was not used for 30 days
- Run with the link's library folders (`-L`, every spelling of `-rpath`) on `LD_LIBRARY_PATH` (`DYLD_LIBRARY_PATH` on macOS)
  - Reason: `-rpath` as RUNPATH on most distributions, unused by the loader for libraries a library loads (Boost.JSON → Boost.Container)
  - Same reason: `--disable-new-dtags` added by the compiler shim to program links with an `-rpath`
- Files and sockets (Linux): `-ldl -Wl,--dynamic-list=cgt.dynlist` on program links (static programs and other systems: a note instead, `ioCaptureNote`); Python: `libcg_io.so` preloaded (`LD_PRELOAD`); `codeGraph.run.captureIo` → `CODE_GRAPH_IO`

**Project settings** (`config.ts`)
- `.codegraph.json` at the workspace root (JSON with comments), `run` and `compose` sections
- A key there over the matching VS Code setting → same values in the host (`host/project.ts`) and the CLI
- Run impossible to set up (no entry point, unreadable build, service without visibility): offer to create the file
- Starter: every key commented out, detected values (entry points, programs, compose files, services) as examples
- `schemas/codegraph.schema.json`: completion and hovers in the editor

**A build CodeGraph does not read** (`run.build` + `run.program`)
- Command run in a traced copy of the workspace (CMake-generated files dropped → fresh configure), same compiler shims as in containers
  - The files with probes are put into it without following a link that leads out of the copy (`putIntoMirror`): what lies there is the user's, or somebody else's
- Program started from the copy

**Docker Compose** (`compose.ts`)
- `docker compose config --format json`: the resolved project (all files, profiles, override file)
- Traced service: container with some of the workspace's C, C++ or Python sources, found three ways

| how | detected from | traced as |
| --- | --- | --- |
| mounted | a bind mount of the workspace or a folder in it | traced copy mounted at the same target |
| copied in | `build.context` in the workspace and a Dockerfile `COPY`/`ADD`ing (or `RUN --mount=type=bind`ing) sources | image rebuilt from the copy: in each stage `RUN`ning after seeing the sources, `COPY --from=codegraph_trace / /codegraph/`, the shim setup and `PATH` right before the first instruction that sees them (an `additional_contexts` entry); layers above kept cached |
| configured | `compose.sourcePath` / `compose.build` in `.codegraph.json` | copy mounted there / a command run before the service's own |

- Services without workspace sources (databases, proxies): run as they are
- Workspace copy (without `.git`, `node_modules`, CMake caches), probes in its C/C++ files
- Override file (JSON, read by Compose as YAML) per traced service

| key | value |
| --- | --- |
| `volumes` | copy at the workspace's mount targets (volumes merged by target), `/codegraph` |
| `image` / `build` | images built from the workspace: `codegraph-trace/<project>-<service>`, built from the copy with the traced Dockerfile |
| `entrypoint` / `command` | `/codegraph/bin/cg-run` + the service's own entrypoint and command (from the image when the compose file has none) |
| `environment` | `CODE_GRAPH_TRACE=/codegraph/trace/<service>/{host}-{pid}.jsonl`, Python roots, event cap, values, files and sockets (`CODE_GRAPH_IO`) |

- The scripts: POSIX sh for the image's own `/bin/sh` (dash, BusyBox ash …), ShellCheck-clean (`npm test`); every path quoted, since for `run.build` the folder is wherever the host keeps it (on macOS under `Application Support`)
- `cg-run`: `umask 0` (host able to delete what a root container builds), then `cg-setup`
- `cg-setup`
  - Every C/C++ compiler and Python interpreter on `PATH` (`gcc`, `g++-12`, `clang++-17`, `aarch64-linux-gnu-gcc`, `python3.12` …; not `ar`, `ccache` or `*-config`) linked to a shim in `/tmp/codegraph-bin`, first on `PATH`
  - `CC` / `CXX` by full path: wrapped too
- Compiler shim
  - Real compiler found further down `PATH` (shim folders removed → no loop through `ccache` or masquerading wrappers)
  - `-include /codegraph/rt/cg_trace.h` on every compile
  - Program link: runtime compiled once per container and appended (`-Wl,--dynamic-list` exports `cgt_*`, the thread starts and the socket and file functions; GNU ld's option, so on Linux only)
- Python
  - Shim: scripts under a source root started under the tracer, the interpreter's options and the program's arguments passed word for word
  - `PYTHONPATH` with `/codegraph/rt/py`, whose `sitecustomize` starts the tracer in every other Python process (full path, gunicorn, multiprocessing children)
  - Trace file created only once workspace code runs (a forked child's at once, see Processes)
  - `libcg_io.so` built by `cg-run` with the container's C compiler, when it has one, and preloaded; without one, the tracer's own wrappers
- Before the build: what would stop `up` (`conflictsWith`)
  - Another project's or a hand-started container holding a `container_name` or a published host port (`docker ps` ports, ranges and IPv6 included: `publishedPorts`)
  - A host process listening on a published port (`busyHostPorts`: a bind on the port, the protocol of the mapping; skipped for a remote Docker daemon, whose ports are on another machine)
- Run
  - `up`; time limit counted from the first trace file
  - Every traced container exited or limit reached → project stopped (runtime exits on a stop signal even as PID 1) and taken down
  - A service's `stop_signal`: passed to its runtimes as `CODE_GRAPH_STOP_SIGNAL`, read back with `docker inspect` for its exit code
- Service ended without a traced program: note with what to write in `.codegraph.json` (nothing compiled, no workspace Python ran); log parsed for compiler errors, container paths mapped back to the workspace

**Processes** (`cg_proc.c`, `cg_tracer.py`; `processes.ts`, `program.ts`, `merge.ts`)
- One trace file per process, beside the first (`trace.jsonl`, `trace.jsonl.1`, …; at most 1,000: `MAX_TRACES`), the same on this machine and in a container
- A forked child (`pthread_atfork`, `os.register_at_fork`; `clone` and `_Fork` stood in for)
  - Its file and first line at once: it may sleep before it calls anything, and a viewer or a stop has to know of it. Taken back when it ends, or becomes another program, with nothing to tell
  - Its time 0: the moment it was made. The calls it goes on in: the first thread record's `in`; spans of their own (`Spans.inherited`), left out of every count
  - What a traced call costs: from its parent's trace (`ppid`), measured once
  - Nothing taken from the heap or under a lock before the program runs on in it: another thread may have held either at the fork
- Ends besides `exit`: `_exit`, `_Exit`, `quick_exit`, `exec…` (where there is such a program), `daemon` stood in for (`PROCESS_FUNCTIONS` in `shims.ts`), a TLS callback on Windows (`ExitProcess`). The trace is ended as by a signal: without the heap
- The runtime's own descriptors (the trace, the live picture, the hooks' events): written without the C library's streams, numbered from 1000 (or just under the limit) so that the program gets the numbers it would get untraced, closed on `exec`, not there for the program to close or replace (`cgt_own_fd`, `cgt_make_way`; Python: `os.close`, `os.closerange`, `os.dup2`)
- A `vfork` child runs on its parent's memory: what it does to its descriptors is not written down there (`cgt_guest`)
- `runProgram` (`program.ts`): the program in a process group of its own (`taskkill`'s tree on Windows), its processes marked by a variable of their environment (`CODE_GRAPH_RUN`)
  - Over when the program has ended, its output is closed and no traced process runs any more (a trace without its last record whose process is there)
  - A stop goes to the group and to the traced processes that left it (a daemon's session); what still runs 2.5 s later is killed
- Read together (`readProcesses`): the exit of the run is its first process's, and that of what it became (the same number); a process that ended by itself before the stop was not stopped (`stoppedAt`)
- Endpoints per machine (`TraceProcess.machine`: the container, `''` here): processes on one share its addresses, loopback included

**Live** (`live.ts`)
- `CODE_GRAPH_LIVE=1`: each process keeps a picture of itself in a file beside its trace (`trace.jsonl.live`; `cgt_picture`, `Tracer.picture`)
  - Each thread's call stack, read by a thread of the runtime's own, and the calls so far, by function and by caller → callee
  - The latest one alone, written over the one before every 200 ms (later when one takes long: a twentieth of a processor at most; not at all when nothing has happened since): however long a run is followed, its trace says no more than the trace of one that is not
  - Behind the text a tab, its CRC-32 and a line end. A reader that comes in the middle of a write finds no picture with its own checksum, and looks again later; no file is renamed, as that would take a descriptor among the program's
  - The last one when the trace ends (`"end":true`), so that a process shorter than 50 ms is seen too
- `LiveTail`
  - Looks at every process every 250 ms; of the traces it reads the functions Python's say the numbers of, no more
  - Functions mapped to entities
  - An update: threads, stacks, calls since the previous one
  - Several processes: calls tagged with their process; per process its calls, calls since the previous update, threads, end state
  - `liveForProc`: one process cut out for a view of its own, fed by the host during the run
- Webview: stacks lit, those calls pulsed, busy functions labelled
- No time limit by default; Stop ends the run (`finish`, unlike `signal`, keeps the trace), replay follows
  - How a stop reaches the program (`stopWay`): `SIGTERM`; on Windows, where a process is ended before it can write anything, `CODE_GRAPH_STOP_FILE`, which both runtimes check every 50 ms on a thread of their own and then end as `SIGTERM` would (trace closed, calibration run); killed if still running 2.5 s later

**Hooks** (`hooks.ts`, `pauses.ts`; `cg_hook.c`, `cg_tracer.py` `_Control`)
- A folder shared with every traced process (`CODE_GRAPH_CONTROL`, in Compose the mounted `/codegraph/control`)
  - `control`: written whole by the viewer and renamed into place, read by each process at start (its first calls already stop) and every 50 ms after
  - `ev-<process>.jsonl`: per process, a `hello` record (language, pid, service), then `pause` and `go` records
```text
cgc 1 <seq>
hold 0|1                                              # another thread is stopped: stop at the next probe
run <n>                                               # resume: everything stopped before goes
go <process> <pause> 0|1                              # this pause goes (1: for one step)
hook <id> c <fid> <caller fid|-1> <postfix…>          # functions the instrumenter numbered (C, C++)
hook <id> py <file> <line> <name> <qual> <caller…> <postfix…>   # functions named by where they are (Python)
end
```
- Conditions in postfix (`a:name n:1.5 s:text b:1 nil len ! && || == != < <= > >= has`), decided on the arguments as the trace records them; C (`cgt_eval`), Python (`_eval`) and `evalCondition` follow the same rules, checked by one test over all three
- A stop
  - The thread waits in `cgt_at` / `Tracer.say_begin` once its arguments are in (they are kept for a hooked call even with values off)
  - `hold`: every other thread stops at its next call or return; a stopped thread writes its stack, arguments and (Python) frames
  - The clock stands still while threads are stopped (C: `cgt_now` frozen, time 0 moved on; Python: `_T0` and each thread's clocks moved on, `_Thread.shift`; `libcg_io.so` told with `cgio_shift`) → time stopped in no call's time; the end record counts it (`held`)
  - One step: that thread goes, stops at its next call (`why: step`); the others stay
  - Whether the process is stopped is decided from the pauses waiting and the control file in force, not from the threads still in them: a pause let go stops no one from then on, before its thread wakes (or the threads let go with it stop again at their next probe); one let go for a step keeps the others stopped. The viewer's `hold` leaves out pauses it let go the same way
  - The control file removed (the run ends, the view closes): every thread goes
- `PauseSession` (the workspace's thread): hooks placed on the run's functions (`placeHooks`; unplaced ones listed), events read every 50 ms into `PauseState`; `runningTimer`: the time limit counts only time running
- Linux: `PR_SET_PTRACER_ANY` at the first stop, so a debugger the editor starts may attach

**Ending the trace** (`cgt_end_begin`, `cgt_end_by`, `cgt_finish` in `cg_trace.c`; `Tracer.stop`, `Tracer.finish` in `cg_tracer.py`)
- A stop signal lands anywhere: in the middle of a probe, with the trace's or the C library's locks held, on a thread the program left the signal to. The last records need all of that (the buffers, the calibration)
- One thread ends the trace, the others keep out: C/C++ switches the probes off and gives those already in one up to 100 ms to leave it (of a thread that has not, the whole lines are kept); Python has every thread wait at its next call or return (`Tracer.held`) for the lock that the one ending the trace holds
- C/C++: the thread the signal landed on ends it unless it was inside a probe (then as it leaves the probe, `cgt_take_due`); nothing after a signal or a fault allocates or frees. Python: a thread of the tracer's own does, as the interpreter runs signal handlers inside whatever the main thread was doing, and calls no hook to calibrate with from inside another
- Then the process ends by the signal it was sent. A program that takes the signal itself keeps its handler, and the trace ends with the program
- The runtimes' own threads (live view, hooks, the stop file) block every signal but faults, so the program's signals go to its own threads as they do untraced
- Cases for every language: `test/stops.test.ts`

**Several processes** (`mergeTraces` in `merge.ts`)
- Each trace header: monotonic and wall clock at its time 0 (host clock shared by containers) → spans shifted onto one clock, re-sorted
- Threads renumbered across processes, named `<service> · <thread>`
- Object identities prefixed with the process name (same address in two processes ≠ one object)
- `procs`: each process's threads and exit (and its own addresses, from the `io` record)
- `io` records: endpoints tagged with their process, rows' functions, threads and times moved like the calls'; a container's paths under the traced code mapped to the workspace's
- Ended by a stop signal (time limit, Stop, `docker stop`): open spans ended, no failure (*How a run ended* below)

**How a run ended** (`ending.ts`, `endingOf`): one reading for every language, a process or a container, in the host, the CLI and the view
- Stop signals: `STOP_SIGNALS` (`SIGTERM`, `SIGINT`, `SIGHUP`) and a service's `stop_signal`; the runtimes handle the same list (`cgt_is_stop` in `cg_trace.c`, `STOP_SIGNALS` in `cg_tracer.py`) and record the one they received (`{"k":"stopped","sig"}`, Python's end record)
- The signal that ended the program (`endSignal`): as its runner saw it, or as an exit code says it (128 + n from a container, Windows' codes for a fault)
- In order
  - A crash a runtime recorded, a fault (`SIGSEGV`, `SIGABRT` …) or the exception that ended a Python program → **crash**, whoever stopped the run
  - Ended by a stop signal, or by itself or a `SIGKILL` after CodeGraph stopped it → **stopped** (by the user's Stop or cancel) or **timed out**
  - Ended by another signal: a fault (`FAULT_SIGNALS`) no runtime saw, as in a C extension of Python → **crash**; any other (`SIGKILL` when memory runs out, `SIGPIPE`) → **failed**, named
  - Any other code but 0 → **failed**; 0 → **ok**; not known (a process that became another program, a C/C++ child where the C library does not tell `atexit` functions the status) → **unknown**, shown as no more than ended
- Stop and cancel alike end the run by the user's word (`runner.ts` `finish`); the `x` record of a stop signal is not an exception, nor is the `KeyboardInterrupt` Python makes of `SIGINT`
- The view's flags (`endflag.ts`), the replay cards, the process list and the host's messages read the same `Ending`; no signal or exit code written anywhere else
- `processTrace`: one process cut back out for a view of its own
  - Its threads, spans, values, exceptions, call counts from its edges
  - Merged duration kept → one shared time axis
  - Play, pause, seek and speed relayed through the host → joint replay

**Model** (`RunTrace`)
- Calls → spans per thread (`t`, `end`, `parent`, `depth`) as parallel arrays
- Thread `parent` and `by` (the starting function): from the thread record
- Start unseen by the runtime (static C/C++ programs, older traces): parent inferred from the static spawn relation running in another thread at the thread's start
- Unnamed threads: named after their entry function (`rxLoop`, `txLoop #2`)
- Objects seen by several functions or threads: labelled with what the graph knows (class of `this`, declared parameter type)

**Viewer**
- `augmentGraph`: relations for calls and thread starts only the run revealed (`via: 'runtime'`: a callback, a thread started through a function pointer)
- `overlayIo` (`runio.ts`, § 9) at the end of `augmentGraph`: Outside endpoints marked with what the run did there, the run's own endpoints and `net` relations added
- `RuntimeMap`: call counts and threads lifted onto the visible blocks and wires; endpoints and `net` wires with the bytes they moved (`ioWires`)
  - One for each picture (`TraceModel.on`), from the calls summed once per pair of functions, however many threads made them
  - A focus: what the whole picture shows on the blocks and wires that are left (a function that is not in it counts nowhere)
- `TraceModel`: time queries with binary searches (calls started / ended in a window, every thread's active stack at *t*, every sighting of an object)
  - Made in one pass over the calls, however deep they are: whether a call is inside another of its function is told by the stack of its thread (`outermost`), not by going up its callers
  - What not every run is asked for (the heat, the objects' trails, what went out and came in) worked out when it is first looked at
- Replay cards (`replaycards.ts`): per process its call start times (in order) and threads' first and last moments, so a card at the playhead is a binary search; redrawn a few times a second while playing
- Swimlanes (`lanes.ts`, `lanerows.ts`, `axis.ts`), shared by the replay timeline and the live lanes: what they cost does not grow with the run
  - Only the lanes in view are drawn, on a canvas as large as the view that stays in place while they scroll; the time axis last, at its top
  - A row looks as if each call were a rectangle of its own. Wide calls are; narrow ones, of which there can be a million, are added up pixel by pixel. Of all that begin in a pixel a few are put, each for its share of them, and the next pixel's are found by a binary search
  - The selected block's calls: white, in their turn among the others; where many calls share a pixel, over those, so they are seen
  - The playhead is on a canvas of its own: a frame of a replay moves it, and draws nothing of the lanes
  - Held to it: `test/lanes.test.ts` (the same picture as with a rectangle for each call), the steps to draw a lane counted in `npm run lint` (`test/host-work.ts`), a timeline of 100,000 calls and a long live run in `test/ui/perf.mjs`
- What blocks show in a run: outline = on a thread's stack (`setActive`), filled = top of it, blink = a call starting (`Engine.blink`, not started again while it lasts); selection dimming last in `looks.ts`, so it wins over every wire state
- Replay: program time advanced by the frame's wall-clock time × speed (1× = real time; `defaultSpeed` slows a run shorter than 10 s down to last 10 s), `FlowLayer.pulse` along the projected wire of each call, and along the `net` wires of what went out and came in (`RuntimeMap.ioIn`: `IoTimes`, built once per run, a binary search per frame; an operation's calls spread over the calls of the function that made them, as the trace has only its first and last time)

## 8. Heat (time per function)

**Measured by the runtimes**, for every call past the event cap too
- Clock: the same one in every runtime, so that their traces line up: `CLOCK_MONOTONIC` on Linux, `CLOCK_UPTIME_RAW` on macOS (whose `CLOCK_MONOTONIC` counts whole microseconds), the performance counter on Windows; in Python all of them are `time.perf_counter_ns`
- Per open call: when its own time began (after its probe), its callees' own time, the probes' time inside it, the traced calls inside it
- Own time = end − start − probes inside; self = own − callees' own; total: outermost calls only (a recursion counts once)
- Per function: calls, self, total, longest and shortest call; per caller → callee: calls, time; per thread: the probes' time, and of it that for the events that are only counted, not written
- C/C++: argument probes (`cgt_arg_*`) counted as probe time; CPU time sampled every 5 ms per thread (`pthread_getcpuclockid`, Linux) and given to the function on top of its shadow stack, skipped while the thread is inside a probe
- Python: each thread has a clock that stands still in the callbacks (`_Thread.run`); what a call took is the difference between its end and its beginning, the calls inside it told by their number (`_Thread.over`)
  - CPU time = own time less what the function waited. To read the thread's CPU clock takes half as long as all else a callback does, so it is read only after 10 µs without a call (`_LONG`: a wait worth telling is such a stretch) and once every 1 ms; a shorter wait counts as work
- Calls still open at the end (a stopped server, a blocked thread; C: also a thread ending in one): closed at the end time
- Calibration, once, after the run's end time is taken (the same in both runtimes)
  - A function that takes an argument and returns it, as most do, probed as the program's functions are (argument and return value probes included), in a loop with probes and without: its calls' own time = what tracing adds inside a callee, the loop's own time less the plain loop's = what it adds in all
  - Twice: the calls' events not written, then written (Python: to a scratch list; C/C++: to the thread's buffer, dropped after), as the program's first calls are: encoding and writing events cools caches and records the values; the calibration's calls do the same work on tables of their own
  - The two take turns, the first turn only warms up; best of the others; its own probes and CPU time left out of the run
  - Six turns of some hundred calls each, over in a few milliseconds, as a small program is
  - C/C++: the calibration's function, probed and plain, is compiled as the program's own functions are (`calibration` in `instrument.ts`): appended on one line after the last line of the file with `main` (every line keeps its number), registered with `cgt_cal_set` by a constructor before `main` runs. At `-O0` the C++ wrappers of the probes (`cgt::scope`, `cgt::arg`, `cgt::ret`) are calls of their own, which a calibration built with the runtime (`-O2`) would not count. A program whose `main` was not instrumented (a library's test driver outside the workspace) is calibrated with the runtime's own pair

**Taken out in the viewer** (`readProfile` in `trace.ts`)
- A function loses `in` per call and `all − in` per call it made; a total loses `in` and then `all` per traced call inside; written calls (`written` per function and per caller → callee) with their own pair
- The calibration tells what a call costs after the run, on a CPU of its own and with warm caches. In the run it was longer: a processor goes faster at one moment and slower at the next (by half as much again where others share it), a large program leaves the tracer colder caches, and on a busy machine every call waits its turn for a CPU. So the cost is multiplied by two factors, both measured in the run (thread rows `[id, cpu, probes, run, wait, counted, spent]`)
  - `paceOf` (`TraceProfile.pace`): most of what a call costs the probes time themselves, and an event they only count is the same work each time. What these took in the run on average (`spent` / `counted`) over what one takes in the calibration (the fifth number of `cal`)
    - Left out of `spent`: written events, values and hooks, and events that took over 10 µs, in which the thread waited or the whole process stood still (Python: or a function was seen for the first time)
    - Under 10,000 such events (a short run, all of it written): as calibrated, or less where a call was shorter than the calibration's, as the machine then ran slower while calibrating (half at least)
  - `busyStretch` (`TraceProfile.stretch`): per thread (run + wait) / run, weighed by its calls; its time running and waiting for a CPU from the scheduler (Linux `/proc/self/task/<tid>/schedstat`), taken at its start and its end by both runtimes. 1 on an idle machine and off Linux. CPU time does not lose this part: a wait for a CPU is not CPU time
  - How far this gets, in programs whose time without the tracer is known (ms: true, shown, shown with the calibration alone): 2,000,000 calls that do next to nothing in C 5, 6, 26; 3,000 functions of C called at random 41, 49, 94; a search tree in Python 29, 38, 64
- CPU time loses as much as self time, never more than self time
- Per thread: its probes' time plus the calibrated cost of its calls → the run's length without the tracer (its longest thread)

**Model** (`heat.ts`)
- `self`, `total`, `cpu` per function, `wait = self − cpu`; shares of the run without the tracer
- Levels: fixed shares (`HEAT_LEVELS` 1%, 3%, 10%, 25%, 50%), not relative to the hottest function
- `hotPaths`: from each thread start, the callee taking the most time while it outweighs the function's own time
- No profile (older traces): self and total from the recorded spans, marked not exact

**On the circuit** (`buildHeatOverlay`)
- Blocks and containers: the self or CPU time of their functions; total: the calls coming in from outside (calls between their own functions would count twice), then wires carry their calls' time
- Mostly waiting (CPU under half of self): drawn cool; CPU / waiting bar along a hot block's top edge

## 9. Outside (what a program talks to)

**Found per file** (`extract/net-cpp.ts`, `extract/net-python.ts`)
- A second walk of the syntax tree the extractor parsed, looking only at calls by the APIs' names: the rest of the extraction untouched
- APIs in tables beside each scanner (`net-cpp-apis.ts`, `net-python-apis.ts`: `SOCKET_API`, `ADDR_API`, `FILE_OPEN`, `HANDLE_IO`, `ASIO_FN`, `HANDLE_METHOD`, `FN_API`, `METHOD_API`), keyed by names from the code: made with `table()` and read with `lookup()` (*Tables keyed by names from the code*, § 10)
  - Libraries by the same categories in every language (RPC, message queues, databases, HTTP, other protocols, file copies): a row each, no code of their own — C/C++ `LIB_FN` (functions) and `LIB_CLASSES` (a class: what constructing one does, what its methods do, whether it is a socket); Python `FN_API` (functions and classes) and `OBJECT_API` (methods of what a library function returns: `zmq.Context().socket`, an asyncio loop)
  - A library's protocol as `NetProto` (`grpc`, `zmq`, `mysql` …); its address as a host and port, a URL, a `host:port` target or a connection string, read by `urls.ts` (`parseUrl`; URL schemes and default ports in `SCHEMES`; databases a library is told to use by name in `BACKENDS`, kept on the call as `RawBoundary.scheme`; a database kept in a file, `dbFilePath`, becomes a file endpoint)
  - C/C++ socket calls checked by argument count: a program's own `connect(x)` is not one, nor `std::bind(f, a, b)`
  - Python calls through the file's imports and aliases; methods only on a known socket, session, app or file
  - C++: locals by their declared type (`tcp::socket s(io)`, `tcp::acceptor a(io, tcp::endpoint(tcp::v4(), port))`, `std::ifstream in(path)`), also when the grammar reads the line as a function declaration (`T x(a, f(b))`, `ctorItems`); Asio's distinctive methods (`async_read_some`, `send_to` …) make their object a socket, the generic ones (`connect`, `read`, `open` …) count on an object known to be one
- `RawBoundary` per call
  - Role: `socket`, `connect`, `listen`, `accept`, `send`, `recv`, `request`, `route`, `address`, `adopt` (a handle handed over inside a function: a member set from a parameter, a stream made over a socket, the function's result), `open` (a file, with its `path` and `mode`), `read` / `write` (through a handle that may be a file or a socket)
  - The socket it acts on and the one it makes (`SockRef`: a parameter, a local, a member path, a file variable), the protocol when the call tells it
  - Host, port or URL as an `AddrExpr`: the value when written; otherwise what decides it — an environment variable and its default, `argv[i]`, an option (`argparse`) and its default, a configuration key and its default, a parameter, a member, a constant's name — followed back through the function's own assignments (`via`), each the last one before the use by position; a value built from `parts` (`join`: as written, as a path, or `+` of unknown types) or what a program function returns (`ret`), resolved once linked
- `RawReturn`: what a function returns when it can be an address or a path (a value, or a pair's host and port), for the functions using it
- `RawConstant`: file-level constants (`#define`, `const`, module assignments), looked up by name across files
- `RawPass`: arguments whose origin the function tells (an address handed on may end in a `connect` elsewhere)

**Resolved across files** (`outside/`, called by `link/index.ts` once the calls are linked)
- Sockets and files by identity (`P|fn|i` a parameter, `L|fn|name` a local, `M|class|member`, `G|file|name`), flowing through call and thread arguments, members set from parameters and the constructors reached by `instantiate`
  - Followed as they become known (`HandOvers.learn`): a place that holds a handle → the calls of the functions that can name it, and those to the functions that can return it; what else a program calls is not looked at
  - Also by type: parameters and members whose declared type is a socket or a file (`DECLARED_TYPES`, a row per family: `cppHandleType`, `pyHandleType` beside the scanners)
  - Inside a function too: `adopt` hand-overs (a stream made over a socket, a move into another name, `return`), found by `handOver` in the scanners; Python's wrappers in `HANDLE_WRAP`
  - What a function returns (`Results`): the variable taking it (`CallSite.into`, read by every extractor) holds what the function's `return` hands back; a returned parameter is that call's own argument, so callers do not mix
  - Library objects whose type is declared in another file (`RawObjectCall`, `objectSites`): the call kept with its arguments when its name is one of a library class, made a `RawBoundary` once the member's or parameter's declared type says so
  - `findLocalBinds`: a bind on a socket nothing listens or accepts on, that connects or asks for port 0: no server
- An accepted connection: the listening socket's endpoint (an acceptor without an address: one decided at run time, shared with what it accepts)
- A connect without an address of its own: the one a function it calls makes, or one a caller up to three calls away resolved (Asio's `resolve` in `main`, the endpoints handed down), or another method of its class
- A read or a write: to the endpoints its handle is tied to; on a socket tied to none, one decided at run time; nothing otherwise (a standard stream)
- Addresses: a parameter followed to the calls giving it, a member to the constructor calls setting it; every step kept (`AddrStep`) for the details panel
  - An environment variable: the value the compose services give it (`composeenv.ts`: the compose files read without Docker, a small YAML reader for what they use; `environment:`, `env_file:`, `.env`), passed by `analyze.ts` as `LinkOptions.composeEnv`; one value for all services replaces the code's default
- `Endpoint` per role, protocol and address, or per socket when nothing tells the address; a file per path (or per handle); `conf`: `known` (all written), `likely` (a default an environment variable, an argument or a configuration key may change), `unknown`; a file's `access`: read, written or both
- Wires: `net` relations function → endpoint (connect, send, request, write) and endpoint → function (listen, accept, recv, read, routes, handlers), one per pair, its sites naming the APIs
- `CodeGraph.outside` → in the view, the container `net:outside` with one child per endpoint (`projection.ts`)
  - Placed last (`layout/sheet.ts` `AT_END`); wires coming in from it laid out the other way round, so they run straight across instead of around the circuit, and drawn back in their own direction (`INWARD`)

**Confirmed by a run** (`runio.ts`, pure: the host, the CLI and the viewer alike)
- Recorded by the runtimes (§ 7): `cg_io.c` for C/C++, `_Io` for Python, the same `io` record
  - Endpoint: `kind` (tcp, udp, unix, file), `role` (client, server, file), `addr` (the address reached, where it serves, the path), `host` (the name a client looked up), `local` / `peer` (ips), a file's `mode`
  - Row: function, thread, operation (`connect`, `listen`, `accept`, `send`, `recv`, `open`, `read`, `write`), endpoint, calls, bytes, first and last time, failures
- `runEndpoints`: the trace's endpoints gathered as shown (a client per address and name, a server per process and port, a file per path), files of the system and the interpreter left out (`SYSTEM_FILE`)
- `exchangesOf` (`ioflow.ts`): which function received what another one sent, by the place of the bytes in the connection
  - Recorded (`conns`, `flow`): each connection with its own address, the other end's, the bytes out and in when it was first seen (a forked child's: its parent's so far), what is counted decrypted or cut short, and the function that opened it; per connection and direction, in order, a row for each function and thread that moved bytes: calls, bytes, first and last time. Moves of the same function next to each other are one row, unless 1 ms apart while the table (65,536 rows) is less than half full
  - A client's connection and a server's with each other's addresses are the two ends of one (opened again with the same ports: the first with the first); the rows of the two are laid side by side, byte for byte. Clocks are not compared
  - Not told, so left to `runLinks` and marked `likely`: an end not traced or behind a proxy, one side counted decrypted and the other not, two processes of one end writing at once, rows past the table, datagrams when not as many arrived as were sent. Datagrams that all arrived are paired in order, `likely` too (they may overtake each other)
- `runLinks`: a client's connection paired with the server that took it — the address it reached among the server process's own (`ips`, its endpoints' addresses), its Compose service or container name, loopback only within one container, a unix socket by path
- `overlayIo`
  - Each run endpoint matched to the code's (`matchStatic`): the same role, then the address (`addrFit`) and the functions using it — the same address first; an address the code leaves to run time, or a default the run changed, only when the same function uses it; port 0 (any the system gives) fits every port. Matches given out best first; an endpoint whose address the code does not tell takes one address of the run (`run.label`, shown in place of its `?` in a block sized for one, `TNode.widest`, so the picture does not move)
  - Not matched, or another address where the code tells none: an endpoint of the run's own (`net:run:N`, `run.only`)
  - A function ↔ endpoint pair the code does not have, and the function that sent → the function that received, both ways (`exchangesOf`; for bytes it does not tell, every sender of a paired connection → every receiver, by their totals): a `net` relation `via: 'runtime'`
- `ioWires`: the pairs the run used, with calls and bytes, for the view (lit, as thick as their bytes); `ioMoves`: the same pairs per thread with their first and last time, for the replay; `ioSummary`: the CLI's `talked to:` line
- Turned off by `CODE_GRAPH_IO=0` (`codeGraph.run.captureIo`, CLI `--no-io`); `CODE_GRAPH_VALUES=0` leaves the addresses and paths out

## 10. Adding a language

**The table of languages** (`src/shared/langs.ts`)
- A row per language: its name, the endings of its files, its names in VS Code, the separator of its qualified names, the object its methods run on, how a call names its arguments, what a function says that gives nothing back, how it writes a declaration, where the view groups what is in no scope
- A row per family: the languages whose code calls each other's as its own (C and C++), or one language alone. A family has one scope of names, one build, one compile check and one tracer
- Code asks the row of the thing at hand — a file's language, a function's, a process's — and never decides by a language's name or a file's ending (lint rules `codegraph/lang-branch`, `codegraph/file-ending`): a language added here is right there at once
- What one module alone needs to know is in a table of that module (`Record<Lang, …>`, `Record<Family, …>`), which the compiler makes complete

**1. Its row** in `TABLE`, and one in `FAMILY_TABLE` for a family of its own

**2. The tables that take a row for it**: `npm run typecheck` names each one still without it

| table | file | a row for | what it says |
| --- | --- | --- | --- |
| `READERS` | `src/core/analysis/extract/index.ts` | each language | how its files are read: its tree-sitter grammar (its `.wasm` copied by `scripts/build.mjs`); its extractor (`extract/<lang>.ts`: `RawEntity`, `RawCall`, imports); its scanner of the network edge (`extract/net-<lang>.ts`: socket, HTTP, server and file APIs as `RawBoundary`, `RawConstant`, `RawPass`, with the roles and address forms of the others) |
| `NEWER_SYNTAX` | `src/core/analysis/extract/newer-syntax.ts` | each language | what its grammar does not know, or nothing; cases in `test/newer-syntax.test.ts`, those of C and C++ declarations in `test/declarations.test.ts` |
| `LEXIS` | `src/core/source/lexical.ts` | each language | its comments, text literals, statements and `return` words |
| `GRAMMARS` | `src/core/source/highlight.ts` | each language | the grammar that colours it in the source previews |
| `rules` | `src/core/analysis/link/index.ts` | each family | what its names mean: scopes, includes or imports, the target of a call (`FamilyRules` in `rules.ts`) |
| `DECLARED_TYPES` | `src/core/analysis/outside/index.ts` | each family | which declared types are sockets, files or a library's classes |
| `CHECKERS` | `src/core/verify/checks.ts` | each family | how its files are checked (`Checker` in `checkers/checker.ts`) |
| `LAUNCHERS` | `src/core/runtime/runner.ts` | each family | which programs a workspace has, and one of them made ready to run under its tracer (`Launcher` in `runners/launcher.ts`) |
| `PARTS` | `src/core/runtime/shims.ts` | each family | what a container needs to trace it: the runtime's files, the commands to stand in for |
| `ENTRY` | `src/host/run.ts` | each family | what Run & Trace can start, in words |
| `SERVERS` | `src/host/langserver.ts` | each family | the extensions with a language server for it, only to tell the user what to install |
| `DEBUGGERS` | `src/host/hooks.ts` | each family | the debuggers that attach to its stopped programs, or none |
| `COMPILED_AS` | `src/core/verify/compiler.ts` | each C/C++ language | its compiler, `-x` and standard |
| `BUILT_AS_C` | `src/core/runtime/tracedsources.ts` | each C/C++ language | which form its probes take |
| `LINKED` | `src/core/runtime/runners/cc.ts` | each C/C++ language | what links its programs |
| `BARE_SYMBOL` | `src/core/runtime/shims.ts` | each C/C++ language | which functions the linker knows by their bare name |
| `TOOL` | `test/toolchain.ts` | each language | what builds or runs its programs (a field of `Toolchain`, found by `detectToolchain`) |
| `programs` | `test/general.test.ts` | each language | the small programs behind the tests that hold for every language |
| `CASES` | `test/lexical.test.ts` | each language | its comments and literals taken apart |
| `RENAMED` | `test/ids.test.ts` | each language | a file of it renamed |
| `WRITTEN` | `test/langs.test.ts` | each language | a function and a member as the view writes them |
| `TRACED` | `test/golden.test.ts` | each language | its examples whose run is the same every time |
| `PROGRAMS` | `test/preproc.test.ts` | each C/C++ language | programs whose configuration the preprocessor chooses |
| `WRITERS` | `test/programs.ts` | each language | a made-up program of any size, to count and time what the analysis does with it |
| `STARTS` | `test/programs.ts` | each language | the file such a program starts in when it is to be run |
| `TALKERS` | `test/programs.ts` | each language | what a module of such a program has that opens a connection and a file and hands them on |
| `ALIKE` | `test/programs.ts` | each language | a small program whose files and functions are named as in every other one |
| `GUESSED` | `test/programs.ts` | each language | a call whose target can only be guessed, and what a language server would say of it |
| `LOOPS` | `test/programs.ts` | each language | a program that says what a call costs it, to time the tracers with |
| `CROWDS` | `test/programs.ts` | each language | the same with several threads that call one function at once |
| `ODD_TEXTS` | `test/trace.test.ts` | each language | a program that says a long text, and bytes that are no characters |
| `MESSAGES` | `test/programs.ts` | each language | the same for a message sent and received |
| `ADDS` | `test/programs.ts` | each language | a program that adds a few numbers, and one that fails or goes on until it is ended |
| `TALKING` | `test/ioflow.test.ts` | each language | two functions that send and two that receive over one connection |
| `FORKING` | `test/ioflow.test.ts` | each language | a server that forks and goes on with one connection in its child |
| `ANYWHERE` | `test/ioflow.test.ts` | each language | whether its sockets are recorded on other systems than Linux |
| `ONE_MORE` | `test/disk.ts` | each language | a function with a mistake that a compile check finds, and without |
| `INSTALLED` | `test/extension.test.ts` | each family | one of the extensions `SERVERS` names, installed in a test |
| `THREADS` | `test/trace.test.ts` | each language | a program whose threads run at the same time, one after another and past its end |
| `UNIT` | `test/buildflags.test.ts` | each C/C++ language | a program over a library's header, and its compiler in a build script |
| `BUILDS` | `test/runtime-hygiene.test.ts` | each C/C++ language | its compilers, standards and strictest warnings, under which the tracer adds none (`test/hygiene/user.<ending>`) |

- `test/newlang.test.ts` keeps this list true: a pretend language goes into a copy of the sources, and what the compiler then names is compared with it

**3. What `npm test` finds missing**
- `examples/<language>/`: the feature folders the other languages have, each with its README checklist, and a program that looks like real code, all listed in `examples/README.md` and `README.ko.md` (`test/examples.test.ts`); the snapshots (`UPDATE_GOLDEN=1 npm test`)
- The menus of VS Code: `resourceExtname` and `editorLangId` in `package.json` (`test/langs.test.ts`)
- The texts that name the languages: Marketplace description, settings, messages, README with its badges and its table of what works (`test/strings.test.ts`)
- The issue forms that ask for the language, `.github/ISSUE_TEMPLATE/` (`test/docs.test.ts`)

**4. What holds for every language**: a block for the new one in each of these tests
- Outside: `test/outside.test.ts`
- A tracer writing the trace format of § 7, its files and sockets as the `io` record (same endpoint fields and operations as `cg_io.c` and `_Io`), so a run confirms Outside the same way: `test/runio.test.ts`
- Stop signals: the list of `STOP_SIGNALS` (`ending.ts`) plus `CODE_GRAPH_STOP_SIGNAL`, handled as a stop and recorded (§ 7 *How a run ended*); `CODE_GRAPH_STOP_FILE` watched every 50 ms and handled as `SIGTERM` (Windows): `test/general.test.ts`
- The end of a run: the program ends as it does alone, and the trace is whole and says how, whatever the threads were doing (§ 7 *Ending the trace*): `test/unchanged.test.ts`, `test/stops.test.ts`
- Hooks: the process stopped while a pause not let go (or let go for a step) waits, decided from the control file in force (§ 7 *Hooks*): `test/hooks.test.ts`
- Heat: each thread's scheduler time (run, wait) at its start and end in the thread rows, so `busyStretch` applies (§ 8)
- The rules below: `test/analyzer.test.ts`

- Rules shared by every extractor (same behaviour in every language)
  - A call anywhere in a function body, a `return` included: a call of that function
    - `return g();`, `return ok ? g() : h();`, `return a().b();`, the language's own forms (`return await g()`, `yield from g()`, `co_return g();`)
    - Calls inside a lambda: counted for the function writing the lambda
  - Where a call's value goes (`into`): the same in every language — a declaration or an assignment storing it (a member or an unpacking target included), `return` when it is handed straight back, nothing when it is used inside an expression
    - `intoOf` given the language's node types (`IntoRules`)
    - A block for the new language in the test *where the value of a call goes (every language)* in `test/analyzer.test.ts`
  - Named arguments (Python keywords): bound by name in `bindArgs` (`pins.ts`)
  - A function's `rets`: its own only
    - `ownReturns` given the language's return statements and the nodes starting another function (lambdas, nested functions, local classes)
    - No `return`: `[]`
    - A block for the new language in the test *return statements (every language)* in `test/analyzer.test.ts`
  - Library APIs (threads, tasks, object creation): recognised by meaning, not spelling
    - Through the language's imports, `use` / `using` declarations and aliases (`CppNames` for C/C++, import names in `python.ts`)
    - A block for the new language in the test *threads started through every spelling of the API (every language)*
  - Definitions with their column (`RawEntity.col`): two on one line stay apart
  - A guess (a name read two ways, a call with several candidates): asked as a question (`CodeGraph.questions`) rather than settled by one more special case

**Tables keyed by names from the code** (`src/shared/table.ts`)
- A plain object answers names it never stored: `constructor`, `toString`, `__proto__` (a field, a function, an environment variable named so)
- Tables whose keys come from the code read (APIs, fields, imported names, YAML maps): made with `table()` (no prototype), read with `lookup()` (its own entries only); a `Map` where the table changes often
- Cases: fields and names called `constructor` / `__proto__` in every language (`test/general.test.ts`)
- Kept by the lint rule `codegraph/name-table` (`scripts/lint/rules/name-table.mjs`): a plain object read or written under a name from data

**Tests that compare a traced program with an untraced one** (`test/unchanged.test.ts`, `test/runtime-hygiene.test.ts`)
- The same output, exit code and signal, with what a tracer puts in a program's way: its arguments, the functions it stands in for, failing calls, every way to end, strict builds
- A program that tracing changes: a case there, in every language that can do it

**Tests that time things** (`*.timing.test.ts`)
- Run alone after the others (`scripts/test.mjs`, one at a time): the machine's other tests are not their load
- Bounds scaled by the run's own `stretch` (§ 8), no retry or skip
