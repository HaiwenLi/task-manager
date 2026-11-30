import type { AgentAdapter, PromptResult } from "./adapters/types.js";
import type { Execution } from "./execution.js";
import { DRIFT_HINTS, type Task } from "./task-file.js";

export type Verdict = "pass" | "fail" | "unclear";

/** One criterion's outcome, as reported by the reviewer. */
export type CriterionResult = { id: string; pass: boolean; evidence: string };

/**
 * The reviewer's whole answer. `unclear` is the safe verdict: it parks the task
 * for a human instead of spending a retry on a guess. `raw` keeps the model's
 * actual words so a parse failure can be diagnosed instead of guessed at.
 */
export type ReviewResult = {
  verdict: Verdict;
  criteria: CriterionResult[];
  defects: string[];
  summary: string;
  /**
   * Differences the reviewer attributed to someone else and excused under the
   * task's `tolerate` declaration. Recorded, never silent: a tolerated change is
   * still a fact a human should be able to read back from `review.json`.
   */
  externalChanges: string[];
  raw?: string;
  /** The independent reviewer session, for evidence and usage joins. */
  reviewerSessionId?: string;
  /**
   * The backend's own text of a provider refusal: the first non-empty line of
   * the turn's output, or `no output`, cut to 240 characters — bounded the way
   * the worker bounds a refused turn's. Present only with `failure: "provider"`.
   */
  refusalText?: string;
  /** The backend rejected the review turn itself (quota/auth/5xx); no judging happened. */
  failure?: "provider";
};

export type ReviewEvidence = {
  task: Task;
  spec: string;
  acceptanceMarkdown: string;
  handoff: string | null;
  journal: string[];
  /**
   * What changed in the workdir (`git status --porcelain` + `git diff --stat`,
   * line-capped), or null when it was never collected. It is a footprint, not
   * a deliverable list: absent files may be tolerated external drift, present
   * files may still be wrong.
   */
  changes?: { status: string; diffStat: string } | null;
  /**
   * When this attempt started and when the work was handed to the review. The
   * reviewer needs both edges to tell "this changed while the task ran" from
   * "this was never done": the first is drift, the second is a defect.
   */
  window: { startedAt: string; finishedAt: string };
  /**
   * Where the complete acceptance record lives (a JSON file whose `output`
   * field holds the whole log). The prompt can only carry a clipped view of
   * a long log; with this path the reviewer reads the omitted middle with its
   * own tools instead of returning `unclear` for evidence it was never shown
   * (2026-11-24: a 126k-character log lost 108k in the middle, and four of
   * five criteria came back "cannot decide" for exactly that reason).
   */
  acceptanceLogPath?: string;
  /**
   * What the tasks this one builds on produced (see `dependencySummary`).
   * Present only for a task with dependencies: an integrating task is judged
   * on how it put the parts together, so the reviewer is told what the parts
   * were and where their evidence lives, instead of re-judging them.
   */
  dependencies?: string;
};

/** How much of the acceptance log rides in the prompt (head and tail). */
const ACCEPTANCE_CLIP_CHARS = 18_000;

/**
 * Long evidence must not ride the agent argv unbounded: Windows caps a spawn
 * command line near 32k characters, and 2026-11-23 saw a 45k-character
 * acceptance log kill the review spawn with ENAMETOOLONG after the work had
 * already succeeded. Keep the head and the tail — per-checkpoint PASS spam
 * lives in the middle, failures and the summary live at the end — and mark
 * the cut so the reviewer knows it saw a clip, never a silent hole.
 */
