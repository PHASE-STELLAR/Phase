export type OpenApiOperation = { method: string; path: string; summary: string; auth?: string[]; requestSchema?: string; responseSchema?: string }
export const openApiRegistry: OpenApiOperation[] = [
  { method: "GET", path: "/api/openapi.json", summary: "OpenAPI 3.1 spec" },
  { method: "POST", path: "/api/proofs/submit", summary: "Submit proof", auth: ["sep10"] },
  { method: "POST", path: "/api/x402", summary: "x402 payment gate", auth: ["x402"] },
]
export function buildOpenApiSpec() {
  const paths: Record<string, any> = {}
  for (const op of openApiRegistry) {
    paths[op.path] = paths[op.path] || {}
    paths[op.path][op.method.toLowerCase()] = {
      summary: op.summary,
      responses: { "200": { description: "OK" }, "400": { description: "Error" } },
      ...(op.auth ? { security: op.auth.map(a=>({[a]:[]})) } : {}),
    }
  }
  return { openapi: "3.1.0", info: { title: "PHASE API", version: "0.1.0" }, paths, components: { securitySchemes: { sep10: { type: "http", scheme: "bearer" }, "x-admin-key": { type: "apiKey", in: "header", name: "x-admin-key" }, x402: { type: "apiKey", in: "header", name: "x-payment" } } } }
}
