use solana_program::program_error::ProgramError;

/// Errors the program returns, as custom program error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum VaultError {
    InvalidInstruction = 0,
    NotTheOwner = 1,
    WrongVaultAddress = 2,
    StillLocked = 3,
    InsufficientFunds = 4,
    UnlockInThePast = 5,
    AlreadyInitialised = 6,
    ZeroAmount = 7,
}

impl From<VaultError> for ProgramError {
    fn from(e: VaultError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
