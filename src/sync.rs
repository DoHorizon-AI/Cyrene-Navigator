//! ┌─────────────────────────────────────────────────────────────┐
//! │ cyrene-harness-sync — Exchange plugin distribution client.  │
//! │ 员工侧原同步命令的独立 Rust 入口。                         │
//! └─────────────────────────────────────────────────────────────┘
#![forbid(unsafe_code)]
use clap::Parser;
#[derive(Parser)]
struct Command {
    #[command(flatten)]
    options: cyrene_navigator::exchange::Sync,
}
fn main() -> anyhow::Result<()> {
    Command::parse().options.run()
}
