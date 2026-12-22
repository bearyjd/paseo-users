import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Plan } from "./plan.js";
import { renderNotice } from "../../server/people/notice.js";

export { renderNotice };

/** One `notice-<name>.md` per person in the plan, into outDir (0644; contains nothing secret). */
export async function writeNotices(plan: Plan, outDir: string): Promise<string[]> {
  // Render every page first: a person who cannot be described safely stops the whole set before any file is written.
  const pages = plan.people.map((p) => ({ name: p.name, text: renderNotice(p) }));
  const written: string[] = [];
  for (const { name, text } of pages) {
    const path = join(outDir, `notice-${name}.md`);
    await writeFile(path, text, { mode: 0o644 });
    await chmod(path, 0o644);
    written.push(path);
  }
  return written;
}
