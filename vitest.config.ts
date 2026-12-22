import { defineConfig } from "vitest/config"
import path from "node:path"

const alias = { "@": path.resolve(__dirname, ".") }

export default defineConfig({
  resolve: { alias },
  test: {
    environment: "node",
    coverage: {
      include: ["lib/**", "app/**", "components/**"],
      exclude: ["lib/__tests__/**", "tests/**"],
      reportOnFailure: true,
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["lib/__tests__/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/**/*.test.ts"],
          setupFiles: ["tests/setup.ts"],
          pool: "forks",
          isolate: true,
        },
      },
    ],
  },
})
