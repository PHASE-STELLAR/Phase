import {
  computeWeightedTally,
  type Quorum,
  type TallyResult,
  type WeightSnapshot,
  type WeightStrategy,
} from "@/lib/poll-governance";
import type { Signal } from "@/lib/signal-store";

export type PollTallyOptions = {
  snapshot: WeightSnapshot;
  strategy?: WeightStrategy;
  quorum?: Quorum;
  delegations?: { from: string; to: string }[];
};

/**
 * Tallies a stored poll with the pure weighted-tally logic from spike 596.
 *
 * The poll's options and their voters are passed through unchanged. Weights
 * come only from `options.snapshot`, which the caller builds on the server.
 * Returns null when the signal is not a poll.
 */
export function tallyPollSignal(signal: Signal, options: PollTallyOptions): TallyResult | null {
  if (!signal.poll) return null;
  return computeWeightedTally({
    options: signal.poll.options.map((option) => ({ id: option.id, voters: [...option.voters] })),
    snapshot: options.snapshot,
    strategy: options.strategy ?? "one_wallet",
    quorum: options.quorum ?? { kind: "none" },
    delegations: options.delegations ?? [],
  });
}
