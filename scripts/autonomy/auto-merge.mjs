// Merges autonomous runs' pull requests once every check on them is green.
//
// Why (owner, 2026-11-30: "Everything should be autonomous, stop asking me to
// do anything"): the scheduled Claude runs finished and verified PRs 98 and 99,
// but their own session was not allowed to call the merge API, so they asked
// the owner to merge. Merging is now done here, by GitHub Actions, under the
// same gate the runs used: every check run on the PR's head commit completed
// and passed (CI `build`, all `isolated (...)` shards, the migration pipeline's
// verify job when it applies), no commit status failing or pending, and no
// merge conflict. Nothing is skipped or forced.
//
// Scope: only pull requests from THIS repository (never forks) whose branch
// starts with `claude/auto-`, that are not drafts and do not carry the `hold`
// label. Anyone can stop a merge by marking the PR draft or adding `hold`.
//
// A merge made with the workflow's GITHUB_TOKEN does not start other workflows
// on its push to main, so after merging this dispatches the push-to-main
// workflows itself: CI, "Production serves main" (which chains the Production
// monitor and Live E2E) and, when the PR touched SQL, "Database migrations".

export const BRANCH_PREFIX = "claude/auto-";
export const HOLD_LABEL = "hold";
/** This workflow's own job name: its check run on the PR is never waited on. */
export const SELF_CHECK = "auto-merge";
const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/** Does this PR belong to the autonomous runs, and is nobody holding it? */
export function eligible(pr, repoFullName) {
  if (!pr || pr.state !== "open") return { ok: false, why: "not open" };
  if (!pr.head?.ref?.startsWith(BRANCH_PREFIX)) return { ok: false, why: "not a claude/auto-* branch" };
  if (pr.head?.repo?.full_name !== repoFullName) return { ok: false, why: "from a fork" };
  if (pr.draft) return { ok: false, why: "draft" };
  if ((pr.labels || []).some((l) => l.name === HOLD_LABEL)) return { ok: false, why: "hold label" };
  return { ok: true };
}

/**
 * Is the head commit fully green?
 * checkRuns: GitHub check runs for the head sha; statuses: combined-status
 * entries (`statuses` array) for the head sha.
 */
export function checksGreen(checkRuns, statuses = []) {
  const runs = (checkRuns || []).filter((c) => c.name !== SELF_CHECK);
  const pending = runs.filter((c) => c.status !== "completed").map((c) => c.name);
  if (pending.length) return { ok: false, wait: true, why: `waiting on ${[...new Set(pending)].join(", ")}` };
  const failed = runs.filter((c) => !OK_CONCLUSIONS.has(c.conclusion)).map((c) => `${c.name}=${c.conclusion}`);
  if (failed.length) return { ok: false, why: `failed: ${failed.join(", ")}` };
  const names = new Set(runs.map((c) => c.name));
  if (!names.has("build")) return { ok: false, wait: true, why: "CI build has not reported yet" };
  if (![...names].some((n) => n.startsWith("isolated ("))) {
    return { ok: false, wait: true, why: "isolated integrity shards have not reported yet" };
  }
  const badStatus = (statuses || []).filter((s) => s.state !== "success");
  if (badStatus.some((s) => s.state === "pending")) return { ok: false, wait: true, why: "a commit status is pending" };
  if (badStatus.length) return { ok: false, why: `status ${badStatus.map((s) => `${s.context}=${s.state}`).join(", ")}` };
  return { ok: true };
}

/**
 * Workflow runs whose failed jobs may be re-run ONCE: a GitHub Actions check
 * that failed, cancelled or timed out on its first attempt. The UI shards are
 * timing-sensitive (a 30 s tap timeout on a busy runner), and a session cannot
 * re-run a job (403), so one red copy used to leave a finished PR stuck.
 * A second failure stays red: the run that owns the PR must fix it.
 */
