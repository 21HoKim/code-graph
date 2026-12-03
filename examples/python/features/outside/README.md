# Python · outside

At the **Function** level, the block **Outside** at the edge of the circuit holds what the program talks to beyond
itself, found in its code.

- [ ] `10.0.0.7:9000`: `Peer.__init__` connects there, `Peer.ask` sends and receives on `self.sock`; the host is the default of the `--peer` option
- [ ] `api.example.com:443` (HTTPS): `fetch_items` requests it; `$API_URL` may change it
- [ ] `*:8080`: `serve` listens; `handle`, given each accepted connection, receives and answers
- [ ] `items.json`: `save` writes it (the path from `main`)
- [ ] Click an endpoint: its address and where each part of it comes from, with links to the code
- [ ] The wires to the outside are dashed green: **Wires ▾ → talks outside** hides them
