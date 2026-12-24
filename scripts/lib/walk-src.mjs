import { readdirSync } from "node:fs";
import { join } from "node:path";

export function walkSrc(dir, filter) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSrc(full, filter));
    } else if (entry.isFile() && (!filter || filter(entry.name, full))) {
      out.push(full);
    }
  }
  return out.sort();
}
