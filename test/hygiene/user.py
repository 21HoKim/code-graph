"""A user's program for test/runtime-hygiene.test.ts: every kind of argument and return value the Python tracer
summarises, methods of every kind, threads, a generator, a coroutine, an exception caught, a file and a socket.
It runs without a warning under `python -W error -X dev` (Python 3.8 on), and must run the same traced."""

import asyncio
import os
import socket
import tempfile
import threading
from dataclasses import dataclass


@dataclass
class Customer:
    name: str
    visits: int = 0

    def visit(self, times: int = 1) -> "Customer":
        self.visits += times
        return self


class Ledger:
    def __init__(self) -> None:
        self.rows = {}

    def add(self, key, *values, **notes):
        self.rows[key] = (values, notes)
        return len(self.rows)

    @property
    def size(self):
        return len(self.rows)

    @staticmethod
    def blank():
        return None

    @classmethod
    def named(cls, name):
        ledger = cls()
        ledger.add(name, 1, 2, note="first")
        return ledger


def twice(n: int) -> int:
    return 2 * n


def ratio(a: float, b: float) -> float:
    return a / b


def busy(load: float) -> bool:
    return load > 0.5


def label(on: bool) -> str:
    return "on" if on else "off"


def raw(text: str) -> bytes:
    return text.encode()


def pairs(items):
    return dict(items)


def evens(limit):
    for i in range(limit):
        if i % 2 == 0:
            yield i


async def later(value):
    await asyncio.sleep(0)
    return value


def checked(value):
    try:
        if value < 0:
            raise ValueError("negative")
        return value
    except ValueError as e:
        return str(e)


def worker(results, index):
    results[index] = twice(index)


def notes(folder):
    path = os.path.join(folder, "notes.txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write("first line\n")
    with open(path, encoding="utf-8") as f:
        return f.read().strip()


def talk():
    a, b = socket.socketpair()
    with a, b:
        a.sendall(b"ping")
        return b.recv(4)


def main():
    results = [0] * 4
    threads = [threading.Thread(target=worker, args=(results, i)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    print("threads", results)
    print("values", twice(21), ratio(1.0, 4.0), busy(0.7), label(False), raw("ab"), pairs([("a", 1)]))
    print("objects", Customer("Server").visit(2), Ledger.named("x").size, Ledger.blank())
    print("generator", list(evens(7)))
    # asyncio's debug mode, on under -X dev, also reports a step slower than 0.1 s, as on a busy machine
    print("coroutine", asyncio.run(later(5), debug=False))
    print("exception", checked(-1), checked(3))
    with tempfile.TemporaryDirectory() as folder:
        print("file", notes(folder))
    print("socket", talk())


if __name__ == "__main__":
    main()
