# Other machines: `desk remote`

Back to the [README](../../README.md).

desk can run on another machine you reach over SSH, such as a Mac mini at home or a server, kept running as that machine's service. You reach it through an SSH tunnel from this computer, and sign in with a one-time link. There is no sync between machines yet: each desk keeps its own threads.

- **`desk remote add [user@]host`** sets it up, one shown step at a time (`--name NAME` names it here). Each step shows its exact command and waits for your answer: check your SSH config, check the machine's host key with you, log in, read what's there, upload this desk's binary and check its SHA-256 there, run `desk service install`, `desk doctor`, open the tunnel and open it in your browser. It never asks for a password, uses your own SSH keys and agent, and runs a root step, such as installing bubblewrap, only as a line for you to run. Settings → Machines does the same with buttons.
- **`desk remote ls`** lists your machines and whether each is up. **`desk remote open NAME`** signs this browser in to it. **`desk remote update NAME`** installs this desk's version there. **`desk remote remove NAME`** takes desk off it, step by step, keeping its data unless you say otherwise, and forgets it here.
- **The host key is checked, always.** The first time, desk shows the key's fingerprint and what your own ssh knows about the host, and you check it on the machine. A changed key stops everything until you check the new one. No switch turns the check off.
- **From the machine itself,** `desk link --tunnel` prints the ssh command and the link to open it from a laptop that doesn't run desk.
