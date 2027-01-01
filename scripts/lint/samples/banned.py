"""What ruff.toml bans, used on purpose: `npm run lint` looks that every line marked is reported, and no other."""

import sys
import threading

threading.current_thread()  # reported
sys.setswitchinterval(1)  # reported
threading.get_ident()
sys.getswitchinterval()
