"""Where the time goes: one function computes, two wait, one is called very often and costs little."""
import queue
import threading
import time


def read_input():
    """Waits, as reading a slow file or socket would."""
    time.sleep(0.2)
    return list(range(2000))


def checksum(block):
    """Computes: the run's bottleneck."""
    total = 0
    for _ in range(3000):
        for x in block:
            total = (total * 31 + x) & 0xFFFFFFFF
    return total


def normalize(x):
    """Cheap and called 20 000 times: stays cool once the tracer's own cost is taken out."""
    return x % 251


def log_writer(lines):
    """Waits on a queue for most of the run."""
    while True:
        line = lines.get()
        if line is None:
            return
        print(line)


def main():
    lines = queue.Queue()
    writer = threading.Thread(target=log_writer, args=(lines,), name="log-writer")
    writer.start()
    block = read_input()
    lines.put(f"checksum {checksum(block):08x}")
    total = 0
    for i in range(20_000):
        total += normalize(i)
    lines.put(f"normalized {total}")
    lines.put(None)
    writer.join()


if __name__ == "__main__":
    main()
