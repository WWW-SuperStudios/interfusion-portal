---
name: interfusion-portal
description: Check two lists of planned edits for path overlap before parallel work starts. Return run or wait offline.
license: MIT
---

# Portal

Read [the example](example.json) and [the guide](README.md). Run `python3 plan.py` from this skill's folder in a writable copy. Use the supplied sample unless the user provides local inputs.

Expect WAIT for the menu edits. Change next to ["docs/intro.md"] for RUN.

Report the actual result. Keep data local. Do not start jobs, apply decisions or upload output. On failure show the corrective step and stop.