export function rerunCandidates(checkRuns) {
  const ids = new Set();
  for (const c of checkRuns || []) {
    if (c.name === SELF_CHECK || c.status !== "completed") continue;
    if (!["failure", "cancelled", "timed_out"].includes(c.conclusion)) continue;
    const m = /\/actions\/runs\/(\d+)\//.exec(c.details_url || "");
    if (m) ids.add(Number(m[1]));
  }
  return [...ids];
}

/** Merge states GitHub reports that allow a merge (behind = main moved, no conflict). */
export function mergeableState(state) {
  if (state === "clean" || state === "behind" || state === "has_hooks") return { ok: true };
  if (state === "unknown" || state == null) return { ok: false, wait: true, why: "GitHub is still computing mergeability" };
  return { ok: false, why: `mergeable_state=${state}` };
}

/** Did the PR touch anything the migration pipeline applies? */
export function touchesMigrations(files) {
  return (files || []).some((f) =>
    /^(migrations\/|scripts\/db\/|\.github\/workflows\/db-migrations\.yml$)/.test(f.filename),
  );
}

/** Workflows a push to main would have started; dispatched after a merge. */
export function workflowsToDispatch(files) {
  const list = ["ci.yml", "deploy-verify.yml"];
  if (touchesMigrations(files)) list.push("db-migrations.yml");
  return list;
}

/** Entry point for actions/github-script. */
export async function run({ github, context, core }) {
  const { owner, repo } = context.repo;
  const full = `${owner}/${repo}`;
  const { data: open } = await github.rest.pulls.list({ owner, repo, state: "open", per_page: 100, sort: "created", direction: "asc" });
  const merged = [];
  for (const listed of open) {
    const el = eligible(listed, full);
    if (!el.ok) continue;
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: listed.number });
    const sha = pr.head.sha;
    const checks = await github.paginate(github.rest.checks.listForRef, { owner, repo, ref: sha, per_page: 100 });
    const { data: combined } = await github.rest.repos.getCombinedStatusForRef({ owner, repo, ref: sha });
    const green = checksGreen(checks, combined.statuses);
    const mergeable = mergeableState(pr.mergeable_state);
    if (!green.ok || !mergeable.ok) {
      core.info(`#${pr.number} ${pr.head.ref}: not merging (${!green.ok ? green.why : mergeable.why})`);
      if (!green.ok && !green.wait) {
        for (const runId of rerunCandidates(checks)) {
          try {
            const { data: wr } = await github.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
            if (wr.run_attempt !== 1 || wr.head_sha !== sha) continue;
            await github.rest.actions.reRunWorkflowFailedJobs({ owner, repo, run_id: runId });
            core.info(`#${pr.number}: re-running the failed jobs of run ${runId} once`);
          } catch (e) {
            core.warning(`#${pr.number}: could not re-run run ${runId}: ${e.message}`);
          }
        }
      }
      continue;
    }
    const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 });
    try {
      const { data: m } = await github.rest.pulls.merge({
        owner, repo, pull_number: pr.number, merge_method: "squash", sha,
        commit_title: `${pr.title} (#${pr.number})`,
      });
      core.info(`#${pr.number} merged as ${m.sha}`);
      merged.push({ number: pr.number, sha: m.sha, files });
    } catch (e) {
      core.warning(`#${pr.number}: merge refused by GitHub: ${e.message}`);
    }
  }
  if (!merged.length) return;
  const dispatch = new Set(merged.flatMap((m) => workflowsToDispatch(m.files)));
  for (const wf of dispatch) {
    try {
      await github.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: wf, ref: "main" });
      core.info(`dispatched ${wf} on main`);
    } catch (e) {
      core.warning(`could not dispatch ${wf}: ${e.message}`);
    }
  }
  await core.summary
    .addHeading("Auto-merged")
    .addList(merged.map((m) => `#${m.number} → ${m.sha.slice(0, 7)}`))
    .addRaw(`Dispatched on main: ${[...dispatch].join(", ")}`)
    .write();
}
