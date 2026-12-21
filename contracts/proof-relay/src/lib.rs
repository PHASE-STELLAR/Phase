#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Bytes, BytesN,
    Env, String, Symbol, Vec,
};

// SEP-0047 contract metadata published in the WASM custom section.
soroban_sdk::contractmeta!(key = "sep", val = "47");
soroban_sdk::contractmeta!(key = "name", val = "PHASE Proof Relay");
soroban_sdk::contractmeta!(key = "interface", val = "contractspecv0");
soroban_sdk::contractmeta!(key = "role", val = "proof-relay");
soroban_sdk::contractmeta!(key = "version", val = "0.1.0");
soroban_sdk::contractmeta!(key = "protocol_version", val = "22");
soroban_sdk::contractmeta!(key = "repository", val = "https://github.com/PHASE-STELLAR/Phase");

// SEP-0047 contract metadata published in the WASM custom section.
soroban_sdk::contractmeta!(key = "sep", val = "47");
soroban_sdk::contractmeta!(key = "name", val = "PHASE Proof Relay");
soroban_sdk::contractmeta!(key = "version", val = "0.1.0");
soroban_sdk::contractmeta!(key = "protocol_version", val = "22");
soroban_sdk::contractmeta!(key = "repository", val = "https://github.com/PHASE-STELLAR/Phase");

#[cfg(test)]
mod test;

const TTL_THRESHOLD: u32 = 1_000;
const TTL_EXTEND_TO: u32 = 6_000_000;
const DOMAIN: &[u8] = b"PHASE_PROOF_RELAY_V1";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum ProofRelayError {
    NotAuthorized = 1,
    InvalidProof = 2,
    ProofNotFound = 3,
    AlreadyVerified = 4,
    InvalidSignature = 5,
    ThresholdNotMet = 6,
    InvalidChain = 7,
    ReplayProtection = 8,
    AlreadyInitialized = 9,
    DuplicateSigner = 10,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ProofStatus { Pending = 0, Verified = 1, Failed = 2 }

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub id: BytesN<32>,
    pub source_chain: String,
    pub data: Bytes,
    pub approvers: Vec<Address>,
    pub verified_at: u64,
    pub status: ProofStatus,
    pub nonce: u64,
}

/// An identity is paired with the Ed25519 key that is authorized to attest.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Validator {
    pub identity: Address,
    pub public_key: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub signer: Address,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidatorSet {
    pub validators: Vec<Validator>,
    pub threshold: u32,
    pub updated_at: u64,
}

#[contracttype]
pub enum DataKey {
    Proof(BytesN<32>),
    ProofNonce(String),
    ValidatorSet,
    Admin,
    ChainWhitelist(String),
}

#[contract]
pub struct PhaseProofRelay;

