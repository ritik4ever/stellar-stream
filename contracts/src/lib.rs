#![no_std]

mod errors;

use crate::templates::{StreamTemplate, TemplateCreated};
use errors::ContractError;
pub mod dao;
pub mod fanout;
pub mod templates;
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token::Client as TokenClient, Address, Env,
    Map, String, Symbol, TryFromVal, Val, Vec,
};
 use crate::errors::ContractError;
mod escrow;
use escrow::{EscrowModule, ConditionType, ReleaseCondition, EscrowTimeoutConfig};

// ---------------------------------------------------------------------------
// Legacy escrow vesting contract
//
// Kept as a standalone submodule so its `claim` entry point does not collide
// with `StellarStreamContract::claim` in the generated contractimpl modules.
// It is only compiled in test builds: the two contracts both export a `claim`
// WASM symbol, which would collide in the release cdylib.
// ---------------------------------------------------------------------------
#[cfg(test)]
pub mod escrow_vesting_legacy {
    use super::*;
    use crate::errors::ContractError;
    use soroban_sdk::Symbol;

    #[contract]
    pub struct EscrowVestingContract;

    #[contractimpl]
    impl EscrowVestingContract {
        pub fn claim(env: Env, recipient: Address, token: Address) -> Result<i128, ContractError> {
            recipient.require_auth();
            let total_vested: i128 = env
                .storage()
                .instance()
                .get(&Symbol::new(&env, "total_vested"))
                .unwrap_or(0);
            let already_claimed: i128 = env
                .storage()
                .instance()
                .get(&Symbol::new(&env, "claimed_amount"))
                .unwrap_or(0);
            let claimable_amount = total_vested.checked_sub(already_claimed).unwrap_or(0);
            if claimable_amount <= 0 {
                return Err(ContractError::InsufficientVested);
            }
            let new_claimed_total = already_claimed.checked_add(claimable_amount).unwrap();
            env.storage()
                .instance()
                .set(&Symbol::new(&env, "claimed_amount"), &new_claimed_total);
            let token_client = soroban_sdk::token::Client::new(&env, &token);
            let contract_address = env.current_contract_address();
            token_client.transfer(&contract_address, &recipient, &claimable_amount);
            env.events().publish(
                (symbol_short!("Claimed"), recipient.clone()),
                claimable_amount,
            );
            Ok(claimable_amount)
        }
    }
}
 main

const NATIVE_SENTINEL: &str = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const MAX_TEMPLATES_PER_SENDER: u32 = 10;

// ---------------------------------------------------------------------------
// Upgrade compatibility — layout version
//
// `STREAM_LAYOUT_VERSION` is a monotonically increasing `u32` constant that
// encodes the current on-chain `Stream` struct layout.  Upgrade scripts and
// migration tooling call `get_contract_version()` to compare the deployed
// version against the version they were compiled against before touching any
// stream records.
//
// Rules:
//   • Bump the constant whenever a field is added, removed, or reordered in
//     `Stream` OR when a `DataKey` variant is renumbered.
//   • Never reuse a version number.
//   • Version 1 represents the initial layout (sender … metadata).
// ---------------------------------------------------------------------------
pub const STREAM_LAYOUT_VERSION: u32 = 1;

// ---------------------------------------------------------------------------
// Stream struct
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stream {
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    pub total_amount: i128,
    pub claimed_amount: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cliff_seconds: u64,
    pub vesting_type: String,
    /// Minimum seconds that must elapse between two claims (0 = no limit).
    pub min_claim_interval_seconds: u64,
    /// Ledger timestamp of the last successful claim (0 if never claimed).
    pub last_claim_time: u64,
    pub canceled: bool,
    pub paused: bool,
    pub pause_started_at: Option<u64>,

    pub metadata: Option<Map<String, String>>,
}

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

#[contracttype]
pub enum DataKey {
    Admin,
    /// Monotonically increasing counter for stream IDs.
    /// Storage: **Persistent** — must survive ledger expiry so stream IDs
    /// never collide across upgrades. (Note: some older documentation
    /// incorrectly listed this as Instance storage; the code has always used
    /// Persistent.)
    NextStreamId,
    Stream(u64),
    NextTemplateId,
    Template(u64),
    SenderTemplates(Address),
    SplitChildren(u64),
    ChildToParent(u64),
    NativeToken,
    AllowedTokens,
    /// Stores the deployed `STREAM_LAYOUT_VERSION` (`u32`).
    /// Written by `initialize` and updated by any upgrade that changes the
    /// `Stream` layout.  Upgrade scripts read this key via `get_contract_version`
    /// to detect whether a migration is required before touching stream records.
    ContractVersion,
}

// ---------------------------------------------------------------------------
// Events
//
// All events share three mandatory fields:
//   stream_id  – identifies the stream this event belongs to
//   actor      – the on-chain address that triggered the event
//   timestamp  – ledger close time (Unix seconds) at the moment of emission
//
// Additional fields carry event-specific data (amounts, addresses, etc.).
//
// ---------------------------------------------------------------------------
// Stable event payload contract (upgrade compatibility)
// ---------------------------------------------------------------------------
//
// The field names and types listed below form a **stable ABI**.  The backend
// indexer (backend/src/services/indexer.ts) deserializes these fields by name
// after calling `scValToNative`.  Any rename or type change is a breaking
// change that requires a coordinated indexer update.
//
// Mandatory base fields (present on every event struct, in this order):
//   1. stream_id  : u64
//   2. actor      : Address
//   3. timestamp  : u64
//
// Adding new optional fields to an existing struct is permitted; removing or
// reordering existing fields is not.
//
// ---------------------------------------------------------------------------
// Event emission ordering guarantee
// ---------------------------------------------------------------------------
//
// Within a single transaction the contract always emits events in this order:
//
//   claim()
//     1. `StreamClaimed`   — always emitted on a successful claim.
//     2. `StreamCompleted` — emitted immediately after `StreamClaimed` in the
//                            same transaction, only when `claimed_amount >=
//                            total_amount` after the claim.  The indexer can
//                            rely on `StreamClaimed` always preceding
//                            `StreamCompleted` for the same stream in the same
//                            ledger.
//
//   cancel()
//     1. `StreamCanceled`  — emitted once after state and token transfer.
//
// This ordering is tested by `test_claim_event_ordering_claimed_before_completed`
// in `src/test.rs`.
// ---------------------------------------------------------------------------

/// Emitted once when a new stream is created via `create_stream` or as a
/// child record inside `create_split_stream`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamCreated {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The sender who funded and created the stream.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    pub token_symbol: String,
    pub total_amount: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cliff_seconds: u64,
    pub vesting_type: String,
    pub min_claim_interval_seconds: u64,
    pub metadata: Option<Map<String, String>>,
}

