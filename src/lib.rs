//! ┌──────────────────────────────────────────────────────────────┐
//! │ Navigator — independent headless employee runtime.            │
//! │ 单员工工作区。外部宿主管理进程，模型通过标准 ACP 运行。       │
//! └──────────────────────────────────────────────────────────────┘
#![forbid(unsafe_code)]
pub mod acp;
pub mod exchange;
pub mod identity;
pub mod launch;
pub mod ledger;
pub mod runtime;
mod scheduler;
