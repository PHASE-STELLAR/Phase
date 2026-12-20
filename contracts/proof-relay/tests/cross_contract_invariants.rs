//! Cross-contract state-machine harness: SAC token movement →
//! `explorer-metadata` collection verification → `proof-relay` finalization.
//!
//! Each scenario step re-checks the global invariants:
//! - conservation of funds: the sum of every tracked balance equals the amount
//!   minted (no contract can create or destroy value);
//! - a collection is only ever `verified` after the explorer admin approved it,
//!   and a rewrite by its creator drops that approval;
//! - a proof moves Pending → Verified exactly once and only with threshold
//!   validator approval.

use phase_explorer_metadata::{ExplorerError, PhaseExplorerMetadata, PhaseExplorerMetadataClient};
use phase_proof_relay::{PhaseProofRelay, PhaseProofRelayClient, ProofRelayError, ProofStatus};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, vec, Address, Bytes, BytesN, Env, String, Vec};

struct World {
    env: Env,
    token: Address,
    holders: Vec<Address>,
    minted: i128,
    explorer: PhaseExplorerMetadataClient<'static>,
    relay: PhaseProofRelayClient<'static>,
    validators: Vec<Address>,
}

fn world() -> World {
    let env = Env::default();
    env.mock_all_auths();
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();

    let explorer_admin = Address::generate(&env);
    let explorer = PhaseExplorerMetadataClient::new(&env, &env.register(PhaseExplorerMetadata, ()));
    explorer.initialize(&explorer_admin);

    let validators = vec![&env, Address::generate(&env), Address::generate(&env), Address::generate(&env)];
    let relay = PhaseProofRelayClient::new(&env, &env.register(PhaseProofRelay, ()));
    relay.initialize(&Address::generate(&env), &validators, &2);
    relay.add_chain(&String::from_str(&env, "ethereum"));

    let holders = vec![
        &env,
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
        explorer.address.clone(),
        relay.address.clone(),
    ];
    World { env, token, holders, minted: 0, explorer, relay, validators }
}

fn mint(w: &mut World, to: &Address, amount: i128) {
    token::StellarAssetClient::new(&w.env, &w.token).mint(to, &amount);
    w.minted += amount;
}

fn assert_conservation(w: &World) {
    let client = token::Client::new(&w.env, &w.token);
    let mut total: i128 = 0;
    for h in w.holders.iter() {
        let b = client.balance(&h);
        assert!(b >= 0, "negative balance");
        total += b;
    }
    assert_eq!(total, w.minted, "funds created or destroyed");
}

fn proof_id(env: &Env, collection_id: u64) -> BytesN<32> {
    let mut raw = [0u8; 32];
    raw[24..].copy_from_slice(&collection_id.to_be_bytes());
    BytesN::from_array(env, &raw)
}

#[test]
fn creator_lifecycle_preserves_global_invariants() {
    let mut w = world();
    let creator = w.holders.get_unchecked(0);
    let fan = w.holders.get_unchecked(1);
    let collector = w.holders.get_unchecked(2);
    let tok = token::Client::new(&w.env, &w.token);

    // 1. Funding and value movement between participants.
    mint(&mut w, &fan, 50_000_000);
    mint(&mut w, &collector, 20_000_000);
    assert_conservation(&w);
    tok.transfer(&fan, &creator, &10_000_000);
    tok.transfer(&collector, &creator, &5_000_000);
    assert_conservation(&w);
    assert_eq!(tok.balance(&creator), 15_000_000);

    // 2. Collection metadata: unverified until the explorer admin approves.
    let cid = 42u64;
    let name = String::from_str(&w.env, "Genesis");
    let url = String::from_str(&w.env, "https://phase.example/c/42");
    w.explorer.set_explorer_metadata(&creator, &cid, &name, &url);
    assert!(!w.explorer.is_verified(&cid));
    assert_eq!(
        w.explorer.try_set_explorer_metadata(&fan, &cid, &name, &url),
        Err(Ok(ExplorerError::NotAuthorized))
    );
    w.explorer.verify_collection(&cid);
    assert!(w.explorer.is_verified(&cid));
    assert_conservation(&w);

    // 3. Cross-chain proof for the verified collection.
    let id = proof_id(&w.env, cid);
    let chain = String::from_str(&w.env, "ethereum");
    w.relay.submit_proof(&id, &Bytes::from_slice(&w.env, &cid.to_be_bytes()), &chain);
    assert_eq!(w.relay.get_proof(&id).0, ProofStatus::Pending);
    assert_eq!(
        w.relay.try_verify_proof(&id, &w.validators.slice(0..1)),
        Err(Ok(ProofRelayError::ThresholdNotMet))
    );
    w.env.ledger().with_mut(|l| l.timestamp = 1_000);
    assert_eq!(w.relay.verify_proof(&id, &w.validators.slice(0..2)), ProofStatus::Verified);
    assert_eq!(
        w.relay.try_verify_proof(&id, &w.validators.slice(1..3)),
        Err(Ok(ProofRelayError::AlreadyVerified))
    );
    assert_conservation(&w);

    // 4. A creator rewrite drops verification; the finalized proof is unaffected.
    w.explorer.set_explorer_metadata(&creator, &cid, &String::from_str(&w.env, "Genesis v2"), &url);
    assert!(!w.explorer.is_verified(&cid));
    assert_eq!(w.relay.get_proof(&id).0, ProofStatus::Verified);
    assert_conservation(&w);
}

#[test]
fn randomized_transfer_sequences_conserve_funds() {
    let mut w = world();
    let users: std::vec::Vec<Address> = (0..3).map(|i| w.holders.get_unchecked(i)).collect();
    for u in &users {
        mint(&mut w, u, 1_000_000);
    }
    let tok = token::Client::new(&w.env, &w.token);

    // Deterministic LCG so the sequence is reproducible across runs.
    let mut seed: u64 = 0x5eed_cafe;
    for _ in 0..200 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let from = &users[(seed >> 33) as usize % users.len()];
        let to = &users[(seed >> 13) as usize % users.len()];
        let balance = tok.balance(from);
        let amount = if balance == 0 { 0 } else { (seed as i128).rem_euclid(balance) };
        if from != to && amount > 0 {
            tok.transfer(from, to, &amount);
        } else {
            assert!(tok.try_transfer(from, to, &(balance + 1)).is_err());
        }
        assert_conservation(&w);
    }
}
