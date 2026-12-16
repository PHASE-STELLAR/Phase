#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Bytes, BytesN,
    Env, String, Symbol, Vec,
};

#[cfg(test)]
mod test;

/// Errors for proof relay operations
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
}

/// Proof status enum
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ProofStatus {
    Pending = 0,
    Verified = 1,
    Failed = 2,
}

/// Proof structure for cross-chain verification
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub id: BytesN<32>,
    pub source_chain: String,
    pub data: Bytes,
    /// Distinct validators that authorized finalization.
    pub approvers: Vec<Address>,
    pub verified_at: u64,
    pub status: ProofStatus,
    pub nonce: u64,
}

/// Validator configuration
#[contracttype]
pub struct ValidatorSet {
    pub validators: Vec<Address>,
    pub threshold: u32,
    pub updated_at: u64,
}

/// Data key enumeration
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
    /// Initialize the proof relay with validators (once; the admin must authorize).
    pub fn initialize(
        env: Env,
        admin: Address,
        validators: Vec<Address>,
        threshold: u32,
    ) -> Result<(), ProofRelayError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ProofRelayError::AlreadyInitialized);
        }
        admin.require_auth();
        if !is_valid_validator_set(&validators, threshold) {
            return Err(ProofRelayError::InvalidProof);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);

        let validator_set = ValidatorSet {
            validators,
            threshold,
            updated_at: env.ledger().timestamp(),
        };
        env.storage().instance().set(&DataKey::ValidatorSet, &validator_set);

        env.events().publish(
            (symbol_short!("init"),),
            (admin, threshold),
        );
        Ok(())
    }

    /// Submit a proof for cross-chain verification
    pub fn submit_proof(
        env: Env,
        msg_id: BytesN<32>,
        proof_data: Bytes,
        source_chain: String,
    ) -> Result<(), ProofRelayError> {
        // Check if proof already exists
        if env.storage().instance().has(&DataKey::Proof(msg_id.clone())) {
            return Err(ProofRelayError::AlreadyVerified);
        }

        // Validate chain
        if !env.storage().instance().has(&DataKey::ChainWhitelist(source_chain.clone())) {
            return Err(ProofRelayError::InvalidChain);
        }

        // Get next nonce for this chain
        let nonce_key = DataKey::ProofNonce(source_chain.clone());
        let next_nonce: u64 = env.storage().instance().get(&nonce_key).unwrap_or(0) + 1;
        env.storage().instance().set(&nonce_key, &next_nonce);

        let proof = Proof {
            id: msg_id.clone(),
            source_chain: source_chain.clone(),
            data: proof_data,
            approvers: Vec::new(&env),
            verified_at: 0,
            status: ProofStatus::Pending,
            nonce: next_nonce,
        };

        env.storage().instance().set(&DataKey::Proof(msg_id.clone()), &proof);

        env.events().publish(
            (Symbol::new(&env, "proof_submit"), msg_id),
            (source_chain, next_nonce),
        );

        Ok(())
    }

    /// Finalize a proof once at least `threshold` distinct registered validators
    /// authorize it. Every approver must `require_auth`, so an arbitrary caller
    /// cannot finalize a proof by padding a signature list.
    pub fn verify_proof(
        env: Env,
        msg_id: BytesN<32>,
        approvers: Vec<Address>,
    ) -> Result<ProofStatus, ProofRelayError> {
        let mut proof = env
            .storage()
            .instance()
            .get::<DataKey, Proof>(&DataKey::Proof(msg_id.clone()))
            .ok_or(ProofRelayError::ProofNotFound)?;

        if proof.status == ProofStatus::Verified {
            return Err(ProofRelayError::AlreadyVerified);
        }

        let validator_set: ValidatorSet = env
            .storage()
            .instance()
            .get(&DataKey::ValidatorSet)
            .ok_or(ProofRelayError::NotAuthorized)?;

        for i in 0..approvers.len() {
            let approver = approvers.get_unchecked(i);
            if !validator_set.validators.contains(&approver) {
                return Err(ProofRelayError::InvalidSignature);
            }
            for j in 0..i {
                if approvers.get_unchecked(j) == approver {
                    return Err(ProofRelayError::ReplayProtection);
                }
            }
            approver.require_auth();
        }

        if approvers.len() < validator_set.threshold {
            return Err(ProofRelayError::ThresholdNotMet);
        }

        proof.status = ProofStatus::Verified;
        proof.verified_at = env.ledger().timestamp();
        proof.approvers = approvers;

        env.storage().instance().set(&DataKey::Proof(msg_id.clone()), &proof);

        env.events().publish(
            (Symbol::new(&env, "proof_verified"), msg_id),
            proof.verified_at,
        );

        Ok(ProofStatus::Verified)
    }

    /// Get proof status
    pub fn get_proof(env: Env, msg_id: BytesN<32>) -> Result<(ProofStatus, String), ProofRelayError> {
        let proof = env
            .storage()
            .instance()
            .get::<DataKey, Proof>(&DataKey::Proof(msg_id))
            .ok_or(ProofRelayError::ProofNotFound)?;

        Ok((proof.status, proof.source_chain))
    }

    /// Add a supported chain to the whitelist
    pub fn add_chain(env: Env, chain: String) -> Result<(), ProofRelayError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(ProofRelayError::NotAuthorized)?;

        admin.require_auth();

        env.storage()
            .instance()
            .set(&DataKey::ChainWhitelist(chain.clone()), &true);

        env.events().publish(
            (Symbol::new(&env, "chain_added"),),
            chain,
        );

        Ok(())
    }

    /// Update validator set
    pub fn update_validators(
        env: Env,
        validators: Vec<Address>,
        threshold: u32,
    ) -> Result<(), ProofRelayError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(ProofRelayError::NotAuthorized)?;

        admin.require_auth();

        if !is_valid_validator_set(&validators, threshold) {
            return Err(ProofRelayError::InvalidProof);
        }

        let validator_set = ValidatorSet {
            validators,
            threshold,
            updated_at: env.ledger().timestamp(),
        };

        env.storage().instance().set(&DataKey::ValidatorSet, &validator_set);

        env.events().publish(
            (Symbol::new(&env, "validators_updated"),),
            threshold,
        );

        Ok(())
    }
}

/// Non-empty, duplicate-free validators with `1 <= threshold <= len`.
fn is_valid_validator_set(validators: &Vec<Address>, threshold: u32) -> bool {
    if validators.is_empty() || threshold == 0 || threshold > validators.len() {
        return false;
    }
    for i in 0..validators.len() {
        for j in 0..i {
            if validators.get_unchecked(j) == validators.get_unchecked(i) {
                return false;
            }
        }
    }
    true
}
