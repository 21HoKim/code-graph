# Roadmap

- Possible next steps for CodeGraph — no promises, no dates
- Released work: [changelog](../CHANGELOG.md), [VERSIONING](VERSIONING.md)
- Ideas and requests: welcome as issues

## Seeing more of a function

- **Pins, further**
  - Between two blocks with pins, each argument wired to its parameter's pin
  - A class type on a pin leading to its class
- **Members from configuration**
  - A value read from a configuration file followed to the member chain it ends up in
  - Types the analysis can only guess (`auto`, templates) marked as guesses

## Between programs

- **Messages between processes, as they happen**: each `send` in one container paired with the `recv` that took it in another, the hop drawn in the replay at its moment (a run already pairs the connection: a wire from the function that sent to the one that received, with its totals)
- **Kubernetes pods** and dev containers, with the same wrappers as Compose

## Runtime

- **Stop on a wire**: program paused when a call goes along a chosen wire, optionally only under a condition on its values
- **More of the system**: what starts a process (`fork`, `exec`, `posix_spawn`), pipes and signals drawn beside the files and sockets a run records already; files and sockets of C/C++ programs on macOS and Windows; io_uring
  - Shown on the blocks that made them
  - Traced libraries chosen in `.codegraph.json`
- **Follow a value**: one value (a request id, a key) tracked through every function and thread it passes, as a fingerprint rather than the value itself
- **Data volume**: memory per block as heat; the size of what each call passes, on its wire (wires to *Outside* show their bytes already)
- **Locks and waiting**: mutex, lock, condition and queue waits, contention between threads
- **Attach without rebuilding** (Linux uprobes) and **coverage** of the lines that ran

## Precision

- **Language-server confirmation**: call hierarchies from clangd, the Microsoft C/C++ extension or Pylance; confirmed `guess` / `likely` wires upgraded to `exact`
- **Virtual dispatch fan-out**: optional dashed wires from a virtual method to every override
- **Callbacks and function pointers** as a relation of their own (`signal(SIGINT, onSignal)`, registration tables)
- **Macros**: defines of `compile_commands.json` honoured in `#if` branches

## More languages and places

- **JavaScript / TypeScript, Go, Rust**
  - An extractor per language with the same rules as the others (*Adding a language* in [ARCHITECTURE](ARCHITECTURE.md))
  - A tracer per runtime
- **A standalone viewer** in the browser, later plugins for other IDEs