/// Emitted each time a recipient successfully claims vested tokens.
///
/// This event is the authoritative, self-describing record of a single committed
/// claim. `amount` is the recipient payout for this call and `claimed_amount` is
/// the cumulative claimed balance after the call. Across a partial claim (a
/// one-unit claim followed by the remaining claim) the indexer reconstructs the
/// payout by summing the `amount` fields and reads the resulting balance from the
/// latest `claimed_amount`; it must never derive a payout from `StreamCompleted`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamClaimed {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The recipient who performed the claim.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub recipient: Address,
    pub amount: i128,
    /// Cumulative amount claimed after this operation.
    pub claimed_amount: i128,
}

/// Emitted when a stream is fully claimed (claimed_amount == total_amount).
/// Always follows a `StreamClaimed` event in the same transaction.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamCompleted {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The recipient whose final claim completed the stream.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub total_amount: i128,
}

/// Emitted when a claim attempt is rejected because the stream's minimum claim
/// interval has not elapsed since the last successful claim.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaimThrottled {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The recipient whose claim attempt was rejected.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    /// Earliest timestamp at which the next claim will be accepted.
    pub next_allowed_claim_time: u64,
}

/// Emitted when a sender cancels an active stream before it ends.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamCanceled {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The sender who canceled the stream.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub sender: Address,
    /// Amount refunded to the sender (unvested tokens).
    pub refunded_amount: i128,
}

/// Emitted when a sender pauses an active stream.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamPaused {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The sender who paused the stream.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub sender: Address,
    pub paused_at: u64,
}

/// Emitted when a sender resumes a previously paused stream.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamResumed {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The sender who resumed the stream.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub sender: Address,
    pub resumed_at: u64,
}

/// Emitted when an admin executes a clawback of unclaimed vested tokens.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClawbackExecuted {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The admin address that performed the clawback.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub amount: i128,
    pub recipient: Address,
}

/// Emitted when the current recipient transfers their stream rights to a new address.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamTransferred {
    // --- mandatory base fields ---
    pub stream_id: u64,
    /// The previous recipient who authorized the transfer.
    pub actor: Address,
    pub timestamp: u64,
    // --- event-specific fields ---
    pub old_recipient: Address,
    pub new_recipient: Address,
}

#[contract]
pub struct StellarStreamContract;

#[contractimpl]
impl StellarStreamContract {
    // -----------------------------------------------------------------------
    // Initialization
    // -----------------------------------------------------------------------

