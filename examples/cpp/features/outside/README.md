# C++ · outside

At the **Function** level, the block **Outside** at the edge of the circuit holds what the program talks to beyond
itself, found in its code.

- [ ] `192.168.1.20:7100` (UDP): `Client::open` connects there — the host from the call in `main`, the port `kPort`; `Client::ping` sends on the same member socket
- [ ] `*:$LISTEN_PORT`: decided at run time (dashed border); `Server::run` listens, and `Server::handle`, started in a thread for each connection, receives
- [ ] `server.log`: the `Server` constructor opens it to append (the path from `main`), `Server::handle` writes each connection to it; `greeting.txt`: `main` reads what the client sends
- [ ] Click an endpoint: its address and where each part of it comes from, with links to the code
- [ ] The wires to the outside are dashed green: **Wires ▾ → talks outside** hides them
