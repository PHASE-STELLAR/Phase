extern crate std;

use super::*;
use soroban_sdk::{contract, contractimpl, testutils::Address as _, Address, Env, IntoVal, Symbol, TryFromVal, Val};

#[contract]
pub struct MockNft;

#[contractimpl]
impl MockNft {
    pub fn owner_of_u64(env: Env, _token_id: u64) -> Address {
        env.storage().instance().get(&symbol_short!("owner")).unwrap()
    }
    pub fn set_owner(env: Env, owner: Address) {
        env.storage().instance().set(&symbol_short!("owner"), &owner);
    }
}

#[contract]
pub struct Echo;

#[contractimpl]
impl Echo {
    pub fn echo(_env: Env, value: u32) -> u32 { value }
}

#[test]
fn vault_reads_nft_binding_and_executes_as_current_owner() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let nft = env.register(MockNft, ());
    let nft_client = MockNftClient::new(&env, &nft);
    nft_client.set_owner(&owner);

    let vault = env.register(TokenBoundVault, (nft.clone(), 42u64));
    let client = TokenBoundVaultClient::new(&env, &vault);
    assert_eq!(client.nft_binding(), (nft, 42));

    let target = env.register(Echo, ());
    let args: Vec<Val> = vec![&env, 7u32.into_val(&env)];
    let result = client.execute(&target, &Symbol::new(&env, "echo"), &args);
    assert_eq!(u32::try_from_val(&env, &result).unwrap(), 7);
    assert!(!client.is_executing());
}

#[test]
fn vault_rejects_nft_custody_cycle() {
    let env = Env::default();
    env.mock_all_auths();
    let vault = Address::generate(&env);
    let nft = env.register(MockNft, ());
    let nft_client = MockNftClient::new(&env, &nft);
    nft_client.set_owner(&vault);
    env.register_at(&vault, TokenBoundVault, (nft, 9u64));

    let client = TokenBoundVaultClient::new(&env, &vault);
    let target = env.register(Echo, ());
    let args: Vec<Val> = vec![&env, 1u32.into_val(&env)];
    assert_eq!(
        client.try_execute(&target, &Symbol::new(&env, "echo"), &args),
        Err(Ok(VaultError::SelfCustodyCycle))
    );
}
