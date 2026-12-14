# Security

agentenv decides which account a tool signs in with, so a bug that runs a tool on the wrong account, lets a project's
files choose an account or a program, or prints a credential is a security bug.

## Reporting one

Please report it privately: on this repository's **Security** tab, choose **Report a vulnerability**. Don't open a
public issue. Say which version (`agentenv --version`), shell and system you use and how to reproduce it, and leave real
keys, tokens and account names out.

Fixes go into the latest version only.

## What agentenv promises

[README.md, Safety](README.md#safety) lists what it writes and never reads, and `docs/design.md` section 8 has the rules.
Anything that breaks one of them is worth a report.
