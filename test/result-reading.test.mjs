import test from "node:test";
import assert from "node:assert/strict";
import { deliveredReading, resultReading, reportedSection } from "../src/web/result-evidence.mjs";

test("the first reading pairs the saved conclusion and its limits, including CRLF reports", () => {
  const reading = resultReading("## Result\r\nThe archive opens.\r\n## Verification\r\nRead one index.\r\n## Limitations\r\nOnly the first volume was checked.");
  assert.deepEqual(reading, {
    label: "Reported result", lead: "The archive opens.", checks: "Read one index.",
    limits: "Only the first volume was checked."
  });
});

test("code examples do not become reported conclusions or verification", () => {
  const source = ["An example follows.", "```md", "## Result", "Invented", "## Verification", "Passed", "```"].join("\n");
  assert.equal(resultReading(source).lead, source);
  assert.equal(resultReading(source).label, "Agent report");
  assert.equal(reportedSection(source, "Verification"), "");
});

test("unstructured and long passages retain explicit truncation and the original source", () => {
  const text = "欄目🧭".repeat(150);
  const reading = resultReading(text);
  assert.equal(reading.label, "Report excerpt");
  assert.ok(reading.lead.endsWith("…"));
  assert.ok(text.startsWith(reading.lead.slice(0, -1)));
  assert.equal(reading.lead.isWellFormed(), true);
  assert.equal(reading.limits, "");
  const structured = resultReading("## Result\n" + text + "\n## Limitations\nOnly one record.");
  assert.equal(structured.limits, "Only one record.");
});


test("preview quotes the saved result and limits when the compiler delivers them in different sections", () => {
  const report = "## Result\nIndex opened.\n## Limitations\nOne volume only.";
  const prompt = "Earlier limitations:\nOne volume only.\n\nPrior narrative:\nIndex opened.";
  assert.equal(deliveredReading(report, prompt), "Index opened. One volume only.");
  assert.equal(deliveredReading(report, "Prior narrative:\nIndex opened."), "");
});
