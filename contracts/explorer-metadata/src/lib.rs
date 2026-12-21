#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Bytes, BytesN,
    Env, String, Symbol,
};

// SEP-0046 contract metadata; the `sep` claim follows SEP-0047 discovery.
soroban_sdk::contractmeta!(key = "sep", val = "47");
soroban_sdk::contractmeta!(key = "name", val = "PHASE Explorer Metadata");
soroban_sdk::contractmeta!(key = "interface", val = "contractspecv0");
soroban_sdk::contractmeta!(key = "role", val = "explorer-metadata");
soroban_sdk::contractmeta!(key = "version", val = "0.1.0");
soroban_sdk::contractmeta!(key = "protocol_version", val = "22");
soroban_sdk::contractmeta!(key = "repository", val = "https://github.com/PHASE-STELLAR/Phase");

#[cfg(test)]
mod test;

const STORAGE_TTL_THRESHOLD: u32 = 1_000;
const STORAGE_TTL_EXTEND_TO: u32 = 6_000_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum ExplorerError {
    NotAuthorized = 1,
    NotFound = 2,
    InvalidMetadata = 3,
    AlreadyInitialized = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExplorerMetadata {
    pub verified_issuer: Address,
    pub collection_name: String,
    pub creator: Address,
    pub created_at: u64,
    pub external_url: String,
    pub verified: bool,
    pub metadata_digest: BytesN<32>,
    pub updated_at: u64,
}

#[contracttype]
pub enum DataKey {
    CollectionMetadata(u64),
    Admin,
}

#[contract]
pub struct PhaseExplorerMetadata;

#[contractimpl]
impl PhaseExplorerMetadata {
    pub fn initialize(env: Env, admin: Address) -> Result<(), ExplorerError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ExplorerError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.events().publish((symbol_short!("init"),), admin);
        Ok(())
    }

    /// Transfer the administrator role. The current administrator must authorize the call.
    pub fn transfer_admin(env: Env, new_admin: Address) -> Result<(), ExplorerError> {
        let admin: Address = env.storage().instance()
            .get(&DataKey::Admin).ok_or(ExplorerError::NotAuthorized)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.events().publish((symbol_short!("admin"),), new_admin);
        Ok(())
    }

    pub fn set_explorer_metadata(
        env: Env,
        caller: Address,
        collection_id: u64,
        collection_name: String,
        external_url: String,
    ) -> Result<(), ExplorerError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(ExplorerError::NotAuthorized);
        }
        caller.require_auth();
        if collection_name.len() == 0 || external_url.len() == 0
            || collection_name.len() > 256 || external_url.len() > 1024
        {
            return Err(ExplorerError::InvalidMetadata);
        }

        let key = DataKey::CollectionMetadata(collection_id);
        let admin: Option<Address> = env.storage().instance().get(&DataKey::Admin);
        let existing: Option<ExplorerMetadata> = env.storage().persistent().get(&key);

        let (creator, created_at, verified_issuer, verified) = match existing {
            Some(ref old) => {
                if old.creator != caller && admin.as_ref() != Some(&caller) {
                    return Err(ExplorerError::NotAuthorized);
                }
                let changed = old.collection_name != collection_name || old.external_url != external_url;
                (
                    old.creator.clone(),
                    old.created_at,
                    caller.clone(),
                    if changed { false } else { old.verified },
                )
            }
            None => (caller.clone(), env.ledger().timestamp(), caller.clone(), false),
        };

        let digest = metadata_digest(&env, collection_id, &collection_name, &external_url);
        let metadata = ExplorerMetadata {
            verified_issuer,
            collection_name: collection_name.clone(),
            creator,
            created_at,
            external_url: external_url.clone(),
            verified,
            metadata_digest: digest,
            updated_at: env.ledger().timestamp(),
        };

        env.storage().persistent().set(&key, &metadata);
        env.storage().persistent().extend_ttl(&key, STORAGE_TTL_THRESHOLD, STORAGE_TTL_EXTEND_TO);
        env.events().publish(
            (Symbol::new(&env, "metadata_set"), collection_id),
            (caller, metadata.metadata_digest),
        );
        Ok(())
    }

    pub fn verify_collection(env: Env, collection_id: u64) -> Result<(), ExplorerError> {
        let admin: Address = env.storage().instance()
            .get(&DataKey::Admin).ok_or(ExplorerError::NotAuthorized)?;
        admin.require_auth();

        let key = DataKey::CollectionMetadata(collection_id);
        let mut metadata: ExplorerMetadata = env.storage().persistent()
            .get(&key).ok_or(ExplorerError::NotFound)?;
        metadata.verified = true;
        metadata.verified_issuer = admin.clone();
        metadata.updated_at = env.ledger().timestamp();
        env.storage().persistent().set(&key, &metadata);
        env.storage().persistent().extend_ttl(&key, STORAGE_TTL_THRESHOLD, STORAGE_TTL_EXTEND_TO);
        env.events().publish((Symbol::new(&env, "collection_verified"), collection_id), admin);
        Ok(())
    }

    /// Backwards-compatible compact view.
    pub fn get_metadata(env: Env, collection_id: u64) -> Result<(String, String, bool), ExplorerError> {
        let key = DataKey::CollectionMetadata(collection_id);
        let metadata: ExplorerMetadata = env.storage().persistent()
            .get(&key).ok_or(ExplorerError::NotFound)?;
        env.storage().persistent().extend_ttl(&key, STORAGE_TTL_THRESHOLD, STORAGE_TTL_EXTEND_TO);
        Ok((metadata.collection_name, metadata.external_url, metadata.verified))
    }

    pub fn get_metadata_record(env: Env, collection_id: u64) -> Result<ExplorerMetadata, ExplorerError> {
        let key = DataKey::CollectionMetadata(collection_id);
        let metadata: ExplorerMetadata = env.storage().persistent()
            .get(&key).ok_or(ExplorerError::NotFound)?;
        env.storage().persistent().extend_ttl(&key, STORAGE_TTL_THRESHOLD, STORAGE_TTL_EXTEND_TO);
        Ok(metadata)
    }

    pub fn is_verified(env: Env, collection_id: u64) -> Result<bool, ExplorerError> {
        let key = DataKey::CollectionMetadata(collection_id);
        let metadata: ExplorerMetadata = env.storage().persistent()
            .get(&key).ok_or(ExplorerError::NotFound)?;
        env.storage().persistent().extend_ttl(&key, STORAGE_TTL_THRESHOLD, STORAGE_TTL_EXTEND_TO);
        Ok(metadata.verified)
    }
}

/// SHA-256 over an unambiguous binary encoding shared with lib/explorer-metadata.ts:
/// u64 collection id (big endian), then u32-length-prefixed UTF-8 name and URL.
pub fn metadata_digest(env: &Env, collection_id: u64, name: &String, url: &String) -> BytesN<32> {
    let mut bytes = Bytes::from_slice(env, &collection_id.to_be_bytes());
    let name_bytes = name.to_bytes();
    let url_bytes = url.to_bytes();
    bytes.append(&Bytes::from_slice(env, &(name_bytes.len() as u32).to_be_bytes()));
    bytes.append(&name_bytes);
    bytes.append(&Bytes::from_slice(env, &(url_bytes.len() as u32).to_be_bytes()));
    bytes.append(&url_bytes);
    env.crypto().sha256(&bytes).to_bytes()
}