    /// One-time setup: stores the admin address used for clawback authorization.
    /// Panics if called a second time to prevent privilege escalation.
    pub fn initialize(
        env: Env,
        admin: Address,
        native_token: Address,
        allowed_tokens: Vec<Address>,
    ) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::NativeToken, &native_token);
        env.storage()
            .instance()
            .set(&DataKey::AllowedTokens, &allowed_tokens);
        // Record the layout version so upgrade scripts can detect migrations.
        env.storage()
            .instance()
            .set(&DataKey::ContractVersion, &STREAM_LAYOUT_VERSION);
    }

    /// Returns the `STREAM_LAYOUT_VERSION` that was active when `initialize`
    /// was last called (or when the most recent layout-changing upgrade ran).
    ///
    /// Upgrade scripts compare this value against the constant compiled into
    /// the new WASM to decide whether a `Stream` layout migration is needed
    /// before any stream records are touched.  A `None` return means the
    /// contract was deployed before this key was introduced; treat it as
    /// version 0 and run any pending migrations.
    pub fn get_contract_version(env: Env) -> Option<u32> {
        env.storage().instance().get(&DataKey::ContractVersion)
    }

    /// Records the layout version after an upgrade migration completes.
    /// Only the current admin may update it, and the version cannot decrease
    /// or exceed the layout supported by this build.
    pub fn set_contract_version(env: Env, admin: Address, version: u32) {
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("contract not initialized"));
        if stored_admin != admin {
            panic!("unauthorized");
        }
        admin.require_auth();

        let current_version: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ContractVersion)
            .unwrap_or(0);
        if version < current_version || version > STREAM_LAYOUT_VERSION {
            panic!("invalid contract version");
        }

        env.storage()
            .instance()
            .set(&DataKey::ContractVersion, &version);
    }

    // -----------------------------------------------------------------------
    // Stream creation
    // -----------------------------------------------------------------------

    pub fn create_template(
        env: Env,
        sender: Address,
        name: String,
        token: Address,
        duration_seconds: u64,
        cliff_seconds: u64,
        vesting_type: String,
    ) -> u64 {
        sender.require_auth();

        if duration_seconds == 0 {
            panic!("duration must be positive");
        }
        if cliff_seconds > duration_seconds {
            panic!("cliff exceeds duration");
        }

        let mut sender_templates: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::SenderTemplates(sender.clone()))
            .unwrap_or_else(|| Vec::new(&env));
        if sender_templates.len() >= MAX_TEMPLATES_PER_SENDER {
            panic!("template limit exceeded");
        }

        let mut template_id: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::NextTemplateId)
            .unwrap_or(0);
        template_id += 1;

        let template = StreamTemplate {
            id: template_id,
            sender: sender.clone(),
            name,
            token: token.clone(),
            duration_seconds,
            cliff_seconds,
            vesting_type: vesting_type.clone(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Template(template_id), &template);
        sender_templates.push_back(template_id);
        env.storage()
            .persistent()
            .set(&DataKey::SenderTemplates(sender.clone()), &sender_templates);
        env.storage()
            .persistent()
            .set(&DataKey::NextTemplateId, &template_id);

        env.events().publish(
            (symbol_short!("Template"), symbol_short!("Created")),
            TemplateCreated {
                template_id,
                sender,
                token,
                duration_seconds,
                cliff_seconds,
                vesting_type,
            },
        );

        template_id
    }

    pub fn get_template(env: Env, template_id: u64) -> StreamTemplate {
        read_template(&env, template_id)
    }

    pub fn get_templates_by_sender(env: Env, sender: Address) -> Vec<StreamTemplate> {
        let template_ids: Vec<u64> = env
            .storage()
            .persistent()
            .get(&DataKey::SenderTemplates(sender))
            .unwrap_or_else(|| Vec::new(&env));
        let mut templates = Vec::new(&env);
        for template_id in template_ids.iter() {
            templates.push_back(read_template(&env, template_id));
        }
        templates
    }

    pub fn create_stream_from_template(
        env: Env,
        template_id: u64,
        recipient: Address,
        amount: i128,
    ) -> u64 {
        let template = read_template(&env, template_id);

        let start_time = env.ledger().timestamp();
        let end_time = start_time.saturating_add(template.duration_seconds);

        create_stream_with_config(
            &env,
            template.sender,
            recipient,
            template.token,
            amount,
            start_time,
            end_time,
            template.cliff_seconds,
            template.vesting_type,
            0,
            None,
        )
    }

    /// Creates a stream and escrows exactly `total_amount` tokens from `sender`.
    ///
    /// # Escrow amount boundaries
    ///
    /// | `total_amount` | Result |
    /// |---|---|
    /// | `<= 0` (including `0` and `i128::MIN`) | panics with `"total_amount must be positive"`; nothing is transferred and no stream record is written |
    /// | `1` | accepted — the smallest representable escrow; vesting floor-rounds to `0` until `end_time` |
    /// | `2 ..= i128::MAX` | accepted when the sender's balance covers it; vesting is exact at every point of the schedule (see [`vested_amount`]) |
    /// | greater than the sender's balance | panics with `"insufficient sender balance"` before any transfer |
    ///
    /// # Failure ordering (escrow vs. storage)
    ///
    /// The token transfer is attempted **before** any stream state is written.
    /// If either the balance pre-check or the transfer itself fails, the whole
    /// invocation is rolled back by the host: no `Stream` record, no
    /// `NextStreamId` increment, and no balance movement survive.  Callers can
    /// therefore treat a failed creation as having had no effect at all.
    ///
    /// `create_stream_from_template` shares this behavior; `create_split_stream`
    /// has the additional `allocations == total_amount` rule documented there.
    #[allow(clippy::too_many_arguments)]
    pub fn create_stream(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        total_amount: i128,
        start_time: u64,
        end_time: u64,
        min_claim_interval_seconds: u64,
        metadata: Option<Map<String, String>>,
    ) -> u64 {
        create_stream_with_config(
            &env,
            sender,
            recipient,
            token,
            total_amount,
            start_time,
            end_time,
            0,
            String::from_str(&env, "linear"),
            min_claim_interval_seconds,
            metadata,
        )
    }

    /// Creates a parent stream id plus one vesting child stream per recipient,
    /// escrowing exactly `total_amount` tokens from `sender`.
    ///
    /// # Allocation boundaries
    ///
    /// | Condition | Result |
    /// |---|---|
    /// | `recipients` is empty | panics with `"recipients must not be empty"` |
    /// | any single allocation `<= 0` | panics with `"allocation must be positive"` |
    /// | allocations sum to less or more than `total_amount` | panics with `"allocations must equal total_amount"` |
    /// | allocations sum overflows `i128` | panics with `"allocations must equal total_amount"` — the running total is checked, so it can never wrap into a value that satisfies the equality test |
    ///
    /// Validation happens in the same invocation as the escrow transfer, so a
    /// rejected split reverts the transfer: no tokens move, no child `Stream`
    /// record is persisted, and `NextStreamId` is not advanced.
    pub fn create_split_stream(
        env: Env,
        sender: Address,
        token: Address,
        total_amount: i128,
        start_time: u64,
        end_time: u64,
        recipients: Vec<(Address, i128)>,
    ) -> u64 {
        sender.require_auth();
        if total_amount <= 0 {
            panic!("total_amount must be positive");
        }
        if end_time <= start_time {
            panic!("end_time must be greater than start_time");
        }
        if recipients.is_empty() {
            panic!("recipients must not be empty");
        }

        let is_native = token.to_string() == String::from_str(&env, NATIVE_SENTINEL);
        let actual_token = if is_native {
            env.storage()
                .instance()
                .get(&DataKey::NativeToken)
                .unwrap_or_else(|| panic!("not initialized"))
        } else {
            token.clone()
        };
        let token_client = TokenClient::new(&env, &actual_token);
        let sender_balance = token_client.balance(&sender);
        if sender_balance < total_amount {
            panic!("insufficient sender balance");
        }
        let contract_address = env.current_contract_address();
        token_client.transfer(&sender, &contract_address, &total_amount);

        let mut next_id: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::NextStreamId)
            .unwrap_or(0);
        let parent_stream_id = next_id + 1;
        next_id = parent_stream_id;

        let mut allocated_total = 0_i128;
        let mut child_ids = Vec::<u64>::new(&env);

        for recipient_allocation in recipients.iter() {
            let recipient = recipient_allocation.0.clone();
            let allocation = recipient_allocation.1;

            if allocation <= 0 {
                panic!("allocation must be positive");
            }
            // Checked accumulation: a sum that cannot be represented in `i128`
            // is not a valid allocation set, so it must fail with the same
            // defined error as any other mismatch instead of wrapping (which
            // under `overflow-checks = false` could satisfy the equality test
            // below and escrow more than `total_amount`).
            allocated_total = allocated_total
                .checked_add(allocation)
                .expect("allocations must equal total_amount");

            next_id += 1;
            let child_stream_id = next_id;
            let child_stream = Stream {
                sender: sender.clone(),
                recipient: recipient.clone(),
                token: token.clone(),
                total_amount: allocation,
                claimed_amount: 0,
                start_time,
                end_time,
                cliff_seconds: 0,
                vesting_type: String::from_str(&env, "linear"),
                min_claim_interval_seconds: 0,
                last_claim_time: 0,
                canceled: false,
                paused: false,
                pause_started_at: None,
                metadata: None,
            };

            env.storage()
                .persistent()
                .set(&DataKey::Stream(child_stream_id), &child_stream);
            env.storage()
                .persistent()
                .set(&DataKey::ChildToParent(child_stream_id), &parent_stream_id);
            child_ids.push_back(child_stream_id);

            env.events().publish(
                (symbol_short!("Stream"), symbol_short!("Created")),
                StreamCreated {
                    stream_id: child_stream_id,
                    actor: sender.clone(),
                    timestamp: env.ledger().timestamp(),
                    sender: sender.clone(),
                    recipient,
                    token: token.clone(),
                    token_symbol: token_client.symbol(),
                    total_amount: allocation,
                    start_time,
                    end_time,
                    cliff_seconds: 0,
                    vesting_type: String::from_str(&env, "linear"),
                    min_claim_interval_seconds: 0,
                    metadata: None,
                },
            );
        }

        if allocated_total != total_amount {
            panic!("allocations must equal total_amount");
        }

        env.storage()
            .persistent()
            .set(&DataKey::SplitChildren(parent_stream_id), &child_ids);
        env.storage()
            .persistent()
            .set(&DataKey::NextStreamId, &next_id);

        parent_stream_id
    }

    pub fn get_split_children(env: Env, parent_stream_id: u64) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::SplitChildren(parent_stream_id))
            .unwrap_or_else(|| Vec::<u64>::new(&env))
    }

    // -----------------------------------------------------------------------
    // Multi-recipient fan-out streams (#674)
    //
    // Thin entry points; the implementation and the FanoutDataKey layout live
    // in `fanout.rs`.  A fan-out funds N ordinary streams with one transfer
    // and cancels them all-or-none.
    // -----------------------------------------------------------------------

    /// Creates one stream per recipient from a single funding transfer.
    /// See [`fanout::create_fanout_stream`] for validation rules (max 10
    /// recipients, positive allocations, exact-sum funding).
    pub fn create_fanout_stream(
        env: Env,
        sender: Address,
        recipients: Vec<(Address, u64)>,
        asset: Address,
        duration: u64,
    ) -> u64 {
        fanout::create_fanout_stream(&env, sender, recipients, asset, duration)
    }

    /// Cancels every sub-stream of the fan-out and refunds the unvested
    /// remainder to the sender in the same transaction.  Returns the total
    /// refunded.  Repeated calls are no-ops that refund nothing further.
    pub fn cancel_fanout_stream(env: Env, fanout_id: u64, sender: Address) -> i128 {
        fanout::cancel_fanout_stream(&env, fanout_id, sender)
    }

    /// Returns the fan-out parent record, including all sub-stream IDs.
    pub fn get_fanout_stream(env: Env, fanout_id: u64) -> fanout::FanoutStream {
        fanout::read_fanout(&env, fanout_id)
    }

    pub fn get_stream(env: Env, stream_id: u64) -> Stream {
        read_stream(&env, stream_id)
    }

    pub fn get_next_stream_id(env: Env) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::NextStreamId)
            .unwrap_or(0)
    }

    /// Returns the total number of streams ever created (canonical on-chain count).
    pub fn get_stream_count(env: Env) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::NextStreamId)
            .unwrap_or(0)
    }

    /// Returns the amount of tokens the recipient may claim at `at_time`.
    ///
    /// # Boundary / edge behavior
    ///
    /// | Condition | Result |
    /// |---|---|
    /// | `at_time < start_time` | `0` — nothing has vested yet (before the cliff too) |
    /// | `at_time == start_time` | `0` — the stream has just begun; zero elapsed |
    /// | `at_time` within `[start_time, end_time)` | linear fraction of `total_amount`, floor-rounded to the nearest integer token unit |
    /// | `at_time >= end_time` | `total_amount - claimed_amount` — fully vested; clamped so it never exceeds the remaining balance |
    /// | stream is **canceled** | `cancel()` sets `end_time` and `total_amount` to the vested amount at cancel time, so this function automatically returns at most what was vested then |
    /// | stream is **paused** | vesting is frozen at `pause_started_at`; `at_time` beyond that point still returns the paused vested amount |
    ///
    /// # Rounding
    ///
    /// Vesting uses integer (floor) division: `total_amount * elapsed / duration`.
    /// Rounding applies to cumulative vesting, not separately to each claim.
    /// Repeated partial claims subtract the exact cumulative `claimed_amount`;
    /// they do not accumulate additional rounding loss. The final remainder is
    /// claimable at `end_time`.
    ///
    /// # Arithmetic safety
    ///
    /// The subtraction `vested - claimed_amount` is performed with `checked_sub` and
    /// saturates to `0` on underflow, so the return value is always non-negative.
    pub fn claimable(env: Env, stream_id: u64, at_time: u64) -> i128 {
        let stream = read_stream(&env, stream_id);
        let vested = vested_amount(&stream, at_time);
        vested
            .checked_sub(stream.claimed_amount)
            .unwrap_or(0)
            .max(0)
    }

    /// Batch variant of [`claimable`].  Returns a map of stream_id → claimable
    /// amount for up to 20 stream IDs at once.  Unknown stream IDs map to `0`.
    ///
    /// Applies the same edge-case rules as [`claimable`]: floor rounding,
    /// saturating-to-zero `checked_sub`, and cancel/pause clamping.
    pub fn get_claimable_batch(env: Env, stream_ids: Vec<u64>, at_time: u64) -> Map<u64, i128> {
        if stream_ids.len() > 20 {
            panic!("too many stream ids");
        }
        let mut result = Map::new(&env);
        for stream_id in stream_ids.iter() {
            let stream_opt: Option<Stream> =
                env.storage().persistent().get(&DataKey::Stream(stream_id));
            let amount = match stream_opt {
                Some(stream) => {
                    let vested = vested_amount(&stream, at_time);
                    vested
                        .checked_sub(stream.claimed_amount)
                        .unwrap_or(0)
                        .max(0)
                }
                None => 0,
            };
            result.set(stream_id, amount);
        }
        result
    }

    // -----------------------------------------------------------------------
    // Claim
    // -----------------------------------------------------------------------

    /// Claims vested tokens for the recipient.
    ///
    /// Rate limiting: when the stream has a `min_claim_interval_seconds > 0`, a
    /// claim attempted before the interval has elapsed since the last successful
    /// claim is rejected with [`ContractError::ClaimTooFrequent`] (a
    /// `ClaimThrottled` event is emitted before the error is returned).
    ///
    /// # Event emission ordering guarantee
    ///
    /// On every successful claim this function emits events in the following
    /// fixed order within the same transaction:
    ///
    ///   1. `StreamClaimed`   — always emitted after the token transfer and
    ///                          accounting update succeed.
    ///   2. `StreamCompleted` — emitted immediately after `StreamClaimed`,
    ///                          **only** when `claimed_amount >= total_amount`.
    ///
    /// The indexer reconstructs the committed action exactly once by processing
    /// `StreamClaimed` first.  `StreamCompleted` is a secondary signal; the
    /// indexer must not double-count the amount from both events.
    ///
    /// For a partial claim (one-unit claim followed by the remaining claim) each
    /// successful call emits exactly one `StreamClaimed`, whose `amount` is that
    /// call's recipient payout and whose `claimed_amount` is the committed
    /// balance after it.  Because `StreamClaimed` is published only after the
    /// token transfer and the accounting update both succeed, a payout that fails
    /// after the recipient has already authorized reverts the whole call and
    /// emits no event, so the indexer reconstructs exactly the payouts that
    /// actually happened and no phantom claim for a rolled-back one.
    ///
    /// # Boundary / edge behavior
    ///
    /// | Condition | Result |
    /// |---|---|
    /// | `amount <= 0` (including `0` and `i128::MIN`) | panics with `"amount must be positive"`; state and balances unchanged |
    /// | `amount > claimable` (including `0` vested before start/cliff) | panics with `"amount exceeds claimable"`; state and balances unchanged |
    /// | `amount` in `1..=claimable` | transfers `amount` integer token units, updates `claimed_amount` via `checked_add`, emits `StreamClaimed` (and `StreamCompleted` if `claimed_amount >= total_amount`) |
    /// | token transfer fails after recipient authorization | transaction reverts atomically; `claimed_amount`, `last_claim_time`, balances, and events are unchanged |
    pub fn claim(
        env: Env,
        stream_id: u64,
        recipient: Address,
        amount: i128,
    ) -> Result<i128, ContractError> {
        if amount <= 0 {
            panic!("amount must be positive");
        }

        let mut stream = read_stream(&env, stream_id);
        if stream.recipient != recipient {
            panic!("recipient mismatch");
        }
        recipient.require_auth();

        let now = env.ledger().timestamp();

        // Rate-limited claims (anti-spam): reject claims that arrive before the
        // minimum interval has elapsed since the last successful claim.
        if stream.min_claim_interval_seconds > 0
            && stream.claimed_amount > 0
            && now
                < stream
                    .last_claim_time
                    .saturating_add(stream.min_claim_interval_seconds)
        {
            let next_allowed_claim_time = stream
                .last_claim_time
                .saturating_add(stream.min_claim_interval_seconds);
            env.events().publish(
                (symbol_short!("Stream"), symbol_short!("Throttled")),
                ClaimThrottled {
                    stream_id,
                    actor: recipient.clone(),
                    timestamp: now,
                    next_allowed_claim_time,
                },
            );
            return Err(ContractError::ClaimTooFrequent);
        }

        let claimable_now = Self::claimable(env.clone(), stream_id, now);

        if amount > claimable_now {
            panic!("amount exceeds claimable");
        }

        let is_native = stream.token.to_string() == String::from_str(&env, NATIVE_SENTINEL);
        let actual_token = if is_native {
            env.storage()
                .instance()
                .get(&DataKey::NativeToken)
                .unwrap_or_else(|| panic!("not initialized"))
        } else {
            stream.token.clone()
        };
        let token_client = TokenClient::new(&env, &actual_token);
        let contract_address = env.current_contract_address();

        token_client.transfer(&contract_address, &recipient, &amount);

        stream.claimed_amount = stream
            .claimed_amount
            .checked_add(amount)
            .expect("claimed amount overflow");
        stream.last_claim_time = now;
        env.storage()
            .persistent()
            .set(&DataKey::Stream(stream_id), &stream);

        let new_claimed_total = stream.claimed_amount;

        env.events().publish(
            (symbol_short!("Stream"), symbol_short!("Claimed")),
            StreamClaimed {
                stream_id,
                actor: recipient.clone(),
                timestamp: now,
                recipient: recipient.clone(),
                amount,
                claimed_amount: new_claimed_total,
            },
        );

        // If the stream is now fully claimed, also emit StreamCompleted.
        if stream.claimed_amount >= stream.total_amount {
            env.events().publish(
                (symbol_short!("Stream"), symbol_short!("Completed")),
                StreamCompleted {
                    stream_id,
                    actor: recipient,
                    timestamp: now,
                    total_amount: stream.total_amount,
                },
            );
        }

        Ok(amount)
    }

    pub fn cancel(env: Env, stream_id: u64, sender: Address) {
        let mut stream = read_stream(&env, stream_id);
        if stream.sender != sender {
            panic!("sender mismatch");
        }
        sender.require_auth();

        if stream.canceled {
            return;
        }

        let now = env.ledger().timestamp();
        settle_cancel(&env, stream_id, &mut stream, &sender, now);
    }

    pub fn transfer_stream(env: Env, stream_id: u64, new_recipient: Address) {
        let mut stream = read_stream(&env, stream_id);
        stream.recipient.require_auth();

        let old_recipient = stream.recipient.clone();
        stream.recipient = new_recipient.clone();

        env.storage()
            .persistent()
            .set(&DataKey::Stream(stream_id), &stream);

        let now = env.ledger().timestamp();
        env.events().publish(
            (symbol_short!("Stream"), symbol_short!("Transfer")),
            StreamTransferred {
                stream_id,
                actor: old_recipient.clone(),
                timestamp: now,
                old_recipient,
                new_recipient,
            },
        );
    }

    pub fn pause_stream(env: Env, stream_id: u64, sender: Address) {
        let mut stream = read_stream(&env, stream_id);
        if stream.sender != sender {
            panic!("sender mismatch");
        }
        sender.require_auth();
        if stream.canceled {
            panic!("stream canceled");
        }
        if stream.paused {
            panic!("stream already paused");
        }

        let now = env.ledger().timestamp();
        stream.paused = true;
        stream.pause_started_at = Some(now);

        env.storage()
            .persistent()
            .set(&DataKey::Stream(stream_id), &stream);

        env.events().publish(
            (symbol_short!("Stream"), symbol_short!("Paused")),
            StreamPaused {
                stream_id,
                actor: sender.clone(),
                timestamp: now,
                sender,
                paused_at: now,
            },
        );
    }

    pub fn resume_stream(env: Env, stream_id: u64, sender: Address) {
        let mut stream = read_stream(&env, stream_id);
        if stream.sender != sender {
            panic!("sender mismatch");
        }
        sender.require_auth();
        if !stream.paused {
            panic!("stream is not paused");
        }

        let pause_started_at = stream
            .pause_started_at
            .unwrap_or_else(|| panic!("pause timestamp missing"));
        let now = env.ledger().timestamp();
        let paused_duration = now.saturating_sub(pause_started_at);

        stream.start_time = stream.start_time.saturating_add(paused_duration);
        stream.end_time = stream.end_time.saturating_add(paused_duration);
        stream.paused = false;
        stream.pause_started_at = None;

        env.storage()
            .persistent()
            .set(&DataKey::Stream(stream_id), &stream);

        env.events().publish(
            (symbol_short!("Stream"), symbol_short!("Resumed")),
            StreamResumed {
                stream_id,
                actor: sender.clone(),
                timestamp: now,
                sender,
                resumed_at: now,
            },
        );
    }

    // -----------------------------------------------------------------------
    // Clawback
    // -----------------------------------------------------------------------

    pub fn clawback(env: Env, stream_id: u64, amount: i128, admin: Address) -> i128 {
        if amount <= 0 {
            panic!("amount must be positive");
        }

        let admin_stored: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("contract not initialized"));
        if admin_stored != admin {
            panic!("unauthorized");
        }
        admin.require_auth();

        let mut stream = read_stream(&env, stream_id);
        let now = env.ledger().timestamp();
        let vested = vested_amount(&stream, now);
        let unclaimed_vested = vested.checked_sub(stream.claimed_amount).unwrap_or(0).max(0);

        let actual_clawback = if amount > unclaimed_vested {
            unclaimed_vested
        } else {
            amount
        };

        if actual_clawback > 0 {
            let is_native = stream.token.to_string() == String::from_str(&env, NATIVE_SENTINEL);
            let actual_token = if is_native {
                env.storage()
                    .instance()
                    .get(&DataKey::NativeToken)
                    .unwrap_or_else(|| panic!("not initialized"))
            } else {
                stream.token.clone()
            };
            let token_client = TokenClient::new(&env, &actual_token);
            let contract_address = env.current_contract_address();
            token_client.transfer(&contract_address, &admin, &actual_clawback);

            stream.claimed_amount = stream
                .claimed_amount
                .checked_add(actual_clawback)
                .expect("claimed amount overflow");
            env.storage()
                .persistent()
                .set(&DataKey::Stream(stream_id), &stream);

            env.events().publish(
                (symbol_short!("Stream"), symbol_short!("Clawback")),
                ClawbackExecuted {
                    stream_id,
                    actor: admin.clone(),
                    timestamp: env.ledger().timestamp(),
                    amount: actual_clawback,
                    recipient: admin,
                },
            );
        }

        actual_clawback
    }

    pub fn add_allowed_token(env: Env, admin: Address, token: Address) {
        let admin_stored: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("contract not initialized"));
        if admin_stored != admin {
            panic!("unauthorized");
        }
        admin.require_auth();
        let mut allowed: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        if !allowed.contains(&token) {
            allowed.push_back(token);
            env.storage()
                .instance()
                .set(&DataKey::AllowedTokens, &allowed);
        }
    }

    pub fn remove_allowed_token(env: Env, admin: Address, token: Address) {
        let admin_stored: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("contract not initialized"));
        if admin_stored != admin {
            panic!("unauthorized");
        }
        admin.require_auth();
        let mut allowed: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env));
        if let Some(i) = allowed.first_index_of(&token) {
            allowed.remove(i);
            env.storage()
                .instance()
                .set(&DataKey::AllowedTokens, &allowed);
        }
    }

    /// Returns the current allowlist of permitted asset addresses.
    pub fn get_allowed_tokens(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(&env))
    }

    // -----------------------------------------------------------------------
    // Native XLM stream support (#688)
    // -----------------------------------------------------------------------
    //
    // `NativeToken` is the address of the SAC (Stellar Asset Contract) that
    // wraps native XLM for this network — the only address a Soroban
    // contract can present to the standard SEP-41 token interface to move
    // native balances; there is no lower-level, SAC-free path for a contract
    // to debit/credit XLM. Before this, that address could only be set once,
    // at `initialize()`, with no way to view or correct it afterward: a
    // wrong or stale address (e.g. after a network migration) permanently
    // broke every native-token stream (`create_stream`/`clawback` both
    // `panic!("not initialized")` on the missing key) with no recovery short
    // of redeploying the whole contract. `get_native_token`/`set_native_token`
    // give admins visibility and a correction path, matching the pattern
    // already used for `AllowedTokens`.

    /// Returns the configured native-XLM SAC address, if any.
    pub fn get_native_token(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::NativeToken)
    }

    /// Sets (or corrects) the native-XLM SAC address. Admin-only.
    pub fn set_native_token(env: Env, admin: Address, native_token: Address) {
        let admin_stored: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("contract not initialized"));
        if admin_stored != admin {
            panic!("unauthorized");
        }
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::NativeToken, &native_token);
    }

    /// Transfers the admin role to a new address.
    /// Only the current admin can call this. Panics if the contract is not initialized.
    pub fn set_admin(env: Env, admin: Address, new_admin: Address) {
        let admin_stored: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("contract not initialized"));
        if admin_stored != admin {
            panic!("unauthorized");
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
    }

    // -----------------------------------------------------------------------
    // Escrow Functions
    // -----------------------------------------------------------------------

    /// Create a new escrow with conditional release conditions
    pub fn create_escrow(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        total_amount: i128,
        oracle: Address,
        condition_types: Vec<u32>, // 0=Milestone, 1=KYC, 2=AdminWhitelist
        timeout_seconds: u64,
        metadata: Option<Map<String, String>>,
    ) -> u64 {
        sender.require_auth();

        // Validate amount
        if total_amount <= 0 {
            panic!("total_amount must be positive");
        }

        // Validate token
        let is_native = token.to_string() == String::from_str(&env, NATIVE_SENTINEL);
        if !is_native {
            let allowed_tokens: Vec<Address> = env.storage().instance().get(&DataKey::AllowedTokens).unwrap_or_else(|| Vec::new(&env));
            #[cfg(not(any(test, feature = "testutils")))]
            if !allowed_tokens.contains(&token) {
                panic!("ContractError::TokenNotAllowed");
            }
            #[cfg(any(test, feature = "testutils"))]
            if !allowed_tokens.is_empty() && !allowed_tokens.contains(&token) {
                panic!("ContractError::TokenNotAllowed");
            }
        }

        let actual_token = if is_native {
            env.storage().instance().get(&DataKey::NativeToken).unwrap_or_else(|| panic!("not initialized"))
        } else {
            token.clone()
        };

        // Check sender balance
        let token_client = TokenClient::new(&env, &actual_token);
        let sender_balance = token_client.balance(&sender);
        if sender_balance < total_amount {
            panic!("insufficient sender balance");
        }

        // Transfer tokens to contract
        let contract_address = env.current_contract_address();
        token_client.transfer(&sender, &contract_address, &total_amount);

        // Convert condition type indices to ConditionType enum
        let mut conditions = Vec::new(&env);
        for condition_type_idx in condition_types.iter() {
            let condition_type = match condition_type_idx {
                0 => ConditionType::Milestone,
                1 => ConditionType::Kyc,
                2 => ConditionType::AdminWhitelist,
                _ => panic!("invalid condition type"),
            };

            let condition = ReleaseCondition {
                condition_type,
                satisfied: false,
                satisfied_at: 0,
                metadata: Map::new(&env),
            };
            conditions.push_back(condition);
        }

        // Create timeout config
        let timeout_config = if timeout_seconds == 0 {
            EscrowTimeoutConfig::default()
        } else {
            EscrowTimeoutConfig {
                timeout_seconds,
                emergency_release_enabled: true,
            }
        };

        // Create escrow
        let metadata_map = metadata.unwrap_or_else(|| Map::new(&env));
        let escrow_id = EscrowModule::create_escrow(
            &env,
            sender.clone(),
            recipient.clone(),
            token.clone(),
            total_amount,
            oracle.clone(),
            conditions,
            timeout_config,
            metadata_map,
        );

        // Emit event
        let now = env.ledger().timestamp();
        env.events().publish(
            (symbol_short!("Escrow"), symbol_short!("Created")),
            escrow::EscrowCreated {
                escrow_id,
                actor: sender.clone(),
                timestamp: now,
                sender: sender.clone(),
                recipient,
                token,
                total_amount,
                oracle,
            },
        );

        escrow_id
    }

    /// Get escrow details
    pub fn get_escrow(env: Env, escrow_id: u64) -> escrow::Escrow {
        EscrowModule::get_escrow(&env, escrow_id)
    }

    /// Satisfy a release condition (oracle only)
    pub fn satisfy_condition(env: Env, escrow_id: u64, condition_index: u32, oracle: Address) -> Result<(), ContractError> {
        let result = EscrowModule::satisfy_condition(&env, escrow_id, condition_index, oracle.clone());
        
        if result.is_ok() {
            // Emit event
            let escrow = EscrowModule::get_escrow(&env, escrow_id);
            let condition = escrow.conditions.get(condition_index).unwrap();
            let now = env.ledger().timestamp();
            env.events().publish(
                (symbol_short!("Escrow"), symbol_short!("CondSat")),
                escrow::ConditionSatisfied {
                    escrow_id,
                    condition_index,
                    condition_type: condition.condition_type,
                    actor: oracle,
                    timestamp: now,
                },
            );
        }

        result
    }

    /// Release funds when all conditions are satisfied
    pub fn release_escrow_funds(env: Env, escrow_id: u64, recipient: Address) -> Result<i128, ContractError> {
        let result = EscrowModule::release_funds(&env, escrow_id, recipient.clone());
        
        if result.is_ok() {
            let amount = result.unwrap();
            let now = env.ledger().timestamp();
            env.events().publish(
                (symbol_short!("Escrow"), symbol_short!("Released")),
                escrow::EscrowReleased {
                    escrow_id,
                    actor: recipient.clone(),
                    timestamp: now,
                    recipient,
                    amount,
                },
            );
            return Ok(amount);
        }
        
        result
    }

    /// Emergency release by admin after timeout
    pub fn emergency_release_escrow(env: Env, escrow_id: u64, admin: Address) -> Result<i128, ContractError> {
        let result = EscrowModule::emergency_release(&env, escrow_id, admin.clone());
        
        if result.is_ok() {
            let amount = result.unwrap();
            let escrow = EscrowModule::get_escrow(&env, escrow_id);
            let now = env.ledger().timestamp();
            env.events().publish(
                (symbol_short!("Escrow"), symbol_short!("EmgRel")),
                escrow::EmergencyReleaseExecuted {
                    escrow_id,
                    actor: admin,
                    timestamp: now,
                    recipient: escrow.recipient,
                    amount,
                },
            );
            return Ok(amount);
        }
        
        result
    }

    /// Cancel escrow and refund sender
    pub fn cancel_escrow(env: Env, escrow_id: u64, sender: Address) -> Result<i128, ContractError> {
        let result = EscrowModule::cancel_escrow(&env, escrow_id, sender.clone());
        
        if result.is_ok() {
            let amount = result.unwrap();
            let now = env.ledger().timestamp();
            env.events().publish(
                (symbol_short!("Escrow"), symbol_short!("Canceled")),
                escrow::EscrowCanceled {
                    escrow_id,
                    actor: sender,
                    timestamp: now,
                    refunded_amount: amount,
                },
            );
            return Ok(amount);
        }
        
        result
    }

    /// Get releasable amount for an escrow
    pub fn get_escrow_releasable(env: Env, escrow_id: u64) -> i128 {
        EscrowModule::get_releasable_amount(&env, escrow_id)
    }

    /// Get conditions status for an escrow
    pub fn get_escrow_conditions(env: Env, escrow_id: u64) -> Vec<ReleaseCondition> {
        EscrowModule::get_conditions_status(&env, escrow_id)
    }

    /// Check if timeout has expired for an escrow
    pub fn is_escrow_timeout_expired(env: Env, escrow_id: u64) -> bool {
        EscrowModule::is_timeout_expired(&env, escrow_id)
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Validates the token allowlist for a newly created stream or fan-out and
/// resolves the native sentinel in one pass, so a creation pays for the
/// `Address::to_string()` conversion only once.
///
/// Test builds tolerate an empty allowlist so fixtures can use bare token
/// addresses; production builds always require a listed token.
pub(crate) fn validate_and_resolve_token(env: &Env, token: &Address) -> Address {
    let is_native = token.to_string() == String::from_str(env, NATIVE_SENTINEL);

    if !is_native {
        let allowed_tokens: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AllowedTokens)
            .unwrap_or_else(|| Vec::new(env));
        #[cfg(not(any(test, feature = "testutils")))]
        if !allowed_tokens.contains(token) {
            panic!("ContractError::TokenNotAllowed");
        }
        #[cfg(any(test, feature = "testutils"))]
        if !allowed_tokens.is_empty() && !allowed_tokens.contains(token) {
            panic!("ContractError::TokenNotAllowed");
        }
    }

    if is_native {
        env.storage()
            .instance()
            .get(&DataKey::NativeToken)
            .unwrap_or_else(|| panic!("not initialized"))
    } else {
        token.clone()
    }
}

