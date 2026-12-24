# Interfusion Portal

Let Claude Code and Codex work on your other computers: a spare Mac, a Windows PC overnight, a Linux box.

One computer is a **home**. It sends work. The others are **helpers**. They take it, in a small Linux of
their own that is sealed off from everything else on that computer. Your code goes there from home, and
the commits come back as a branch. A helper needs no account at GitHub, no SSH and no open port.

## Start

On the computer you work at (macOS or Linux). With the Interfusion app you have this already: HQ, Portal, Add a computer.

```sh
curl -fsSL https://github.com/WWW-SuperStudios/interfusion-portal/releases/latest/download/portal.sh | sh -s -- home
```

It gives you a line with an invitation. Run that line on the other computer:

| The other computer     | The line                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| macOS or Linux         | `curl -fsSL https://github.com/WWW-SuperStudios/interfusion-portal/releases/latest/download/portal.sh \| sh -s -- <invitation>`            |
| Windows, in PowerShell | `& ([scriptblock]::Create((irm https://github.com/WWW-SuperStudios/interfusion-portal/releases/latest/download/portal.ps1))) <invitation>` |

Then, at home:

```sh
interfusion-portal accept "Kitchen PC"            # your yes to it
interfusion-portal signin "Kitchen PC" claude     # sign in from here
interfusion-portal start "Kitchen PC" "Fix the failing date tests"   # in a project folder
```

The invitation is a secret for one computer and one day. To keep it out of the shell's history, leave it
out of the line: the script asks for it and does not show it.

### Other ways in

All of them start the same script. Nothing else is in them.

| Way         | In                                                                                                                      | Out                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| npm         | `npx interfusion portal <invitation>` or `npm i -g interfusion`                                                         | `npx interfusion portal remove`, then `npm rm -g interfusion`          |
| Homebrew    | `brew install www-superstudios/tap/interfusion-portal`                                                                  | `interfusion-portal remove`, then `brew uninstall interfusion-portal`  |
| Scoop       | `scoop install https://github.com/WWW-SuperStudios/interfusion-portal/releases/latest/download/interfusion-portal.json` | `interfusion-portal remove`, then `scoop uninstall interfusion-portal` |
| From source | see below                                                                                                               | `interfusion-portal remove`                                            |

### Take it away

`interfusion-portal remove`, on any of the computers and in any half-finished state. Remove a helper at
home first when home can be reached: then its work comes back and its sign-ins end.

## What the script does on a helper

1. It looks at the computer and says whose home it joins, whether agents get a sealed space or all of it, what they may do without asking, and the most home may take later. Then it asks once. What you chose at home is not asked again, and is always said.
2. It calls home, so you can say yes there while it goes on.
3. It installs [Multipass](https://canonical.com/multipass) from Canonical, when it is not there. Your computer asks for its administrator once. The script never sees a password.
4. It makes one virtual machine with Ubuntu. No folder of your computer is in it.
5. It puts Portal, Claude Code and Codex into it, and hands over what home gave.
6. A small timer starts and stops it by its hours, and keeps the computer awake while agents work and within those hours. On Windows it also wakes it when they begin.

`--dry-run` prints every step and does none. Everything it did stands in a log it names.

On a Linux computer that is only for this, `--space whole` leaves out the virtual machine. Agents can
then read and change everything your account can, so the script asks for a typed `yes`, also when the
invitation said so already.

## What it does not do

- It does not hide your work from whoever owns or administers a helper. They can look into the running space. See [SECURITY.md](SECURITY.md).
- It has no relay. The two computers have to reach each other: the same network, Tailscale on both, or an address that one of them has.
- It does not run on Windows on ARM, and Windows cannot be a home without the Interfusion app.

What happens when something goes wrong, from a home that sleeps to a line that is run twice, is in [docs/situations.md](docs/situations.md).

## From source

Read it first, then build it with Node 24 or newer:

```sh
git clone https://github.com/WWW-SuperStudios/interfusion-portal && cd interfusion-portal/program
npm ci && node scripts/release.ts ../release --here
INTERFUSION_PORTAL_RELEASES="$PWD/../release" sh ../release/portal.sh home
```

`--here` makes it for this computer with your own Node. Without it the script takes Node from nodejs.org
and makes it for every system, which a sealed space on a Mac needs.

## The planning skill

This repository began with a small skill that checks whether two edits to one project can run together. It
still works on its own: `npx skills add WWW-SuperStudios/interfusion-portal`, or `python3 plan.py`. Its
files are `SKILL.md`, `plan.py`, `example.json` and `test.py`.

## Changes

Portal is part of Interfusion, and its source here is written out from there with each release. So
issues and pull requests are welcome, and we bring what we take into the source ourselves: a change
made only here would be gone with the next release. Your commit is named in ours.

MIT. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
