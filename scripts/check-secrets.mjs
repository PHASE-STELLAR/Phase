#!/usr/bin/env node
// Secret-leak scan over tracked files. No dependencies; runs in CI before install.
// Usage: node scripts/check-secrets.mjs            (scans `git ls-files`)
//        node scripts/check-secrets.mjs <file...>  (scans given files)
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"

export const PATTERNS = [
  { name: "stellar-secret-seed", re: /\bS[A-Z2-7]{55}\b/g },
  { name: "aws-access-key-id", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "private-key-block", re: /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/g },
  { name: "stripe-live-key", re: /\bsk_live_[0-9a-zA-Z]{16,}\b/g },
  {
    name: "assigned-secret",
    re: /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*["'][A-Za-z0-9+/_\-]{32,}["']/gi,
  },
]

// Files whose contents are expected to look like hashes or generated data.
const SKIP = [/\.lock$/, /package-lock\.json$/, /test_snapshots\//, /\.(png|jpe?g|gif|webp|ico|woff2?|wasm)$/i]

export function scanText(text) {
  const findings = []
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) {
      findings.push({ rule: name, line: text.slice(0, m.index).split("\n").length })
    }
  }
  return findings
}

function listFiles(args) {
  if (args.length) return args
  return execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean)
}

function main() {
  const files = listFiles(process.argv.slice(2)).filter((f) => !SKIP.some((r) => r.test(f)))
  let total = 0
  for (const file of files) {
    let text
    try {
      if (!statSync(file).isFile() || statSync(file).size > 2_000_000) continue
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    if (text.includes("\u0000")) continue
    for (const f of scanText(text)) {
      // Report rule and location only. Never print the matched value.
      console.error(`${file}:${f.line} [${f.rule}]`)
      total++
    }
  }
  if (total > 0) {
    console.error(`\n${total} potential secret(s) found. Remove them or rotate the credential.`)
    process.exit(1)
  }
  console.log(`Secret scan clean (${files.length} files).`)
}

if (process.argv[1]?.endsWith("check-secrets.mjs")) main()
