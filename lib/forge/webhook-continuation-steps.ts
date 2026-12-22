import type { ForgeContinuationSteps } from "@/lib/forge-webhook-completion"
import { generateLoreStep } from "@/lib/forge/ai-pipeline"
import { publishIpfsStep } from "@/lib/forge/ipfs-publisher"
import { mintNftStep } from "@/lib/forge/pipeline"
import { normalizeForgeImageStyleMode, normalizeForgeOutputLang } from "@/lib/forge/prompt-builder"

/** The real lore → IPFS → mint steps for a webhook continuation (spike 518). */
export const forgeWebhookContinuationSteps: ForgeContinuationSteps = {
  generateLore: (job) =>
    generateLoreStep({
      prompt: job.prompt,
      styleMode: normalizeForgeImageStyleMode(job.imageStyleMode),
      outputLang: normalizeForgeOutputLang(job.lang),
      recentLores: [],
    }),
  publish: (job, imageUrl, lore) =>
    publishIpfsStep({
      imageUrl,
      lore,
      prompt: job.prompt,
      imageSource: "nanobanana_api",
      payerAddress: job.payerAddress,
      collectionId: job.collectionId,
    }),
  mint: (job, metadataUri) =>
    mintNftStep({ payerAddress: job.payerAddress, metadataUri, collectionId: job.collectionId }),
}
