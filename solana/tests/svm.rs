// The program on the real Solana runtime (LiteSVM), loaded from the SBF build. Run
// `cargo build-sbf` first; without the build these tests say so and pass.

use std::path::Path;

use litesvm::LiteSVM;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_program::{pubkey::Pubkey, sysvar};
use solana_signer::Signer;
use solana_transaction::Transaction;
use timelock_vault::{instruction::VaultInstruction, state::{vault_address, Vault}};

const SO: &str = "target/deploy/timelock_vault.so";
const SOL: u64 = 1_000_000_000;
const NOW: i64 = 1_800_000_000;

fn setup() -> Option<(LiteSVM, Keypair)> {
    if !Path::new(SO).exists() {
        eprintln!("skipping: {SO} not built (run cargo build-sbf)");
        return None;
    }
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(timelock_vault::ID, SO).unwrap();
    let owner = Keypair::new();
    svm.airdrop(&owner.pubkey(), 10 * SOL).unwrap();
    set_time(&mut svm, NOW);
    Some((svm, owner))
}

fn set_time(svm: &mut LiteSVM, ts: i64) {
    let mut c: Clock = svm.get_sysvar();
    c.unix_timestamp = ts;
    svm.set_sysvar(&c);
}

fn ix(data: VaultInstruction, accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program_id: timelock_vault::ID, accounts, data: data.pack() }
}

fn send(svm: &mut LiteSVM, who: &Keypair, i: Instruction) -> Result<(), String> {
    let tx = Transaction::new_signed_with_payer(&[i], Some(&who.pubkey()), &[who], svm.latest_blockhash());
    let r = svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?}", e.err));
    svm.expire_blockhash();
    r
}

fn open(owner: &Pubkey, vault: &Pubkey, unlock_at: i64) -> Instruction {
    ix(VaultInstruction::Open { unlock_at }, vec![
        AccountMeta::new(*owner, true), AccountMeta::new(*vault, false),
        AccountMeta::new_readonly(solana_system_interface::program::ID, false), AccountMeta::new_readonly(sysvar::clock::ID, false),
    ])
}
fn deposit(from: &Pubkey, vault: &Pubkey, lamports: u64) -> Instruction {
    ix(VaultInstruction::Deposit { lamports }, vec![
        AccountMeta::new(*from, true), AccountMeta::new(*vault, false), AccountMeta::new_readonly(solana_system_interface::program::ID, false),
    ])
}
fn withdraw(owner: &Pubkey, vault: &Pubkey, lamports: u64) -> Instruction {
    ix(VaultInstruction::Withdraw { lamports }, vec![
        AccountMeta::new(*owner, true), AccountMeta::new(*vault, false), AccountMeta::new_readonly(sysvar::clock::ID, false),
    ])
}

#[test]
fn open_deposit_wait_withdraw_close() {
    let Some((mut svm, owner)) = setup() else { return };
    let (vault, _) = vault_address(&timelock_vault::ID, &owner.pubkey());

    assert!(send(&mut svm, &owner, open(&owner.pubkey(), &vault, NOW - 1)).is_err(), "unlock time in the past");
    send(&mut svm, &owner, open(&owner.pubkey(), &vault, NOW + 3_600)).unwrap();
    assert_eq!(svm.get_account(&vault).unwrap().owner, timelock_vault::ID);
    assert!(send(&mut svm, &owner, open(&owner.pubkey(), &vault, NOW + 7_200)).is_err(), "can't open twice");

    // Anyone can deposit.
    let friend = Keypair::new();
    svm.airdrop(&friend.pubkey(), 5 * SOL).unwrap();
    send(&mut svm, &friend, deposit(&friend.pubkey(), &vault, 2 * SOL)).unwrap();
    send(&mut svm, &owner, deposit(&owner.pubkey(), &vault, SOL)).unwrap();

    assert!(send(&mut svm, &owner, withdraw(&owner.pubkey(), &vault, SOL)).is_err(), "still locked");
    // The friend can't take it out even after the unlock.
    set_time(&mut svm, NOW + 3_600);
    assert!(send(&mut svm, &friend, withdraw(&friend.pubkey(), &vault, SOL)).is_err(), "not the owner");
    let before = svm.get_balance(&owner.pubkey()).unwrap();
    send(&mut svm, &owner, withdraw(&owner.pubkey(), &vault, 2 * SOL)).unwrap();
    assert!(svm.get_balance(&owner.pubkey()).unwrap() > before + 2 * SOL - 10_000);

    let close = ix(VaultInstruction::Close, vec![
        AccountMeta::new(owner.pubkey(), true), AccountMeta::new(vault, false), AccountMeta::new_readonly(sysvar::clock::ID, false),
    ]);
    send(&mut svm, &owner, close).unwrap();
    assert!(svm.get_account(&vault).map_or(true, |a| a.lamports == 0), "vault gone");
    let _ = Vault::LEN;
}
