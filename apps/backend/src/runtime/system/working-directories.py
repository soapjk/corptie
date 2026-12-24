"""On-demand Windows CWD inventory. No command lines or environment values."""
import json
import sys
import psutil

owner = psutil.Process().username().casefold()
pids = [int(sys.argv[1])] if len(sys.argv) == 2 else psutil.pids()
rows = []
for pid in pids:
    if pid <= 4:
        continue
    try:
        process = psutil.Process(pid)
        try:
            same_user = process.username().casefold() == owner
        except psutil.AccessDenied:
            same_user = False
        try:
            path = process.cwd()
        except psutil.AccessDenied:
            if same_user:
                raise
            continue
        if path and process.is_running():
            rows.append(dict(pid=pid, path=path, sameUser=same_user))
    except psutil.NoSuchProcess:
        continue
print(json.dumps(rows))
