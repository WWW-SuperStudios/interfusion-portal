# Interfusion Portal

Early, in progress. Check whether two edits can run together.

## Install

Once the repository is available, use Node.js with npx in your project.

```sh
npx skills add WWW-SuperStudios/interfusion-portal
```

## Offline demo

From this folder with Python 3.10+ (standard library only, tested with 3.15.3), run

```sh
python3 plan.py
```

Expect WAIT for the menu edits. Change next to ["docs/intro.md"] for RUN.

Give active and next nonempty lists of relative paths in one project. Use ASCII letters, digits, dots, underscores, hyphens, /, * and ?. The planner compares case-insensitive prefixes up to the first wildcard. It can flag similar names conservatively. It cannot resolve links or detect undeclared conflicts. No jobs run or connect anywhere.

Pass a local JSON file up to 1 MiB as the first argument to replace example.json. Use --developer for timing or --inspect for a JSON event. Add a search term after --inspect to filter the line by content or trace ID. Paths are omitted. Invalid input exits with status 2.

## Check and remove

Run `python3 -B test.py`. To uninstall from your project use `npx skills remove interfusion-portal`. Delete generated HTML separately if present.

MIT © 2026 WWW SuperStudios
