extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, U256};

#[test]
fn initialize_is_one_time_and_poseidon_hash_is_deterministic() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PhaseZkAuction, ());
    let client = PhaseZkAuctionClient::new(&env, &id);
    client.initialize(&admin);
    assert_eq!(client.try_initialize(&admin), Err(Ok(ZkError::AlreadyInitialized)));

    let one = U256::from_u32(&env, 1);
    let two = U256::from_u32(&env, 2);
    let first = client.poseidon_hash2(&one, &two);
    let second = client.poseidon_hash2(&one, &two);
    let reversed = client.poseidon_hash2(&two, &one);
    assert_eq!(first, second);
    assert_ne!(first, reversed);
}

#[test]
fn private_claim_fails_closed_without_a_collection_root() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let claimant = Address::generate(&env);
    let id = env.register(PhaseZkAuction, ());
    let client = PhaseZkAuctionClient::new(&env, &id);
    client.initialize(&admin);
    let proof = Groth16Proof {
        a: BytesN::from_array(&env, &[0; 64]),
        b: BytesN::from_array(&env, &[0; 128]),
        c: BytesN::from_array(&env, &[0; 64]),
    };
    let public_inputs = Vec::new(&env);
    assert_eq!(
        client.try_claim_private_allowlist(
            &claimant,
            &7,
            &BytesN::from_array(&env, &[1; 32]),
            &proof,
            &public_inputs,
        ),
        Err(Ok(ZkError::UnknownCollection))
    );
}
