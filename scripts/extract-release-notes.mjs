#!/usr/bin/env node
// Extract and validate one release section from CHANGELOG.md.
// Usage: node scripts/extract-release-notes.mjs [version] [--out <path>] [--check]

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeRegExp } from "./lib/isolated-opencode.mjs";

const ALLOWED_AREAS = ["Provider", "Code Mode", "Subagents", "Commands"];
const ALLOWED_SUBSECTIONS = ["Improvements", "Bug fixes"];
const HIGHLIGHT_LIMITS = { maxItems: 5, maxTitle: 60, maxBody: 300 };
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const RELEASE_HEADING_RE = /^## \[?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\]?(?:\s.*)?$/;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function markFenceLines(lines) {
  const inFence = new Array(lines.length).fill(false);
  const unclosedFenceLines = [];
  let open = false;
  let openLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (open && RELEASE_HEADING_RE.test(lines[i])) {
      unclosedFenceLines.push(openLine);
      open = false;
    }
    if (lines[i].trim().startsWith("```")) {
      inFence[i] = true;
      if (open) {
        open = false;
      } else {
        open = true;
        openLine = i;
      }
    } else {
      inFence[i] = open;
    }
  }
  if (open) unclosedFenceLines.push(openLine);
  return { inFence, unclosedFenceLines };
}

function stripBold(value) {
  return value.replace(/\*\*(.+?)\*\*/g, "$1");
}

function stripLinks(value) {
  return value.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

function collapseWhitespace(value) {
  return value.replace(/\s+/g, " ").trim();
}

function plainTitle(value) {
  return collapseWhitespace(stripLinks(stripBold(value)));
}

function plainBody(value) {
  const withoutLinkGroup = value.replace(/\s*\((?:\[[^\]]*\]\([^)]*\)(?:,\s*)?)+\)\s*$/, "");
  return collapseWhitespace(stripLinks(stripBold(withoutLinkGroup)));
}

export function extractReleaseNotes(changelogText, version) {
  const text = String(changelogText ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const { inFence } = markFenceLines(lines);
  const versionPattern = escapeRegExp(version);
  const headingRe = new RegExp(`^## (?:\\[${versionPattern}\\]|${versionPattern})(?:\\s.*)?$`);

  let headingIndex = -1;
  let heading = null;
  let duplicateCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    if (headingRe.test(lines[i])) {
      duplicateCount += 1;
      if (headingIndex === -1) {
        headingIndex = i;
        heading = lines[i];
      }
    }
  }

  if (headingIndex === -1) {
    return { found: false, heading: null, body: "", duplicateCount: 0 };
  }

  const bodyLines = [];
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    if (!inFence[i] && /^## /.test(lines[i])) break;
    bodyLines.push(lines[i]);
  }
  while (bodyLines.length > 0 && bodyLines[0].trim() === "") bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") bodyLines.pop();

  return { found: true, heading, body: bodyLines.join("\n"), duplicateCount };
}

