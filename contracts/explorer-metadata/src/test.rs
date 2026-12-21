extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger};
use soroban_sdk::{IntoVal, Val, Vec};

struct Fixture {
    env: Env,
    id: Address,
    client: PhaseExplorerMetadataClient<'static>,
    admin: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PhaseExplorerMetadata, ());
    let client = PhaseExplorerMetadataClient::new(&env, &id);
    client.initialize(&admin);
    Fixture { env, id, client, admin }
}

fn s(env: &Env, v: &str) -> String {
    String::from_str(env, v)
}

/// The last invocation was authorized by exactly `who` for `function(args)`.
fn assert_authorized(f: &Fixture, who: &Address, function: &str, args: Vec<Val>) {
    assert_eq!(
        f.env.auths(),
        std::vec![(
            who.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.id.clone(),
                    Symbol::new(&f.env, function),
                    args,
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
}

#[test]
fn initialize_requires_admin_auth_and_runs_once() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(PhaseExplorerMetadata, ());
    let client = PhaseExplorerMetadataClient::new(&env, &id);
    client.initialize(&admin);
    let f = Fixture { env, id, client, admin };
    assert_authorized(&f, &f.admin, "initialize", (f.admin.clone(),).into_val(&f.env));

    let attacker = Address::generate(&f.env);
    assert_eq!(
        f.client.try_initialize(&attacker),
        Err(Ok(ExplorerError::AlreadyInitialized))
    );
}

#[test]
fn set_metadata_requires_creator_auth_and_validates_input() {
    let f = setup();
    let creator = Address::generate(&f.env);
    f.env.ledger().with_mut(|l| l.timestamp = 42);

    f.client.set_explorer_metadata(&creator, &7, &s(&f.env, "Coins"), &s(&f.env, "https://x"));
    assert_authorized(
        &f,
        &creator,
        "set_explorer_metadata",
        (creator.clone(), 7u64, s(&f.env, "Coins"), s(&f.env, "https://x")).into_val(&f.env),
    );
    assert_eq!(
        f.client.get_metadata(&7),
        (s(&f.env, "Coins"), s(&f.env, "https://x"), false)
    );

    let record = f.client.get_metadata_record(&7);
    assert_eq!(record.metadata_digest, metadata_digest(&f.env, 7, &s(&f.env, "Coins"), &s(&f.env, "https://x")));
    assert_eq!(record.updated_at, 42);
    assert_eq!(record.creator, creator);

    assert_eq!(
        f.client.try_set_explorer_metadata(&creator, &8, &s(&f.env, ""), &s(&f.env, "https://x")),
        Err(Ok(ExplorerError::InvalidMetadata))
    );
    assert_eq!(
        f.client.try_set_explorer_metadata(&creator, &8, &s(&f.env, "Coins"), &s(&f.env, "")),
        Err(Ok(ExplorerError::InvalidMetadata))
    );
    assert_eq!(f.client.try_get_metadata(&8), Err(Ok(ExplorerError::NotFound)));
}

#[test]
fn only_the_creator_can_rewrite_and_rewrite_drops_verification() {
    let f = setup();
    let creator = Address::generate(&f.env);
    let squatter = Address::generate(&f.env);
    f.client.set_explorer_metadata(&creator, &1, &s(&f.env, "A"), &s(&f.env, "https://a"));
    f.client.verify_collection(&1);
    assert!(f.client.is_verified(&1));

    assert_eq!(
        f.client.try_set_explorer_metadata(&squatter, &1, &s(&f.env, "B"), &s(&f.env, "https://b")),
        Err(Ok(ExplorerError::NotAuthorized))
    );
    assert!(f.client.is_verified(&1));

    f.client.set_explorer_metadata(&creator, &1, &s(&f.env, "A2"), &s(&f.env, "https://a2"));
    assert!(!f.client.is_verified(&1));
}

#[test]
fn verify_requires_admin_auth_and_existing_collection() {
    let f = setup();
    let creator = Address::generate(&f.env);
    assert_eq!(f.client.try_verify_collection(&3), Err(Ok(ExplorerError::NotFound)));
    assert_eq!(f.client.try_is_verified(&3), Err(Ok(ExplorerError::NotFound)));

    f.client.set_explorer_metadata(&creator, &3, &s(&f.env, "C"), &s(&f.env, "https://c"));
    f.client.verify_collection(&3);
    assert_authorized(&f, &f.admin, "verify_collection", (3u64,).into_val(&f.env));
    assert!(f.client.is_verified(&3));
    assert_eq!(f.client.get_metadata(&3).2, true);
}

#[test]
fn admin_can_recover_metadata_without_changing_creator_identity() {
    let f = setup();
    let creator = Address::generate(&f.env);
    f.client.set_explorer_metadata(&creator, &9, &s(&f.env, "Before"), &s(&f.env, "https://before"));
    f.client.verify_collection(&9);

    f.client.set_explorer_metadata(&f.admin, &9, &s(&f.env, "After"), &s(&f.env, "https://after"));
    let record = f.client.get_metadata_record(&9);
    assert_eq!(record.creator, creator);
    assert_eq!(record.collection_name, s(&f.env, "After"));
    assert!(!record.verified);
    assert_eq!(record.metadata_digest, metadata_digest(&f.env, 9, &s(&f.env, "After"), &s(&f.env, "https://after")));
}

#[test]
fn verify_fails_closed_before_initialization() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(PhaseExplorerMetadata, ());
    let client = PhaseExplorerMetadataClient::new(&env, &id);
    assert_eq!(client.try_verify_collection(&1), Err(Ok(ExplorerError::NotAuthorized)));
}
