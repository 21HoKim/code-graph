"""What a function takes and gives back, call by call: at the Function level, select `Cart.total` and press P."""
from dataclasses import dataclass


@dataclass
class Item:
    name: str
    qty: int
    price: float


def valid(item: Item) -> bool:
    return item.qty > 0 and bool(item.name)


def line_total(item: Item, discount: float = 0.0) -> float:
    return item.qty * item.price * (1.0 - discount)


class Cart:
    def __init__(self, owner: str):
        self.owner = owner
        self.items = []

    def add(self, name: str, qty: int, price: float) -> None:
        self.items.append(Item(name, qty, price))

    def total(self, discount: float = 0.0) -> float:
        total = 0.0
        for item in self.items:
            ok = valid(item)  # the result goes to `ok`
            if ok:
                total += line_total(item, discount=discount)
        return total


def with_tax(amount: float) -> float:
    return amount * 1.1


def main() -> None:
    cart = Cart("ana")
    cart.add("tea", 3, 2.5)
    cart.add("cake", qty=1, price=4.0)  # the same callee twice: two rows, one wire; arguments by keyword
    t = cart.total(discount=0.1)
    print(f"{with_tax(t):.2f}")


if __name__ == "__main__":
    main()
