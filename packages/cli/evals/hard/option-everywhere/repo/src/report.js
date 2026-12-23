export function report(results, format) {
  if (format === "json") return JSON.stringify(results, null, 2);
  const lines = [];
  for (const r of results) {
    if (r.skipped) lines.push(`skipped ${r.file} (${r.skipped})`);
    for (const p of r.problems) lines.push(`${r.file}:${p.line} ${p.message}`);
  }
  const count = results.reduce((n, r) => n + r.problems.length, 0);
  lines.push(count ? `${count} problem${count === 1 ? "" : "s"}` : "no problems");
  return lines.join("\n");
}
