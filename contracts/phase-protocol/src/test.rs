use super::*;
use crate::economy::{
    BOND_ACTIVE, BOND_CHALLENGE_WINDOW_SECS, BOND_COMPENSATED, BOND_RELEASED, TIP_FEE_BP,
};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, vec, Address, BytesN, Env, String};

struct Fixture {
    env: Env,
    client: PhaseProtocolClient<'static>,
    liq: Address,
    treasury: Address,
    admin: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let liq = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let id = env.register(PhaseProtocol, ());
    let client = PhaseProtocolClient::new(&env, &id);
    client.initialize(&admin, &liq, &10_000_000i128, &treasury);
    Fixture { env, client, liq, treasury, admin }
}

fn fund(f: &Fixture, who: &Address, amount: i128) {
    token::StellarAssetClient::new(&f.env, &f.liq).mint(who, &amount);
}

fn bal(f: &Fixture, tok: &Address, who: &Address) -> i128 {
    token::Client::new(&f.env, tok).balance(who)
}

fn ref32(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

// ── 694 collection coins ────────────────────────────────────────────────────

fn mint_nft(f: &Fixture, creator: &Address, fan: &Address) -> (u64, u64) {
    let cid = f.client.create_collection(
        creator,
        &String::from_str(&f.env, "Coins"),
        &10_000_000i128,
        &String::from_str(&f.env, "ipfs://x"),
    );
    fund(f, fan, 50_000_000);
    let token_id = f.client.initiate_phase(fan, &f.liq, &cid);
    (cid, token_id)
}

#[test]
fn coin_reward_requires_verification_and_is_once_per_nft() {
    let f = setup();
    let creator = Address::generate(&f.env);
    let fan = Address::generate(&f.env);
    let (cid, token_id) = mint_nft(&f, &creator, &fan);

    let coin_sac = f.env.register_stellar_asset_contract_v2(creator.clone());
    // Issuer hands SAC admin to the protocol so it can mint fan rewards.
    token::StellarAssetClient::new(&f.env, &coin_sac.address()).set_admin(&f.client.address);
    let coin = coin_sac.address();

    f.client.register_collection_coin(&creator, &cid, &coin, &5_000_000i128);
    assert_eq!(
        f.client.try_claim_fan_reward(&fan, &token_id),
        Err(Ok(PhaseError::CoinNotVerified))
    );

    f.client.verify_collection_coin(&cid, &true);
    assert_eq!(f.client.claim_fan_reward(&fan, &token_id), 5_000_000);
    assert_eq!(bal(&f, &coin, &fan), 5_000_000);
    assert_eq!(
        f.client.try_claim_fan_reward(&fan, &token_id),
        Err(Ok(PhaseError::RewardAlreadyClaimed))
    );

    // Moving the NFT does not reset the claim.
    let other = Address::generate(&f.env);
    f.client.transfer(&fan, &other, &token_id);
    assert_eq!(
        f.client.try_claim_fan_reward(&other, &token_id),
        Err(Ok(PhaseError::RewardAlreadyClaimed))
    );

    f.client.redeem_collection_coin(&fan, &cid, &2_000_000i128);
    assert_eq!(bal(&f, &coin, &fan), 3_000_000);
    let rec = f.client.get_collection_coin(&cid).unwrap();
    assert_eq!((rec.minted, rec.redeemed), (5_000_000, 2_000_000));
}

#[test]
fn coin_registry_blocks_spoofing() {
    let f = setup();
    let creator = Address::generate(&f.env);
    let fan = Address::generate(&f.env);
    let (cid, _) = mint_nft(&f, &creator, &fan);
    let coin = f.env.register_stellar_asset_contract_v2(creator.clone()).address();

    let impostor = Address::generate(&f.env);
    assert_eq!(
        f.client.try_register_collection_coin(&impostor, &cid, &coin, &1i128),
        Err(Ok(PhaseError::NotAuthorized))
    );
    assert_eq!(
        f.client.try_register_collection_coin(&creator, &cid, &f.liq, &1i128),
        Err(Ok(PhaseError::UnauthorizedToken))
    );
    f.client.register_collection_coin(&creator, &cid, &coin, &1i128);
    let cid2 = f.client.create_collection(
        &creator,
        &String::from_str(&f.env, "Second"),
        &10_000_000i128,
        &String::from_str(&f.env, "ipfs://y"),
    );
    assert_eq!(
        f.client.try_register_collection_coin(&creator, &cid2, &coin, &1i128),
        Err(Ok(PhaseError::CoinAlreadyRegistered))
    );
    assert_eq!(f.client.get_coin_collection_id(&coin), Some(cid));
}

// ── 697 tips ────────────────────────────────────────────────────────────────

#[test]
fn tip_splits_after_fee_and_rejects_replay_and_self_tip() {
    let f = setup();
    let tipper = Address::generate(&f.env);
    let author = Address::generate(&f.env);
    let replier = Address::generate(&f.env);
    fund(&f, &tipper, 100_000_000);

    let amount: i128 = 10_000_001; // odd amount exercises the dust path
    let tip = ref32(&f.env, 1);
    let net = f.client.tip_signal(
        &tipper,
        &tip,
        &vec![&f.env, author.clone(), replier.clone()],
        &vec![&f.env, 7_000u32, 3_000u32],
        &amount,
    );
    let fee = amount * TIP_FEE_BP / 10_000;
    assert_eq!(net, amount - fee);
    assert_eq!(bal(&f, &f.liq, &f.treasury), fee);
    assert_eq!(bal(&f, &f.liq, &author) + bal(&f, &f.liq, &replier), net);
    assert_eq!(bal(&f, &f.liq, &replier), net * 3_000 / 10_000);

    assert_eq!(
        f.client.try_tip_signal(&tipper, &tip, &vec![&f.env, author.clone()], &vec![&f.env, 10_000u32], &amount),
        Err(Ok(PhaseError::TipReplay))
    );
    assert_eq!(
        f.client.try_tip_signal(&tipper, &ref32(&f.env, 2), &vec![&f.env, tipper.clone()], &vec![&f.env, 10_000u32], &amount),
        Err(Ok(PhaseError::SelfDeal))
    );
    assert_eq!(
        f.client.try_tip_signal(&tipper, &ref32(&f.env, 3), &vec![&f.env, author.clone()], &vec![&f.env, 9_999u32], &amount),
        Err(Ok(PhaseError::InvalidSplit))
    );
    assert_eq!(
        f.client.try_tip_signal(&tipper, &ref32(&f.env, 4), &vec![&f.env, author.clone()], &vec![&f.env, 10_000u32], &999i128),
        Err(Ok(PhaseError::TipBelowMinimum))
    );
}

// ── 698 endowments ──────────────────────────────────────────────────────────

#[test]
fn endowment_vests_yield_only_and_locks_principal() {
    let f = setup();
    let donor = Address::generate(&f.env);
    let creator = Address::generate(&f.env);
    let funder = Address::generate(&f.env);
    fund(&f, &donor, 1_000_000_000);
    fund(&f, &funder, 1_000_000_000);
    f.env.ledger().with_mut(|l| l.timestamp = 1_000);

    let id = f.client.create_endowment(&donor, &creator, &500_000_000i128, &10_000u64, &100u64, &1_000u64);
    f.client.fund_endowment_yield(&funder, &id, &1_000_000i128);

    f.env.ledger().with_mut(|l| l.timestamp = 1_050);
    assert_eq!(f.client.try_claim_endowment_yield(&id), Err(Ok(PhaseError::NothingToClaim)));

    f.env.ledger().with_mut(|l| l.timestamp = 1_500);
    assert_eq!(f.client.claim_endowment_yield(&id), 500_000);
    assert_eq!(bal(&f, &f.liq, &creator), 500_000);
    let (vested, claimed, locked) = f.client.get_endowment_vesting(&id);
    assert_eq!((vested, claimed, locked), (500_000, 500_000, 500_000_000));

    assert_eq!(f.client.try_withdraw_endowment_principal(&id), Err(Ok(PhaseError::EndowmentLocked)));

    // Revoke at 60%: 100k more vested for creator, 400k unvested back to donor.
    f.env.ledger().with_mut(|l| l.timestamp = 1_600);
    let donor_before = bal(&f, &f.liq, &donor);
    f.client.revoke_endowment(&id);
    assert_eq!(bal(&f, &f.liq, &donor) - donor_before, 400_000);
    f.env.ledger().with_mut(|l| l.timestamp = 5_000);
    assert_eq!(f.client.claim_endowment_yield(&id), 100_000);
    assert_eq!(f.client.try_fund_endowment_yield(&funder, &id, &1i128), Err(Ok(PhaseError::EndowmentClosed)));

    f.env.ledger().with_mut(|l| l.timestamp = 11_000);
    assert_eq!(f.client.withdraw_endowment_principal(&id), 500_000_000);
    assert_eq!(f.client.try_withdraw_endowment_principal(&id), Err(Ok(PhaseError::EndowmentClosed)));
}

#[test]
fn endowment_dispute_freezes_claims_and_upheld_unlocks_principal() {
    let f = setup();
    let donor = Address::generate(&f.env);
    let creator = Address::generate(&f.env);
    fund(&f, &donor, 1_000_000_000);
    let id = f.client.create_endowment(&donor, &creator, &100_000_000i128, &1_000_000u64, &0u64, &100u64);
    f.client.fund_endowment_yield(&donor, &id, &1_000i128);
    f.env.ledger().with_mut(|l| l.timestamp += 50);

    f.client.open_endowment_dispute(&id);
    assert_eq!(f.client.try_claim_endowment_yield(&id), Err(Ok(PhaseError::DisputeOpen)));
    f.client.resolve_endowment_dispute(&id, &true);
    assert_eq!(f.client.claim_endowment_yield(&id), 500);
    assert_eq!(f.client.withdraw_endowment_principal(&id), 100_000_000);
    assert_eq!(
        f.client.try_create_endowment(&donor, &donor, &1i128, &0u64, &0u64, &1u64),
        Err(Ok(PhaseError::SelfDeal))
    );
}

// ── 699 listing bonds ───────────────────────────────────────────────────────

#[test]
fn bond_release_requires_window_and_no_challenge() {
    let f = setup();
    let seller = Address::generate(&f.env);
    fund(&f, &seller, 100_000_000);
    let r = ref32(&f.env, 9);
    f.client.post_listing_bond(&seller, &r, &50_000_000i128);
    assert_eq!(
        f.client.try_post_listing_bond(&seller, &r, &50_000_000i128),
        Err(Ok(PhaseError::BondAlreadyPosted))
    );
    assert_eq!(f.client.try_release_listing_bond(&r), Err(Ok(PhaseError::BondLocked)));
    f.env.ledger().with_mut(|l| l.timestamp += BOND_CHALLENGE_WINDOW_SECS);
    assert_eq!(f.client.release_listing_bond(&r), 50_000_000);
    assert_eq!(f.client.get_listing_bond(&r).unwrap().status, BOND_RELEASED);
    assert_eq!(bal(&f, &f.liq, &seller), 100_000_000);
}

#[test]
fn bond_challenge_slash_compensates_and_rejection_forfeits_stake() {
    let f = setup();
    let seller = Address::generate(&f.env);
    let challenger = Address::generate(&f.env);
    fund(&f, &seller, 100_000_000);
    fund(&f, &challenger, 100_000_000);

    // Rejected challenge: stake goes to the seller, bond stays active.
    let r1 = ref32(&f.env, 1);
    f.client.post_listing_bond(&seller, &r1, &10_000_000i128);
    assert_eq!(
        f.client.try_challenge_listing_bond(&seller, &r1, &ref32(&f.env, 7)),
        Err(Ok(PhaseError::SelfDeal))
    );
    let stake = f.client.challenge_listing_bond(&challenger, &r1, &ref32(&f.env, 7));
    assert_eq!(stake, 1_000_000);
    assert_eq!(
        f.client.try_challenge_listing_bond(&challenger, &r1, &ref32(&f.env, 7)),
        Err(Ok(PhaseError::BondChallengeOpen))
    );
    assert_eq!(f.client.adjudicate_listing_bond(&r1, &false, &0u32, &0u32), BOND_ACTIVE);
    assert_eq!(bal(&f, &f.liq, &seller), 100_000_000 - 10_000_000 + 1_000_000);

    // Upheld: slash 50% of 20M = 10M, 40% of that (4M) to challenger + stake back.
    let r2 = ref32(&f.env, 2);
    f.client.post_listing_bond(&seller, &r2, &20_000_000i128);
    f.client.challenge_listing_bond(&challenger, &r2, &ref32(&f.env, 8));
    let ch_before = bal(&f, &f.liq, &challenger);
    let seller_before = bal(&f, &f.liq, &seller);
    assert_eq!(f.client.adjudicate_listing_bond(&r2, &true, &5_000u32, &4_000u32), BOND_COMPENSATED);
    assert_eq!(bal(&f, &f.liq, &challenger) - ch_before, 4_000_000 + 2_000_000);
    assert_eq!(bal(&f, &f.liq, &f.treasury), 6_000_000);
    assert_eq!(bal(&f, &f.liq, &seller) - seller_before, 10_000_000);
    assert_eq!(f.client.try_release_listing_bond(&r2), Err(Ok(PhaseError::BondNotActive)));
    let _ = &f.admin;
}

// ── Soulbound, Delegation(token_id), and Rental Fee Split ───────────────────

#[test]
fn soulbound_blocks_transfer_transfer_from_and_approve() {
    let f = setup();
    let creator = Address::generate(&f.env);
    let holder = Address::generate(&f.env);
    let recipient = Address::generate(&f.env);
    let operator = Address::generate(&f.env);
    let (_, token_id) = mint_nft(&f, &creator, &holder);

    f.client.approve_for_all(&holder, &operator, &100u32);
    f.client.set_soulbound(&holder, &token_id, &true);
    assert!(f.client.is_soulbound(&token_id));

    // Non-admin cannot unset soulbound.
    assert_eq!(
        f.client.try_set_soulbound(&holder, &token_id, &false),
        Err(Ok(PhaseError::TokenSoulbound))
    );

    // Transfer, transfer_phase_nft, transfer_from, and approve all fail with TokenSoulbound.
    assert_eq!(
        f.client.try_transfer(&holder, &recipient, &token_id),
        Err(Ok(PhaseError::TokenSoulbound))
    );
    assert_eq!(
        f.client.try_transfer_phase_nft(&holder, &recipient, &token_id),
        Err(Ok(PhaseError::TokenSoulbound))
    );
    assert_eq!(
        f.client.try_transfer_from(&operator, &holder, &recipient, &token_id),
        Err(Ok(PhaseError::TokenSoulbound))
    );
    assert_eq!(
        f.client.try_approve(&holder, &recipient, &token_id, &100u32),
        Err(Ok(PhaseError::TokenSoulbound))
    );
    // Self-transfer ping (from == to) remains safe no-op; ownership stays with holder.
    f.client.transfer(&holder, &holder, &token_id);
    assert_eq!(f.client.owner_of(&(token_id as u32)), holder);

    let usage_delegate = Address::generate(&f.env);
    let next_delegate = Address::generate(&f.env);
    f.client.delegate_token(&holder, &usage_delegate, &token_id, &100u32);
    f.client.transfer_from(&usage_delegate, &holder, &next_delegate, &token_id);
    assert_eq!(f.client.owner_of(&(token_id as u32)), holder);
    assert!(f.client.is_delegated(&token_id, &next_delegate));

    // Collection-level soulbound auto-marks new mints.
    let sb_cid = f.client.create_collection(
        &creator,
        &String::from_str(&f.env, "SoulboundBadges"),
        &10_000_000i128,
        &String::from_str(&f.env, "ipfs://sb"),
    );
    f.client.set_collection_soulbound(&creator, &sb_cid, &true);
    assert!(f.client.is_collection_soulbound(&sb_cid));
    let fan2 = Address::generate(&f.env);
    fund(&f, &fan2, 20_000_000);
    let sb_tok = f.client.initiate_phase(&fan2, &f.liq, &sb_cid);
    assert!(f.client.is_soulbound(&sb_tok));
    assert_eq!(
        f.client.try_transfer(&fan2, &recipient, &sb_tok),
        Err(Ok(PhaseError::TokenSoulbound))
    );
}

#[test]
fn delegation_reuses_operator_for_all_expires_lazily_and_transfers_without_ownership_move() {
    let f = setup();
    let creator = Address::generate(&f.env);
    let owner = Address::generate(&f.env);
    let operator = Address::generate(&f.env);
    let delegate_a = Address::generate(&f.env);
    let delegate_b = Address::generate(&f.env);
    let (_, token_id) = mint_nft(&f, &creator, &owner);

    f.env.ledger().with_mut(|l| l.sequence_number = 10);

    // Unauthorized caller cannot delegate.
    assert_eq!(
        f.client.try_delegate_token(&operator, &delegate_a, &token_id, &50u32),
        Err(Ok(PhaseError::UnauthorizedApprover))
    );

    // OperatorForAll empowers operator to delegate token_id.
    f.client.approve_for_all(&owner, &operator, &100u32);
    f.client.delegate_token(&owner, &operator, &token_id, &50u32);
    assert!(f.client.is_delegated(&token_id, &operator));
    assert_eq!(f.client.effective_holder(&token_id), operator);
    assert_eq!(f.client.owner_of(&(token_id as u32)), owner);

    // transfer_from by an active delegate who is also an SEP-50 operator only moves usage rights.
    f.client.transfer_from(&operator, &owner, &delegate_b, &token_id);
    assert_eq!(f.client.owner_of(&(token_id as u32)), owner);
    assert_eq!(f.client.balance(&owner), 1);
    assert_eq!(f.client.balance(&delegate_b), 0);
    assert_eq!(f.client.token_of_owner_by_index(&owner, &0u32), Some(token_id));
    assert!(f.client.is_delegated(&token_id, &delegate_b));
    assert!(!f.client.is_delegated(&token_id, &operator));

    // Past ledger is rejected with InvalidDelegation.
    assert_eq!(
        f.client.try_delegate_token(&owner, &delegate_a, &token_id, &5u32),
        Err(Ok(PhaseError::InvalidDelegation))
    );

    // Lazy expiry once ledger advances past live_until_ledger (50).
    f.env.ledger().with_mut(|l| l.sequence_number = 51);
    assert_eq!(f.client.get_delegation(&token_id), None);
    assert_eq!(f.client.effective_holder(&token_id), owner);
    assert_eq!(
        f.client.try_transfer_from(&delegate_b, &owner, &delegate_a, &token_id),
        Err(Ok(PhaseError::NotApproved))
    );

    // 0 = explicit revoke.
    f.client.delegate_token(&owner, &delegate_a, &token_id, &80u32);
    assert!(f.client.is_delegated(&token_id, &delegate_a));
    f.client.delegate_token(&owner, &delegate_a, &token_id, &0u32);
    assert_eq!(f.client.get_delegation(&token_id), None);

    // A standard owner transfer clears an active non-rental delegation.
    f.client.delegate_token(&owner, &delegate_a, &token_id, &80u32);
    f.client.transfer(&owner, &delegate_b, &token_id);
    assert_eq!(f.client.owner_of(&(token_id as u32)), delegate_b);
    assert_eq!(f.client.get_delegation(&token_id), None);
}

#[test]
fn rental_fee_split_handles_dust_blocks_self_deal_and_double_rent() {
    let f = setup();
    let creator = Address::generate(&f.env);
    let owner = Address::generate(&f.env);
    let renter = Address::generate(&f.env);
    let other = Address::generate(&f.env);
    let (_, token_id) = mint_nft(&f, &creator, &owner);

    f.env.ledger().with_mut(|l| l.sequence_number = 20);
    // Odd amount exercises dust rule: 1_003 stroops -> 5% treasury = 50, 5% creator = 50, owner = 903.
    let rental_amount: i128 = 1_003;
    fund(&f, &renter, 10_000);

    // Self-deal & zero amount blocked.
    assert_eq!(
        f.client.try_rent_token(&owner, &token_id, &60u32, &rental_amount),
        Err(Ok(PhaseError::RentalSelfDeal))
    );
    assert_eq!(
        f.client.try_rent_token(&renter, &token_id, &60u32, &0i128),
        Err(Ok(PhaseError::InvalidRentalAmount))
    );
    assert_eq!(
        f.client.try_rent_token(&renter, &token_id, &60_020u32, &rental_amount),
        Err(Ok(PhaseError::InvalidDelegation))
    );

    let owner_before = bal(&f, &f.liq, &owner);
    let creator_before = bal(&f, &f.liq, &creator);
    let treasury_before = bal(&f, &f.liq, &f.treasury);
    let contract_before = bal(&f, &f.liq, &f.client.address);

    f.client.rent_token(&renter, &token_id, &60u32, &rental_amount);

    let treasury_got = bal(&f, &f.liq, &f.treasury) - treasury_before;
    let creator_got = bal(&f, &f.liq, &creator) - creator_before;
    let owner_got = bal(&f, &f.liq, &owner) - owner_before;
    assert_eq!(treasury_got, 50);
    assert_eq!(creator_got, 50);
    assert_eq!(owner_got, 903);
    assert_eq!(treasury_got + creator_got + owner_got, rental_amount);
    assert_eq!(bal(&f, &f.liq, &f.client.address), contract_before);

    // Active rental blocks double-rent & owner early revocation.
    assert_eq!(
        f.client.try_rent_token(&other, &token_id, &70u32, &rental_amount),
        Err(Ok(PhaseError::AlreadyDelegated))
    );
    assert_eq!(
        f.client.try_delegate_token(&owner, &other, &token_id, &0u32),
        Err(Ok(PhaseError::AlreadyDelegated))
    );

    // Ownership transfer preserves active rental delegation.
    f.client.transfer(&owner, &other, &token_id);
    assert_eq!(f.client.owner_of(&(token_id as u32)), other);
    assert!(f.client.is_delegated(&token_id, &renter));
    assert_eq!(f.client.effective_holder(&token_id), renter);

    let max_amount_share = rental_fee_share(i128::MAX, RENTAL_TREASURY_BP);
    assert_eq!(
        max_amount_share,
        (i128::MAX / RENTAL_BPS_DENOM) * RENTAL_TREASURY_BP
            + ((i128::MAX % RENTAL_BPS_DENOM) * RENTAL_TREASURY_BP) / RENTAL_BPS_DENOM
    );
}
