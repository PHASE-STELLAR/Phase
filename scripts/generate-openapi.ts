import { writeFileSync } from "node:fs"
import { buildOpenApiSpec } from "../lib/openapi/registry"
writeFileSync("openapi.json", JSON.stringify(buildOpenApiSpec(), null, 2) + "\n")
console.log("openapi.json written")
