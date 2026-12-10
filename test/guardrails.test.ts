import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { isPrivateAddress, isPrivateIpv4, isPrivateIpv6, normalizeGlobPattern } from "../src/code-mode-mcp.mjs";
import { hasSensitiveShellToken, isAgyCommand } from "../src/subagent-broker.js";

const octet = gen.int({ min: 0, max: 255 });
const ipv4 = gen.tuple(octet, octet, octet, octet);
const hexGroup = gen.int({ min: 0, max: 0xffff }).map((value) => value.toString(16));

const privateIpv4 = gen.oneOf(
  ipv4.map(([, b, c, d]) => `127.${b}.${c}.${d}`),
  ipv4.map(([, b, c, d]) => `10.${b}.${c}.${d}`),
  ipv4.map(([, b, c, d]) => `172.${16 + (b % 16)}.${c}.${d}`),
  ipv4.map(([a, b, c]) => `192.168.${a}.${b}`),
  ipv4.map(([a, b]) => `169.254.${a}.${b}`),
  ipv4.map(([, b, c, d]) => `100.${64 + (b % 64)}.${c}.${d}`),
  ipv4.map(([a, b, c]) => `0.${a}.${b}.${c}`),
  ipv4.map(([a, b, c, d]) => `${224 + (a % 32)}.${b}.${c}.${d}`),
);

const malformedIpv4 = gen.oneOf(
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `${a}.${b}.${c}`),
  gen.tuple(octet, octet, octet, octet, octet).map(([a, b, c, d, e]) => `${a}.${b}.${c}.${d}.${e}`),
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `x.${a}.${b}.${c}`),
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `${a}.${b}.${c}.${256 + (a % 744)}`),
);

const publicIpv4 = gen
  .tuple(gen.int({ min: 1, max: 254 }), gen.constantFrom("1.1.1", "8.8.8", "93.184.216"))
  .map(([d, base]) => `${base}.${d}`);

const ipv4Case = gen.oneOf(
  privateIpv4.map((ip) => ({ ip, expected: true })),
  malformedIpv4.map((ip) => ({ ip, expected: true })),
  publicIpv4.map((ip) => ({ ip, expected: false })),
);

propTest(
  "isPrivateIpv4 classifies private, reserved, malformed, and public IPv4 addresses",
  property(ipv4Case, ({ ip, expected }) => {
    expect(isPrivateIpv4(ip)).toBe(expected);
    if (!expected) expect(isPrivateAddress(ip)).toBe(false);
  }),
);

const privateIpv6 = gen.oneOf(
  gen.constant("::"),
  gen.constant("::1"),
  hexGroup.map((h) => `fe80::${h}`),
  hexGroup.map((h) => `fc00::${h}`),
  hexGroup.map((h) => `fd12::${h}`),
  hexGroup.map((h) => `ff02::${h}`),
  hexGroup.map((h) => `2001:db8::${h}`),
  gen.int({ min: 0, max: 255 }).map((d) => `::ffff:127.0.0.${d}`),
  gen.int({ min: 0, max: 255 }).map((d) => `::ffff:10.0.0.${d}`),
  gen.constant("::ffff:7f00:1"),
);

const overfullIpv6 = gen.int({ min: 3, max: 6 }).flatMap((headCount) =>
  gen
    .array(hexGroup, { minLength: headCount, maxLength: headCount })
    .flatMap((head) =>
      gen
        .array(hexGroup, { minLength: 9 - headCount, maxLength: 6 })
        .map((tail) => `${head.join(":")}::${tail.join(":")}`),
    ),
);

const malformedIpv6 = gen.oneOf(
  gen.tuple(hexGroup, hexGroup).map(([a, b]) => `${a}::${b}::1`),
  gen.constantFrom("zz::1", "fe80::gggg", "12345::1", "::ffff:1.2.3.999"),
  overfullIpv6,
);

const publicIpv6 = gen.int({ min: 1, max: 255 }).map((h) => `2606:4700:4700::${h.toString(16)}`);

const ipv6Case = gen.oneOf(
  privateIpv6.map((addr) => ({ addr, expected: true })),
  malformedIpv6.map((addr) => ({ addr, expected: true })),
  publicIpv6.map((addr) => ({ addr, expected: false })),
);

propTest(
  "isPrivateIpv6 fails closed on private, IPv4-mapped private, and malformed IPv6 addresses without throwing",
  property(ipv6Case, ({ addr, expected }) => {
    expect(() => isPrivateIpv6(addr)).not.toThrow();
    expect(isPrivateIpv6(addr)).toBe(expected);
  }).example([{ addr: "0:0:0::0:0:0:0:0:0", expected: true }]),
);

const agyCommand = gen
  .tuple(
    gen.constantFrom("", "echo ok && ", "ls | ", "cmd; "),
    gen.constantFrom("", "C:\\bin\\", "/usr/local/bin/"),
    gen.constantFrom("agy", "agy.exe"),
    gen.constantFrom("", " --help", " run", " status"),
  )
  .map(([prefix, dir, binary, args]) => `${prefix}${dir}${binary}${args}`);

const agyCase = gen.oneOf(
  agyCommand.map((command) => ({ command, expected: true })),
  gen
    .constantFrom("git status", "ls -la", "bun test", "echo strategy")
    .map((command) => ({ command, expected: false })),
);

propTest(
  "isAgyCommand detects agy invocations across prefixes, separators, and suffixes",
  property(agyCase, ({ command, expected }) => {
    expect(isAgyCommand(command)).toBe(expected);
  }),
);

const sensitiveCommand = gen
  .tuple(
    gen.constantFrom("cat ", "type ", "echo ", "env FOO="),
    gen.constantFrom("", '"', "'"),
    gen.constantFrom(".env", ".ssh/id_rsa", "dir/credentials.json", "/etc/passwd"),
  )
  .map(([prefix, quote, path]) => `${prefix}${quote}${path}${quote}`);

const shellCase = gen.oneOf(
  sensitiveCommand.map((command) => ({ command, expected: true })),
  gen
    .constantFrom("cat src/index.ts", "ls src", "cat .env.example")
    .map((command) => ({ command, expected: false })),
);

propTest(
  "hasSensitiveShellToken blocks sensitive paths across quotes and assignments",
  property(shellCase, ({ command, expected }) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  }),
);
