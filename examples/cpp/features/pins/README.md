# C++ · pins

At the **Function** level, click `Cart::total` and press **P** (or **⊞ Pins** in its details, or the **⊞** on the
block's top edge).

- [ ] Input pins on the left: `this: Cart*`, `discount: double`; the output pin `→ double` on the right
- [ ] A row per call, in the order they are made: `valid(it = it) → bool → ok`, `lineTotal(it = it, discount = discount) → double → sum`
- [ ] The wire to each callee leaves from the pin at the end of its row
- [ ] Pins on `main` too: both calls of `Cart::add` listed with their arguments, joined to one wire; `total(discount = 0.1) → double → t`
- [ ] **▶ Run & Trace**, then click in the timeline: the object and the arguments of that moment's call on the input pins, the value returned on the output pin once it has returned
- [ ] **⊟** on the block (or **P** again) folds the pins
