use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::pubkey::Pubkey;

pub const VAULT_SEED: &[u8] = b"vault";

/// What a vault account stores.
#[derive(BorshSerialize, BorshDeserialize, Debug, PartialEq, Eq, Clone, Copy)]
pub struct Vault {
    pub owner: Pubkey,
    pub unlock_at: i64,
    pub bump: u8,
    /// Lamports deposited over the vault's life, for display.
    pub total_deposited: u64,
}

impl Vault {
    pub const LEN: usize = 32 + 8 + 1 + 8;
}

/// The vault address for an owner, and the bump that makes it a valid PDA.
pub fn vault_address(program_id: &Pubkey, owner: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VAULT_SEED, owner.as_ref()], program_id)
}

/// Whether the owner may withdraw now. Kept apart from the account handling so it can be
/// tested on its own.
pub fn unlocked(vault: &Vault, now: i64) -> bool {
    now >= vault.unlock_at
}

/// How much may leave the vault while it stays open: everything above the rent-exempt minimum.
pub fn withdrawable(balance: u64, rent_minimum: u64) -> u64 {
    balance.saturating_sub(rent_minimum)
}
