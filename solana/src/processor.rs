use borsh::BorshDeserialize;
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    sysvar,
};
use solana_system_interface::instruction as system_instruction;

use crate::{
    error::VaultError,
    instruction::VaultInstruction,
    state::{unlocked, vault_address, withdrawable, Vault, VAULT_SEED},
};

pub fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match VaultInstruction::unpack(data)? {
        VaultInstruction::Open { unlock_at } => open(program_id, accounts, unlock_at),
        VaultInstruction::Deposit { lamports } => deposit(program_id, accounts, lamports),
        VaultInstruction::Withdraw { lamports } => withdraw(program_id, accounts, lamports),
        VaultInstruction::Close => close(program_id, accounts),
    }
}

fn open(program_id: &Pubkey, accounts: &[AccountInfo], unlock_at: i64) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let system = next_account_info(it)?;
    let clock = clock_from(next_account_info(it)?)?;

    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *system.key != solana_system_interface::program::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (expected, bump) = vault_address(program_id, owner.key);
    if *vault.key != expected {
        return Err(VaultError::WrongVaultAddress.into());
    }
    // A vault is open once it holds data. Lamports alone prove nothing: anyone can send some to
    // an address, and if that counted, one lamport would keep its owner from ever opening it.
    if !vault.data_is_empty() || *vault.owner != *system.key {
        return Err(VaultError::AlreadyInitialised.into());
    }
    if unlock_at <= clock.unix_timestamp {
        return Err(VaultError::UnlockInThePast.into());
    }

    // The program signs for the PDA with its seeds; no private key exists for it.
    // (Rent's parameters are fixed cluster-wide, so the default schedule is the real one.)
    // `create_account` refuses an address that already holds lamports, so its three steps are
    // taken one by one: top up what the rent still needs, allocate the space, hand it over.
    let seeds: &[&[u8]] = &[VAULT_SEED, owner.key.as_ref(), &[bump]];
    let missing = Rent::default().minimum_balance(Vault::LEN).saturating_sub(vault.lamports());
    if missing > 0 {
        invoke(&system_instruction::transfer(owner.key, vault.key, missing), &[owner.clone(), vault.clone(), system.clone()])?;
    }
    invoke_signed(&system_instruction::allocate(vault.key, Vault::LEN as u64), &[vault.clone(), system.clone()], &[seeds])?;
    invoke_signed(&system_instruction::assign(vault.key, program_id), &[vault.clone(), system.clone()], &[seeds])?;
    let state = Vault { owner: *owner.key, unlock_at, bump, total_deposited: 0 };
    borsh::to_writer(&mut vault.try_borrow_mut_data()?[..], &state).map_err(|_| ProgramError::AccountDataTooSmall)?;
    msg!("vault opened, unlocks at {}", unlock_at);
    Ok(())
}

fn deposit(program_id: &Pubkey, accounts: &[AccountInfo], lamports: u64) -> ProgramResult {
    let it = &mut accounts.iter();
    let from = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let system = next_account_info(it)?;
    if lamports == 0 {
        return Err(VaultError::ZeroAmount.into());
    }
    if !from.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *system.key != solana_system_interface::program::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let mut state = load(program_id, vault)?;
    invoke(&system_instruction::transfer(from.key, vault.key, lamports), &[from.clone(), vault.clone(), system.clone()])?;
    state.total_deposited = state.total_deposited.saturating_add(lamports);
    save(vault, &state)
}

fn withdraw(program_id: &Pubkey, accounts: &[AccountInfo], lamports: u64) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let clock = clock_from(next_account_info(it)?)?;
    if lamports == 0 {
        return Err(VaultError::ZeroAmount.into());
    }
    let state = load(program_id, vault)?;
    authorise(&state, owner, clock.unix_timestamp)?;

    let available = withdrawable(vault.lamports(), Rent::default().minimum_balance(vault.data_len()));
    if lamports > available {
        return Err(VaultError::InsufficientFunds.into());
    }
    // The vault belongs to this program, so the program can debit it directly; no CPI needed.
    move_lamports(vault, owner, lamports)
}

fn close(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let clock = clock_from(next_account_info(it)?)?;
    let state = load(program_id, vault)?;
    authorise(&state, owner, clock.unix_timestamp)?;

    move_lamports(vault, owner, vault.lamports())?;
    // Without lamports the runtime deletes the account when the transaction ends. Should someone
    // send lamports back before that, it must not come back as a vault, or as a dead account
    // that blocks the address: so it's emptied and handed back to the system program.
    vault.resize(0)?;
    vault.assign(&solana_system_interface::program::ID);
    msg!("vault closed");
    Ok(())
}

fn authorise(state: &Vault, owner: &AccountInfo, now: i64) -> ProgramResult {
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if state.owner != *owner.key {
        return Err(VaultError::NotTheOwner.into());
    }
    if !unlocked(state, now) {
        msg!("locked for another {} seconds", state.unlock_at - now);
        return Err(VaultError::StillLocked.into());
    }
    Ok(())
}

/// Reads a vault, checking it belongs to this program and sits at its owner's PDA.
pub fn load(program_id: &Pubkey, vault: &AccountInfo) -> Result<Vault, ProgramError> {
    if vault.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !vault.is_writable {
        return Err(ProgramError::InvalidAccountData);
    }
    let state = Vault::deserialize(&mut &vault.try_borrow_data()?[..]).map_err(|_| ProgramError::InvalidAccountData)?;
    let expected = Pubkey::create_program_address(&[VAULT_SEED, state.owner.as_ref(), &[state.bump]], program_id)
        .map_err(|_| VaultError::WrongVaultAddress)?;
    if expected != *vault.key {
        return Err(VaultError::WrongVaultAddress.into());
    }
    Ok(state)
}

fn save(vault: &AccountInfo, state: &Vault) -> ProgramResult {
    borsh::to_writer(&mut vault.try_borrow_mut_data()?[..], state).map_err(|_| ProgramError::AccountDataTooSmall)
}

fn move_lamports(from: &AccountInfo, to: &AccountInfo, amount: u64) -> ProgramResult {
    let mut f = from.try_borrow_mut_lamports()?;
    let mut t = to.try_borrow_mut_lamports()?;
    **f = f.checked_sub(amount).ok_or(VaultError::InsufficientFunds)?;
    **t = t.checked_add(amount).ok_or(ProgramError::ArithmeticOverflow)?;
    Ok(())
}

/// The cluster's time, from the clock sysvar account the caller passed, after checking it is
/// the real one: a program must never take the time from an account the caller controls.
pub struct Now {
    pub unix_timestamp: i64,
}

fn clock_from(account: &AccountInfo) -> Result<Now, ProgramError> {
    if *account.key != sysvar::clock::ID {
        return Err(ProgramError::InvalidArgument);
    }
    let data = account.try_borrow_data()?;
    // The sysvar is five little-endian 8-byte fields: slot, epoch start, epoch,
    // leader schedule epoch, then the Unix timestamp.
    let ts = data.get(32..40).ok_or(ProgramError::InvalidAccountData)?;
    Ok(Now { unix_timestamp: i64::from_le_bytes(ts.try_into().expect("8 bytes")) })
}
