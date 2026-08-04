#!/usr/bin/env node
/**
 * build-status-page.mjs - render this probe's status page from the GitHub API.
 *
 * The point of the page is that somebody can learn what state the probe is in without
 * opening the Actions tab, and without trusting that a human remembered to update a file.
 * So nothing about a run's outcome is written down here or in the repository: the workflow
 * list, every run, its conclusion, its timestamps and its URL are read from the API at
 * build time, and the page is regenerated on a schedule, whenever a tracked workflow
 * finishes, and on request.
 *
 * Only the descriptive prose - what the probe is for, what it proves, how to dispatch it -
 * comes from `probe.json`, because that is a fact about intent rather than about a run.
 *
 * Any API failure exits non-zero rather than emitting a page with holes in it. A status
 * page that quietly reports less than the truth is worse than one that is missing: the
 * missing one sends you to the Actions tab, and the quiet one does not.
 *
 * Usage:
 *   node .github/status/build-status-page.mjs --repo owner/name --out dist
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** How many recent runs of each workflow the page lists. */
const RUNS_PER_WORKFLOW = 10;

/* ------------------------------------------------------------------------------------ */
/* Arguments                                                                              */
/* ------------------------------------------------------------------------------------ */

function parseArgs(argv) {
    const args = { repo: process.env["GITHUB_REPOSITORY"] ?? "", out: "dist", config: join(HERE, "probe.json") };
    for (let index = 0; index < argv.length; index += 1) {
        const flag = argv[index];
        const value = argv[index + 1];
        if (flag === "--repo" && value) { args.repo = value; index += 1; }
        else if (flag === "--out" && value) { args.out = value; index += 1; }
        else if (flag === "--config" && value) { args.config = value; index += 1; }
    }
    if (!args.repo.includes("/")) {
        throw new Error("--repo must be owner/name (or GITHUB_REPOSITORY must be set)");
    }
    return args;
}

/* ------------------------------------------------------------------------------------ */
/* GitHub API                                                                             */
/* ------------------------------------------------------------------------------------ */

/**
 * One authenticated GitHub API call.
 *
 * The token is optional so the script can be run against a public repository from a
 * laptop, but in Actions it is always present and is what keeps the rate limit usable.
 */
async function api(path, token) {
    const url = path.startsWith("https://") ? path : `https://api.github.com/${path.replace(/^\//, "")}`;
    const headers = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "probe-status-page",
    };
    if (token) headers.authorization = `Bearer ${token}`;

    const response = await fetch(url, { headers });
    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`GET ${url} -> ${response.status} ${response.statusText}\n${body.slice(0, 400)}`);
    }
    return response.json();
}

/* ------------------------------------------------------------------------------------ */
/* Presentation of a run's state                                                          */
/* ------------------------------------------------------------------------------------ */

/**
 * How a run's status and conclusion are shown.
 *
 * `label` is the whole meaning; the glyph and the colour repeat it. Nothing on this page
 * is distinguishable by colour alone, because a red dot and a green dot are the same dot
 * to a good number of readers and to every printed copy.
 */
function describeState(run) {
    if (run.status !== "completed") {
        const running = run.status === "in_progress";
        return {
            label: running ? "In progress" : "Queued",
            glyph: running ? "◔" : "○",
            tone: running ? "busy" : "idle",
        };
    }
    switch (run.conclusion) {
        case "success": return { label: "Success", glyph: "✔", tone: "good" };
        case "failure": return { label: "Failure", glyph: "✘", tone: "bad" };
        case "cancelled": return { label: "Cancelled", glyph: "■", tone: "idle" };
        case "timed_out": return { label: "Timed out", glyph: "⏱", tone: "bad" };
        case "startup_failure": return { label: "Startup failure", glyph: "✘", tone: "bad" };
        case "action_required": return { label: "Action required", glyph: "⚠", tone: "warn" };
        case "neutral": return { label: "Neutral", glyph: "–", tone: "idle" };
        case "skipped": return { label: "Skipped", glyph: "–", tone: "idle" };
        default: return { label: run.conclusion ? titleCase(run.conclusion) : "Unknown", glyph: "?", tone: "idle" };
    }
}

