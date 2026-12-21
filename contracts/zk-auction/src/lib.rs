#![no_std]

#[cfg(test)]
mod test;

use soroban_poseidon::poseidon_hash;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, vec, Address,
    Bytes, BytesN, Env, String, Symbol, U256, Vec,
};
use soroban_sdk::crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine};

const MAX_BIDS: u32 = 16;
const TTL_THRESHOLD: u32 = 1_000;
const TTL_EXTEND_TO: u32 = 10_000;
const LONG_TTL_EXTEND_TO: u32 = 6_000_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum ZkError {
    NotAuthorized = 1,
    AlreadyInitialized = 2,
    NotInitialized = 3,
    InvalidVerifyingKey = 4,
    InvalidProof = 5,
    InvalidPublicInputs = 6,
    UnknownCollection = 7,
    NullifierAlreadyUsed = 8,
    InvalidAuction = 9,
    AuctionClosed = 10,
    AuctionNotEnded = 11,
    InsufficientCollateral = 12,
    DuplicateBidder = 13,
    TooManyBids = 14,
    InvalidWinner = 15,
    ReentrantCall = 16,
    NotAuctionCreator = 17,
}

#[contracttype]
#[derive(Clone)]
pub struct Groth16Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contracttype]
#[derive(Clone)]
pub struct Groth16VerifyingKey {
    pub alpha_g1: BytesN<64>,
    pub beta_g2: BytesN<128>,
    pub gamma_g2: BytesN<128>,
    pub delta_g2: BytesN<128>,
    /// IC[0] followed by one G1 point for every public input.
    pub ic: Vec<BytesN<64>>,
}

