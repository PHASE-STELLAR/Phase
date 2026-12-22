import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, afterEach, vi } from "vitest"

const dataDir = mkdtempSync(path.join(tmpdir(), "phase-tests-"))
process.env.PHASE_SERVER_DATA_DIR = dataDir
process.env.PHASE_DATA_DIR = dataDir
process.env.PHASE_DATA_ROOT = dataDir

afterEach(() => {
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true })
})