#[contractimpl]
impl PhaseProofRelay {
    pub fn initialize(env: Env, admin: Address, validators: Vec<Validator>, threshold: u32)
        -> Result<(), ProofRelayError>
    {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ProofRelayError::AlreadyInitialized);
        }
        admin.require_auth();
        if !is_valid_validator_set(&validators, threshold) {
            return Err(ProofRelayError::InvalidProof);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::ValidatorSet, &ValidatorSet {
            validators, threshold, updated_at: env.ledger().timestamp(),
        });
        env.events().publish((symbol_short!("init"),), (admin, threshold));
        Ok(())
    }

    pub fn submit_proof(env: Env, msg_id: BytesN<32>, proof_data: Bytes, source_chain: String, nonce: u64)
        -> Result<(), ProofRelayError>
    {
        let key = DataKey::Proof(msg_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(ProofRelayError::AlreadyVerified);
        }
        if !env.storage().instance().has(&DataKey::ChainWhitelist(source_chain.clone())) {
            return Err(ProofRelayError::InvalidChain);
        }
        let nonce_key = DataKey::ProofNonce(source_chain.clone());
        let previous_nonce: u64 = env.storage().persistent().get(&nonce_key).unwrap_or(0);
        let next_nonce = previous_nonce.checked_add(1).ok_or(ProofRelayError::ReplayProtection)?;
        if nonce != next_nonce { return Err(ProofRelayError::ReplayProtection); }
        env.storage().persistent().set(&nonce_key, &next_nonce);
        env.storage().persistent().extend_ttl(&nonce_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        let proof = Proof {
            id: msg_id.clone(), source_chain: source_chain.clone(), data: proof_data,
            approvers: Vec::new(&env), verified_at: 0, status: ProofStatus::Pending, nonce: next_nonce,
        };
        env.storage().persistent().set(&key, &proof);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((Symbol::new(&env, "proof_submit"), msg_id), (source_chain, next_nonce));
        Ok(())
    }

    /// Verify Ed25519 signatures over SHA-256(domain || contract || message fields).
    /// The signer address must map to a configured key; duplicate identities are rejected.
    pub fn verify_proof(env: Env, msg_id: BytesN<32>, attestations: Vec<Attestation>)
        -> Result<ProofStatus, ProofRelayError>
    {
        let key = DataKey::Proof(msg_id.clone());
        let mut proof: Proof = env.storage().persistent().get(&key)
            .ok_or(ProofRelayError::ProofNotFound)?;
        if proof.status == ProofStatus::Verified {
            return Err(ProofRelayError::AlreadyVerified);
        }
        let set: ValidatorSet = env.storage().instance().get(&DataKey::ValidatorSet)
            .ok_or(ProofRelayError::NotAuthorized)?;
        if attestations.len() < set.threshold {
            return Err(ProofRelayError::ThresholdNotMet);
        }

        let digest = proof_digest(&env, &proof);
        let message: Bytes = digest.into();
        let mut accepted = Vec::<Address>::new(&env);

        for i in 0..attestations.len() {
            let attestation = attestations.get_unchecked(i);
            if accepted.contains(&attestation.signer) {
                return Err(ProofRelayError::DuplicateSigner);
            }
            let mut matched_key: Option<BytesN<32>> = None;
            for j in 0..set.validators.len() {
                let validator = set.validators.get_unchecked(j);
                if validator.identity == attestation.signer {
                    matched_key = Some(validator.public_key);
                    break;
                }
            }
            let public_key = matched_key.ok_or(ProofRelayError::InvalidSignature)?;
            // The host function panics for an invalid Ed25519 signature; catch it at
            // the transaction boundary so the entire verification call fails atomically.
            env.crypto().ed25519_verify(&public_key, &message, &attestation.signature);
            accepted.push_back(attestation.signer);
        }

        if accepted.len() < set.threshold {
            return Err(ProofRelayError::ThresholdNotMet);
        }
        proof.status = ProofStatus::Verified;
        proof.verified_at = env.ledger().timestamp();
        proof.approvers = accepted;
        env.storage().persistent().set(&key, &proof);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((Symbol::new(&env, "proof_verified"), msg_id), proof.verified_at);
        Ok(ProofStatus::Verified)
    }

    pub fn get_proof(env: Env, msg_id: BytesN<32>) -> Result<(ProofStatus, String), ProofRelayError> {
        let key = DataKey::Proof(msg_id);
        let proof: Proof = env.storage().persistent().get(&key).ok_or(ProofRelayError::ProofNotFound)?;
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok((proof.status, proof.source_chain))
    }

    /// Next required nonce for a source chain; clients sign this exact value.
    pub fn get_next_nonce(env: Env, source_chain: String) -> u64 {
        let current: u64 = env.storage().persistent()
            .get(&DataKey::ProofNonce(source_chain)).unwrap_or(0);
        current.saturating_add(1)
    }

    pub fn add_chain(env: Env, chain: String) -> Result<(), ProofRelayError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .ok_or(ProofRelayError::NotAuthorized)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::ChainWhitelist(chain.clone()), &true);
        env.events().publish((Symbol::new(&env, "chain_added"),), chain);
        Ok(())
    }

    pub fn update_validators(env: Env, validators: Vec<Validator>, threshold: u32)
        -> Result<(), ProofRelayError>
    {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .ok_or(ProofRelayError::NotAuthorized)?;
        admin.require_auth();
        if !is_valid_validator_set(&validators, threshold) {
            return Err(ProofRelayError::InvalidProof);
        }
        env.storage().instance().set(&DataKey::ValidatorSet, &ValidatorSet {
            validators, threshold, updated_at: env.ledger().timestamp(),
        });
        env.events().publish((Symbol::new(&env, "validators_updated"),), threshold);
        Ok(())
    }
}

fn is_valid_validator_set(validators: &Vec<Validator>, threshold: u32) -> bool {
    if validators.is_empty() || threshold == 0 || threshold > validators.len() { return false; }
    for i in 0..validators.len() {
        for j in 0..i {
            let a = validators.get_unchecked(i);
            let b = validators.get_unchecked(j);
            if a.identity == b.identity || a.public_key == b.public_key { return false; }
        }
    }
    true
}

fn proof_digest(env: &Env, proof: &Proof) -> BytesN<32> {
    let mut message = Bytes::from_slice(env, DOMAIN);
    let network_id: Bytes = env.ledger().network_id().into();
    let contract = env.current_contract_address().to_string().to_bytes();
    let chain = proof.source_chain.to_bytes();
    message.append(&network_id);
    message.append(&contract);
    message.append(&proof.id.clone().into());
    message.append(&Bytes::from_slice(env, &(chain.len() as u32).to_be_bytes()));
    message.append(&chain);
    message.append(&Bytes::from_slice(env, &proof.nonce.to_be_bytes()));
    message.append(&Bytes::from_slice(env, &(proof.data.len() as u32).to_be_bytes()));
    message.append(&proof.data);
    env.crypto().sha256(&message).to_bytes()
}