function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n\n[…taskctl 截断：原文 ${text.length} 字符，此处省略 ${text.length - maxChars} 字符（保留开头与结尾）…]\n\n${text.slice(text.length - tail)}`;
}

/**
 * What to tell the reviewer about the part of a long acceptance log the
 * prompt cannot carry.
 */
function acceptanceClipNote(evidence: ReviewEvidence): string[] {
  if (evidence.acceptanceMarkdown.trim().length <= ACCEPTANCE_CLIP_CHARS) return [];
  if (evidence.acceptanceLogPath === undefined) {
    return ["", "（上面的验收输出被截断，中段未展示；判据若依赖中段的证据，如实判 unclear，并在 evidence 里写明是哪一段看不到。）"];
  }
  return [
    "",
    `上面只是开头与结尾。完整验收输出在这个文件的 output 字段里：${evidence.acceptanceLogPath}`,
    "判据所需的证据落在被省略的中段时，先用你的工具读取这个文件（文件很大时按关键字搜索，如用例名或 [tol]），读到再判；不要因为证据不在上面的片段里就判 unclear。只有读过完整输出仍找不到证据，才判 unclear。",
  ];
}

/**
 * The reviewer sees evidence, never the worker's conversation: spec, the
 * acceptance command and its result, the handoff note, the journal tail. It is
 * asked for one JSON object so a stray sentence cannot silently become a verdict.
 */
export function buildReviewPrompt(evidence: ReviewEvidence): string {
  return [
    "你是独立复核者。你只能依据下面这些材料判断，不要猜测你没看到的东西。",
    "你的默认立场是压力测试：先找做不到、说不通、缺证据的地方；不要因为是「完成了」就倾向通过。",
    "",
    "## 任务",
    `标题：${evidence.task.title}`,
    "验收标准：",
    ...evidence.task.criteria.map((criterion) => `- ${criterion}`),
    "",
    "## spec",
    evidence.spec.trim(),
    ...(evidence.dependencies === undefined ? [] : [
      "",
      "## 依赖任务的结果（本任务所整合的前置任务；只列结论与出处）",
      evidence.dependencies,
      "这些任务已各自验收；本条复核判断的是整合，不是重判它们。",
    ]),
    "",
    "## 验收命令与结果",
    clip(evidence.acceptanceMarkdown.trim(), ACCEPTANCE_CLIP_CHARS) || "(没有验收记录)",
    ...acceptanceClipNote(evidence),
    "",
    "## 工作区改动清单（git status --porcelain）",
    evidence.changes?.status.trim() || "(未收集)",
    "",
    "## 改动统计（git diff --stat）",
    evidence.changes?.diffStat.trim() || "(未收集)",
    "",
    "## 执行者的交接笔记",
    clip(evidence.handoff?.trim() ?? "", 8_000) || "(没有交接笔记)",
    "",
    "## 容忍的外部变更",
    ...(evidence.task.tolerate.length > 0
      ? evidence.task.tolerate.map((kind) => `- ${kind}：${DRIFT_HINTS[kind]}`)
      : ["(本任务没有声明；任何附带改动都按原规则判定)"]),
    "",
    "## 时间窗口",
    `本次执行开始：${evidence.window.startedAt}`,
    `交给复核：${evidence.window.finishedAt}`,
    "",
    "## 运行日志尾部",
    ...(evidence.journal.length > 0 ? clip(evidence.journal.join("\n"), 4_000).split("\n") : ["(空)"]),
    "",
    "## 规则",
    "1. 逐条判定上面的验收标准，id 用 C1、C2 原样。",
    "2. 证据不足以下结论时判 unclear，不要为了给出结论而猜。",
    "3. 不要评价你没看到的实现细节，也不要要求额外的材料。",
    "4. 只输出一个 JSON 对象，不要写解释、不要用代码块包裹。",
    "5. 只有「容忍的外部变更」里列出的类别可以归因为外部变更；清单外的结构变化（删列、改表头含义等）仍按原规则判 fail。",
    "6. 归因为外部变更的差异写进 externalChanges，每条以标准编号开头（如 `C1：表头多出备注列`），说明它影响了哪条；这类差异本身不构成 fail 的理由。",
    "7. 本任务自己该写的东西没写、写错、写少了，必须 fail——外部变更不能当挡箭牌。",
    "8. 时间上从严，但只针对本任务该产出的内容：涉及该写的行、该改对的单元格这类交付内容时，证据说明不了先后的按本任务的问题处理（判 fail 或 unclear），不要替它猜成外部变更；纯属别人追加的结构（多一列、多一个文件）按类别归因，不必证明先后。",
    "9. 每条 evidence 必须写清楚「读了哪个产物/文件的哪一部分、实际看到了什么」，拿出处和观察说话。只在说不到具体产物、说不出观察时，才允许 evidence 为空——空 evidence 的那条标准判 unclear。",
    "10. 每个 defects 条目用严重级前缀开头：🔴 是必须返工才能过、🟡 是明显缺陷、🟢 是无关痛痒的挑剔。只有 🔴 或 🟡 可以当作 fail 的理由；如果只有 🟢，不要 fail。",
    "11. summary 先写你对本任务和验收标准的复述（我要求它做什么、做到什么算过），再写结论。如果你连任务和判据都复述不清楚，或者复述和上面给出的标准对不上，判 unclear——那不是产物的问题，是判据本身没写清楚。",
    "12. 「工作区改动清单／改动统计」是执行足迹的线索，不是验收依据：不在清单里的差异可能是被容忍的外部变更（按容忍规则归因），在清单里也不等于符合标准；结论仍以产物本身为准。清单标注「不可用」或「截断」时，按信息缺失处理，不要猜。",
    "13. 验收输出很长时上面只给了开头与结尾，完整输出的文件路径写在那一节里；判据依赖中段证据时先用工具读那个文件再判，这不属于「要求额外材料」。",
    "",
    "JSON 形状：",
    `{"verdict":"pass|fail|unclear","criteria":[{"id":"C1","pass":true,"evidence":"读了 <文件>，看到 <事实>"}],"externalChanges":["归因为外部变更的差异"],"defects":["🔴 必须修的点 / 🟢 挑剔项"],"summary":"一句话复述你怎么理解本任务与判据，再给结论"}`,
  ].join("\n");
}

/**
 * Turn a reviewer's raw text into a {@link ReviewResult}. Anything that cannot
 * be read as a well-formed verdict becomes `unclear`, never `fail`: a mangled
 * answer is not evidence that the work is wrong, and a `fail` would spend a
 * retry on a parsing problem.
 */
export function parseVerdict(text: string, criteria: string[]): ReviewResult {
  const ids = criteria.map((criterion) => criterion.split(/\s+/)[0]!);
  const parsed = extractJson(text);
  if (parsed === null) {
    return { ...degraded(ids, "reviewer output was not a JSON verdict"), raw: text };
  }
  const verdict = parsed.verdict;
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "unclear") {
    return degraded(ids, "reviewer verdict missing or unknown");
  }
  const reported = new Map<string, CriterionResult>();
  const rawCriteria = Array.isArray(parsed.criteria) ? parsed.criteria : [];
  for (const entry of rawCriteria) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (id.length === 0) continue;
    reported.set(id, {
      id,
      pass: record.pass === true,
      evidence: typeof record.evidence === "string" ? record.evidence : "",
    });
  }
  const merged: CriterionResult[] = ids.map(
    (id) => reported.get(id) ?? { id, pass: false, evidence: "reviewer did not report this criterion" },
  );
  const missing = merged.some((criterion) => criterion.evidence === "reviewer did not report this criterion");
  // Rule 9 of the review prompt: a passing criterion must carry its evidence —
  // what the reviewer actually checked. A pass with no evidence is a claim,
  // not a judgement, and the verdict it carries degrades to unclear instead
  // of spending a finish on it. A *failed* criterion with no evidence still
  // names the criterion that failed, which is the rework's instruction either
  // way, so it keeps its verdict.
  const unevidencedPass = merged.some((criterion) => criterion.pass && criterion.evidence.trim().length === 0);
  const defects = Array.isArray(parsed.defects)
    ? parsed.defects.filter((defect): defect is string => typeof defect === "string")
    : [];
  const externalChanges = Array.isArray(parsed.externalChanges)
    ? parsed.externalChanges
        .filter((change): change is string => typeof change === "string")
        .map((change) => change.trim())
        .filter((change) => change.length > 0)
    : [];
  const summary = typeof parsed.summary === "string" ? parsed.summary : "";
  const allPassed = merged.every((criterion) => criterion.pass);

  if (missing || unevidencedPass || verdict === "unclear") {
    return { verdict: "unclear", criteria: merged, defects, summary, externalChanges, raw: text };
  }
  if (verdict === "fail" && allPassed) {
    return { verdict: "unclear", criteria: merged, defects, summary, externalChanges, raw: text };
  }
  // A "pass" that contradicts its own criterion results is a fail: the
  // per-criterion evidence is the specific claim, the overall word is not.
  if (verdict === "pass" && !allPassed) {
    return { verdict: "fail", criteria: merged, defects, summary, externalChanges, raw: text };
  }
  return { verdict, criteria: merged, defects, summary, externalChanges, raw: text };
}

/** Run one review turn in a fresh session and parse its verdict. */
export async function runReview(
  deps: ReviewDeps,
  evidence: ReviewEvidence,
): Promise<ReviewResult> {
  return startReview(deps, evidence).result;
}

export type ReviewDeps = { adapter: AgentAdapter; cwd: string; model?: string; effort?: string; title?: string };

/**
 * A review turn as a cancellable handle. The worker needs the handle, not just
 * the promise: a review that times out must be stopped and confirmed stopped
 * before the task is retried (ADR-0007).
 */
export function startReview(deps: ReviewDeps, evidence: ReviewEvidence): Execution<ReviewResult> {
  const args = {
    text: buildReviewPrompt(evidence),
    cwd: deps.cwd,
    model: deps.model,
    effort: deps.effort,
    title: `review: ${deps.title ?? evidence.task.title}`,
  };
  const finish = (result: PromptResult): ReviewResult => {
    if (result.exitCode === 0) {
      return { ...parseVerdict(result.text, evidence.task.criteria), ...(result.sessionId ? { reviewerSessionId: result.sessionId } : {}) };
    }
    const degradedResult = degraded(
      evidence.task.criteria.map((criterion) => criterion.split(/\s+/)[0]!),
      `review turn failed with exit ${result.exitCode}`,
    );
    // A backend rejection is not a verdict: the worker must retry, not ask a
    // human to judge work the reviewer never looked at. The backend's own text
    // rides along, so the deferral record can name each reviewer model's reason
    // the way it names a worker model's.
    return result.failure === "provider"
      ? { ...degradedResult, failure: "provider", refusalText: refusalText(result.text), ...(result.sessionId ? { reviewerSessionId: result.sessionId } : {}) }
      : { ...degradedResult, ...(result.sessionId ? { reviewerSessionId: result.sessionId } : {}) };
  };

  if (deps.adapter.start) {
    const inner = deps.adapter.start(args);
    return {
      result: inner.result.then(finish),
      inspect: inner.inspect,
      cancel: inner.cancel,
      // A cooperative inner execution is raced against no stop: dropping the
      // flag would let `controlled` cancel a turn that cannot prove it stopped.
      ...(inner.interruptible === undefined ? {} : { interruptible: inner.interruptible }),
    };
  }
  let state: "running" | "exited" = "running";
  const result = deps.adapter.prompt(args).then(finish).finally(() => { state = "exited"; });
  // A prompt-only adapter cannot prove cancellation: the review finishes on
  // its own, and the stop surfaces at the next `controlled`.
  return { result, inspect: () => ({ state }), cancel: async () => false, interruptible: false };
}

function degraded(ids: string[], reason: string): ReviewResult {
  return {
    verdict: "unclear",
    criteria: ids.map((id) => ({ id, pass: false, evidence: reason })),
    externalChanges: [],
    defects: [],
    summary: reason,
  };
}

/**
 * The backend's own text of a refusal, the expression `refusalReason` keeps
 * (`src/model-wait.ts`): the first non-empty trimmed line of the turn's output,
 * or `no output`, cut to 240 characters.
 */
function refusalText(text: string): string {
  const first = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "no output";
  return first.slice(0, 240);
}

/** Try the fenced block first, then the outermost braces; null when neither parses. */
export function extractJson(text: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate.trim());
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}
