//! Shared, recoverable installation boundary for the two BetterGameExperience proxies.
//! Application updates and Steam launch options are deliberately outside this library.
pub mod managed;
pub mod release;
#[cfg(windows)]
mod http;