#[contracttype]
#[derive(Clone)]
pub struct Bid {
    pub bidder: Address,
    pub commitment: BytesN<32>,
    pub collateral: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct Auction {
    pub id: u64,
    pub creator: Address,
    pub asset: Address,
    pub min_collateral: i128,
    pub ends_at: u64,
    pub bids: Vec<Bid>,
    pub settled: bool,
}

#[contracttype]
pub enum DataKey {
    Admin,
    AllowlistVk,
    AuctionVk,
    AllowlistRoot(u64),
    Nullifier(u64, BytesN<32>),
    Auction(u64),
    AuctionCounter,
    Executing,
}

#[contract]
pub struct PhaseZkAuction;

#[contractimpl]
impl PhaseZkAuction {
    pub fn initialize(env: Env, admin: Address) -> Result<(), ZkError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ZkError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::AuctionCounter, &0u64);
        Ok(())
    }

    pub fn set_allowlist_verifying_key(env: Env, key: Groth16VerifyingKey) -> Result<(), ZkError> {
        require_admin(&env)?;
        if key.ic.len() != 5 { return Err(ZkError::InvalidVerifyingKey); }
        env.storage().instance().set(&DataKey::AllowlistVk, &key);
        Ok(())
    }

    pub fn set_auction_verifying_key(env: Env, key: Groth16VerifyingKey) -> Result<(), ZkError> {
        require_admin(&env)?;
        if key.ic.len() != 54 { return Err(ZkError::InvalidVerifyingKey); }
        env.storage().instance().set(&DataKey::AuctionVk, &key);
        Ok(())
    }

    pub fn set_allowlist_root(env: Env, collection_id: u64, root: BytesN<32>) -> Result<(), ZkError> {
        require_admin(&env)?;
        env.storage().persistent().set(&DataKey::AllowlistRoot(collection_id), &root);
        env.storage().persistent().extend_ttl(
            &DataKey::AllowlistRoot(collection_id), TTL_THRESHOLD, LONG_TTL_EXTEND_TO,
        );
        Ok(())
    }

    /// Groth16 public input order: collection_id, Merkle root, nullifier, claimant hash.
    /// The configured circuit must constrain the private Poseidon path and wallet-bound leaf.
    pub fn claim_private_allowlist(
        env: Env,
        claimant: Address,
        collection_id: u64,
        nullifier: BytesN<32>,
        proof: Groth16Proof,
        public_inputs: Vec<U256>,
    ) -> Result<(), ZkError> {
        claimant.require_auth();
        let root: BytesN<32> = env.storage().persistent()
            .get(&DataKey::AllowlistRoot(collection_id)).ok_or(ZkError::UnknownCollection)?;
        let key = DataKey::Nullifier(collection_id, nullifier.clone());
        if env.storage().persistent().has(&key) {
            return Err(ZkError::NullifierAlreadyUsed);
        }

        let expected = vec![
            &env,
            u64_to_u256(&env, collection_id),
            bytes32_to_u256(&env, &root),
            bytes32_to_u256(&env, &nullifier),
            bytes32_to_u256(&env, &address_hash(&env, &claimant)),
        ];
        if public_inputs != expected { return Err(ZkError::InvalidPublicInputs); }
        let vk: Groth16VerifyingKey = env.storage().instance()
            .get(&DataKey::AllowlistVk).ok_or(ZkError::NotInitialized)?;
        if !verify_groth16(&env, &vk, &proof, &public_inputs)? {
            return Err(ZkError::InvalidProof);
        }

        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        env.events().publish(
            (Symbol::new(&env, "allowlist_claimed"), collection_id),
            (claimant, nullifier),
        );
        Ok(())
    }

    /// Poseidon (circom-compatible BN254) helpers shared with the circuits.
    pub fn poseidon_hash2(env: Env, left: U256, right: U256) -> U256 {
        let input = vec![&env, left, right];
        poseidon_hash::<3, Bn254Fr>(&env, &input)
    }

    pub fn poseidon_hash3(env: Env, a: U256, b: U256, c: U256) -> U256 {
        let input = vec![&env, a, b, c];
        poseidon_hash::<4, Bn254Fr>(&env, &input)
    }

    pub fn poseidon_hash4(env: Env, a: U256, b: U256, c: U256, d: U256) -> U256 {
        let input = vec![&env, a, b, c, d];
        poseidon_hash::<5, Bn254Fr>(&env, &input)
    }

    pub fn create_auction(
        env: Env,
        creator: Address,
        asset: Address,
        min_collateral: i128,
        ends_at: u64,
    ) -> Result<u64, ZkError> {
        creator.require_auth();
        if min_collateral <= 0 || min_collateral > u64::MAX as i128 || ends_at <= env.ledger().timestamp() {
            return Err(ZkError::InvalidAuction);
        }
        let id: u64 = env.storage().instance().get(&DataKey::AuctionCounter).unwrap_or(0) + 1;
        env.storage().instance().set(&DataKey::AuctionCounter, &id);
        let auction = Auction {
            id, creator, asset, min_collateral, ends_at, bids: Vec::new(&env), settled: false,
        };
        let key = DataKey::Auction(id);
        env.storage().persistent().set(&key, &auction);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        env.events().publish((symbol_short!("auction"),), id);
        Ok(id)
    }

    /// Bid commitment is Poseidon(bid_amount, salt, bidder_hash, auction_id), generated client-side.
    /// Collateral is escrowed immediately; losing bids are never revealed.
    pub fn commit_bid(
        env: Env,
        bidder: Address,
        auction_id: u64,
        commitment: BytesN<32>,
        collateral: i128,
    ) -> Result<(), ZkError> {
        bidder.require_auth();
        let key = DataKey::Auction(auction_id);
        let mut auction: Auction = env.storage().persistent().get(&key).ok_or(ZkError::InvalidAuction)?;
        if auction.settled || env.ledger().timestamp() >= auction.ends_at {
            return Err(ZkError::AuctionClosed);
        }
        if collateral < auction.min_collateral || collateral > u64::MAX as i128 { return Err(ZkError::InsufficientCollateral); }
        let commitment_value = bytes32_to_u256(&env, &commitment);
        if Bn254Fr::from_u256(commitment_value.clone()).to_u256() != commitment_value {
            return Err(ZkError::InvalidPublicInputs);
        }
        if auction.bids.len() >= MAX_BIDS { return Err(ZkError::TooManyBids); }
        for bid in auction.bids.iter() {
            if bid.bidder == bidder { return Err(ZkError::DuplicateBidder); }
        }
        token::Client::new(&env, &auction.asset)
            .transfer(&bidder, &env.current_contract_address(), &collateral);
        auction.bids.push_back(Bid { bidder: bidder.clone(), commitment: commitment.clone(), collateral });
        env.storage().persistent().set(&key, &auction);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        env.events().publish((Symbol::new(&env, "bid_committed"), auction_id), bidder);
        Ok(())
    }

    /// Public inputs (53 total): auction_id, bid_count, winner_index, winner_bid,
    /// winner_address_hash, then 16 triples of (commitment, collateral, active).
    /// The Groth16 circuit proves each commitment opens to a bid <= its collateral
    /// and the selected winner bid is >= every other bid. Losing bids stay private.
    pub fn settle_auction(
        env: Env,
        auction_id: u64,
        winner: Address,
        winner_index: u32,
        winner_bid: i128,
        proof: Groth16Proof,
        public_inputs: Vec<U256>,
    ) -> Result<(), ZkError> {
        if env.storage().instance().get::<DataKey, bool>(&DataKey::Executing).unwrap_or(false) {
            return Err(ZkError::ReentrantCall);
        }
        let key = DataKey::Auction(auction_id);
        let mut auction: Auction = env.storage().persistent().get(&key).ok_or(ZkError::InvalidAuction)?;
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        if auction.settled { return Err(ZkError::AuctionClosed); }
        if env.ledger().timestamp() < auction.ends_at { return Err(ZkError::AuctionNotEnded); }
        if winner_index >= auction.bids.len() || winner_bid <= 0 || winner_bid > u64::MAX as i128 {
            return Err(ZkError::InvalidWinner);
        }
        let winning_bid = auction.bids.get(winner_index).ok_or(ZkError::InvalidWinner)?;
        if winning_bid.bidder != winner || winner_bid > winning_bid.collateral {
            return Err(ZkError::InvalidWinner);
        }

        let expected = auction_public_inputs(&env, &auction, winner_index, winner_bid, &winner)?;
        if public_inputs != expected { return Err(ZkError::InvalidPublicInputs); }
        let vk: Groth16VerifyingKey = env.storage().instance()
            .get(&DataKey::AuctionVk).ok_or(ZkError::NotInitialized)?;
        if !verify_groth16(&env, &vk, &proof, &public_inputs)? {
            return Err(ZkError::InvalidProof);
        }

        auction.settled = true;
        env.storage().persistent().set(&key, &auction);
        env.storage().instance().set(&DataKey::Executing, &true);

        let token = token::Client::new(&env, &auction.asset);
        token.transfer(&env.current_contract_address(), &auction.creator, &winner_bid);
        for i in 0..auction.bids.len() {
            let bid = auction.bids.get_unchecked(i);
            let refund = if i == winner_index { bid.collateral - winner_bid } else { bid.collateral };
            if refund > 0 {
                token.transfer(&env.current_contract_address(), &bid.bidder, &refund);
            }
        }
        env.storage().instance().set(&DataKey::Executing, &false);
        env.events().publish(
            (Symbol::new(&env, "auction_settled"), auction_id),
            (winner, winner_bid),
        );
        Ok(())
    }

    /// Permissionless recovery after the auction deadline: creator can cancel and refund all collateral.
    pub fn cancel_auction(env: Env, creator: Address, auction_id: u64) -> Result<(), ZkError> {
        creator.require_auth();
        if env.storage().instance().get::<DataKey, bool>(&DataKey::Executing).unwrap_or(false) {
            return Err(ZkError::ReentrantCall);
        }
        let key = DataKey::Auction(auction_id);
        let mut auction: Auction = env.storage().persistent().get(&key).ok_or(ZkError::InvalidAuction)?;
        if auction.creator != creator { return Err(ZkError::NotAuctionCreator); }
        if auction.settled { return Err(ZkError::AuctionClosed); }
        if env.ledger().timestamp() < auction.ends_at { return Err(ZkError::AuctionNotEnded); }

        auction.settled = true;
        env.storage().persistent().set(&key, &auction);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, LONG_TTL_EXTEND_TO);
        env.storage().instance().set(&DataKey::Executing, &true);
        let token = token::Client::new(&env, &auction.asset);
        for bid in auction.bids.iter() {
            if bid.collateral > 0 {
                token.transfer(&env.current_contract_address(), &bid.bidder, &bid.collateral);
            }
        }
        env.storage().instance().set(&DataKey::Executing, &false);
        env.events().publish((Symbol::new(&env, "auction_cancelled"), auction_id), creator);
        Ok(())
    }
}

