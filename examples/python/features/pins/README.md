# Python · pins

At the **Function** level, click `Cart.total` and press **P** (or **⊞ Pins** in its details, or the **⊞** on the
block's top edge).

- [ ] Input pins on the left: `self: Cart`, `discount: float`; the output pin `→ float` on the right
- [ ] A row per call, in the order they are made: `valid(item = item) → bool → ok`, `line_total(item = item, discount = discount) → float → total`
- [ ] The wire to each callee leaves from the pin at the end of its row
- [ ] Pins on `main` too: `Cart(owner = "ana") → Cart → cart`; both calls of `Cart.add` joined to one wire, the second with its arguments by keyword
- [ ] **▶ Run & Trace**, then click in the timeline: the arguments of that moment's call on the input pins, the value returned on the output pin
- [ ] **⊟** on the block (or **P** again) folds the pins
