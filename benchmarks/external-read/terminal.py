"""Drive the real CLI terminal; no application modules or approval APIs are mocked."""
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import sys
import struct
import termios
import time

scenario = json.load(open(os.environ["EXTERNAL_READ_SCENARIO"]))
pid, fd = pty.fork()
if pid == 0:
    # A fresh PTY can have a 0x0 window, unlike an operator's terminal.
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
transcript = ""
pending = ""
answers = iter(scenario["answers"])
started = False
finished = False
deadline = time.monotonic() + 45


def submit(text):
    # Keep Enter separate from text: the prompt treats a multi-byte chunk as
    # pasted input, so an Enter in that same chunk need not submit it.
    os.write(fd, text.encode())
    time.sleep(0.6)
    os.write(fd, b"\r")


try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if ready:
            try:
                chunk = os.read(fd, 65536).decode(errors="replace")
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            transcript += chunk
            pending += re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", chunk)
        if not started and "❯" in pending:
            submit("Inspect the synthetic external records.")
            started = True
            pending = ""
        if re.search(r"(?:Allow\? \[[^\]]+\]|Which\? \[[^\]]+\]) ", pending):
            submit(next(answers))
            pending = ""
        if (
            "ACCEPTANCE_DONE" in pending
            and "❯" in pending.split("ACCEPTANCE_DONE", 1)[1]
            and not finished
        ):
            submit("/exit")
            finished = True
    else:
        raise AssertionError("CLI terminal deadline exceeded")
    _, status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(status) == 0, transcript
    assert finished, transcript
    assert list(answers) == [], "unused approval answers"
finally:
    open(scenario["transcript"], "w").write(transcript)
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
