# Security policy

## Trust model

sproutd is not a hardened sandbox for untrusted code. It runs apps you trust, on a machine you own, as your own user, with the same trust model as `wrangler dev` or workerd on your laptop. Each app is a separate process with memory, CPU and file limits, but nothing else confines it. There is no file fence and no per-app user. Apps are not stopped from opening their own sockets, so a hostile app can go around the egress rules, `egress-deny` included.

One difference from workerd: apps are compiled ahead of time to native code and do not run inside V8. A compiler bug or a memory bug in an app can become native code running as your user. If you need to run code you don't trust, put sproutd inside a VM or container of its own.

## Supported versions

Versions are dates (`YYYY.MM.DD`). Only the newest release gets security fixes.

## Reporting a vulnerability

Report privately; don't open a public issue.

- **Preferred:** GitHub private vulnerability reporting (the **Security** tab, then **Report a vulnerability**).
- **Email:** `security@sproutboat.com`, if you cannot use GitHub.

Include the version (date or commit), what you ran, what you expected, what happened, and a proof of concept if you have one. We acknowledge reports within **3 working days**, keep you updated, and credit you in the advisory unless you ask us not to.

## Scope

In scope: an app escaping its limits, or reaching the host processes (frontend, fork server, admin socket) to run code or read another app's data, secrets or requests; one app getting another app's connection or secrets.

Out of scope: anything an app can do with your own user's permissions, denial of service by your own apps, anything that needs root or the admin token, and bugs in third-party components (report those upstream).
