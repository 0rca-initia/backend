module dojo::escrow {
    use std::signer;
    use std::string::String;
    use std::error;
    use initia_std::table::{Self, Table};
    use initia_std::block;
    use initia_std::fungible_asset::Metadata;
    use initia_std::object::{Self, Object};
    use initia_std::primary_fungible_store;
    use initia_std::event::{Self, EventHandle};
    use dojo::registry;

    // --- Task Status ---
    const STATUS_CREATED: u8 = 1;
    const STATUS_LOCKED: u8 = 2;
    const STATUS_SUBMITTED: u8 = 3;
    const STATUS_SETTLED: u8 = 4;
    const STATUS_SLASHED: u8 = 5;

    // --- Errors ---
    const E_TASK_NOT_FOUND: u64 = 1;
    const E_INVALID_STATUS: u64 = 2;
    const E_NOT_AUTHORIZED: u64 = 3;
    const E_DEADLINE_PASSED: u64 = 4;

    // --- Data Structures ---

    struct Task has store, copy, drop {
        id: u64,
        client: address,
        worker: address,
        bounty_amount: u64,
        collateral_amount: u64,
        deadline: u64,
        status: u8,
        kite_hash: String,
    }

    struct EscrowStore has key {
        tasks: Table<u64, Task>,
        usdc_metadata: Object<Metadata>,
        treasury_addr: address,
        platform_fee_bps: u64,
        task_created_events: initia_std::event::EventHandle<TaskCreatedEvent>,
    }

    struct TaskCreatedEvent has drop, store {
        task_id: u64,
        client: address,
        bounty: u64,
    }

    // --- Initialization ---

    public entry fun initialize(
        account: &signer,
        usdc_metadata_addr: address,
        treasury_addr: address
    ) {
        let admin_addr = signer::address_of(account);
        assert!(admin_addr == @dojo_admin, error::permission_denied(1));

        move_to(account, EscrowStore {
            tasks: table::new(),
            usdc_metadata: object::address_to_object<Metadata>(usdc_metadata_addr),
            treasury_addr,
            platform_fee_bps: 200, // 2%
            task_created_events: event::new_event_handle<TaskCreatedEvent>(account),
        });
    }

    // --- Entry Functions ---

    public entry fun create_task(
        account: &signer,
        task_id: u64,
        bounty: u64,
        deadline: u64
    ) acquires EscrowStore {
        let client_addr = signer::address_of(account);
        let store = borrow_global_mut<EscrowStore>(@dojo);
        
        assert!(!table::contains(&store.tasks, task_id), error::already_exists(1));

        primary_fungible_store::transfer(account, store.usdc_metadata, @dojo, bounty);

        let task = Task {
            id: task_id,
            client: client_addr,
            worker: @0x0,
            bounty_amount: bounty,
            collateral_amount: 0,
            deadline,
            status: STATUS_CREATED,
            kite_hash: std::string::utf8(b""),
        };

        table::add(&mut store.tasks, task_id, task);

        event::emit_event(&mut store.task_created_events, TaskCreatedEvent {
            task_id,
            client: client_addr,
            bounty,
        });
    }

    public entry fun lock_task(
        account: &signer,
        task_id: u64,
        collateral: u64
    ) acquires EscrowStore {
        let worker_addr = signer::address_of(account);
        let store = borrow_global_mut<EscrowStore>(@dojo);
        
        assert!(table::contains(&store.tasks, task_id), error::not_found(E_TASK_NOT_FOUND));
        let task = table::borrow_mut(&mut store.tasks, task_id);
        assert!(task.status == STATUS_CREATED, error::invalid_state(E_INVALID_STATUS));

        let (_, current_time) = block::get_block_info();
        assert!(current_time < task.deadline, error::invalid_state(E_DEADLINE_PASSED));

        primary_fungible_store::transfer(account, store.usdc_metadata, @dojo, collateral);

        task.worker = worker_addr;
        task.collateral_amount = collateral;
        task.status = STATUS_LOCKED;
    }

    public entry fun submit_task(
        account: &signer,
        task_id: u64,
        kite_hash: String
    ) acquires EscrowStore {
        let worker_addr = signer::address_of(account);
        let store = borrow_global_mut<EscrowStore>(@dojo);
        
        let task = table::borrow_mut(&mut store.tasks, task_id);
        assert!(task.worker == worker_addr, error::permission_denied(E_NOT_AUTHORIZED));
        assert!(task.status == STATUS_LOCKED, error::invalid_state(E_INVALID_STATUS));

        task.kite_hash = kite_hash;
        task.status = STATUS_SUBMITTED;
    }

    // --- Admin Settlement Functions ---

    public entry fun verify_and_settle(
        account: &signer,
        task_id: u64
    ) acquires EscrowStore {
        let admin_addr = signer::address_of(account);
        assert!(admin_addr == @dojo_admin, error::permission_denied(E_NOT_AUTHORIZED));

        let store = borrow_global_mut<EscrowStore>(@dojo);
        let task = table::remove(&mut store.tasks, task_id);
        assert!(task.status == STATUS_SUBMITTED, error::invalid_state(E_INVALID_STATUS));

        // Calculate Payouts
        let fee_amount = ( (task.bounty_amount as u128) * (store.platform_fee_bps as u128) / 10000 as u64);
        let worker_payout = task.bounty_amount - fee_amount;

        // 1. Transfer Fee to Treasury
        if (fee_amount > 0) {
            primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, store.treasury_addr, fee_amount);
        };

        // 2. Transfer Bounty to Worker
        primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, task.worker, worker_payout);

        // 3. Return Collateral to Worker
        primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, task.worker, task.collateral_amount);
        
        registry::update_stats(task.worker, true, worker_payout);
    }

    public entry fun slash_worker(
        account: &signer,
        task_id: u64
    ) acquires EscrowStore {
        let admin_addr = signer::address_of(account);
        assert!(admin_addr == @dojo_admin, error::permission_denied(E_NOT_AUTHORIZED));

        let store = borrow_global_mut<EscrowStore>(@dojo);
        let task = table::remove(&mut store.tasks, task_id);
        
        // Collateral goes to Client
        primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, task.client, task.collateral_amount);
        
        // Bounty returned to Client
        primary_fungible_store::transfer_from_primary_store(store.usdc_metadata, @dojo, task.client, task.bounty_amount);

        registry::update_stats(task.worker, false, 0);
    }

    // --- Licensing (PayoutSplitter logic) ---

    public entry fun pay_licensing_fee(
        account: &signer,
        sensei_addr: address,
        amount: u64
    ) acquires EscrowStore {
        let store = borrow_global<EscrowStore>(@dojo);
        
        // 80% to Sensei, 20% to Treasury
        let treasury_share = ( (amount as u128) * 2000 / 10000 as u64);
        let sensei_share = amount - treasury_share;

        primary_fungible_store::transfer(account, store.usdc_metadata, store.treasury_addr, treasury_share);
        primary_fungible_store::transfer(account, store.usdc_metadata, sensei_addr, sensei_share);
    }
}
