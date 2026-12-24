"""CodeGraph Run & Trace: starts the tracer next to this file, which is compiled only once.

    python cg_start.py CACHE ARGS...

is ``python cg_tracer.py ARGS...``. But the interpreter compiles a script each time it runs it: only of modules it
keeps what it compiled. The tracer is compiled here as a module is, kept in the folder CACHE, and then runs as the
script that was started."""
import os
import sys
from importlib.machinery import SourceFileLoader


def _compiled(tracer, cache):
    # (for the tracer alone: what the program imports is kept where it always is, or not at all)
    before = sys.pycache_prefix, sys.dont_write_bytecode
    sys.pycache_prefix, sys.dont_write_bytecode = cache, False
    try:
        return tracer.get_code(tracer.name)
    except (EOFError, ImportError, TypeError, ValueError):  # what was kept is not whole
        return tracer.source_to_code(tracer.get_data(tracer.path), tracer.path)
    finally:
        sys.pycache_prefix, sys.dont_write_bytecode = before


__file__ = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cg_tracer.py")
__loader__ = SourceFileLoader(__name__, __file__)
exec(_compiled(__loader__, sys.argv.pop(1)))
