# Security

Caboose runs git on your repositories and passes credential prompts (HTTPS passwords, SSH passphrases) from git
to its window. A bug there could expose a secret or run something it shouldn't. Please report it privately.

## Reporting

Use GitHub's private reporting: the repository's **Security** tab, then **Report a vulnerability**. Please don't open
a public issue for it.

Include what you did, what happened, and the version or commit you were on. I'll reply as soon as I can.

## What Caboose does with secrets

- **It never stores a credential.** Saving passwords and tokens is left to git's own credential helper (for example
  Git Credential Manager) and to ssh-agent.
- **Prompts are passed straight through.** When git asks for a password or passphrase, the app shows the question.
  Your answer goes back to the waiting git process through a local pipe the app opens for its own helper. It isn't
  written to disk or logged.
- **The activity log never holds an answer.** It records each command's arguments and the end of its error output.
- **Commands run without a shell.** Git always gets an argument list, so repository paths, branch names and
  messages are never read as shell syntax.
- **Profiles store no secrets.** A profile's SSH key setting is a file name in `~/.ssh`, not the key itself.

## The AppImage runs without Chromium's sandbox

On Linux, the dock entry Caboose writes for its AppImage starts it with `--no-sandbox`. Chromium confines each window
with a user namespace or a setuid helper. Ubuntu 23.10 and later block the first for apps without an AppArmor
profile, and an AppImage can't use the second because it's mounted without setuid, so without the flag the app
doesn't start at all.

The flag turns off that operating-system confinement only. The page in the window still has no Node.js access, runs
with context isolation, loads scripts only from the app itself, can't navigate away, and reaches the main process
only through the fixed set of calls in its preload script, each checked against its sender.

If your system can run the sandbox (an AppArmor profile for the AppImage, or unprivileged user namespaces allowed),
edit `~/.local/share/applications/caboose.desktop`: remove `--no-sandbox`, and remove the `X-Caboose-Written=true`
line so Caboose leaves your copy alone.
