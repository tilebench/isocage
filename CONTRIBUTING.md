# Contributing to isocage

Thank you for helping. isocage is security code, so a change is judged on its tests as much as on its code.

## Set up

```bash
npm ci
npm run typecheck
npm run build
npm test
```

Node 24 or later, and a platform isolated-vm has a prebuilt binary for (Linux x64 or arm64, macOS arm64, Windows
x64), or a C++ toolchain to build it. The tests run with `--no-node-snapshot` (the `npm test` script does it).

## A change comes with tests

- A change to what a script may reach, a limit, or a blocked address range comes with a test in `src/` that fails
  without the change: an escape attempt, a memory or time bomb, an address.
- A fix for a report adds the report's script to the escape suite.
- A change to a default limit, the blocked ranges or the threat model is at least a minor version, and is called out
  in [CHANGELOG.md](CHANGELOG.md).

## Sign off your commits (DCO)

isocage uses the [Developer Certificate of Origin](https://developercertificate.org/): you certify that you wrote
the change, or have the right to submit it under the project's licence (Apache-2.0, the same as the code is
released under). Add a line to each commit with `git commit -s`:

```
Signed-off-by: Your Name <you@example.com>
```

The name and address must match the commit's author. A pull request with a commit that lacks the line fails the DCO
check; fix it with `git commit --amend -s` (or `git rebase --signoff` for several) and push again. The check skips
pull requests that Dependabot opens.

## Pull requests

Keep one change to a pull request, with its tests, and fill in the template. Describe what the change is for. A
vulnerability is never a pull request or an issue: see [SECURITY.md](SECURITY.md).

## Releases

A maintainer bumps the version in `package.json`, moves the changelog's unreleased lines under it, and tags `vX.Y.Z`
on `main`. The tag starts `release.yml`, which runs the tests and stages the version on npm; a maintainer approves it
there with two-factor authentication. There is no npm token in this repository.
