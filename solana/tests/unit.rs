// Native tests: instruction encoding, addresses, the lock and withdraw/close on hand-built
// accounts. Opening and depositing make system-program calls, so they're tested on the
// real runtime in tests/svm.rs.

use solana_program::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey, rent::Rent, sysvar};
use timelock_vault::{
    error::VaultError,
    instruction::VaultInstruction,
    processor::process,
    state::{unlocked, vault_address, withdrawable, Vault},
};

const NOW: i64 = 1_800_000_000;

fn clock_data(ts: i64) -> Vec<u8> {
    let mut d = vec![0u8; 40];
    d[32..40].copy_from_slice(&ts.to_le_bytes());
    d
}

#[test]
fn instructions_round_trip_and_reject_garbage() {
    for ix in [VaultInstruction::Open { unlock_at: NOW }, VaultInstruction::Deposit { lamports: 5 }, VaultInstruction::Withdraw { lamports: 7 }, VaultInstruction::Close] {
        assert_eq!(VaultInstruction::unpack(&ix.pack()).unwrap(), ix);
    }
    assert_eq!(VaultInstruction::unpack(&[9, 9, 9]).unwrap_err(), ProgramError::Custom(VaultError::InvalidInstruction as u32));
}

#[test]
fn each_owner_has_their_own_vault_address() {
    let program = timelock_vault::ID;
    let (a, _) = vault_address(&program, &Pubkey::new_unique());
    let (b, _) = vault_address(&program, &Pubkey::new_unique());
    assert_ne!(a, b);
    let owner = Pubkey::new_unique();
    assert_eq!(vault_address(&program, &owner), vault_address(&program, &owner));
    assert!(!a.is_on_curve(), "a PDA has no private key");
}

#[test]
fn lock_and_withdrawable_amounts() {
    let v = Vault { owner: Pubkey::new_unique(), unlock_at: NOW, bump: 255, total_deposited: 0 };
    assert!(!unlocked(&v, NOW - 1));
    assert!(unlocked(&v, NOW));
    assert_eq!(withdrawable(1_000, 900), 100);
    assert_eq!(withdrawable(800, 900), 0);
}

/// A vault account owned by the program, holding `lamports`, unlocking at `unlock_at`.
struct Fixture {
    program: Pubkey,
    owner: Pubkey,
    vault: Pubkey,
    vault_data: Vec<u8>,
    vault_lamports: u64,
    owner_lamports: u64,
    clock_data: Vec<u8>,
    system: Pubkey,
}

impl Fixture {
    fn new(unlock_at: i64, balance: u64, now: i64) -> Self {
        let program = timelock_vault::ID;
        let owner = Pubkey::new_unique();
        let (vault, bump) = vault_address(&program, &owner);
        let state = Vault { owner, unlock_at, bump, total_deposited: balance };
        let mut vault_data = borsh::to_vec(&state).unwrap();
        vault_data.resize(Vault::LEN, 0);
        let rent = Rent::default().minimum_balance(Vault::LEN);
        Self { program, owner, vault, vault_data, vault_lamports: rent + balance, owner_lamports: 0, clock_data: clock_data(now), system: Pubkey::default() }
    }

    fn run(&mut self, ix: VaultInstruction, signer: bool, clock_key: Pubkey) -> Result<(), ProgramError> {
        let clock_owner = sysvar::ID;
        let mut clock_lamports = 1u64;
        let (program, owner_key, vault_key) = (self.program, self.owner, self.vault);
        let owner = AccountInfo::new(&owner_key, signer, true, &mut self.owner_lamports, &mut [], &self.system, false);
        let vault = AccountInfo::new(&vault_key, false, true, &mut self.vault_lamports, &mut self.vault_data, &program, false);
        let clock = AccountInfo::new(&clock_key, false, false, &mut clock_lamports, &mut self.clock_data, &clock_owner, false);
        process(&program, &[owner, vault, clock], &ix.pack())
    }
}

#[test]
fn withdraw_only_after_unlock_and_only_by_the_owner() {
    let mut f = Fixture::new(NOW + 60, 5_000, NOW);
    assert_eq!(f.run(VaultInstruction::Withdraw { lamports: 1 }, true, sysvar::clock::ID), Err(VaultError::StillLocked.into()));
    let mut f = Fixture::new(NOW, 5_000, NOW);
    assert_eq!(f.run(VaultInstruction::Withdraw { lamports: 1 }, false, sysvar::clock::ID), Err(ProgramError::MissingRequiredSignature));
    assert_eq!(f.run(VaultInstruction::Withdraw { lamports: 5_001 }, true, sysvar::clock::ID), Err(VaultError::InsufficientFunds.into()));
    f.run(VaultInstruction::Withdraw { lamports: 5_000 }, true, sysvar::clock::ID).unwrap();
    assert_eq!(f.owner_lamports, 5_000);
    assert_eq!(f.vault_lamports, Rent::default().minimum_balance(Vault::LEN), "rent stays while the vault is open");
}

#[test]
fn someone_elses_key_is_not_the_owner() {
    let mut f = Fixture::new(NOW, 5_000, NOW);
    f.owner = Pubkey::new_unique(); // a signer, but not the vault's owner
    assert_eq!(f.run(VaultInstruction::Withdraw { lamports: 1 }, true, sysvar::clock::ID), Err(VaultError::NotTheOwner.into()));
}

#[test]
fn a_fake_clock_is_refused() {
    let mut f = Fixture::new(NOW + 3_600, 5_000, NOW + 7_200);
    assert_eq!(f.run(VaultInstruction::Withdraw { lamports: 1 }, true, Pubkey::new_unique()), Err(ProgramError::InvalidArgument));
}

#[test]
fn a_vault_at_the_wrong_address_or_owned_by_another_program_is_refused() {
    let mut f = Fixture::new(NOW, 5_000, NOW);
    f.vault = Pubkey::new_unique();
    assert_eq!(f.run(VaultInstruction::Withdraw { lamports: 1 }, true, sysvar::clock::ID), Err(VaultError::WrongVaultAddress.into()));

    let mut f = Fixture::new(NOW, 5_000, NOW);
    let (program, owner, vault) = (Pubkey::new_unique(), f.owner, f.vault);
    let mut l = 1u64;
    let clock_owner = sysvar::ID;
    let o = AccountInfo::new(&owner, true, true, &mut f.owner_lamports, &mut [], &f.system, false);
    let v = AccountInfo::new(&vault, false, true, &mut f.vault_lamports, &mut f.vault_data, &program, false);
    let c = AccountInfo::new(&sysvar::clock::ID, false, false, &mut l, &mut f.clock_data, &clock_owner, false);
    assert_eq!(process(&timelock_vault::ID, &[o, v, c], &VaultInstruction::Withdraw { lamports: 1 }.pack()), Err(ProgramError::IncorrectProgramId));
}

// Closing shrinks the account, which only works on accounts the runtime laid out in memory:
// see tests/svm.rs for what it returns and what it leaves behind.
#[test]
fn close_is_refused_while_locked_and_to_strangers() {
    let mut f = Fixture::new(NOW + 60, 5_000, NOW);
    assert_eq!(f.run(VaultInstruction::Close, true, sysvar::clock::ID), Err(VaultError::StillLocked.into()));
    let mut f = Fixture::new(NOW, 5_000, NOW);
    f.owner = Pubkey::new_unique();
    assert_eq!(f.run(VaultInstruction::Close, true, sysvar::clock::ID), Err(VaultError::NotTheOwner.into()));
}
