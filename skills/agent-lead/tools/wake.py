#!/usr/bin/env python3
"""Runs an agent CLI in a pseudo-terminal and wakes it when the hub has news for it.

The CLI looks and behaves as if it owned the terminal. When the hub says this agent must be woken (an unread message
and the agent is not working, or the lead called hub_wake), and the session has been quiet with nothing half typed,
one fixed line is typed into it followed by Enter. The message text itself is never typed: the agent reads it with
hub_inbox. Started by `hub.mjs worker`; needs only the Python standard library (macOS and Linux).

  wake.py --runtime <agent-lead-hub.json> --agent <name> -- <cli> [args...]
"""

import argparse
import errno
import fcntl
import json
import os
import pty
import select
import signal
import sys
import termios
import time
import tty
import urllib.parse
import urllib.request

WAKE_LINE = "agent-lead hub: you have a new message. Call hub_inbox now and follow it."


def args_of(argv):
    p = argparse.ArgumentParser()
    p.add_argument("--runtime", required=True)
    p.add_argument("--agent", required=True)
    env = os.environ.get
    p.add_argument("--poll", type=float, default=float(env("AGENT_LEAD_WAKE_POLL", "3")))
    p.add_argument("--quiet", type=float, default=float(env("AGENT_LEAD_WAKE_QUIET", "8")))
    p.add_argument("--typing", type=float, default=float(env("AGENT_LEAD_WAKE_TYPING", "20")))
    p.add_argument("--again", type=float, default=float(env("AGENT_LEAD_WAKE_AGAIN", "120")))
    p.add_argument("command", nargs=argparse.REMAINDER)
    a = p.parse_args(argv)
    if a.command[:1] == ["--"]:
        a.command = a.command[1:]
    if not a.command:
        p.error("no command")
    return a


def ask_hub(runtime, agent):
    """The hub's answer for this agent, or None. The port is read every time: a restarted hub may move."""
    try:
        with open(runtime, encoding="utf-8") as f:
            port = int(json.load(f)["port"])
        url = "http://127.0.0.1:%d/api/unread?agent=%s&waker=1" % (port, urllib.parse.quote(agent))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(url, timeout=2) as r:
            return json.load(r)
    except Exception:
        return None


def copy_size(fd):
    try:
        size = fcntl.ioctl(0, termios.TIOCGWINSZ, b"\0" * 8)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, size)
    except OSError:
        pass


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data):]


def main(argv):
    a = args_of(argv)
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(a.command[0], a.command)
        except OSError as e:
            sys.stderr.write("could not start %s: %s\n" % (a.command[0], e))
            os._exit(127)

    copy_size(master)
    signal.signal(signal.SIGWINCH, lambda *_: copy_size(master))
    for s in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda n, _f: os.kill(pid, n))
    saved = None
    if os.isatty(0):
        saved = termios.tcgetattr(0)
        tty.setraw(0)

    start = time.monotonic()
    last_output = last_key = start
    typed = False  # the person has text in the input line that is not sent yet
    next_poll = start + a.poll
    wanted = None  # the wake the hub asks for
    sent_id, sent_at = 0, 0.0
    enter_at = None
    inputs = [0, master]
    try:
        while True:
            try:
                ready, _, _ = select.select(inputs, [], [], 0.2)
            except InterruptedError:
                continue
            now = time.monotonic()
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError as e:
                    if e.errno != errno.EIO:
                        raise
                    data = b""
                if not data:
                    break
                write_all(1, data)
                last_output = now
            if 0 in ready:
                data = os.read(0, 65536)
                if not data:
                    inputs.remove(0)
                else:
                    write_all(master, data)
                    # Escape sequences are also the terminal's own replies (focus, cursor position): not typing.
                    if b"\r" in data or b"\x03" in data or b"\x15" in data:
                        typed, last_key = False, now
                    elif not data.startswith(b"\x1b") or data.startswith(b"\x1b[200~"):
                        typed, last_key = True, now
            if enter_at is not None and now >= enter_at:
                write_all(master, b"\r")
                enter_at = None
            if now >= next_poll:
                next_poll = now + a.poll
                answer = ask_hub(a.runtime, a.agent)
                wanted = answer.get("wake") if answer else None
            if not wanted or enter_at is not None or typed or now - last_key < a.typing:
                continue
            if wanted["id"] <= sent_id and now - sent_at < a.again:
                continue
            quiet = now - last_output >= a.quiet
            # Some screens never stop redrawing. An agent the hub knows has finished is woken after a while anyway;
            # a forced wake of a working agent always waits for quiet.
            if not quiet and (wanted.get("force") or now - sent_at < a.again or now - start < a.quiet * 10):
                continue
            write_all(master, WAKE_LINE.encode())
            enter_at = now + 0.5
            sent_id, sent_at = wanted["id"], now
    finally:
        if saved is not None:
            termios.tcsetattr(0, termios.TCSADRAIN, saved)
    _, status = os.waitpid(pid, 0)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
