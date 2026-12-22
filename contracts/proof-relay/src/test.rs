extern crate std;

use super::*;
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{vec, BytesN};

struct Fixture {
    env: Env,
    id: Address,
    client: PhaseProofRelayClient<'static>,
    admin: Address,
    validators: Vec<Validator>,
    keys: std::vec::Vec<SigningKey>,
}

fn setup(threshold: u32) -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let mut validators = Vec::new(&env);
    let mut keys = std::vec::Vec::new();
    for seed in 1u8..=3 {
        let mut bytes = [0u8; 32];
        bytes[0] = seed;
        let key = SigningKey::from_bytes(&bytes);
        validators.push_back(Validator {
            identity: Address::generate(&env),
            public_key: BytesN::from_array(&env, &key.verifying_key().to_bytes()),
        });
        keys.push(key);
    }
    let id = env.register(PhaseProofRelay, ());
    let client = PhaseProofRelayClient::new(&env, &id);
    client.initialize(&admin, &validators, &threshold);
    client.add_chain(&chain(&env));
    Fixture { env, id, client, admin, validators, keys }
}

fn chain(env: &Env) -> String { String::from_str(env, "ethereum") }
fn msg(env: &Env, b: u8) -> BytesN<32> { BytesN::from_array(env, &[b; 32]) }
fn payload(env: &Env) -> Bytes { Bytes::from_slice(env, b"payload") }

fn attestations(f: &Fixture, id: &BytesN<32>, count: usize) -> Vec<Attestation> {
    let digest = f.env.as_contract(&f.id, || {
        let proof: Proof = f.env.storage().persistent()
            .get(&DataKey::Proof(id.clone())).unwrap();
        proof_digest(&f.env, &proof)
    });
    let mut result = Vec::new(&f.env);
    for i in 0..count {
        let signature = f.keys[i].sign(&digest.to_array());
        result.push_back(Attestation {
            signer: f.validators.get_unchecked(i as u32).identity,
            signature: BytesN::from_array(&f.env, &signature.to_bytes()),
        });
    }
    result
}

#[test]
fn initialize_is_one_time_and_validates_threshold() {
    let f = setup(2);
    assert_eq!(
        f.client.try_initialize(&f.admin, &f.validators, &2),
        Err(Ok(ProofRelayError::AlreadyInitialized))
    );
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PhaseProofRelay, ());
    let client = PhaseProofRelayClient::new(&env, &id);
    assert_eq!(
        client.try_initialize(&admin, &Vec::new(&env), &1),
        Err(Ok(ProofRelayError::InvalidProof))
    );
}

#[test]
fn proof_submission_is_chain_scoped_and_replay_protected() {
    let f = setup(2);
    let unknown = String::from_str(&f.env, "solana");
    assert_eq!(
        f.client.try_submit_proof(&msg(&f.env, 1), &payload(&f.env), &unknown, &1),
        Err(Ok(ProofRelayError::InvalidChain))
    );
    f.client.submit_proof(&msg(&f.env, 1), &payload(&f.env), &chain(&f.env), &1);
    assert_eq!(
        f.client.try_submit_proof(&msg(&f.env, 1), &payload(&f.env), &chain(&f.env), &2),
        Err(Ok(ProofRelayError::AlreadyVerified))
    );
}

#[test]
fn valid_distinct_ed25519_signatures_finalize_proof() {
    let f = setup(2);
    let id = msg(&f.env, 2);
    f.client.submit_proof(&id, &payload(&f.env), &chain(&f.env), &1);
    f.env.ledger().with_mut(|l| l.timestamp = 777);
    let signatures = attestations(&f, &id, 2);
    assert_eq!(f.client.verify_proof(&id, &signatures), ProofStatus::Verified);
    assert_eq!(f.client.get_proof(&id), (ProofStatus::Verified, chain(&f.env)));
    assert_eq!(
        f.client.try_verify_proof(&id, &signatures),
        Err(Ok(ProofRelayError::AlreadyVerified))
    );
}

#[test]
fn duplicate_signers_and_unknown_identities_are_rejected() {
    let f = setup(2);
    let id = msg(&f.env, 3);
    f.client.submit_proof(&id, &payload(&f.env), &chain(&f.env), &1);
    let one = attestations(&f, &id, 1).get_unchecked(0);
    assert_eq!(
        f.client.try_verify_proof(&id, &vec![&f.env, one.clone(), one]),
        Err(Ok(ProofRelayError::DuplicateSigner))
    );
    let outsider = Attestation {
        signer: Address::generate(&f.env),
        signature: BytesN::from_array(&f.env, &[0; 64]),
    };
    assert_eq!(
        f.client.try_verify_proof(&id, &vec![&f.env, outsider]),
        Err(Ok(ProofRelayError::InvalidSignature))
    );
}

#[test]
fn proof_nonce_is_persisted_per_chain() {
    let f = setup(2);
    let polygon = String::from_str(&f.env, "polygon");
    f.client.add_chain(&polygon);
    f.client.submit_proof(&msg(&f.env, 10), &payload(&f.env), &chain(&f.env), &1);
    f.client.submit_proof(&msg(&f.env, 11), &payload(&f.env), &chain(&f.env), &2);
    f.client.submit_proof(&msg(&f.env, 12), &payload(&f.env), &polygon, &1);
    let nonce = |b: u8| -> u64 {
        f.env.as_contract(&f.id, || {
            f.env.storage().persistent()
                .get::<DataKey, Proof>(&DataKey::Proof(msg(&f.env, b))).unwrap().nonce
        })
    };
    assert_eq!((nonce(10), nonce(11), nonce(12)), (1, 2, 1));
}
