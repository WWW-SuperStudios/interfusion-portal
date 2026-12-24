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
assert run(dict(sample, next=["docs/intro.md"]))["summary"].startswith("RUN")
assert run(dict(active=["src/menu/**", "docs"], next=["test/a", "src/menu/title.js"]))["summary"] == "WAIT · active #1 overlaps next #2"
assert run(dict(active=["src/menu/title.js"], next=["a", "src"]))["summary"] == "WAIT · active #1 overlaps next #2"
assert run(dict(active=["src/menu"], next=["src/menu2.js"]))["summary"].startswith("WAIT")
shown = subprocess.run([sys.executable, "-B", root / "plan.py", "--inspect"], cwd=root, capture_output=True, text=True)
assert shown.returncode == 0 and "menu" not in shown.stdout, shown
assert run(dict(active=["a", "b/c"], next=["B"]))["summary"].startswith("WAIT")
for bad in ([], ["../file"], ["/root"], ["a/./b"], ["a//b"], [1], ["a[b]"]):
    run(dict(sample, next=bad), 2)
print("Overlap, reported indexes, disjoint edits, hidden paths and unsafe paths passed")
