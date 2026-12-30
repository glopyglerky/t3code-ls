use t3_code_ls_storage::sqlite_import::validate_sqlite_preflight;

fn main() {
    match validate_sqlite_preflight(std::io::stdin().lock()) {
        Ok(report) => println!("{}", serde_json::to_string(&report).expect("summary")),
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
