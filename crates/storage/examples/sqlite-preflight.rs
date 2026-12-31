use t3_code_ls_storage::sqlite_import::{inspect_sqlite_preflight, validate_sqlite_preflight};

fn main() {
    let mut args = std::env::args_os().skip(1);
    let stdin = std::io::stdin().lock();
    let result = match (args.next(), args.next()) {
        (None, None) => validate_sqlite_preflight(stdin).map(|r| serde_json::to_string(&r)),
        (Some(flag), None) if flag == "--tables" => {
            inspect_sqlite_preflight(stdin).map(|r| serde_json::to_string(&r))
        }
        _ => {
            eprintln!("Usage: sqlite-preflight [--tables]");
            std::process::exit(2)
        }
    };
    match result {
        Ok(report) => println!("{}", report.expect("summary")),
        Err(t3_code_ls_storage::Error::Invalid(reason)) => {
            eprintln!("Validation failed: {reason}");
            std::process::exit(1);
        }
        Err(_) => {
            eprintln!("Could not validate SQLite preflight stream");
            std::process::exit(1);
        }
    }
}