export function validateReleaseNotes(body) {
  const errors = [];
  const warnings = [];
  const highlights = [];
  const areas = [];

  const text = String(body ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const { inFence, unclosedFenceLines } = markFenceLines(lines);

  if (text.trim() === "") {
    errors.push("release notes body is empty");
  }
  for (const fenceLine of unclosedFenceLines) {
    errors.push(`line ${fenceLine + 1}: unclosed code fence`);
  }

  const validSections = new Set(["Highlights", "Upgrade notes", ...ALLOWED_AREAS]);
  const seenSections = new Set();
  const sectionHasBullet = new Map();
  const seenSubsections = new Map();
  const subsectionHasBullet = new Map();

  let currentSection = null;
  let currentSubsection = null;
  let firstSectionSeen = false;
  let maxRank = -1;

  const recordHighlight = (bullet, lineNumber) => {
    const match = /^\*\*(.+?)\*\*:\s+(.+)$/.exec(bullet);
    if (match === null) {
      errors.push(`line ${lineNumber}: highlight must use "- **Title**: body" format`);
      return;
    }
    const title = plainTitle(match[1]);
    const highlightBody = plainBody(match[2]);
    highlights.push({ title, body: highlightBody });
    if (title.length > HIGHLIGHT_LIMITS.maxTitle) {
      warnings.push(`line ${lineNumber}: highlight title is ${title.length} characters (max ${HIGHLIGHT_LIMITS.maxTitle}): "${title}"`);
    }
    if (highlightBody.length > HIGHLIGHT_LIMITS.maxBody) {
      warnings.push(`line ${lineNumber}: highlight body is ${highlightBody.length} characters (max ${HIGHLIGHT_LIMITS.maxBody}): "${title}"`);
    }
    if (highlights.length > HIGHLIGHT_LIMITS.maxItems) {
      errors.push(`line ${lineNumber}: ${highlights.length} highlights exceed the limit of ${HIGHLIGHT_LIMITS.maxItems}`);
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (inFence[i]) continue;
    const line = lines[i];
    if (line.trim() === "") continue;

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const isTopSection = heading !== null && heading[1].length === 3;
    if (!firstSectionSeen && !isTopSection) {
      errors.push(`line ${i + 1}: content before the first ### section is not allowed`);
    }
    if (isTopSection) firstSectionSeen = true;

    if (heading !== null) {
      const level = heading[1].length;
      const name = heading[2].trim();

      if (level <= 2 || level >= 5) {
        errors.push(`line ${i + 1}: "${heading[1]} ${name}" heading is not allowed inside release notes`);
        continue;
      }

      if (level === 3) {
        if (!validSections.has(name)) {
          errors.push(`line ${i + 1}: unknown ### section "${name}" (expected Highlights, Upgrade notes, ${ALLOWED_AREAS.join(", ")})`);
        }
        if (seenSections.has(name)) {
          errors.push(`line ${i + 1}: duplicate ### section "${name}"`);
        } else {
          seenSections.add(name);
          sectionHasBullet.set(name, false);
          if (ALLOWED_AREAS.includes(name)) areas.push(name);
        }
        const rank = name === "Highlights" ? 0 : name === "Upgrade notes" ? 1 : 2;
        if (rank < maxRank) {
          errors.push(`line ${i + 1}: ### ${name} is out of order`);
        }
        maxRank = Math.max(maxRank, rank);
        currentSection = name;
        currentSubsection = null;
        continue;
      }

      if (currentSection === "Highlights" || currentSection === "Upgrade notes") {
        errors.push(`line ${i + 1}: #### ${name} is not allowed inside ### ${currentSection}`);
      } else if (currentSection !== null && ALLOWED_AREAS.includes(currentSection)) {
        if (!ALLOWED_SUBSECTIONS.includes(name)) {
          errors.push(`line ${i + 1}: unknown #### subsection "${name}" in ### ${currentSection} (expected ${ALLOWED_SUBSECTIONS.join(", ")})`);
        }
        const seen = seenSubsections.get(currentSection) ?? [];
        if (seen.includes(name)) {
          errors.push(`line ${i + 1}: duplicate #### ${name} in ### ${currentSection}`);
        }
        if (name === "Improvements" && seen.includes("Bug fixes")) {
          errors.push(`line ${i + 1}: #### Improvements must come before #### Bug fixes in ### ${currentSection}`);
        }
        seen.push(name);
        seenSubsections.set(currentSection, seen);
        const key = `${currentSection}::${name}`;
        if (!subsectionHasBullet.has(key)) subsectionHasBullet.set(key, false);
      } else {
        errors.push(`line ${i + 1}: #### ${name} is only allowed inside an area section`);
      }
      currentSubsection = name;
      continue;
    }

    if (currentSection === null) continue;

    const isBullet = /^[-*]\s/.test(line);

    if (currentSection === "Highlights" && isBullet) {
      const parts = [line.replace(/^[-*]\s+/, "")];
      let j = i + 1;
      while (j < lines.length && !inFence[j] && /^\s+\S/.test(lines[j])) {
        parts.push(lines[j].trim());
        j += 1;
      }
      sectionHasBullet.set("Highlights", true);
      recordHighlight(parts.join(" "), i + 1);
      i = j - 1;
      continue;
    }

    if (currentSection === "Upgrade notes" && isBullet) {
      sectionHasBullet.set("Upgrade notes", true);
      if (!line.replace(/^[-*]\s+/, "").startsWith("**")) {
        warnings.push(`line ${i + 1}: upgrade note should start with a bold lead-in ("- **Summary.** ...")`);
      }
      continue;
    }

    if (ALLOWED_AREAS.includes(currentSection) && currentSubsection === null) {
      errors.push(`line ${i + 1}: content in ### ${currentSection} must be inside a #### Improvements or #### Bug fixes subsection`);
    }

    if (isBullet) {
      sectionHasBullet.set(currentSection, true);
      if (currentSubsection !== null && ALLOWED_AREAS.includes(currentSection)) {
        subsectionHasBullet.set(`${currentSection}::${currentSubsection}`, true);
      }
    }
  }

  for (const name of seenSections) {
    if (sectionHasBullet.get(name) !== true) {
      errors.push(`### ${name} has no "- " or "* " bullet`);
    }
  }
  for (const [key, hasBullet] of subsectionHasBullet) {
    if (!hasBullet) {
      const [area, name] = key.split("::");
      errors.push(`#### ${name} in ### ${area} has no "- " or "* " bullet`);
    }
  }
  if (areas.length === 0) {
    errors.push(`at least one area section is required (${ALLOWED_AREAS.join(", ")})`);
  }

  return { errors, warnings, highlights, areas };
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { version: null, out: null, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      options.check = true;
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value === "" || value.startsWith("-")) {
        fail("--out requires a path value");
      }
      options.out = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      fail(`unknown flag "${arg}"`);
    } else if (options.version === null) {
      options.version = arg;
    } else {
      fail(`unexpected extra argument "${arg}"`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));

  let version = options.version;
  if (version !== null && version.startsWith("v")) {
    fail(`version "${version}" starts with "v"; use plain numbers only (drop the v), e.g. ${version.slice(1)}`);
  }
  if (version === null) {
    version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;
  }
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    fail(`invalid version "${version}"; expected plain semver like 0.3.0 or 0.13.0-rc.1`);
  }

  const changelogPath = join(repoRoot, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    fail(`CHANGELOG.md not found at ${changelogPath}`);
  }
  const changelog = readFileSync(changelogPath, "utf8");

  const extracted = extractReleaseNotes(changelog, version);
  if (!extracted.found) {
    fail(`CHANGELOG.md has no "## ${version}" section`);
  }
  if (extracted.duplicateCount > 1) {
    fail(`CHANGELOG.md has ${extracted.duplicateCount} "## ${version}" headings`);
  }

  const result = validateReleaseNotes(extracted.body);
  for (const warning of result.warnings) {
    console.error(`warning: ${warning}`);
  }
  for (const error of result.errors) {
    console.error(`error: ${error}`);
  }
  if (result.errors.length > 0) {
    process.exit(1);
  }

  if (options.check) {
    console.error(`PASS release notes for ${version} (${result.areas.join(", ")})`);
    return;
  }

  if (options.out !== null) {
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${extracted.body}\n`, "utf8");
    console.error(`Wrote release notes for ${version} to ${options.out}`);
    return;
  }

  process.stdout.write(`${extracted.body}\n`);
}

function canonicalEntryPath(filePath) {
  const resolved = resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const entryPath = canonicalEntryPath(process.argv[1]);
  const modulePath = canonicalEntryPath(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath;
}

if (isMainEntry()) {
  main();
}
