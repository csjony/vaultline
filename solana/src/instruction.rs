use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::program_error::ProgramError;

use crate::error::VaultError;

/// Accounts, in order, for each instruction:
///
/// - `Open`: owner (signer, writable), vault PDA (writable), system program, clock sysvar
/// - `Deposit`: depositor (signer, writable), vault PDA (writable), system program
/// - `Withdraw`: owner (signer, writable), vault PDA (writable), clock sysvar
/// - `Close`: owner (signer, writable), vault PDA (writable), clock sysvar
#[derive(BorshSerialize, BorshDeserialize, Debug, PartialEq, Eq, Clone)]
pub enum VaultInstruction {
    /// Create the owner's vault, locked until `unlock_at` (Unix seconds).
    Open { unlock_at: i64 },
    /// Add `lamports` to a vault. Anyone may deposit.
    Deposit { lamports: u64 },
    /// Take `lamports` out, after the unlock time, leaving the rent-exempt minimum.
    Withdraw { lamports: u64 },
    /// Take everything out and delete the vault, after the unlock time.
    Close,
}

impl VaultInstruction {
    pub fn unpack(data: &[u8]) -> Result<Self, ProgramError> {
        Self::try_from_slice(data).map_err(|_| VaultError::InvalidInstruction.into())
    }

    pub fn pack(&self) -> Vec<u8> {
        borsh::to_vec(self).expect("serialising an instruction can't fail")
    }
}
