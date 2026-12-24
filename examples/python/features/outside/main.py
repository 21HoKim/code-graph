"""What a program talks to beyond itself: a peer from a command-line option, an API from the environment, a server
handing each connection to another function, a file the fetched items are saved to."""
import argparse
import json
import os
import socket

import requests

API = os.environ.get("API_URL", "https://api.example.com")
PORT = 9000


class Peer:
    def __init__(self, host):
        self.sock = socket.create_connection((host, PORT))

    def ask(self, msg):
        self.sock.sendall(msg)
        return self.sock.recv(1024)


def fetch_items():
    return requests.get(API + "/items").json()


def save(items, path):
    with open(path, "w") as f:
        json.dump(items, f)


def serve(port):
    srv = socket.create_server(("", port))
    while True:
        conn, _ = srv.accept()
        handle(conn)


def handle(conn):
    data = conn.recv(1024)
    conn.sendall(data)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--peer", default="10.0.0.7")
    args = p.parse_args()
    Peer(args.peer).ask(b"hi")
    save(fetch_items(), "items.json")
    serve(8080)


if __name__ == "__main__":
    main()
