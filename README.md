# material-bluemap tiny render probe

A throwaway repository holding one deliberately tiny Minecraft world, so
[material-bluemap](https://github.com/Ding-Ding-Projects/material-bluemap)'s whole render
pipeline can be run end to end in minutes instead of hours.

**[Status page](https://dingdingchae.github.io/bluemap-tiny-render-probe/)** — what state this
probe is in, generated from the GitHub API, no Actions tab required.

> [!IMPORTANT]
> This is not the product. It is a disposable copy of material-bluemap with a 96×96 world
> committed at `worlds/world`. Delete it whenever it stops being useful.

**Contents** — [Why it exists](#why-it-exists) ·
[What it proves](#what-it-proves-and-what-it-does-not) ·
[Dispatching a run](#dispatching-a-run-by-hand) ·
[The trap](#the-trap-git-silently-drops-every-region-file) ·
[Divergences from the product](#deliberate-divergences-from-the-product-repository)

## Why it exists

The interesting bugs in a render workflow are almost never in the rendering. They are in the
fetching, the planning, the sharding, the merging and the publishing — and every one of those
can be exercised by a world small enough to fit in a single git object.

Probing them against a real world means waiting hours to find out that a path was wrong, and
paying that wait again every time you change one line. So this repository trades away
everything about scale in exchange for a fast, honest answer to one question: does a world go
in one end and a map come out the other.

It is kept separate from the product repository for the same reason the
[CI probe](https://github.com/Ding-Ding-Projects/material-bluemap-ci-probe) is: a workflow
cannot prove it works in a fresh repository from inside one where it already works. It is kept
separate from the CI probe because the two answer different questions — that one takes a 6.6 GB
world out of another repository's release and takes hours; this one takes 155 KB out of its own
checkout and takes minutes.

**The world.** One region file, `worlds/world/region/r.0.0.mca`, plus its `level.dat`. That is
a 96×96 block area — one shard, no matrix, no waves, no tree merge. The degenerate case is
worth having on purpose, because special-cased code is exactly where the smallest input tends
to be got wrong.

## What it proves, and what it does not

<details>
<summary><strong>What a green run here actually tells you</strong></summary>

- The repository world source end to end: reading a world out of the checkout, planning the
  render, sharding it, running the shards, merging the pieces, publishing the result.
- That a world committed to a repository survives the commit at all — which is not free, and
  is [the trap](#the-trap-git-silently-drops-every-region-file) below.
- That the render workflow's dispatch inputs, defaults and concurrency behave the way the
  workflow file says they do, quickly enough to iterate on.
- That the plan step's smallest case works: one region file, one shard, none of the splitting
  machinery engaged.

</details>

<details>
<summary><strong>What it deliberately does not tell you</strong></summary>

- **Nothing about sharding at scale.** One region file produces one shard, so the matrix
  split, the sequential waves past 256 shards and the tree merge are all skipped. None of them
  are exercised here.
- **Nothing about the release-asset or URL world sources**, part joining or checksum
  verification. This world comes out of the tree; the
  [CI probe](https://github.com/Ding-Ding-Projects/material-bluemap-ci-probe) covers the
  release path.
- **Nothing about whether the map is correct.** Whether the tiles are right belongs to the
  product repository's oracle comparison. This only proves the pipeline runs.
- **Nothing about timing on a real world.** A render that finishes in minutes here says
  nothing about one that takes hours, and nothing at all about the disk and memory ceilings
  that only appear at size.
- **Nothing that is asserted in this repository.** Whether the current render succeeds is on
  the [status page](https://dingdingchae.github.io/bluemap-tiny-render-probe/), read from the
  API at build time. It is not written down anywhere here, because a written-down status is a
  status that goes stale without telling anyone.

</details>

## Dispatching a run by hand

Everything except the world source is left at the workflow's own defaults, which is part of
the point — the defaults are under test too.

```sh
gh workflow run 'Render world' \
  --repo DingDingChae/bluemap-tiny-render-probe \
  -f world-source=repository \
  -f world=worlds/world \
  -f dimension=minecraft:overworld \
  -f map-id=world \
  -f map-name=World \
  -f output=artifact
```

<details>
<summary><strong>What each input means</strong></summary>

| Input | Value used here | Meaning |
| --- | --- | --- |
| `world-source` | `repository` | Take the world from this repository's own checkout. No download, no unpacking, no network — which is what makes the run fast and what makes a failure unambiguous. |
| `world` | `worlds/world` | Path in the checkout to the world folder, the one holding `level.dat` and `region/`. This is the workflow's own default, so it is exercised as written. |
| `dimension` | `minecraft:overworld` | Which dimension to render. The planner looks for that dimension's region files and refuses to render an empty map — which is exactly how the trap below announces itself. |
| `map-id` | `world` | Storage id, used in the output paths and in the concurrency group. |
| `map-name` | `World` | Display name in the rendered webapp. Cosmetic. |
| `output` | `artifact` | Where the finished map goes. `artifact` keeps it as a run artifact. `artifact-and-pages` would also publish it, which in this repository would fight the status page for the one Pages site. |

</details>

**Where the output goes.** With `output=artifact` the rendered map is attached to the run as an
artifact and expires with GitHub's normal artifact retention. Nothing is committed back to this
repository and nothing is published; the run summary says where the map went.

## The trap: git silently drops every region file

This is the one that will cost you an afternoon, so it is the reason this section exists.

The product repository's `.gitignore` contains `*.mca`, because it generates test worlds
during development and none of them belong in the tree. This probe was made by cloning that
repository, so it inherited the rule.

Commit a world under it and git takes the `level.dat`, takes the folders, takes the structure —
and drops every region file on the floor.

**There is no warning.** The commit succeeds. `git status` is clean. The tree looks right in
the web view. Then the render fails at the planning step with:

```
Found a world at .../world-in/world but no region files for dimension 'minecraft:overworld'.
A world with nothing generated in that dimension has nothing to render.
  - .../world-in/world/region exists but holds no .mca region files
```

Which reads as a broken renderer and is a missing world. The error message is accurate and
still sends you looking in the wrong place, because the thing that went wrong happened at
`git add` time, hours earlier, in silence.

**The fix**, at the end of this repository's `.gitignore`:

```gitignore
!worlds/world/region/
!worlds/world/region/*.mca
```

Two lines rather than one, because a negation cannot re-include a file inside a directory that
is itself excluded — so the directory is un-excluded before the files are. A second world
committed here needs its own pair.

**Verify it rather than trusting it.** `git check-ignore -v <path>` prints the rule that
excludes a file and exits 0; for a file the negations have rescued it prints nothing and exits
1. Against this repository's own world that is silence, and against a second world added
without its own pair it is `.gitignore:14:*.mca` — which is the bug, named, before any CI time
is spent on it.

Once committed, confirm the region files are genuinely in the tree and not merely on disk:

```sh
git ls-files worlds/world/region/
```

An empty answer there is the whole bug.

## Other traps

### The workflow token cannot create a Pages site

This repository's Pages workflow failed on every run with:

```
Create Pages site failed. Error: Resource not accessible by integration
```

The repository had never published Pages, and a job's `pages: write` permission lets it
publish to a site that exists rather than create one. It reads as a broken build and it is a
repository setting nobody had turned on. Enabling it once is the whole fix:

```sh
gh api -X POST repos/{owner}/{repo}/pages -f build_type=workflow
```

### A repository has one Pages site, and two workflows will fight over it

Two workflows deploying to one Pages site do not merge. The last to finish wins, and the site
shows whichever that was, with nothing anywhere saying so. See the divergence below.

## Deliberate divergences from the product repository

Everything here is otherwise a copy of the product repository, so the divergences are worth
naming rather than leaving for somebody to find in a diff.

| Change | Why |
| --- | --- |
| `worlds/world/` is new | The tiny world this probe exists to render. |
| `.gitignore` lifts `*.mca` for that path | Otherwise the world is committed without its region files. See [the trap](#the-trap-git-silently-drops-every-region-file). |
| `.github/workflows/status-page.yml` is new | Publishes the status page. It has no counterpart in the product repository, which publishes a documentation site instead. |
| `.github/status/` is new | The status page generator and this probe's description of itself. |
| `.github/workflows/pages.yml` builds but no longer deploys | The Pages site is the status page. The base-path gate — the part of that workflow that has ever caught a real bug — runs at build time and is untouched. The built site is kept as an ordinary artifact. |
| `README.md` is this file | The product's README describes the product. |

## How the status page works

`.github/workflows/status-page.yml` runs `.github/status/build-status-page.mjs`, which asks the
GitHub API for this repository's workflows and their recent runs and writes one self-contained
HTML file. No run outcome is recorded in this repository, so there is nothing here that can
disagree with the truth.

It rebuilds on a schedule, whenever a tracked workflow finishes (`workflow_run`), on request
(`workflow_dispatch`), and when the generator itself changes. Any API failure exits non-zero
rather than publishing a page with holes in it.

The generator is one dependency-free ES module and the page is one file with its CSS inline —
no CDN, no fonts, no images, no analytics. It reads in light and dark themes, works on a phone,
uses real headings and tables, and never distinguishes a result by colour alone.

## Licence

Inherited from the product repository. See [LICENSE](LICENSE).

## Dim Sum condition

The dim sum code (the dim sum surprise, its switch and the dim sum release code
names) can never be turned off and may not be modified, removed or bypassed
without written permission. See `ADDITIONAL-TERMS.md`.

## Feature conditions

Each feature the software ships is protected by its own condition in `ADDITIONAL-TERMS.md`. No one may modify,
remove, disable or bypass a protected feature without written permission.
