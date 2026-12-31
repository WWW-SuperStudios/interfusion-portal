# Security

Portal is no longer kept up. A weakness found from now on is not fixed here, so weigh that before you use it.

## Who is trusted with what

| Who                                       | What they can do                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Your home                                 | Everything on a helper that the access you agreed allows. In a sealed space that is the space.                                            |
| An agent in a sealed space                | Everything inside the space, as its administrator. Nothing outside it.                                                                    |
| An agent on a whole computer              | Everything the account it runs as can do.                                                                                                 |
| The owner or an administrator of a helper | Look into the running space: your code, the sign-ins used there, what agents say.                                                         |
| Somebody with your invitation             | Ask to be added, once, for one day. Not answer in place of your home. You still say yes, unless you made an invitation that does not ask. |
| Somebody in the same network              | See that two computers talk, and stop them from talking. Not read it, not change it, not join in.                                         |

## The line between two computers

TLS 1.2 with a key that only the two have (`ECDHE-PSK`, new session keys each time). There is no
certificate to trust, no account and no server of ours. Home listens on port 41733, only while it has a
computer or an open invitation.

An invitation holds home's addresses, a secret, and the public half of a key made for it that only home
has. The secret is the first key of the line and shows home who was invited. It shows nothing about who
answers, since a line that is mailed may be read by others: so home signs what only this very line has
(Ed25519 over the exporter of TLS), and the new computer checks that before it tells or believes
anything. Somebody who has your line can ask to be added. They cannot pretend to be your home. Home keeps
two values made from the secret, never the secret. When you say yes, the two get a new key for good.

The line stands in the list of programs of the new computer while its setup runs, where other people who
use that computer may read it. All they can do with it is ask, and you see whom you add.

## The space

- It is a virtual machine. No folder of the computer is in it, and `portal.sh` stops when one is.
- What looks after it from outside asks it for a few plain numbers and uses nothing else of what it says. It never gives the space more than was allowed on that computer.
- Hours and a rest that were set on that computer are kept outside the space. When they are over the space has an hour to finish and is then shut down, whatever it says. Home and the agents can make those hours shorter, never longer. On a whole computer Portal itself keeps them, so there an agent with full access could undo them.
- A fence keeps it from other devices in the network: only home's port, name lookup and the internet are open. **It is a fence, not a wall.** An agent with admin rights in the space can take it away. A wall would need a change to the firewall of the computer around it, which Portal does not make.

## What runs as administrator

Only installing and removing Multipass, and on Windows also switching on Virtual Machine Platform and two tasks: one that looks after the space each minute and one that wakes the computer for its hours. Both run as you, without those rights. Your account's
own folders can be written by any program of your account, also while your computer asks for its password.
So nothing runs from there: the installer is copied into a folder that only administrators can write, its
checksum is checked on that copy, and that copy runs. On Windows the words that are started carry the
checksum of the script they read, and run only what they checked.

## Sign-ins

Portal never copies a sign-in. You sign in to Claude and Codex for each helper, from home, or you give it
a token you made for it. A token travels over the encrypted line, is kept in one file on that helper that
only its account can read, and is never shown again. Give each helper its own, so that you can end one
without the others. Ending one is done at its maker; Portal tells you where.

A home may sign an AI in where nobody is signed in, and end what it made itself. Anything else needs full access.

## On somebody else's computer

You need the owner's leave. The line tells them, before anything happens, whose home it joins, what
agents may do there without asking, and how much home may later take. The space protects them from the agents. It does not protect you from them.
Only give such a helper projects and sign-ins you would let its administrator see, and end the sign-ins
when you are done.

## Updates

A helper takes its program from one home, the first that added it, and only with full access. It is
checked against its own name, started once in a folder of its own, and tried: when home does not speak
with it within minutes, the one before comes back.
