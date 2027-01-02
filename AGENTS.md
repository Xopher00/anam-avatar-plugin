# Working here

- `README.md` says what the plugin does, how to build and test it, and which file has which job. `RESEARCH.md` has the background.
- A change is a pull request to `main`. **Every commit on `main` publishes** the built package to the branch `release`, which OpenClaw installs. The owner's pull request merges by itself once `build` and `browser` have passed: open it, and do not merge it yourself. When it has to wait, open it as a draft, or give it the label `hold`. A change that must not publish, such as notes only, has `[skip ci]` in the title of its pull request, and not in a commit, where it would stop the checks too.
- A release needs a higher version in `package.json`, `src/version.ts` and `openclaw.plugin.json`. OpenClaw compares only that number.
- `npm test` makes calls to a fake Anam. A new test must be seen to fail first. Before a release that changes the call page, try the built package in a local OpenClaw too: it has found faults that the browser tests passed.
- Look for a finished part in the Anam SDK, assistant-ui or OpenClaw before writing one.
- This repository is public. Nothing private goes into it: no names of hosts, accounts or people, and no working notes. The maintainer keeps those in the private repository `Xopher00/infrastructure`: the rules in `APPROACH.md`, this plugin's state in `notes/anam-avatar-plugin/`. With access to it, read both before a change.
