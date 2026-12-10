import { expect } from "bun:test";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { isPathInsideRoot, isSensitiveRelativePath, scrubSecrets } from "../src/security.mjs";

const lowerAlnum = (minLength: number, maxLength: number) =>
  gen.string({ charset: "alphanumeric", minLength, maxLength }).map((value) => value.toLowerCase());

const benignFragment = gen.constantFrom("alpha ", " beta", "gamma: ", " value=", "delta.", "", " \n");

const secretsAndText = gen
  .tuple(
    gen.array(lowerAlnum(1, 4), { minLength: 1, maxLength: 4 }),
    gen.array(benignFragment, { minLength: 1, maxLength: 3 }),
  )
  .map(([bases, fragments]) => {
    const secrets: string[] = [];
    for (const base of bases) {
      secrets.push(`sec_${base}`);
      secrets.push(`sec_${base}${base[0] ?? ""}`);
      if (base.length > 1) secrets.push(`sec_${base.slice(0, 2)}`);
      if (base.length > 2) secrets.push(`sec_${base.slice(0, base.length - 1)}`);
    }
    let text = "";
    for (let index = 0; index < secrets.length; index += 1) {
      text += `${fragments[index % fragments.length] ?? ""}${secrets[index]}`;
    }
    text += fragments[fragments.length - 1] ?? "";
    return { secrets, text };
  });

propTest(
  "scrubSecrets removes all provided secrets and is idempotent",
  property(secretsAndText, ({ secrets, text }) => {
    const out = scrubSecrets(text, secrets);
    for (const secret of secrets) {
      expect(out).not.toContain(secret);
    }
    expect(scrubSecrets(out, secrets)).toBe(out);
  }),
);

const token = lowerAlnum(8, 12);
const upperToken = lowerAlnum(16, 16).map((value) => value.toUpperCase());

const credentialCase = gen
  .tuple(
    gen.tuple(token, upperToken).flatMap(([value, upper]) =>
      gen.oneOf(
        gen.constant({ payload: value, text: `https://user:${value}@example.com/p` }),
        gen.constant({ payload: value, text: `Bearer ${value}` }),
        gen.constant({ payload: value, text: `ghp_${value}` }),
        gen.constant({ payload: upper, text: `AKIA${upper}` }),
        gen.constant({ payload: value, text: `AIza${value}` }),
        gen.constant({ payload: value, text: `password=${value}` }),
      ),
    ),
    gen.constantFrom("", "note ", "auth ", "see "),
    gen.constantFrom("", " done", " end"),
  )
  .map(([credential, prefix, suffix]) => ({
    payload: credential.payload,
    text: `${prefix}${credential.text}${suffix}`,
  }));

propTest(
  "scrubSecrets redacts common credential shapes",
  property(credentialCase, ({ payload, text }) => {
    const out = scrubSecrets(text);
    expect(out).not.toContain(payload);
    expect(out).toContain("[REDACTED]");
    expect(scrubSecrets(out)).toBe(out);
  }),
);

const caseMode = gen.constantFrom("lower", "upper", "mixed");
const caseMask = gen.array(gen.bool(), { minLength: 24, maxLength: 24 });

function applyCase(name: string, mode: "lower" | "upper" | "mixed", mask: readonly boolean[]): string {
  if (mode === "lower") return name.toLowerCase();
  if (mode === "upper") return name.toUpperCase();
  return [...name]
    .map((char, index) => (mask[index % mask.length] ? char.toUpperCase() : char.toLowerCase()))
    .join("");
}

const sensitivePath = gen
  .tuple(
    gen.array(gen.constantFrom("src", "app", "nested"), { minLength: 1, maxLength: 3 }),
    gen.constantFrom(
      ".env",
      ".env.local",
      ".ssh",
      "id_rsa",
      "credentials.json",
      "service-account.json",
      "secret.pem",
    ),
    caseMode,
    caseMask,
    gen.constantFrom("", ".", " ", ". ", ".."),
    gen.constantFrom("/", "\\"),
  )
  .map(([parents, name, mode, mask, trailing, separator]) => {
    const cased = applyCase(name, mode, mask);
    return [...parents, `${cased}${trailing}`].join(separator);
  });

const envTemplates = [".env.example", ".env.sample", ".env.template"];

propTest(
  "isSensitiveRelativePath blocks sensitive names across case, separators, and trailing dots or spaces",
  property(sensitivePath, (candidate) => {
    expect(isSensitiveRelativePath(candidate)).toBe(true);
    for (const template of envTemplates) {
      expect(isSensitiveRelativePath(`src/${template}`)).toBe(false);
    }
  }),
);

const safeSegments = gen.array(gen.constantFrom("a", "b", "dir1", "file.txt"), {
  minLength: 1,
  maxLength: 3,
});

propTest(
  "isPathInsideRoot accepts nested paths and rejects sibling escapes",
  property(safeSegments, (segments) => {
    const root = path.resolve("workspace-root");
    expect(isPathInsideRoot(root, path.join(root, ...segments))).toBe(true);
    const sibling = path.resolve(root, "..", "other-root", ...segments);
    expect(isPathInsideRoot(root, sibling)).toBe(false);
  }),
);
