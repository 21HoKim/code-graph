# C · outside

At the **Function** level, the block **Outside** at the edge of the circuit holds what the programs talk to beyond
themselves, found in their code.

- [ ] `10.0.0.5:7000`: `open_link` connects there, `say` sends and `hear` receives on the same socket (a file variable)
- [ ] Click it: the host is `$PEER_HOST`, or `10.0.0.5` when it is not set (followed from `main` into `open_link`); the port is `SERVER_PORT` from `net.h`
- [ ] `*:7000`: `main` of the server listens on every address; `serve_client`, given each accepted connection, receives and answers
- [ ] `127.0.0.1:5140` (UDP): `report` sends a datagram there
- [ ] `greeting.txt`: the client's `main` reads it; `connections.log` (`LOG_FILE` in `net.h`): `serve_client` opens it to append, `note`, given the open file, writes it
- [ ] The wires to the outside are dashed green: **Wires ▾ → talks outside** hides them