fn require_admin(env: &Env) -> Result<(), ZkError> {
    let admin: Address = env.storage().instance().get(&DataKey::Admin).ok_or(ZkError::NotInitialized)?;
    admin.require_auth();
    Ok(())
}

fn verify_groth16(
    env: &Env,
    vk: &Groth16VerifyingKey,
    proof: &Groth16Proof,
    public_inputs: &Vec<U256>,
) -> Result<bool, ZkError> {
    if vk.ic.len() != public_inputs.len() + 1 { return Err(ZkError::InvalidVerifyingKey); }
    let mut points = Vec::<Bn254G1Affine>::new(env);
    let mut scalars = Vec::<Bn254Fr>::new(env);
    for i in 0..public_inputs.len() {
        let value = public_inputs.get_unchecked(i);
        let scalar = Bn254Fr::from_u256(value.clone());
        if scalar.to_u256() != value { return Err(ZkError::InvalidPublicInputs); }
        points.push_back(Bn254G1Affine::from_bytes(vk.ic.get_unchecked(i + 1)));
        scalars.push_back(scalar);
    }
    let ic0 = Bn254G1Affine::from_bytes(vk.ic.get_unchecked(0));
    let linear = env.crypto().bn254().g1_msm(points, scalars);
    let vk_x = ic0 + linear;

    let a = Bn254G1Affine::from_bytes(proof.a.clone());
    let b = Bn254G2Affine::from_bytes(proof.b.clone());
    let c = Bn254G1Affine::from_bytes(proof.c.clone());
    let alpha = Bn254G1Affine::from_bytes(vk.alpha_g1.clone());
    let beta = Bn254G2Affine::from_bytes(vk.beta_g2.clone());
    let gamma = Bn254G2Affine::from_bytes(vk.gamma_g2.clone());
    let delta = Bn254G2Affine::from_bytes(vk.delta_g2.clone());

    let g1 = vec![env, a, -alpha, -vk_x, -c];
    let g2 = vec![env, b, beta, gamma, delta];
    Ok(env.crypto().bn254().pairing_check(g1, g2))
}

