// Rebuild when backend/migrations/ changes (#77).
//
// `sqlx::migrate!("./migrations")` embeds the migration files at compile
// time, but on stable Rust cargo doesn't know the macro read that
// directory. Without this, adding a migration leaves the crate "Fresh":
// `core-war-migrate` reports "schema up to date" while the new file was
// never embedded, and the server's startup check passes against the same
// stale set. Docker builds compile from scratch, so this bites local dev.
// Idea from Zuxas's #212.
fn main() {
    println!("cargo:rerun-if-changed=migrations");
}
