<p align="center">
  <a href="https://github.com/bsk-iT"><img src="docs/brand/logo.svg" alt="BSK" width="130"></a>
</p>

<h1 align="center">omp-verdict</h1>

<p align="center"><strong>A verification gate for OMP: the agent can no longer declare success on its own.</strong></p>

<p align="center"><a href="README.md">Português</a> · <strong>English</strong></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3b82f6?labelColor=24292f" alt="MIT license"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white&labelColor=24292f" alt="TypeScript"></a>
  <a href="#tests"><img src="https://img.shields.io/badge/tests-Bun-f9f1e1?logo=bun&logoColor=white&labelColor=24292f" alt="Tests with Bun"></a>
  <a href="https://github.com/can1357/oh-my-pi"><img src="https://img.shields.io/badge/OMP-extension-ef4444?labelColor=24292f" alt="OMP extension"></a>
  <a href="#installation"><img src="https://img.shields.io/badge/Windows-PowerShell-0078d4?labelColor=24292f" alt="Windows PowerShell installer"></a>
  <a href="https://github.com/bsk-iT/omp-verdict"><img src="https://img.shields.io/badge/code-GitHub-8b5cf6?logo=github&labelColor=24292f" alt="Code on GitHub"></a>
</p>

<p align="center">Built by <a href="https://github.com/bsk-iT">bsk-iT</a> · Extension for <a href="https://github.com/can1357/oh-my-pi">Oh My Pi (OMP)</a> · Works with <a href="https://github.com/bsk-iT/omp-maestro">omp-maestro</a></p>

---

A coding agent ends its turn saying "done", and nothing checks whether that is true. Verdict watches the changes and only settles as `verified` once that exact version has been reviewed, by another model by default.

- **Independent reviewer:** the `verifier` must belong to a different model family than whoever wrote the code. The only exception is the fallback reviewer after a real provider failure — admitted automatically and recorded as non-independent when it shares the family, never presented as your consent.
- **The runtime measures, the agent reports:** approval applies to the revision computed by the extension. If an observed file changes afterwards, the approval is dropped.
- **Light:** one TypeScript extension and one agent. No server, no external CLI, no dependencies. When off, it adds nothing to the context.

Notices from the extension are in Portuguese.

## Features

| Part | Contents |
|---|---|
| Gate | blocks the turn from settling without a valid receipt; after two blocks on the same revision it settles as `unverified`, never as done |
| Authorship | identifies the model behind each observed write (subagents included); a change with no observed author is reviewed and settles as `unverified` |
| Fallback reviewer | if the `verifier` fails because of a usage limit or a provider error, the main model may review; if that review is not independent, it counts recorded as non-independent, with no consent dialog |
| Multiple tabs | each session has its own state and its own project, even when they all start in the same folder |
| Query | other extensions ask through the `verdict:query` event whether the work is approved and which files the approval covers |
| Measurement | `scripts/measure.ts` reads the OMP history: cost, blocks, rework and delegations by route, role and model |

## How it works

1. `/verdict once` arms the gate.
2. The extension watches the project's changes and computes a **revision**.
3. The `verifier` subagent runs the project's real checks and writes the receipt.
4. The extension compares the receipt with the current revision. If they match, the turn settles as `verified`; otherwise it blocks and says what is missing.

## Installation

Requirements: [OMP](https://github.com/can1357/oh-my-pi) and Windows PowerShell.

```powershell
git clone https://github.com/bsk-iT/omp-verdict.git
powershell -ExecutionPolicy Bypass -File .\omp-verdict\deploy.ps1
```

The installer copies the extension and the `verifier` agent to `~/.omp/agent/`, backing up any file it replaces. Use `-DryRun` to see what it would do.

Check the verifier model in `~/.omp/agent/config.yml`. Pick a different family from the one that writes your code:

```yaml
modelRoles:
  verifier: anthropic/claude-opus-5:high
```

Restart OMP to load the extension.

## Usage

| Command | Action |
|---|---|
| `/verdict once` | **Recommended.** Requires one approval, then disarms |
| `/verdict on` | Requires approval every time a turn with changes settles |
| `/verdict off` | Turns it off |
| `/verdict reset` | Restarts change tracking |
| `/verdict status` | Shows mode, project, revision, authors and result |
| `/verdict doctor` | Read-only diagnosis (works while off): mode, root, models, family conflict and readiness |

If OMP starts in an Obsidian vault and the project lives elsewhere, **nobody has to tell Verdict the folder**. The root fixes itself — a `Project root:` first line in each `task`, the first absolute destination inside the project, the restored root, or the command:

```text
/verdict on "E:\Projects\My Project"
```

Loose paths in prompt or task text never fix a root. Reading and vault notes work with no root; a mixed call is refused only for that call.

**Several projects in one session:** delegating or writing in another project parks the current project's state and activates the other, without mixing pending work or approvals. A parked project with pending work holds back the combined `verified` until it is settled.

## Limits

- **Not a sandbox or a cryptographic signature.** The gate prevents premature completion, not an adversary with access to the machine.
- **Quality depends on the verifier.** A `pass` given without running anything still passes; the checks are recorded for you to audit.
- **Generated folders are not scanned.** A shell-only change in `dist`, `build` or `node_modules` goes undetected.
- **Transient artifacts are not scanned** (`logs/`, `test-results/`, `playwright-report/`, rotated logs). Source files, fixtures and git-tracked files are never ignored.
- **Git-ignored output is not scanned** (build `bin/`/`obj/`, created or removed by `clean` — one batched `git check-ignore` lookup). Tracked or staged (forced included) files and HEAD/index deletions always count.
- **An unattributed change never approves the whole revision:** one normal review is asked once and the turn settles as `unverified`, without insisting. With an authentic independent pass on the current revision, the query carries `partialPaths` with only the fully attributed paths — the rest **does not authorize publishing** and nothing becomes `verified`. With an authentic verifier `fail` on the current revision, the query carries `technicalFailure: true` — mixed authorship included — so the partner blocks on the failure, not on the authorship; with no review, the field stays absent.
- **Resuming a session restarts the baseline.** Finish the verification in the same session.

The [technical reference](docs/REFERENCIA.md), in Portuguese, covers the receipt format, the query between extensions, the authorship rules, the full list of limits and the measurements.

## Measurement

```sh
bun scripts/measure.ts             # readable report
bun scripts/measure.ts --json      # raw data (additive: `delegations` key)
```

Besides the gate, the script compares delegations by the `task` header, separating **requested** from **effective** route. Cost and tokens come per role and model; anything not recorded stays `n/a`/`null`. Details in the [technical reference](docs/REFERENCIA.md#medição).

## Tests

```sh
bun test
```

## License

[MIT](LICENSE).