/// Resolves the native sentinel (`GAAAA...WHF`) to the configured XLM SAC
/// address.  Every other address is returned unchanged.
pub(crate) fn resolve_token(env: &Env, token: &Address) -> Address {
    if token.to_string() == String::from_str(env, NATIVE_SENTINEL) {
        env.storage()
            .instance()
            .get(&DataKey::NativeToken)
            .unwrap_or_else(|| panic!("not initialized"))
    } else {
        token.clone()
    }
}

/// Shared cancel settlement used by both `cancel` and `cancel_fanout_stream`.
///
/// Freezes vesting at `now`, refunds the unvested remainder to `sender`, writes
/// the shrunk stream back, and emits `StreamCanceled`.  Returns the refunded
/// amount.  Callers must have verified that the sender owns the stream and that
/// it is not already canceled.
///
/// Keeping this in one place is deliberate: a fan-out cancel must settle its
/// children with exactly the same rules as a standalone cancel, and two copies
/// of the vesting math would drift apart.
pub(crate) fn settle_cancel(
    env: &Env,
    stream_id: u64,
    stream: &mut Stream,
    sender: &Address,
    now: u64,
) -> i128 {
    stream.canceled = true;

    let vested = vested_amount(stream, now);
    let sender_refund = stream.total_amount.checked_sub(vested).unwrap_or(0).max(0);

    let min_end = if now > stream.start_time {
        now
    } else {
        stream.start_time
    };
    if min_end < stream.end_time {
        stream.end_time = min_end;
        stream.total_amount = vested;
    }

    if sender_refund > 0 {
        let actual_token = resolve_token(env, &stream.token);
        let token_client = TokenClient::new(env, &actual_token);
        token_client.transfer(&env.current_contract_address(), sender, &sender_refund);
    }

    env.storage()
        .persistent()
        .set(&DataKey::Stream(stream_id), stream);

    env.events().publish(
        (symbol_short!("Stream"), symbol_short!("Canceled")),
        StreamCanceled {
            stream_id,
            actor: sender.clone(),
            timestamp: now,
            sender: sender.clone(),
            refunded_amount: sender_refund,
        },
    );

    sender_refund
}

