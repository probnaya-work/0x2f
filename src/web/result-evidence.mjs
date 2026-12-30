// Presentation of saved evidence only. Never infer check success from prose.
// Ignore heading-shaped text inside Markdown fences. Keep the author's lines
// intact so the short reading and the complete report refer to the same words.
function reportSections(text) {
  const sections = new Map();
  let heading = "";
  let fence = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const title = !fence && /^ {0,3}##[ \t]+(.+?)\s*#*\s*$/.exec(line);
    if (title) { heading = title[1].trim().toLowerCase(); continue; }
    if (marker && !fence) fence = marker;
    else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = null;
    if (!sections.has(heading)) sections.set(heading, []);
    sections.get(heading).push(line);
  }
  return sections;
}

export function reportedSection(text, heading) {
  return reportSections(text).get(heading.toLowerCase())?.join("\n").trim() || "";
}

function passage(text, limit) {
  if (text.length <= limit) return text;
  const end = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  const boundary = end.search(/\s+\S*$/);
  return (boundary > limit * .7 ? end.slice(0, boundary) : end).trimEnd() + "…";
}

export function resultReading(text) {
  const source = String(text ?? "").trim();
  const sections = reportSections(source);
  const section = name => sections.get(name)?.join("\n").trim() || "";
  const result = section("result");
  const lead = passage(result || source, 260);
  return {
    lead,
    label: result ? "Reported result" : lead === source ? "Agent report" : "Report excerpt",
    limits: passage(section("limitations"), 420),
    checks: passage(section("verification"), 210)
  };
}

// The continuation compiler can move limitations ahead of the result. Check
// each quotation against the reviewed prompt rather than assuming their order.
export function deliveredReading(report, prompt) {
  const { lead, limits } = resultReading(report);
  const passages = [lead, limits].filter(Boolean);
  return passages.every(text => prompt.includes(text.replace(/…$/, ""))) ? passages.join(" ") : "";
}

export function resultEvidence(result, events = []) {
  const starts = new Map();
  const key = e => JSON.stringify([e.run ?? 1, e.executionId ?? 'legacy', e.toolCallId]);
  const receipts = [];
  for (const e of events) {
    if (["tool.started", "tool.updated"].includes(e.type) && e.toolCallId != null) starts.set(key(e), e);
    if (e.type !== 'tool.completed') continue;
    receipts.push({
    toolCallId: e.toolCallId,
    executionId: e.executionId,
    command: e.command ?? starts.get(key(e))?.input?.command,
    output: e.output, outputTruncated: e.outputTruncated === true,
    exitCode: Number.isInteger(e.exitCode) ? e.exitCode : null,
    status: e.status ?? (e.isError ? "failed" : "completed; exit code unknown")
    });
  }
  const visibleReceipts = receipts.filter(e => e.command || e.output || e.exitCode !== null);
  return {
    verification: reportedSection(result, "Verification") || "Not recorded.",
    commands: events.filter(e => ["tool.started", "tool.updated"].includes(e.type) && typeof e.input?.command === "string").map(e => e.input.command),
    receipts: visibleReceipts,
    receipt: visibleReceipts.length ? `${visibleReceipts.length} recorded tool receipt(s); provider output and exit codes are evidence, not independent proof of task acceptance.`
      : "Separate successful check receipt: not recorded."
  };
}
