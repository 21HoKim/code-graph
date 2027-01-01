# C · heat

Press **▶ Run & Trace**, then **♨ Heat** once it has ended.

- [ ] `checksum` glows red: about half the run, on the CPU (the bar along its top edge solid)
- [ ] `read_input` and `log_writer` are blue: their time is spent waiting (a sleep, a condition)
- [ ] `normalize`, called a million times, stays cool (a faint tint at most): the tracer's own cost is taken out of every call
- [ ] Heat panel: `log_writer` waited through the whole run, `checksum` computed for half of it; **CPU** puts `checksum` first
- [ ] **Where the time goes**: from `main` to `checksum`
- [ ] **Total**: the wire from `main` to `checksum` glows
- [ ] Click `checksum`: its time, CPU and waiting, called by `main`