function titleCase(value) {
    return value.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/* ------------------------------------------------------------------------------------ */
/* Time                                                                                   */
/* ------------------------------------------------------------------------------------ */

/**
 * Absolute UTC, always, and never "3 hours ago".
 *
 * A relative age is computed when the page is built and is wrong from that moment onward,
 * silently, for as long as the page sits in a browser tab or a cache. The one relative
 * anchor on the page is its own generation time, which is stated plainly at the top.
 */
function formatInstant(iso) {
    if (!iso) return { text: "—", machine: "" };
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return { text: "—", machine: "" };
    const pad = (n) => String(n).padStart(2, "0");
    const text =
        `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
        `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
    return { text, machine: date.toISOString() };
}

/** Wall-clock length of a run, or how long an unfinished one has been going. */
function formatDuration(run) {
    const start = new Date(run.run_started_at ?? run.created_at);
    const end = run.status === "completed" ? new Date(run.updated_at) : new Date();
    const ms = end.getTime() - start.getTime();
    if (!Number.isFinite(ms) || ms < 0) return "—";

    const totalSeconds = Math.round(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const spelled = hours > 0 ? `${hours}h ${minutes}m` : minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
    return run.status === "completed" ? spelled : `${spelled} so far`;
}

/* ------------------------------------------------------------------------------------ */
/* HTML                                                                                   */
/* ------------------------------------------------------------------------------------ */

function esc(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/** The first line of a commit message; the rest is body and does not belong in a cell. */
function commitTitle(run) {
    const message = run.head_commit?.message ?? "";
    const first = message.split("\n", 1)[0] ?? "";
    return first.length > 90 ? `${first.slice(0, 89)}…` : first;
}

function stateChip(state) {
    return (
        `<span class="chip chip--${state.tone}">` +
        `<span class="chip__glyph" aria-hidden="true">${state.glyph}</span>` +
        `<span class="chip__label">${esc(state.label)}</span>` +
        `</span>`
    );
}

function renderSummaryCards(entries, reusable) {
    const cards = entries.map(({ workflow, runs }) => {
        const latest = runs[0];
        const latestCompleted = runs.find((run) => run.status === "completed");

        if (!latest) {
            // A reusable workflow is invoked by another one and never appears as a run of
            // its own, so "never run" would be true of the API and false of the world.
            // Saying which workflow calls it is the honest version.
            const calledBy = reusable.get(workflow.name);
            return (
                `<li class="card">` +
                `<h3 class="card__title">${esc(workflow.name)}</h3>` +
                `<p class="card__state">${stateChip(
                    calledBy
                        ? { label: "Called by another workflow", glyph: "↗", tone: "idle" }
                        : { label: "No runs yet", glyph: "○", tone: "idle" },
                )}</p>` +
                `<p class="card__meta">${
                    calledBy
                        ? `This workflow is invoked by ${esc(calledBy)} and has no runs of its own; ` +
                          `its steps appear inside that workflow's runs.`
                        : "This workflow has never run in this repository."
                }</p>` +
                `</li>`
            );
        }

        const state = describeState(latest);
        const when = formatInstant(latest.run_started_at ?? latest.created_at);

        // When the newest run is still going, the last settled outcome is the more useful
        // fact and is shown underneath rather than replaced by a spinner.
        const trailing =
            latest.status !== "completed" && latestCompleted
                ? `<p class="card__meta">Last completed run: ${stateChip(describeState(latestCompleted))} ` +
                  `<a href="${esc(latestCompleted.html_url)}">#${esc(latestCompleted.run_number)}</a></p>`
                : "";

        return (
            `<li class="card">` +
            `<h3 class="card__title">${esc(workflow.name)}</h3>` +
            `<p class="card__state">${stateChip(state)}</p>` +
            `<p class="card__meta">Run <a href="${esc(latest.html_url)}">#${esc(latest.run_number)}</a>` +
            `, started <time datetime="${esc(when.machine)}">${esc(when.text)}</time>` +
            `, ${esc(formatDuration(latest))}.</p>` +
            trailing +
            `</li>`
        );
    });

    return `<ul class="cards">${cards.join("")}</ul>`;
}

function renderRunsTable(workflow, runs, reusable) {
    if (runs.length === 0) {
        const calledBy = reusable.get(workflow.name);
        return calledBy
            ? `<p class="empty">Invoked by ${esc(calledBy)}; it has no runs of its own.</p>`
            : `<p class="empty">No runs recorded for this workflow yet.</p>`;
    }

    const rows = runs
        .map((run) => {
            const state = describeState(run);
            const started = formatInstant(run.run_started_at ?? run.created_at);
            const title = commitTitle(run);
            return (
                `<tr>` +
                `<th scope="row"><a href="${esc(run.html_url)}">#${esc(run.run_number)}</a></th>` +
                `<td>${stateChip(state)}</td>` +
                `<td>${esc(run.event)}</td>` +
                `<td><code>${esc(run.head_branch ?? "—")}</code></td>` +
                `<td class="cell--wrap">${title ? esc(title) : "—"}</td>` +
                `<td><time datetime="${esc(started.machine)}">${esc(started.text)}</time></td>` +
                `<td>${esc(formatDuration(run))}</td>` +
                `</tr>`
            );
        })
        .join("");

    return (
        `<div class="scroller" role="region" tabindex="0" ` +
        `aria-label="Recent runs of the ${esc(workflow.name)} workflow">` +
        `<table>` +
        `<caption>${runs.length === 1 ? "The only recorded run" : `The ${esc(runs.length)} most recent runs`} ` +
        `of <code>${esc(workflow.path)}</code>, newest first.</caption>` +
        `<thead><tr>` +
        `<th scope="col">Run</th><th scope="col">Result</th><th scope="col">Trigger</th>` +
        `<th scope="col">Branch</th><th scope="col">Commit</th>` +
        `<th scope="col">Started</th><th scope="col">Duration</th>` +
        `</tr></thead>` +
        `<tbody>${rows}</tbody>` +
        `</table>` +
        `</div>`
    );
}

function renderList(items) {
    return `<ul class="prose-list">${items.map((item) => `<li>${item}</li>`).join("")}</ul>`;
}

function renderDispatch(dispatch, repoFullName) {
    if (!dispatch) return "";

    const inputs = (dispatch.inputs ?? [])
        .map(
            (input) =>
                `<tr>` +
                `<th scope="row"><code>${esc(input.name)}</code></th>` +
                `<td><code>${esc(input.value)}</code></td>` +
                `<td class="cell--wrap">${esc(input.meaning)}</td>` +
                `</tr>`,
        )
        .join("");

    const table = inputs
        ? `<div class="scroller" role="region" tabindex="0" aria-label="Workflow inputs">` +
          `<table><caption>What each input means for this probe.</caption>` +
          `<thead><tr><th scope="col">Input</th><th scope="col">Value used here</th>` +
          `<th scope="col">Meaning</th></tr></thead><tbody>${inputs}</tbody></table></div>`
        : "";

    return (
        `<section aria-labelledby="dispatch">` +
        `<h2 id="dispatch">Dispatching a run by hand</h2>` +
        (dispatch.intro ? `<p>${esc(dispatch.intro)}</p>` : "") +
        (dispatch.command ? `<pre><code>${esc(dispatch.command)}</code></pre>` : "") +
        table +
        `<p>The same run can be started from the repository's ` +
        `<a href="https://github.com/${esc(repoFullName)}/actions">Actions tab</a>.</p>` +
        `</section>`
    );
}

function renderNotes(notes) {
    if (!notes || notes.length === 0) return "";
    const blocks = notes
        .map(
            (note) =>
                `<section class="note" aria-labelledby="note-${esc(note.id)}">` +
                `<h3 id="note-${esc(note.id)}">${esc(note.heading)}</h3>` +
                note.body.map((paragraph) => `<p>${esc(paragraph)}</p>`).join("") +
                `</section>`,
        )
        .join("");
    return `<section aria-labelledby="notes"><h2 id="notes">Things that will catch you out</h2>${blocks}</section>`;
}

/* ------------------------------------------------------------------------------------ */
/* Styles - inline, because the page must not fetch anything from anywhere               */
/* ------------------------------------------------------------------------------------ */

const STYLES = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f6f8fa;
  --text: #1f2328;
  --muted: #59636e;
  --border: #d1d9e0;
  --link: #0850a0;
  --good: #116329;
  --bad: #a40e26;
  --warn: #7d4e00;
  --busy: #0550ae;
  --idle: #59636e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --text: #e6edf3;
    --muted: #9198a1;
    --border: #30363d;
    --link: #6cb6ff;
    --good: #3fb950;
    --bad: #ff7b72;
    --warn: #e3b341;
    --busy: #79c0ff;
    --idle: #9198a1;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  padding: 1.5rem 1rem 4rem;
  background: var(--bg);
  color: var(--text);
  font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
}
main { max-width: 64rem; margin: 0 auto; }
h1 { font-size: 1.9rem; line-height: 1.25; margin: 0 0 .35rem; }
h2 { font-size: 1.35rem; margin: 2.5rem 0 .75rem; padding-bottom: .3rem; border-bottom: 1px solid var(--border); }
h3 { font-size: 1.05rem; margin: 1.5rem 0 .5rem; }
p { margin: .6rem 0; }
a { color: var(--link); }
a:focus-visible, .scroller:focus-visible, summary:focus-visible {
  outline: 3px solid var(--link);
  outline-offset: 2px;
}
code, pre { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; font-size: .875em; }
code { background: var(--surface); border: 1px solid var(--border); border-radius: 4px; padding: .1em .35em; }
pre {
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  padding: .9rem 1rem; overflow-x: auto;
}
pre code { background: none; border: 0; padding: 0; }
.tagline { color: var(--muted); font-size: 1.05rem; margin: 0 0 1rem; }
.generated {
  background: var(--surface); border: 1px solid var(--border); border-left-width: 4px;
  border-radius: 8px; padding: .75rem 1rem; margin: 1.25rem 0; font-size: .925rem;
}
.generated p { margin: .25rem 0; }
.cards { list-style: none; display: grid; gap: .85rem; padding: 0; margin: 1rem 0 0;
  grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: .9rem 1rem; }
.card__title { margin: 0 0 .5rem; font-size: 1rem; }
.card__state { margin: 0 0 .4rem; }
.card__meta { margin: .25rem 0 0; color: var(--muted); font-size: .875rem; }
.chip {
  display: inline-flex; align-items: baseline; gap: .4em;
  border: 1px solid currentColor; border-radius: 999px;
  padding: .1em .7em; font-size: .85rem; font-weight: 600; white-space: nowrap;
}
.chip--good { color: var(--good); }
.chip--bad  { color: var(--bad); }
.chip--warn { color: var(--warn); }
.chip--busy { color: var(--busy); }
.chip--idle { color: var(--idle); }
.chip__label { color: var(--text); font-weight: 600; }
.scroller { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; margin: .75rem 0 1.5rem; }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
caption { text-align: left; padding: .7rem 1rem; color: var(--muted); font-size: .85rem; }
th, td { text-align: left; padding: .55rem .8rem; border-top: 1px solid var(--border); vertical-align: top; }
thead th { background: var(--surface); white-space: nowrap; font-size: .8rem;
  text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
tbody th { font-weight: 600; white-space: nowrap; }
td { white-space: nowrap; }
.cell--wrap { white-space: normal; min-width: 16rem; }
.prose-list { padding-left: 1.25rem; }
.prose-list li { margin: .4rem 0; }
.note { background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
  padding: .3rem 1rem 1rem; margin: 1rem 0; }
.empty { color: var(--muted); font-style: italic; }
footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--border);
  color: var(--muted); font-size: .875rem; }
.skip { position: absolute; left: -9999px; }
.skip:focus { left: .5rem; top: .5rem; background: var(--bg); border: 1px solid var(--border);
  border-radius: 6px; padding: .5rem .75rem; z-index: 10; }
@media (max-width: 40rem) {
  body { padding: 1rem .75rem 3rem; }
  h1 { font-size: 1.5rem; }
}
`;

/* ------------------------------------------------------------------------------------ */
/* Page                                                                                   */
/* ------------------------------------------------------------------------------------ */

function renderPage({ config, repository, entries, generatedAt, buildRunUrl }) {
    const generated = formatInstant(generatedAt);
    const repoFullName = repository.full_name;
    // Workflow name -> the workflow that calls it, for reusable workflows that never
    // produce a run of their own.
    const reusable = new Map(Object.entries(config.reusableWorkflows ?? {}));

    const proves = config.proves?.length
        ? `<section aria-labelledby="proves"><h2 id="proves">What this probe proves</h2>` +
          renderList(config.proves.map(esc)) +
          (config.doesNotProve?.length
              ? `<h3>What it deliberately does not prove</h3>${renderList(config.doesNotProve.map(esc))}`
              : "") +
          `</section>`
        : "";

    const workflowSections = entries
        .map(
            ({ workflow, runs }) =>
                `<h3 id="wf-${esc(workflow.id)}">${esc(workflow.name)}</h3>` +
                `<p class="card__meta"><code>${esc(workflow.path)}</code> · ` +
                `<a href="https://github.com/${esc(repoFullName)}/actions/workflows/${esc(workflow.path.split("/").pop())}">` +
                `all runs of this workflow</a></p>` +
                renderRunsTable(workflow, runs, reusable),
        )
        .join("");

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(config.title)} — status</title>
<meta name="description" content="${esc(config.tagline)}">
<meta name="color-scheme" content="light dark">
<style>${STYLES}</style>
</head>
<body>
<a class="skip" href="#latest">Skip to the latest results</a>
<main>
<h1>${esc(config.title)}</h1>
<p class="tagline">${esc(config.tagline)}</p>

<div class="generated">
<p><strong>Generated ${esc(generated.text)}</strong> from the GitHub API. Every run, conclusion
and timestamp below is read at build time; none of it is written down in the repository.</p>
<p>This page rebuilds on a schedule, whenever a tracked workflow finishes, and on request.
${buildRunUrl ? `The build that produced this copy is <a href="${esc(buildRunUrl)}">here</a>.` : ""}
All times are UTC.</p>
</div>

${config.summary.map((paragraph) => `<p>${esc(paragraph)}</p>`).join("")}

<p>Repository: <a href="${esc(repository.html_url)}">${esc(repoFullName)}</a> ·
<a href="${esc(repository.html_url)}/actions">Actions tab</a> ·
Product repository: <a href="https://github.com/${esc(config.productRepository)}">${esc(config.productRepository)}</a></p>

<section aria-labelledby="latest">
<h2 id="latest">Latest state of every workflow</h2>
<p>One card per workflow defined in this repository, showing its most recent run.</p>
${renderSummaryCards(entries, reusable)}
</section>

<section aria-labelledby="recent">
<h2 id="recent">Recent runs</h2>
${workflowSections}
</section>

${proves}
${renderDispatch(config.dispatch, repoFullName)}
${renderNotes(config.notes)}

<footer>
<p>Built by <code>.github/workflows/status-page.yml</code> from
<code>.github/status/build-status-page.mjs</code> in
<a href="${esc(repository.html_url)}">${esc(repoFullName)}</a>. No third-party scripts, fonts,
images or analytics: the page is one self-contained HTML file.</p>
<p>This is a throwaway probe repository, not a product. See the product repository for the
software itself.</p>
</footer>
</main>
</body>
</html>
`;
}

/* ------------------------------------------------------------------------------------ */
/* Entry point                                                                            */
/* ------------------------------------------------------------------------------------ */

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const token = process.env["GH_TOKEN"] ?? process.env["GITHUB_TOKEN"] ?? "";
    const config = JSON.parse(await readFile(args.config, "utf8"));

    const repository = await api(`repos/${args.repo}`, token);
    const { workflows } = await api(`repos/${args.repo}/actions/workflows?per_page=100`, token);

    // Workflows the probe cares about first, then the rest, so the interesting one is not
    // buried under the inherited ones it happens to have come with.
    const priority = new Map((config.primaryWorkflows ?? []).map((name, index) => [name, index]));
    const ordered = [...workflows].sort((a, b) => {
        const rankA = priority.has(a.name) ? priority.get(a.name) : Number.MAX_SAFE_INTEGER;
        const rankB = priority.has(b.name) ? priority.get(b.name) : Number.MAX_SAFE_INTEGER;
        return rankA !== rankB ? rankA - rankB : a.name.localeCompare(b.name);
    });

    const entries = [];
    for (const workflow of ordered) {
        const result = await api(
            `repos/${args.repo}/actions/workflows/${workflow.id}/runs?per_page=${RUNS_PER_WORKFLOW}`,
            token,
        );
        entries.push({ workflow, runs: result.workflow_runs ?? [] });
    }

    const buildRunUrl =
        process.env["GITHUB_RUN_ID"] && process.env["GITHUB_SERVER_URL"]
            ? `${process.env["GITHUB_SERVER_URL"]}/${args.repo}/actions/runs/${process.env["GITHUB_RUN_ID"]}`
            : "";

    const html = renderPage({
        config,
        repository,
        entries,
        generatedAt: new Date().toISOString(),
        buildRunUrl,
    });

    const outDir = resolve(process.cwd(), args.out);
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "index.html"), html, "utf8");
    // Jekyll would otherwise try to process the output and drop anything beginning with
    // an underscore. Nothing here does today, which is exactly when it is cheap to add.
    await writeFile(join(outDir, ".nojekyll"), "", "utf8");

    const runCount = entries.reduce((total, entry) => total + entry.runs.length, 0);
    console.log(
        `status page: ${entries.length} workflows, ${runCount} runs -> ${join(outDir, "index.html")}`,
    );
}

main().catch((error) => {
    console.error(`status page build failed: ${error.message}`);
    process.exit(1);
});
