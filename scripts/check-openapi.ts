import { readFileSync } from "node:fs"
import { buildOpenApiSpec } from "../lib/openapi/registry"
const expected = JSON.stringify(buildOpenApiSpec(), null, 2) + "\n"
const actual = readFileSync("openapi.json", "utf8")
if (actual !== expected) { console.error("OpenAPI spec drift detected"); process.exit(1) }
console.log("OpenAPI spec up to date")
