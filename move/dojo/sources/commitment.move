module dojo::commitment {
    use std::signer;
    use std::error;
    use initia_std::table::{Self, Table};
    use initia_std::block;
    use initia_std::fungible_asset::Metadata;
    use initia_std::object::{Self, Object};
    use initia_std::primary_fungible_store;
    use dojo::registry;

    // --- Errors ---
    const E_COMMITMENT_EXISTS: u64 = 1;
    const E_COMMITMENT_NOT_FOUND: u64 = 2;
    const E_NOT_EXPIRED: u64 = 3;

    // --- Data Structures ---

    struct Commitment has store, copy, drop {
        start_time: u64,
        duration_days: u64,
        expiry_time: u64,
        staked_amount: u64,
    }

    struct CommitmentStore has key {
        commitments: Table<address, Commitment>,
        usdc_metadata: Object<Metadata>,
        treasury_addr: address,
    }

    // --- Initialization ---

    public entry fun initialize(
        account: &signer,
        usdc_metadata_addr: address,
        treasury_addr: address
    ) {
        let admin_addr = signer::address_of(account);
        assert!(admin_addr == @dojo_admin, error::permission_denied(1));

        move_to(account, CommitmentStore {
            commitments: table::new(),
            usdc_metadata: object::address_to_object<Metadata>(usdc_metadata_addr),
            treasury_addr,
        });
    }

    // --- Entry Functions ---

    public entry fun lock_commitment(
        account: &signer,
        duration_days: u64,
        amount: u64
    ) acquires CommitmentStore {
        let sensei_addr = signer::address_of(account);
        let store = borrow_global_mut<CommitmentStore>(@dojo);
        
        assert!(!table::contains(&store.commitments, sensei_addr), error::already_exists(E_COMMITMENT_EXISTS));

        // Transfer USDC to module (or treasury/vault)
        // For simplicity, we transfer to @dojo address for escrow
        primary_fungible_store::transfer(account, store.usdc_metadata, @dojo, amount);

        let (_, current_time) = block::get_block_info();
        let expiry_time = current_time + (duration_days * 86400);

        let commitment = Commitment {
            start_time: current_time,
            duration_days,
            expiry_time,
            staked_amount: amount,
        };

        table::add(&mut store.commitments, sensei_addr, commitment);
        
        registry::set_listing_status(sensei_addr, true);
    }

    public entry fun release_commitment(
        account: &signer
    ) acquires CommitmentStore {
        let sensei_addr = signer::address_of(account);
        let store = borrow_global_mut<CommitmentStore>(@dojo);
        
        assert!(table::contains(&store.commitments, sensei_addr), error::not_found(E_COMMITMENT_NOT_FOUND));

        let commitment = table::remove(&mut store.commitments, sensei_addr);
        let (_, current_time) = block::get_block_info();

        if (current_time >= commitment.expiry_time) {
            // Full refund
            primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, sensei_addr, commitment.staked_amount);
        } else {
            // Proportional penalty
            let remaining_time = commitment.expiry_time - current_time;
            let total_time = commitment.duration_days * 86400;
            
            // Penalty = (remaining_days / total_days) * staked_amount
            let penalty_amount = ( (remaining_time as u128) * (commitment.staked_amount as u128) / (total_time as u128) as u64);
            let refund_amount = commitment.staked_amount - penalty_amount;

            if (penalty_amount > 0) {
                primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, store.treasury_addr, penalty_amount);
            };
            if (refund_amount > 0) {
                primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, sensei_addr, refund_amount);
            };
        };

        registry::set_listing_status(sensei_addr, false);
    }

    // --- View Functions ---

    #[view]
    public fun get_commitment(sensei_addr: address): Commitment acquires CommitmentStore {
        let store = borrow_global<CommitmentStore>(@dojo);
        *table::borrow(&store.commitments, sensei_addr)
    }
}
