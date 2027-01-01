# C · pins

At the **Function** level, click `total` and press **P** (or **⊞ Pins** in its details, or the **⊞** on the block's
top edge).

- [ ] Input pins on the left: `orders: const struct order*`, `n: int`, `discount: double`; the output pin `→ double` on the right
- [ ] A row per call, in the order they are made: `valid(o = &orders[i]) → bool → ok`, `line_total(o = &orders[i], discount = discount) → double → sum`
- [ ] The wire to each callee leaves from the pin at the end of its row
- [ ] Pins on `main` too: both calls of `total` listed (`→ t`, `→ full`), joined to one wire; `with_tax(amount = t)` keeps nothing
- [ ] **▶ Run & Trace**, then click in the timeline: the arguments of that moment's call on the input pins, the value returned on the output pin once it has returned
- [ ] **⊟** on the block (or **P** again) folds the pins
