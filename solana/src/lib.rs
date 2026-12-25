//! A time-locked SOL vault on Solana.
//!
//! An owner opens a vault with an unlock time. The vault is a program-derived address (PDA)
//! seeded by the owner's key, so each owner has one, nobody holds its private key, and only
//! this program can move its lamports. Anyone can deposit; only the owner can withdraw, and
//! only after the unlock time; the owner can close it afterwards and take the rent back.
//!
//! The checks every Solana program has to make itself are all here: the signer, the vault's
//! owner program, the PDA re-derived from its seeds and stored bump, the system program's ID,
//! the clock read from the real sysvar, and rent-exemption kept until the vault closes.

pub mod error;
pub mod instruction;
pub mod processor;
pub mod state;

#[cfg(not(feature = "no-entrypoint"))]
mod entrypoint {
    use solana_program::{account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, pubkey::Pubkey};

    entrypoint!(process_instruction);
    fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
        crate::processor::process(program_id, accounts, data)
    }
}

solana_program::declare_id!("TLVau1tXbXGm7VnTzY3cEaZ6x4yUiGkGwM4uHjvq7Ns");