fn bytes32_to_u256(env: &Env, value: &BytesN<32>) -> U256 {
    U256::from_be_bytes(env, &Bytes::from(value.clone()))
}

fn u64_to_u256(env: &Env, value: u64) -> U256 {
    let mut bytes = [0u8; 32];
    bytes[24..32].copy_from_slice(&value.to_be_bytes());
    U256::from_be_bytes(env, &Bytes::from_array(env, &bytes))
}

fn address_hash(env: &Env, address: &Address) -> BytesN<32> {
    // Keep the public input strictly below the BN254 scalar modulus (248-bit value).
    let text = address.to_string().to_bytes();
    let digest = env.crypto().sha256(&text).to_array();
    let mut field_bytes = [0u8; 32];
    field_bytes[1..32].copy_from_slice(&digest[1..32]);
    BytesN::from_array(env, &field_bytes)
}

fn auction_public_inputs(
    env: &Env,
    auction: &Auction,
    winner_index: u32,
    winner_bid: i128,
    winner: &Address,
) -> Result<Vec<U256>, ZkError> {
    let mut inputs = Vec::new(env);
    inputs.push_back(u64_to_u256(env, auction.id));
    inputs.push_back(U256::from_u32(env, auction.bids.len()));
    inputs.push_back(U256::from_u32(env, winner_index));
    inputs.push_back(i128_to_u256(env, winner_bid)?);
    inputs.push_back(bytes32_to_u256(env, &address_hash(env, winner)));
    // Match Circom public-signal ordering: commitments[16], collateral[16], active[16].
    for i in 0..MAX_BIDS {
        if i < auction.bids.len() {
            inputs.push_back(bytes32_to_u256(env, &auction.bids.get_unchecked(i).commitment));
        } else {
            inputs.push_back(U256::from_u32(env, 0));
        }
    }
    for i in 0..MAX_BIDS {
        if i < auction.bids.len() {
            inputs.push_back(i128_to_u256(env, auction.bids.get_unchecked(i).collateral)?);
        } else {
            inputs.push_back(U256::from_u32(env, 0));
        }
    }
    for i in 0..MAX_BIDS {
        inputs.push_back(U256::from_u32(env, if i < auction.bids.len() { 1 } else { 0 }));
    }
    Ok(inputs)
}

fn i128_to_u256(env: &Env, value: i128) -> Result<U256, ZkError> {
    if value < 0 { return Err(ZkError::InvalidPublicInputs); }
    let mut bytes = [0u8; 32];
    bytes[16..32].copy_from_slice(&(value as u128).to_be_bytes());
    Ok(U256::from_be_bytes(env, &Bytes::from_array(env, &bytes)))
}
