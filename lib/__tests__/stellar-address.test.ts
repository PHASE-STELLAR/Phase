import { describe, expect, it } from "vitest"
import { Account, Keypair, MuxedAccount, StrKey } from "@stellar/stellar-sdk"
import {
  comparableStellarAccountG,
  muxedAddressFor,
  parseClassicAccountAddress,
  parseStellarAddress,
} from "@/lib/stellar-address"

const G = Keypair.random().publicKey()
const MAX_ID = "18446744073709551615"
const M = new MuxedAccount(new Account(G, "0"), MAX_ID).accountId()
const C = StrKey.encodeContract(Buffer.alloc(32, 7))

describe("parseStellarAddress", () => {
  it("classifies G, M and C addresses", () => {
    expect(parseStellarAddress(G)).toEqual({ kind: "account", address: G, baseAccount: G, muxedId: null })
    expect(parseStellarAddress(M)).toEqual({ kind: "muxed", address: M, baseAccount: G, muxedId: MAX_ID })
    expect(parseStellarAddress(C)).toEqual({ kind: "contract", address: C, baseAccount: null, muxedId: null })
  })

  it("normalizes whitespace and case and rejects garbage", () => {
    expect(parseStellarAddress(`  ${M.toLowerCase()} `)?.address).toBe(M)
    expect(parseStellarAddress("")).toBeNull()
    expect(parseStellarAddress("GNOTANADDRESS")).toBeNull()
    expect(parseStellarAddress(undefined)).toBeNull()
  })

  it("keeps the exact 64-bit muxedId (no precision loss)", () => {
    const id = "9007199254740993" // > Number.MAX_SAFE_INTEGER
    expect(parseStellarAddress(muxedAddressFor(G, id))?.muxedId).toBe(id)
  })
})

describe("parseClassicAccountAddress", () => {
  it("accepts G and M but never a contract", () => {
    expect(parseClassicAccountAddress(G)?.kind).toBe("account")
    expect(parseClassicAccountAddress(M)?.kind).toBe("muxed")
    expect(parseClassicAccountAddress(C)).toBeNull()
  })
})

describe("comparableStellarAccountG", () => {
  it("compares M and G by base account", () => {
    expect(comparableStellarAccountG(M)).toBe(G)
    expect(comparableStellarAccountG(` ${G.toLowerCase()} `)).toBe(G)
    expect(comparableStellarAccountG("")).toBe("")
  })
})

describe("muxedAddressFor", () => {
  it("round-trips base account and id", () => {
    expect(muxedAddressFor(G, BigInt(MAX_ID))).toBe(M)
    expect(() => muxedAddressFor(G, -1n)).toThrow()
    expect(() => muxedAddressFor(G, 2n ** 64n)).toThrow()
    expect(() => muxedAddressFor(M, 1n)).toThrow()
  })
})
