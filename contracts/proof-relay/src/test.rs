extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger};
use soroban_sdk::{vec, IntoVal};

struct Fixture {
    env: Env,
    id: Address,
    client: PhaseProofRelayClient<'static>,
    admin: Address,
    validators: Vec<Address>,
}

fn setup(threshold: u32) -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let validators = vec![
        &env,
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let id = env.register(PhaseProofRelay, ());
    let client = PhaseProofRelayClient::new(&env, &id);
    client.initialize(&admin, &validators, &threshold);
    client.add_chain(&chain(&env));
    Fixture { env, id, client, admin, validators }
}

fn chain(env: &Env) -> String {
    String::from_str(env, "ethereum")
}

fn msg(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

fn payload(env: &Env) -> Bytes {
    Bytes::from_slice(env, b"payload")
}

fn approvers(f: &Fixture, n: u32) -> Vec<Address> {
    f.validators.slice(0..n)
}

#[test]
fn initialize_runs_once_and_rejects_invalid_validator_sets() {
    let f = setup(2);
    assert_eq!(
        f.client.try_initialize(&f.admin, &f.validators, &2),
        Err(Ok(ProofRelayError::AlreadyInitialized))
    );

    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let v = Address::generate(&env);
    let client = PhaseProofRelayClient::new(&env, &env.register(PhaseProofRelay, ()));
    let one = vec![&env, v.clone()];
    assert_eq!(client.try_initialize(&admin, &Vec::new(&env), &1), Err(Ok(ProofRelayError::InvalidProof)));
    assert_eq!(client.try_initialize(&admin, &one, &0), Err(Ok(ProofRelayError::InvalidProof)));
    assert_eq!(client.try_initialize(&admin, &one, &2), Err(Ok(ProofRelayError::InvalidProof)));
    assert_eq!(
        client.try_initialize(&admin, &vec![&env, v.clone(), v.clone()], &2),
        Err(Ok(ProofRelayError::InvalidProof))
    );
    client.initialize(&admin, &one, &1);
}

#[test]
fn admin_operations_require_admin_auth() {
    let f = setup(2);
    let polygon = String::from_str(&f.env, "polygon");
    f.client.add_chain(&polygon);
    assert_eq!(
        f.env.auths(),
        std::vec![(
            f.admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.id.clone(),
                    Symbol::new(&f.env, "add_chain"),
                    (polygon.clone(),).into_val(&f.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );

    let next = vec![&f.env, Address::generate(&f.env)];
    f.client.update_validators(&next, &1);
    assert_eq!(f.env.auths()[0].0, f.admin);
    assert_eq!(
        f.client.try_update_validators(&next, &2),
        Err(Ok(ProofRelayError::InvalidProof))
    );
}

#[test]
fn submit_rejects_unknown_chain_and_replayed_message_ids() {
    let f = setup(2);
    let unknown = String::from_str(&f.env, "solana");
    assert_eq!(
        f.client.try_submit_proof(&msg(&f.env, 1), &payload(&f.env), &unknown),
        Err(Ok(ProofRelayError::InvalidChain))
    );
    f.client.submit_proof(&msg(&f.env, 1), &payload(&f.env), &chain(&f.env));
    assert_eq!(
        f.client.try_submit_proof(&msg(&f.env, 1), &payload(&f.env), &chain(&f.env)),
        Err(Ok(ProofRelayError::AlreadyVerified))
    );
    assert_eq!(
        f.client.get_proof(&msg(&f.env, 1)),
        (ProofStatus::Pending, chain(&f.env))
    );
    assert_eq!(f.client.try_get_proof(&msg(&f.env, 9)), Err(Ok(ProofRelayError::ProofNotFound)));
}

#[test]
fn finalization_needs_threshold_distinct_registered_validators() {
    let f = setup(2);
    let id = msg(&f.env, 2);
    f.client.submit_proof(&id, &payload(&f.env), &chain(&f.env));

    assert_eq!(
        f.client.try_verify_proof(&id, &approvers(&f, 1)),
        Err(Ok(ProofRelayError::ThresholdNotMet))
    );
    let outsider = Address::generate(&f.env);
    assert_eq!(
        f.client.try_verify_proof(&id, &vec![&f.env, f.validators.get_unchecked(0), outsider]),
        Err(Ok(ProofRelayError::InvalidSignature))
    );
    let v0 = f.validators.get_unchecked(0);
    assert_eq!(
        f.client.try_verify_proof(&id, &vec![&f.env, v0.clone(), v0]),
        Err(Ok(ProofRelayError::ReplayProtection))
    );
    assert_eq!(f.client.try_verify_proof(&msg(&f.env, 3), &approvers(&f, 2)), Err(Ok(ProofRelayError::ProofNotFound)));
    assert_eq!(f.client.get_proof(&id).0, ProofStatus::Pending);

    f.env.ledger().with_mut(|l| l.timestamp = 777);
    assert_eq!(f.client.verify_proof(&id, &approvers(&f, 2)), ProofStatus::Verified);
    assert_eq!(f.client.get_proof(&id).0, ProofStatus::Verified);
    assert_eq!(
        f.client.try_verify_proof(&id, &approvers(&f, 3)),
        Err(Ok(ProofRelayError::AlreadyVerified))
    );
}

#[test]
fn every_approver_must_authorize_finalization() {
    let f = setup(2);
    let id = msg(&f.env, 4);
    f.client.submit_proof(&id, &payload(&f.env), &chain(&f.env));
    let set = approvers(&f, 2);
    f.client.verify_proof(&id, &set);
    let signers: std::vec::Vec<Address> = f.env.auths().into_iter().map(|(a, _)| a).collect();
    assert_eq!(signers, std::vec![set.get_unchecked(0), set.get_unchecked(1)]);
}

#[test]
fn finalization_without_validator_auth_fails() {
    let f = setup(1);
    let id = msg(&f.env, 5);
    f.client.submit_proof(&id, &payload(&f.env), &chain(&f.env));
    f.env.set_auths(&[]);
    assert!(f.client.try_verify_proof(&id, &approvers(&f, 1)).is_err());
    assert_eq!(f.client.get_proof(&id).0, ProofStatus::Pending);
}

#[test]
fn proofs_get_sequential_per_chain_nonces() {
    let f = setup(2);
    let polygon = String::from_str(&f.env, "polygon");
    f.client.add_chain(&polygon);
    f.client.submit_proof(&msg(&f.env, 10), &payload(&f.env), &chain(&f.env));
    f.client.submit_proof(&msg(&f.env, 11), &payload(&f.env), &chain(&f.env));
    f.client.submit_proof(&msg(&f.env, 12), &payload(&f.env), &polygon);
    let nonce = |b: u8| -> u64 {
        f.env.as_contract(&f.id, || {
            f.env
                .storage()
                .instance()
                .get::<DataKey, Proof>(&DataKey::Proof(msg(&f.env, b)))
                .unwrap()
                .nonce
        })
    };
    assert_eq!((nonce(10), nonce(11), nonce(12)), (1, 2, 1));
}
