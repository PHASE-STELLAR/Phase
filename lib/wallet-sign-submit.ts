/**
 * Browser adapter for the unified sign-and-submit path (spike 520 / phase-294):
 * the connected Stellar Wallets Kit module signs, the app's Soroban RPC sends
 * and polls, and lib/signing-orchestrator.ts decides the outcome.
 */
import { signTransaction } from "@/lib/stellar-wallet-kit"
import {
  getTransactionStatusOnce,
  NETWORK_PASSPHRASE,
  sendSignedTransactionOnce,
} from "@/lib/phase-protocol"
import {
  signAndSubmitSoroban,
  type SignAndSubmitResult,
} from "@/lib/signing-orchestrator"

export function walletSignAndSubmitSoroban(xdr: string, address: string): Promise<SignAndSubmitResult> {
  return signAndSubmitSoroban(
    { xdr, address, networkPassphrase: NETWORK_PASSPHRASE },
    {
      expectedPassphrase: NETWORK_PASSPHRASE,
      sign: async (envelope, opts) => {
        const res = await signTransaction(envelope, opts)
        if (res.error) return { error: res.error.message }
        return { signedXdr: res.signedTxXdr }
      },
      send: sendSignedTransactionOnce,
      getStatus: getTransactionStatusOnce,
    },
  )
}
