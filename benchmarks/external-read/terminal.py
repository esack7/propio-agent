"""Drive the real CLI terminal; no application modules or approval APIs are mocked."""
import errno
import json
import os
import pty
import re
import select
import signal
import sys
import time

scenario = json.load(open(os.environ["EXTERNAL_READ_SCENARIO"]))
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
transcript = ""
pending = ""
answers = iter(scenario["answers"])
started = False
finished = False
deadline = time.monotonic() + 45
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
        if not started and time.monotonic() > deadline - 43:
            os.write(fd, b"Inspect the synthetic external records.\r")
            started = True
        if re.search(r"(?:Allow\? \[[^\]]+\]|Which\? \[[^\]]+\]) ", pending):
            os.write(fd, (next(answers) + "\r").encode())
            pending = ""
        if "ACCEPTANCE_DONE" in pending and not finished:
            time.sleep(0.2)
            os.write(fd, b"/exit\r")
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
