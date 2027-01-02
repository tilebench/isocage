# Security policy

isocage runs untrusted JavaScript, so a flaw in it is a security flaw. Please report one privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: the **Report a vulnerability** button on the
[Security tab](https://github.com/tilebench/isocage/security/advisories/new). Never open a public issue or pull
request for a vulnerability.

A report is most useful with the smallest script that shows the escape or the bypass, the isocage, isolated-vm and
Node versions, and the platform.

The maintainer (for now the owner of this repository alone) acknowledges a report within 3 working days, and
answers with a fix or a plan within 30 days. A fix is made in a private fork of the advisory, released, and only then
is the advisory published, with a CVE (GitHub assigns it).

## Supported versions

The latest minor version of the current major version. After a new major version, the previous one is supported for
6 months. isocage is at 0.x until it is used in production for a while with no API change: only the latest 0.x is
supported until then.

## What isocage defends against, and what it does not

See "Threat model" in [README.md](README.md), and under it "What the limits do not hold": that a built-in function of V8
outruns the timeout, or that a script's use of memory ends the process, is known and is not a flaw to report here. That a
script outruns the timeout in any other way is one. Bugs in isolated-vm or V8 themselves belong to those projects (report
them there, and tell us), and the escape suite in `src/*.spec.ts` grows with every report.