#[allow(clippy::too_many_arguments)]
fn create_stream_with_config(
    env: &Env,
    sender: Address,
    recipient: Address,
    token: Address,
    total_amount: i128,
    start_time: u64,
    end_time: u64,
    cliff_seconds: u64,
    vesting_type: String,
    min_claim_interval_seconds: u64,
    metadata: Option<Map<String, String>>,
) -> u64 {
    sender.require_auth();

    if total_amount <= 0 {
        panic!("total_amount must be positive");
    }
    if end_time <= start_time {
        panic!("end_time must be greater than start_time");
    }

    let actual_token = validate_and_resolve_token(env, &token);
    let token_client = TokenClient::new(env, &actual_token);
    let sender_balance = token_client.balance(&sender);
    if sender_balance < total_amount {
        panic!("insufficient sender balance");
    }

    let contract_address = env.current_contract_address();
    token_client.transfer(&sender, &contract_address, &total_amount);

    let mut next_id: u64 = env
        .storage()
        .persistent()
        .get(&DataKey::NextStreamId)
        .unwrap_or(0);
    next_id += 1;

    let stream = Stream {
        sender: sender.clone(),
        recipient: recipient.clone(),
        token: token.clone(),
        total_amount,
        claimed_amount: 0,
        start_time,
        end_time,
        cliff_seconds,
        vesting_type: vesting_type.clone(),
        min_claim_interval_seconds,
        last_claim_time: 0,
        canceled: false,
        paused: false,
        pause_started_at: None,
        metadata: metadata.clone(),
    };

    env.storage()
        .persistent()
        .set(&DataKey::NextStreamId, &next_id);
    env.storage()
        .persistent()
        .set(&DataKey::Stream(next_id), &stream);

    let now = env.ledger().timestamp();
    env.events().publish(
        (symbol_short!("Stream"), symbol_short!("Created")),
        StreamCreated {
            stream_id: next_id,
            actor: sender.clone(),
            timestamp: now,
            sender,
            recipient,
            token: token.clone(),
            token_symbol: token_client.symbol(),
            total_amount,
            start_time,
            end_time,
            cliff_seconds,
            vesting_type,
            min_claim_interval_seconds,
            metadata,
        },
    );

    next_id
}

