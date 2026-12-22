import * as core from "@actions/core";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { annotate } from "./report/annotations.js";
import { resolveRevisionContext } from "./policy/context.js";
import { capture } from "./platform/exec.js";
import { addWorktree, commitAuthor, ensureCommit, removeWorktree } from "./platform/git.js";
import { checkArguments, readInputs } from "./policy/inputs.js";
import { installEnola, useLocalEnola } from "./platform/install.js";
import { logVerdict, writeSummary } from "./report/summary.js";
import { toSarif } from "./report/sarif.js";
import { commentMarker, renderComment, renderResolvedComment, shouldComment } from "./report/comment.js";
import { upsertComment } from "./platform/github.js";
import { Inputs, RevisionContext, Verdict, WebhookPayload } from "./core/types.js";
import {
  assertExitCode,
  isKnownStatus,
  isPartial,
  jobFailed,
  parseVerdict,
  regressionCount,
  saveVerdict,
  ungradedFacts,
  ungradedFindings,
} from "./policy/verdict.js";

export async function run(): Promise<void> {
  const inputs = readInputs();
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const payload = eventPath ? JSON.parse(await fs.readFile(eventPath, "utf8")) as Record<string, unknown> : {};
  const revisions = resolveRevisionContext(inputs, eventName, payload, process.env.GITHUB_SHA || "");
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!workspace) throw new Error("GITHUB_WORKSPACE is not set.");
  const headRoot = path.resolve(workspace);
  const headDirectory = path.resolve(headRoot, inputs.workingDirectory);
  if (!headDirectory.startsWith(`${headRoot}${path.sep}`) && headDirectory !== headRoot) {
    throw new Error("working-directory must stay inside GITHUB_WORKSPACE.");
  }

  if (inputs.binary && inputs.version !== "latest") {
    core.warning("Both binary and version were set; binary wins and the release is not downloaded.");
  }
  const installed = inputs.binary
    ? await useLocalEnola(inputs.binary, headRoot)
    : await installEnola(inputs.version, inputs.token);
  core.info(`Using Enola ${installed.version}`);
  await ensureCommit(headRoot, revisions.baseSha);

  const temporaryRoot = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "enola-action-"));
  // The base worktree MUST carry the same directory name as the head checkout.
  //
  // Enola labels every fact with the repository it came from, and that label is the
  // indexed directory's basename. A worktree called "base" therefore produces facts
  // labelled `base` while the workspace produces `enola` — different keys for the same
  // code, so a diff between them reports the entire graph as added and removed. The
  // comparability check does not catch it: it identifies a repository by its normalized
  // git remote, which a linked worktree shares, so the gate grades a delta that is
  // meaningless rather than declining to.
  //
  // Findings survive it (they are keyed by title, not by repo), which is exactly why
  // this stayed invisible: the verdict looked right while every count under it was wrong.
  const baseRoot = path.join(temporaryRoot, path.basename(headRoot));
  const verdictFile = path.join(temporaryRoot, "verdict.json");
  const sarifFile = path.join(temporaryRoot, "enola.sarif");
  await addWorktree(headRoot, baseRoot, revisions.baseSha);

  try {
    const baseDirectory = path.resolve(baseRoot, inputs.workingDirectory);
    const baseConfig = inputs.config ? path.resolve(baseRoot, inputs.config) : undefined;
    const headConfig = inputs.config ? path.resolve(headRoot, inputs.config) : undefined;
    const pinArgs = ["baseline", "pin"];
    if (baseConfig) pinArgs.push(baseConfig);
    const pin = await capture(installed.path, pinArgs, baseDirectory, true);
    if (pin.exitCode !== 0) throw new Error(`Unable to create base snapshot: ${pin.stderr.trim() || pin.stdout.trim()}`);
    const baseline = path.join(baseDirectory, ".enola", "baseline");
    // Enola defaults the actor to `git config user.name`, which on a runner is unset or a
    // bot. The name history records for the pull request's own head commit is the one
    // the authorship shares are measured in.
    const author = inputs.reviewers && !inputs.author ? await commitAuthor(headRoot, revisions.authorSha) : inputs.author;
    const headInputs = { ...inputs, config: headConfig, author };
    const result = await capture(installed.path, checkArguments(headInputs, baseline), headDirectory, true);
    let verdict;
    try {
      verdict = parseVerdict(result.stdout);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${result.stderr.trim()}`.trim());
    }
    // A status this action has not been taught is a reason to say so, not to fail a job
    // Enola passed. The exit code decides in that case; see parseVerdict.
    if (!isKnownStatus(verdict.status)) {
      core.warning(
        `Enola reported the status "${verdict.status}", which this version of the action does not know. ` +
          `Reading its exit code (${result.exitCode}) instead. Upgrading enola-action will report it properly.`,
      );
    }
    assertExitCode(verdict, result.exitCode);
    await saveVerdict(verdictFile, result.stdout);

    core.setOutput("status", verdict.status);
    core.setOutput("partial", isPartial(verdict));
    core.setOutput("regressions", regressionCount(verdict));
    core.setOutput("advisories", (verdict.advisories || []).length);
    core.setOutput("ungraded-facts", ungradedFacts(verdict));
    core.setOutput("ungraded-findings", ungradedFindings(verdict));
    core.setOutput("facts-added", verdict.facts_added);
    core.setOutput("facts-removed", verdict.facts_removed);
    core.setOutput("edges-added", verdict.edges_added);
    core.setOutput("edges-removed", verdict.edges_removed);
    core.setOutput("verdict-file", verdictFile);

    logVerdict(verdict);
    if (inputs.annotations) annotate(verdict, headDirectory, headRoot);
    if (inputs.sarif) {
      await fs.writeFile(sarifFile, `${toSarif(verdict, installed.version, headDirectory, headRoot)}\n`, "utf8");
      core.setOutput("sarif-file", sarifFile);
    }
    if (inputs.summary) {
      await writeSummary(verdict, revisions.baseSha, revisions.headSha, installed.version, inputs.detail);
    }
    if (inputs.prComment) {
      await commentOnPullRequest(inputs, verdict, result.exitCode, payload, revisions, installed.version);
    }

    if (jobFailed(verdict, result.exitCode)) {
      core.setFailed(failureMessage(verdict, result.exitCode));
    }
  } finally {
    await removeWorktree(headRoot, baseRoot);
  }
}

// The pull request comment. Never allowed to change the job's outcome: a token that
// cannot write (every pull request from a fork gets a read-only one) is a warning, and
// the job passes or fails on the verdict exactly as it would without the comment.
async function commentOnPullRequest(
  inputs: Inputs,
  verdict: Verdict,
  exitCode: number,
  payload: WebhookPayload,
  revisions: RevisionContext,
  version: string,
): Promise<void> {
  const issueNumber = payload.pull_request?.number;
  if (!issueNumber) {
    core.info(`pr-comment: not a pull request event (${revisions.eventName || "unknown"}), so no comment.`);
    return;
  }
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository || !inputs.token) {
    core.warning("pr-comment: GITHUB_REPOSITORY or the token is missing, so no comment was posted.");
    return;
  }
  const server = process.env.GITHUB_SERVER_URL || "https://github.com";
  const runId = process.env.GITHUB_RUN_ID;
  const ctx = {
    marker: commentMarker(inputs.prCommentKey || inputs.workingDirectory),
    baseSha: revisions.baseSha,
    headSha: revisions.headSha,
    version,
    runUrl: runId ? `${server}/${repository}/actions/runs/${runId}` : undefined,
  };
  const earned = shouldComment(inputs.prCommentWhen, verdict, exitCode);
  try {
    const result = await upsertComment(
      { apiUrl: process.env.GITHUB_API_URL || "https://api.github.com", token: inputs.token, repository, issueNumber },
      ctx.marker,
      earned ? renderComment(verdict, ctx) : renderResolvedComment(ctx),
      earned,
    );
    if (result.url) core.setOutput("comment-url", result.url);
    core.info(
      result.action === "skipped"
        ? `pr-comment: nothing to report under pr-comment-when: ${inputs.prCommentWhen}.`
        : `pr-comment: ${result.action} ${result.url}`,
    );
  } catch (error) {
    core.warning(`pr-comment: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Why the job is red, in the words of the status that made it red. A partial regression
// is a real one — of the producers both snapshots share — and saying only that much is
// what keeps it from reading as a verdict over the whole graph.
function failureMessage(verdict: Verdict, exitCode: number): string {
  const partial = isPartial(verdict) ? " Only the producers both snapshots share were graded." : "";
  switch (verdict.status) {
    case "regression":
    case "partial_regression":
      return `${regressionCount(verdict)} architectural regression(s) introduced.${partial}`;
    case "incomparable":
      return "Enola refused to grade incomparable snapshots.";
    case "usage_error":
      return "Enola could not complete the architecture check.";
    default:
      return `Enola exited ${exitCode} with status "${verdict.status}".`;
  }
}

if (process.env.NODE_ENV !== "test") {
  run().catch((error: unknown) => core.setFailed(error instanceof Error ? error.message : String(error)));
}
