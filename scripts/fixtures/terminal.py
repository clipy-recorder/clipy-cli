"""Runs a command on a real pseudo-terminal, types into it, prints what it showed.

usage: terminal.py <json>  with {"cmd": [...], "type": [[wait_for, keys], ...], "seconds": 20}

Exits with the command's own exit code, or 99 when it was still running.
Python's standard library is used because Node has no pseudo-terminal.
"""
import json
import os
import pty
import select
import signal
import sys
import time

spec = json.loads(sys.argv[1])
steps = list(spec.get("type", []))
pid, fd = pty.fork()
if pid == 0:
    os.execvp(spec["cmd"][0], spec["cmd"])

shown = b""
unread = 0
deadline = time.time() + spec.get("seconds", 20)
closed = False
while time.time() < deadline:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            closed = True
            break
        shown += chunk
    if steps and steps[0][0].encode() in shown[unread:]:
        unread = len(shown)
        time.sleep(0.2)  # let the prompt switch the terminal to raw mode
        os.write(fd, steps.pop(0)[1].encode())

sys.stdout.write(shown.decode("utf-8", "replace"))
sys.stdout.flush()
if not closed:
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    sys.exit(99)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
