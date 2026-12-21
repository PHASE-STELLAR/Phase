#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, vec, Address, Bytes,
    BytesN, ContractContext, Env, IntoVal, InvokerContractAuthEntry, Symbol,
    SubContractInvocation, Val, Vec,
};

const TTL_THRESHOLD: u32 = 1_000;
const TTL_EXTEND_TO: u32 = 10_000;
const LONG_TTL_EXTEND_TO: u32 = 6_000_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum VaultError {
    NotAuthorized = 1,
    AlreadyInitialized = 2,
    NotInitialized = 3,
    ReentrantCall = 4,
    TokenNotFound = 5,
    SelfCustodyCycle = 6,
    InvalidTarget = 7,
}

#[contracttype]
pub enum FactoryKey {
    Admin,
    VaultWasmHash,
    Vault(Address, u64),
}

#[contract]
pub struct TokenBoundVaultFactory;

#[contractimpl]
impl TokenBoundVaultFactory {
    pub fn initialize(env: Env, admin: Address, vault_wasm_hash: BytesN<32>) -> Result<(), VaultError> {
        if env.storage().instance().has(&FactoryKey::Admin) {
            return Err(VaultError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&FactoryKey::Admin, &admin);
        env.storage().instance().set(&FactoryKey::VaultWasmHash, &vault_wasm_hash);
        Ok(())
    }

    pub fn update_vault_wasm(env: Env, vault_wasm_hash: BytesN<32>) -> Result<(), VaultError> {
        let admin: Address = env.storage().instance().get(&FactoryKey::Admin)
            .ok_or(VaultError::NotInitialized)?;
        admin.require_auth();
        env.storage().instance().set(&FactoryKey::VaultWasmHash, &vault_wasm_hash);
        Ok(())
    }

    /// Deterministic address derived from (factory address, NFT contract, token id).
    pub fn vault_address(env: Env, nft_contract: Address, token_id: u64) -> Address {
        let salt = vault_salt(&env, &nft_contract, token_id);
        env.deployer().with_current_contract(salt).deployed_address()
    }

    /// Anyone may instantiate the vault for an NFT. The factory controls the vault
    /// executable, while ownership authority is resolved dynamically by the vault.
    pub fn create_vault(env: Env, nft_contract: Address, token_id: u64) -> Result<Address, VaultError> {
        let wasm_hash: BytesN<32> = env.storage().instance().get(&FactoryKey::VaultWasmHash)
            .ok_or(VaultError::NotInitialized)?;
        let key = FactoryKey::Vault(nft_contract.clone(), token_id);
        if let Some(existing) = env.storage().persistent().get::<FactoryKey, Address>(&key) {
            env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
            env.deployer().extend_ttl(existing.clone(), TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
            return Ok(existing);
        }
        let salt = vault_salt(&env, &nft_contract, token_id);
        let address = env.deployer().with_current_contract(salt)
            .deploy_v2(wasm_hash, (nft_contract, token_id));
        env.storage().persistent().set(&key, &address);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        env.deployer().extend_ttl(address.clone(), TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        env.events().publish((symbol_short!("vault_new"),), address.clone());
        Ok(address)
    }
}

#[contracttype]
pub enum VaultKey {
    NftContract,
    TokenId,
    Executing,
}

#[contract]
pub struct TokenBoundVault;

#[contractimpl]
impl TokenBoundVault {
    pub fn __constructor(env: Env, nft_contract: Address, token_id: u64) {
        env.storage().instance().set(&VaultKey::NftContract, &nft_contract);
        env.storage().instance().set(&VaultKey::TokenId, &token_id);
    }

    pub fn nft_binding(env: Env) -> (Address, u64) {
        extend_vault_ttl(&env);
        let nft: Address = env.storage().instance().get(&VaultKey::NftContract).unwrap();
        let token_id: u64 = env.storage().instance().get(&VaultKey::TokenId).unwrap();
        (nft, token_id)
    }

    /// Execute an arbitrary contract call as the NFT's current owner.
    /// Reentrancy and custody-cycle checks happen before forwarding the call.
    pub fn execute(env: Env, target: Address, function: Symbol, args: Vec<Val>) -> Result<Val, VaultError> {
        extend_vault_ttl(&env);
        if target == env.current_contract_address() {
            return Err(VaultError::InvalidTarget);
        }
        if env.storage().instance().get::<VaultKey, bool>(&VaultKey::Executing).unwrap_or(false) {
            return Err(VaultError::ReentrantCall);
        }

        let nft: Address = env.storage().instance().get(&VaultKey::NftContract)
            .ok_or(VaultError::NotInitialized)?;
        let token_id: u64 = env.storage().instance().get(&VaultKey::TokenId)
            .ok_or(VaultError::NotInitialized)?;
        let owner: Address = env.invoke_contract(
            &nft,
            &Symbol::new(&env, "owner_of_u64"),
            vec![&env, token_id.into_val(&env)],
        );

        if owner == env.current_contract_address() {
            return Err(VaultError::SelfCustodyCycle);
        }
        owner.require_auth();

        env.storage().instance().set(&VaultKey::Executing, &true);
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: target.clone(),
                    fn_name: function.clone(),
                    args: args.clone(),
                },
                sub_invocations: Vec::new(&env),
            }),
        ]);
        let result: Val = env.invoke_contract(&target, &function, args);
        env.storage().instance().set(&VaultKey::Executing, &false);
        env.events().publish((symbol_short!("vault_exec"),), (owner, target, function));
        Ok(result)
    }

    /// Read-only balance inspection for SEP-41 / SAC-style assets.
    pub fn inspect_asset_balance(env: Env, asset_contract: Address) -> i128 {
        extend_vault_ttl(&env);
        let balance: i128 = env.invoke_contract(
            &asset_contract,
            &Symbol::new(&env, "balance"),
            vec![&env, env.current_contract_address().into_val(&env)],
        );
        balance
    }

    pub fn is_executing(env: Env) -> bool {
        extend_vault_ttl(&env);
        env.storage().instance().get(&VaultKey::Executing).unwrap_or(false)
    }
}

fn vault_salt(env: &Env, nft_contract: &Address, token_id: u64) -> BytesN<32> {
    let mut preimage = Bytes::from_slice(env, b"PHASE_TOKEN_BOUND_VAULT_V1");
    let nft = nft_contract.to_string().to_bytes();
    preimage.append(&Bytes::from_slice(env, &(nft.len() as u32).to_be_bytes()));
    preimage.append(&nft);
    preimage.append(&Bytes::from_slice(env, &token_id.to_be_bytes()));
    env.crypto().sha256(&preimage).to_bytes()
}

fn extend_vault_ttl(env: &Env) {
    env.deployer().extend_ttl(env.current_contract_address(), TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
}
