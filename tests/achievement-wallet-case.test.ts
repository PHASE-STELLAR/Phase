/**
 * #279: achievement-store must key wallets case-insensitively (G... vs g...)
 * Run: npx vitest run tests/achievement-wallet-case.test.ts
 */
import { describe, it } from "vitest"
import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { checkAndUnlock, getAchievements, getWalletData, unlockAchievement } from "@/lib/achievement-store"

const WALLET = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H"

describe("achievement-wallet-case", () => {
  const file = path.join(process.env.PHASE_SERVER_DATA_DIR as string, "achievements.json")

  it("G... and g... resolve to one entry", async () => {
    await unlockAchievement(WALLET.toLowerCase(), "first_mint")
    assert.equal(await unlockAchievement(WALLET, "first_mint"), false)
    await checkAndUnlock(` ${WALLET.toLowerCase()} `, { signal_posted: true })
    const stored = JSON.parse(await readFile(file, "utf8"))
    assert.deepEqual(Object.keys(stored), [WALLET])
    assert.deepEqual(
      (await getAchievements(WALLET.toLowerCase())).map((a) => a.id).sort(),
      ["first_mint", "signal_pioneer"],
    )
  })

  it("legacy mixed-case entries merge", async () => {
    await writeFile(
      file,
      JSON.stringify({
        [WALLET]: { unlocked: [{ id: "first_mint", unlocked_at: 200 }], mint_count: 2 },
        [WALLET.toLowerCase()]: {
          unlocked: [
            { id: "first_mint", unlocked_at: 100 },
            { id: "collector_5", unlocked_at: 150 },
          ],
          mint_count: 5,
        },
      }),
    )
    const merged = await getWalletData(WALLET)
    assert.equal(merged.mint_count, 5)
    assert.deepEqual(
      merged.unlocked.map((a) => [a.id, a.unlocked_at]).sort(),
      [["collector_5", 150], ["first_mint", 100]],
    )
  })
})