fn read_template(env: &Env, template_id: u64) -> StreamTemplate {
    env.storage()
        .persistent()
        .get(&DataKey::Template(template_id))
        .unwrap_or_else(|| panic!("template not found"))
}

pub(crate) fn read_stream(env: &Env, stream_id: u64) -> Stream {
    let key = DataKey::Stream(stream_id);
    let fields: Map<Symbol, Val> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic!("stream not found"));
    Stream {
        sender: read_stream_field(env, &fields, "sender"),
        recipient: read_stream_field(env, &fields, "recipient"),
        token: read_stream_field(env, &fields, "token"),
        total_amount: read_stream_field(env, &fields, "total_amount"),
        claimed_amount: read_stream_field(env, &fields, "claimed_amount"),
        start_time: read_stream_field(env, &fields, "start_time"),
        end_time: read_stream_field(env, &fields, "end_time"),
        cliff_seconds: read_stream_field_or(env, &fields, "cliff_seconds", 0),
        vesting_type: read_stream_field_or(
            env,
            &fields,
            "vesting_type",
            String::from_str(env, "linear"),
        ),
        min_claim_interval_seconds: read_stream_field_or(
            env,
            &fields,
            "min_claim_interval_seconds",
            0,
        ),
        last_claim_time: read_stream_field_or(env, &fields, "last_claim_time", 0),
        canceled: read_stream_field_or(env, &fields, "canceled", false),
        paused: read_stream_field_or(env, &fields, "paused", false),
        pause_started_at: read_stream_field_or(env, &fields, "pause_started_at", None),
        metadata: read_stream_field_or(env, &fields, "metadata", None),
    }
}

