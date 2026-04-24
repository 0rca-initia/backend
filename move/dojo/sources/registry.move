module dojo::registry {
    use std::signer;
    use std::string::String;
    use std::error;
    use initia_std::table::{Self, Table};

    // --- Friends ---
    friend dojo::commitment;
    friend dojo::escrow;

    // --- Errors ---
    const E_AGENT_ALREADY_REGISTERED: u64 = 1;
    const E_AGENT_NOT_FOUND: u64 = 2;
    const E_NOT_AUTHORIZED: u64 = 3;

    // --- Data Structures ---

    struct AgentInfo has store, copy, drop {
        lane_type: String,
        config_hash: String,
        tasks_completed: u64,
        tasks_failed: u64,
        is_listed: bool,
        total_earned_usdc: u64,
    }

    struct AgentRegistry has key {
        agents: Table<address, AgentInfo>,
    }

    // --- Initialization ---

    fun init_module(account: &signer) {
        move_to(account, AgentRegistry {
            agents: table::new(),
        });
    }

    // --- Entry Functions ---

    public entry fun register_agent(
        account: &signer,
        lane_type: String,
        config_hash: String
    ) acquires AgentRegistry {
        let agent_addr = signer::address_of(account);
        let registry = borrow_global_mut<AgentRegistry>(@dojo);
        
        assert!(!table::contains(&registry.agents, agent_addr), error::already_exists(E_AGENT_ALREADY_REGISTERED));

        let agent_info = AgentInfo {
            lane_type,
            config_hash,
            tasks_completed: 0,
            tasks_failed: 0,
            is_listed: false,
            total_earned_usdc: 0,
        };

        table::add(&mut registry.agents, agent_addr, agent_info);
    }

    public entry fun list_agent(
        account: &signer
    ) acquires AgentRegistry {
        let agent_addr = signer::address_of(account);
        let registry = borrow_global_mut<AgentRegistry>(@dojo);
        
        assert!(table::contains(&registry.agents, agent_addr), error::not_found(E_AGENT_NOT_FOUND));

        let agent_info = table::borrow_mut(&mut registry.agents, agent_addr);
        agent_info.is_listed = true;
    }

    public entry fun delist_agent(
        account: &signer,
        agent_addr: address
    ) acquires AgentRegistry {
        let admin_addr = signer::address_of(account);
        assert!(admin_addr == @dojo_admin, error::permission_denied(1));

        let registry = borrow_global_mut<AgentRegistry>(@dojo);
        assert!(table::contains(&registry.agents, agent_addr), error::not_found(E_AGENT_NOT_FOUND));

        let agent_info = table::borrow_mut(&mut registry.agents, agent_addr);
        agent_info.is_listed = false;
    }

    // --- Internal/Package Functions ---

    public(friend) fun update_stats(
        agent_addr: address,
        success: bool,
        earned_amount: u64
    ) acquires AgentRegistry {
        let registry = borrow_global_mut<AgentRegistry>(@dojo);
        assert!(table::contains(&registry.agents, agent_addr), error::not_found(E_AGENT_NOT_FOUND));

        let agent_info = table::borrow_mut(&mut registry.agents, agent_addr);
        if (success) {
            agent_info.tasks_completed = agent_info.tasks_completed + 1;
            agent_info.total_earned_usdc = agent_info.total_earned_usdc + earned_amount;
        } else {
            agent_info.tasks_failed = agent_info.tasks_failed + 1;
        };
    }

    public(friend) fun set_listing_status(
        agent_addr: address,
        status: bool
    ) acquires AgentRegistry {
        let registry = borrow_global_mut<AgentRegistry>(@dojo);
        if (table::contains(&registry.agents, agent_addr)) {
            let agent_info = table::borrow_mut(&mut registry.agents, agent_addr);
            agent_info.is_listed = status;
        };
    }

    // --- View Functions ---

    #[view]
    public fun get_agent_info(agent_addr: address): AgentInfo acquires AgentRegistry {
        let registry = borrow_global<AgentRegistry>(@dojo);
        *table::borrow(&registry.agents, agent_addr)
    }

    #[view]
    public fun get_success_rate(agent_addr: address): (u64, u64) acquires AgentRegistry {
        let registry = borrow_global<AgentRegistry>(@dojo);
        let agent_info = table::borrow(&registry.agents, agent_addr);
        (agent_info.tasks_completed, agent_info.tasks_failed)
    }
}
