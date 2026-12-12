import json
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parent
sample = json.loads((root / "example.json").read_text())


def run(data, expected=0):
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, "input.json")
        path.write_text(json.dumps(data))
        p = subprocess.run([sys.executable, "-B", root / "plan.py", path, "--inspect"],
                           cwd=folder, capture_output=True, text=True)
        assert p.returncode == expected, p
        assert list(Path(folder).iterdir()) == [path]
        event = json.loads(p.stdout)
        assert bool(event["error"]) == bool(expected)
        return event.get("result")


for bad in (None, {}, [], dict(sample, extra="invalid")):
    run(bad, 2)
assert run(sample)["summary"].startswith("WAIT")
assert run(dict(sample, next=["test/menu.js"]))["summary"].startswith("RUN")
assert run(dict(active=["a", "b/c"], next=["B"]))["summary"].startswith("WAIT")
for bad in ([], ["../file"], ["/root"], ["a/./b"], ["a//b"], [1], ["a[b]"]):
    run(dict(sample, next=bad), 2)
print("Overlap, disjoint edits and unsafe paths passed")