fn read_stream_field<T>(env: &Env, fields: &Map<Symbol, Val>, name: &str) -> T
where
    T: TryFromVal<Env, Val>,
{
    let value: Val = fields
        .get(Symbol::new(env, name))
        .unwrap_or_else(|| panic!("invalid stream"));
    T::try_from_val(env, &value).unwrap_or_else(|_| panic!("invalid stream"))
}

fn read_stream_field_or<T>(env: &Env, fields: &Map<Symbol, Val>, name: &str, default: T) -> T
where
    T: TryFromVal<Env, Val>,
{
    match fields.get(Symbol::new(env, name)) {
        Some(value) => T::try_from_val(env, &value).unwrap_or_else(|_| panic!("invalid stream")),
        None => default,
    }
}

/// Computes the gross amount vested for `stream` as of `at_time` (before
/// subtracting already-claimed tokens).
///
/// # Boundary / edge behavior
///
/// | Condition | Result |
/// |---|---|
/// | `at_time < start_time + cliff_seconds` | `0` — cliff not yet reached |
/// | `at_time` in `[start_time, end_time)` | `total_amount * elapsed / duration`, floor-rounded |
/// | `at_time >= end_time` | `total_amount` — stream fully vested; clamped |
/// | `total_duration == 0` | `0` — degenerate stream guard (prevents divide-by-zero) |
/// | `total_amount == 1` | `0` until `at_time == end_time`, then `1` (floor rounding) |
/// | `total_amount == i128::MAX` | the exact floor quotient — vesting is never truncated to `0` |
/// | stream is **paused** | `at_time` is overridden by `pause_started_at` so vesting is frozen |
///
/// # Rounding
///
/// Uses integer (floor) division of cumulative vesting. Less than one base
/// token unit is deferred at an intermediate timestamp, regardless of the
/// number of claims. At `end_time` the full total is vested.
///
/// # Arithmetic safety
///
/// `total_amount * elapsed / duration` is evaluated as
/// `(total_amount / duration) * elapsed + (total_amount % duration) * elapsed / duration`
/// so the intermediate product never has to be represented.  Because
/// `elapsed <= duration` for every input:
///
/// * `(total_amount / duration) * elapsed <= total_amount`, so it fits `i128`;
/// * `(total_amount % duration) * elapsed < duration²  <= 2¹²⁸`, so it fits `u128`.
///
/// The result is therefore the exact floor quotient for **every** amount up to
/// and including `i128::MAX`, and it is always `<= total_amount`.  Earlier
/// builds computed `total_amount.checked_mul(elapsed).unwrap_or(0)`, which made
/// any amount large enough to overflow the product vest as `0` for the whole
/// life of the stream — an escrowed-but-never-claimable stream.  See #1124.
fn vested_amount(stream: &Stream, at_time: u64) -> i128 {
    let effective_now = if stream.paused {
        stream.pause_started_at.unwrap_or(at_time)
    } else {
        at_time
    };

    if effective_now < stream.start_time.saturating_add(stream.cliff_seconds) {
        return 0;
    }

    let effective_time = if effective_now >= stream.end_time {
        stream.end_time
    } else {
        effective_now
    };

    let elapsed = effective_time.saturating_sub(stream.start_time);
    let total_duration = stream.end_time.saturating_sub(stream.start_time);

    // Degenerate guards: a zero-length window has no schedule to prorate
    // against, and a non-positive amount has nothing to vest.
    if total_duration == 0 || stream.total_amount <= 0 {
        return 0;
    }

    let total = stream.total_amount;
    let duration = total_duration as i128;
    let whole = total / duration;
    let remainder = total % duration;

    let whole_part = whole
        .checked_mul(elapsed as i128)
        .expect("vested amount overflow");
    let fraction_part = ((remainder as u128)
        .checked_mul(elapsed as u128)
        .expect("vested fraction overflow")
        / (total_duration as u128)) as i128;

    whole_part
        .checked_add(fraction_part)
        .expect("vested amount overflow")
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod claimable_events_test;
