//! Identity and machine configuration loader for the Navigator Rust employee core.
//!
//! Reads `<home>/identity.yaml` and `<home>/machine.yaml` using versioned v1
//! validation rules compatible with `crew/employee/identity.py` and
//! `crew/employee/launch.py`, extracting only non-secret identity, role,
//! channel, sender trust scope, and backend fields.

use std::collections::BTreeSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{anyhow, Result};
use serde_yaml::{Mapping, Value};

/// Active version of the identity and machine validation ruleset.
pub const IDENTITY_RULES_VERSION: u32 = 1;

struct RuleSetV1 {
    identity_keys: &'static [&'static str],
    person_keys: &'static [&'static str],
    use_keys: &'static [&'static str],
    fallback_keys: &'static [&'static str],
    budget_keys: &'static [&'static str],
    caps_keys: &'static [&'static str],
    machine_keys: &'static [&'static str],
    backend_keys: &'static [&'static str],
    planner_writer_keys: &'static [&'static str],
    channel_kinds: &'static [&'static str],
    person_kinds: &'static [&'static str],
    effort_levels: &'static [&'static str],
    supplies: &'static [&'static str],
    builtin_backends: &'static [&'static str],
    sandbox_modes: &'static [&'static str],
}

const RULES_V1: RuleSetV1 = RuleSetV1 {
    identity_keys: &[
        "address",
        "name",
        "title",
        "department",
        "role",
        "use",
        "superior",
        "principals",
        "subordinates",
        "colleagues",
        "duties",
        "budget",
        "caps",
        "channels",
        "internal_domains",
        "passkey_sites",
        "teams_request_channel",
        "planner_enabled",
        "planner_writer",
        "directory_id",
        "planner_poll_enabled",
        "planner_plan_ids",
        "planner_start_at",
        "planner_writer_directory_id",
    ],
    person_keys: &[
        "address",
        "name",
        "title",
        "department",
        "kind",
        "directory_id",
        "teams_enabled",
    ],
    use_keys: &[
        "backend", "line", "model", "key", "effort", "supply", "fallback",
    ],
    fallback_keys: &["backend", "model", "line", "effort", "supply"],
    budget_keys: &[
        "monthly_usd",
        "monthly_tokens",
        "wake_minutes",
        "idle_minutes",
        "unpriced_wake_usd",
        "progress_check_minutes",
        "progress_idle_minutes",
        "progress_nudge_grace_minutes",
        "progress_command_minutes",
    ],
    caps_keys: &[
        "sends_per_wake",
        "sends_per_hour",
        "thread_turns",
        "nudge_minutes",
        "nudges_per_day",
        "failed_wakes",
        "teams_posts_per_day",
        "teams_replies_per_thread_per_hour",
        "teams_mentions_per_message",
    ],
    machine_keys: &[
        "sandbox",
        "adapters_dir",
        "browser_dir",
        "tools_ro",
        "share_rw",
        "share_ro",
        "export_log_dir",
        "catch_up_minutes",
        "debounce_seconds",
        "idle_close_minutes",
        "quota_retry_minutes",
        "quota_notices_per_day",
        "self_turn_idle_seconds",
        "planner_spool_dir",
        "planner_writer",
        "backends",
    ],
    backend_keys: &[
        "argv",
        "key_env",
        "set",
        "auth_method",
        "subscription_auth_method",
        "subscription_set",
        "prices",
        "options",
        "effort_option",
        "login_share",
    ],
    planner_writer_keys: &[
        "enabled",
        "spool_root",
        "plan_id",
        "bucket_id",
        "group_buckets",
        "labels",
        "sources",
        "min_write_interval_s",
        "max_writes_per_cycle",
        "plan_active_cap",
        "plan_task_cap",
    ],
    channel_kinds: &["local", "graph-mail", "graph-chat", "graph-channel"],
    person_kinds: &["ai", "human"],
    effort_levels: &["low", "medium", "high", "xhigh", "max"],
    supplies: &["key", "subscription"],
    builtin_backends: &["claude", "codex", "antigravity", "grok", "codebuddy"],
    sandbox_modes: &["bwrap", "none"],
};

/// Validated non-secret employee identity and machine execution defaults.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    id: String,
    address: String,
    role: String,
    backend: String,
    trusted_senders: BTreeSet<String>,
}

impl Identity {
    /// Load and validate `<home>/identity.yaml` and optional `<home>/machine.yaml`.
    ///
    /// Validation errors identify only the file and field category and intentionally
    /// omit YAML payloads or filesystem paths.
    pub fn load(home: &Path) -> Result<Self> {
        let _ = IDENTITY_RULES_VERSION;
        let mut errors = Vec::new();

        let available_backends = load_and_validate_machine(home, &mut errors)?;
        let identity_val = read_yaml_file(&home.join("identity.yaml"), "identity.yaml", false)?
            .ok_or_else(|| anyhow!("identity.yaml: file: missing or empty"))?;

        let parsed = validate_identity_doc(&identity_val, &available_backends, &mut errors);
        if !errors.is_empty() {
            return Err(anyhow!(errors.join("\n")));
        }

        parsed.ok_or_else(|| anyhow!("identity.yaml: structure: validation failed"))
    }

    /// Full canonical address used to distinguish tenants on a shared host.
    pub fn address(&self) -> &str {
        &self.address
    }
    /// Original employee identifier (lower-cased mailbox local part).
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Validated employee role slug (e.g. `"developer"` or `"group-lead"`).
    pub fn role(&self) -> &str {
        &self.role
    }

    /// Whether `sender` belongs to the configured explicit waking contact scope
    /// (`principals`, `superior`, `subordinates`, or `colleagues`).
    ///
    /// Note: This signature has no transport-verification flag; callers must
    /// verify channel/transport origin authenticity before calling `trusted`
    /// (matching Python `trust_of(..., verified=True)`). `internal_domains` is
    /// validated for outbound policy only and never makes an unlisted sender trusted.
    pub fn trusted(&self, sender: &str) -> bool {
        let normalized = sender.trim().to_ascii_lowercase();
        if !is_valid_address(&normalized) {
            return false;
        }
        self.trusted_senders.contains(&normalized)
    }

    /// Validated execution backend configured for this employee (built-in or in `machine.yaml`).
    pub fn backend(&self) -> &str {
        &self.backend
    }
}

fn read_yaml_file(path: &Path, label: &'static str, optional: bool) -> Result<Option<Value>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if optional && err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Err(anyhow!("{label}: file: missing"));
        }
        Err(_) => {
            return Err(anyhow!("{label}: file: unreadable metadata"));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 1024 * 1024 {
        return Err(anyhow!("{label}: file: must be a regular file"));
    }
    let raw = fs::read_to_string(path).map_err(|_| anyhow!("{label}: file: unreadable"))?;
    let parsed: Value =
        serde_yaml::from_str(&raw).map_err(|_| anyhow!("{label}: parse: invalid YAML"))?;
    if matches!(parsed, Value::Null) {
        return Ok(None);
    }
    Ok(Some(parsed))
}

fn get_field<'a>(map: &'a Mapping, key: &str) -> Option<&'a Value> {
    map.iter().find_map(|(k, v)| match k.as_str() {
        Some(name) if name == key => Some(v),
        _ => None,
    })
}

fn check_allowed_keys<'a>(
    value: &'a Value,
    source: &str,
    where_field: &str,
    allowed: &[&str],
    errors: &mut Vec<String>,
) -> Option<&'a Mapping> {
    let Some(map) = value.as_mapping() else {
        push_err(errors, source, where_field, "must be a mapping");
        return None;
    };
    for (k, _) in map.iter() {
        let Some(name) = k.as_str() else {
            push_err(errors, source, where_field, "mapping key must be text");
            continue;
        };
        if !allowed.contains(&name) {
            push_err(errors, source, where_field, "contains unknown field");
        }
    }
    Some(map)
}

fn push_err(errors: &mut Vec<String>, source: &str, field: &str, message: &str) {
    if field.is_empty() {
        errors.push(format!("{source}: {message}"));
    } else {
        errors.push(format!("{source}: field {field}: {message}"));
    }
}

fn load_and_validate_machine(home: &Path, errors: &mut Vec<String>) -> Result<BTreeSet<String>> {
    let mut backends: BTreeSet<String> = RULES_V1
        .builtin_backends
        .iter()
        .map(|s| (*s).to_string())
        .collect();

    let Some(raw) = read_yaml_file(&home.join("machine.yaml"), "machine.yaml", true)? else {
        return Ok(backends);
    };

    let Some(map) = check_allowed_keys(&raw, "machine.yaml", "", RULES_V1.machine_keys, errors)
    else {
        return Ok(backends);
    };

    if let Some(sandbox) = get_field(map, "sandbox") {
        if !matches!(sandbox, Value::Null) {
            match sandbox.as_str().map(str::trim) {
                Some(s) if RULES_V1.sandbox_modes.contains(&s) => {}
                _ => push_err(errors, "machine.yaml", "sandbox", "unsupported value"),
            }
        }
    }

    for key in ["adapters_dir", "browser_dir"] {
        if let Some(val) = get_field(map, key) {
            if !matches!(val, Value::Null) {
                let ok = val
                    .as_str()
                    .map(|s| !s.is_empty() && Path::new(s).is_absolute())
                    .unwrap_or(false);
                if !ok {
                    push_err(errors, "machine.yaml", key, "must be an absolute path");
                }
            }
        }
    }

    for key in ["tools_ro", "share_rw", "share_ro"] {
        if let Some(val) = get_field(map, key) {
            validate_abs_path_list("machine.yaml", key, val, errors);
        }
    }

    if let Some(val) = get_field(map, "export_log_dir") {
        if !matches!(val, Value::Null) {
            match val.as_str() {
                Some(s) if !s.is_empty() && Path::new(s).is_absolute() => {
                    if Path::new(s).starts_with(home) {
                        push_err(
                            errors,
                            "machine.yaml",
                            "export_log_dir",
                            "must be outside employee home",
                        );
                    }
                }
                _ => push_err(
                    errors,
                    "machine.yaml",
                    "export_log_dir",
                    "must be an absolute path",
                ),
            }
        }
    }

    if let Some(val) = get_field(map, "planner_spool_dir") {
        if !matches!(val, Value::Null) {
            let ok = val
                .as_str()
                .map(|s| !s.is_empty() && Path::new(s).is_absolute())
                .unwrap_or(false);
            if !ok {
                push_err(
                    errors,
                    "machine.yaml",
                    "planner_spool_dir",
                    "must be an absolute path",
                );
            }
        }
    }

    if let Some(val) = get_field(map, "planner_writer") {
        if !matches!(val, Value::Null) {
            let _ = check_allowed_keys(
                val,
                "machine.yaml",
                "planner_writer",
                RULES_V1.planner_writer_keys,
                errors,
            );
        }
    }

    for key in [
        "catch_up_minutes",
        "debounce_seconds",
        "idle_close_minutes",
        "quota_retry_minutes",
        "self_turn_idle_seconds",
    ] {
        if let Some(val) = get_field(map, key) {
            if !is_finite_number(val, true, 0.0, 1_000_000.0) {
                push_err(errors, "machine.yaml", key, "must be a positive number");
            }
        }
    }

    if let Some(val) = get_field(map, "quota_notices_per_day") {
        if !is_whole_number_in_range(val, 0, 1_000_000) {
            push_err(
                errors,
                "machine.yaml",
                "quota_notices_per_day",
                "must be a non-negative integer",
            );
        }
    }

    if let Some(val) = get_field(map, "backends") {
        if let Some(backends_map) = val.as_mapping() {
            for (k, entry) in backends_map.iter() {
                let Some(name) = k.as_str() else {
                    push_err(errors, "machine.yaml", "backends", "name must be text");
                    continue;
                };
                if name.trim().is_empty() {
                    push_err(errors, "machine.yaml", "backends", "name must not be empty");
                    continue;
                }
                if validate_backend_entry(name, entry, errors) {
                    backends.insert(name.trim().to_string());
                }
            }
        } else {
            push_err(errors, "machine.yaml", "backends", "must be a mapping");
        }
    }

    Ok(backends)
}

fn validate_backend_entry(name: &str, entry: &Value, errors: &mut Vec<String>) -> bool {
    let Some(map) = check_allowed_keys(
        entry,
        "machine.yaml",
        "backends",
        RULES_V1.backend_keys,
        errors,
    ) else {
        return false;
    };
    let is_builtin = RULES_V1.builtin_backends.contains(&name.trim());
    let mut has_valid_argv = false;

    if let Some(argv) = get_field(map, "argv") {
        let valid = argv
            .as_sequence()
            .map(|seq| {
                !seq.is_empty()
                    && seq
                        .iter()
                        .all(|item| item.as_str().map(|s| !s.is_empty()).unwrap_or(false))
            })
            .unwrap_or(false);
        if valid {
            has_valid_argv = true;
        } else {
            push_err(
                errors,
                "machine.yaml",
                "backends.argv",
                "must be a non-empty list of strings",
            );
            return false;
        }
    }

    if let Some(key_env) = get_field(map, "key_env") {
        let valid = match key_env {
            Value::String(_) => true,
            Value::Sequence(seq) => seq
                .iter()
                .all(|item| item.as_str().map(|s| !s.is_empty()).unwrap_or(false)),
            _ => false,
        };
        if !valid {
            push_err(errors, "machine.yaml", "backends.key_env", "invalid format");
        }
    }

    for str_map_key in ["set", "subscription_set", "options"] {
        if let Some(val) = get_field(map, str_map_key) {
            let Some(m) = val.as_mapping() else {
                push_err(
                    errors,
                    "machine.yaml",
                    "backends",
                    "map field must be mapping",
                );
                continue;
            };
            for (k, v) in m.iter() {
                if k.as_str().is_none() {
                    push_err(errors, "machine.yaml", "backends", "map key must be text");
                    continue;
                }
                let ok = match str_map_key {
                    "set" => matches!(v, Value::Null | Value::String(_)),
                    "subscription_set" => matches!(v, Value::String(_)),
                    _ => v.as_str().map(|s| !s.is_empty()).unwrap_or(false),
                };
                if !ok {
                    push_err(errors, "machine.yaml", "backends", "invalid map value");
                }
            }
        }
    }

    for opt_text_key in ["auth_method", "subscription_auth_method", "effort_option"] {
        if let Some(val) = get_field(map, opt_text_key) {
            let ok =
                matches!(val, Value::Null) || val.as_str().map(|s| !s.is_empty()).unwrap_or(false);
            if !ok {
                push_err(
                    errors,
                    "machine.yaml",
                    "backends",
                    "optional string field invalid",
                );
            }
        }
    }

    if let Some(shares) = get_field(map, "login_share") {
        validate_login_share(shares, errors);
    }

    if let Some(prices) = get_field(map, "prices") {
        validate_prices(prices, errors);
    }

    if !is_builtin && !has_valid_argv {
        push_err(
            errors,
            "machine.yaml",
            "backends",
            "custom backend requires non-empty argv",
        );
        return false;
    }

    true
}

fn validate_login_share(val: &Value, errors: &mut Vec<String>) {
    let Some(seq) = val.as_sequence() else {
        push_err(
            errors,
            "machine.yaml",
            "backends.login_share",
            "must be a list",
        );
        return;
    };
    for item in seq {
        let Some(map) = item.as_mapping() else {
            push_err(
                errors,
                "machine.yaml",
                "backends.login_share",
                "entry must be a mapping",
            );
            continue;
        };
        if map.len() != 2 {
            push_err(
                errors,
                "machine.yaml",
                "backends.login_share",
                "entry must have exactly from and to keys",
            );
            continue;
        }
        let from = get_field(map, "from").and_then(Value::as_str);
        let to = get_field(map, "to").and_then(Value::as_str);
        let (Some(from), Some(to)) = (from, to) else {
            push_err(
                errors,
                "machine.yaml",
                "backends.login_share",
                "from and to must be non-empty strings",
            );
            continue;
        };
        if from.is_empty() || to.is_empty() {
            push_err(
                errors,
                "machine.yaml",
                "backends.login_share",
                "from and to must not be empty",
            );
            continue;
        }
        if !(from.starts_with('~') || Path::new(from).is_absolute()) {
            push_err(
                errors,
                "machine.yaml",
                "backends.login_share",
                "from must be absolute or start with tilde",
            );
        }
        let to_path = Path::new(to);
        if to_path.is_absolute()
            || to_path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            push_err(
                errors,
                "machine.yaml",
                "backends.login_share",
                "to must be a safe relative path",
            );
        }
    }
}

fn validate_prices(val: &Value, errors: &mut Vec<String>) {
    let Some(models) = val.as_mapping() else {
        push_err(
            errors,
            "machine.yaml",
            "backends.prices",
            "must be a mapping",
        );
        return;
    };
    for (model, row) in models.iter() {
        if model.as_str().is_none() {
            push_err(
                errors,
                "machine.yaml",
                "backends.prices",
                "key must be text",
            );
            continue;
        }
        let Some(metrics) = row.as_mapping() else {
            push_err(
                errors,
                "machine.yaml",
                "backends.prices",
                "model entry must be a mapping",
            );
            continue;
        };
        for (metric, num) in metrics.iter() {
            if metric.as_str().is_none() || !is_finite_number(num, false, 0.0, 1_000_000.0) {
                push_err(
                    errors,
                    "machine.yaml",
                    "backends.prices",
                    "price entry invalid",
                );
            }
        }
    }
}

fn validate_abs_path_list(source: &str, field: &str, val: &Value, errors: &mut Vec<String>) {
    let Some(seq) = val.as_sequence() else {
        push_err(errors, source, field, "must be a list of absolute paths");
        return;
    };
    for item in seq {
        let ok = item
            .as_str()
            .map(|s| !s.is_empty() && Path::new(s).is_absolute())
            .unwrap_or(false);
        if !ok {
            push_err(errors, source, field, "entry must be an absolute path");
        }
    }
}

fn validate_identity_doc(
    raw: &Value,
    available_backends: &BTreeSet<String>,
    errors: &mut Vec<String>,
) -> Option<Identity> {
    let map = check_allowed_keys(raw, "identity.yaml", "", RULES_V1.identity_keys, errors)?;

    let address = validate_required_address(map, "address", errors);
    validate_required_non_empty_text(map, "name", errors);

    for opt_text in [
        "title",
        "department",
        "directory_id",
        "planner_writer_directory_id",
    ] {
        validate_optional_text(map, opt_text, errors);
    }

    let role = validate_role(map, errors);
    let backend = validate_use(map, available_backends, errors);
    validate_budget(map, errors);

    if let Some(caps) = get_field(map, "caps") {
        if !matches!(caps, Value::Null) {
            validate_caps(caps, errors);
        }
    }

    let mut trusted_senders = BTreeSet::new();
    if let Some(sup) = get_field(map, "superior") {
        if !matches!(sup, Value::Null) {
            if let Some(addr) = validate_person(sup, "superior", errors) {
                if !address.is_empty() && addr == address {
                    push_err(
                        errors,
                        "identity.yaml",
                        "superior",
                        "self address must not appear in people",
                    );
                } else {
                    trusted_senders.insert(addr);
                }
            }
        }
    }

    for group in ["principals", "subordinates", "colleagues"] {
        if let Some(raw_group) = get_field(map, group) {
            validate_people_list(raw_group, group, &address, &mut trusted_senders, errors);
        }
    }

    if let Some(duties) = get_field(map, "duties") {
        validate_text_list(duties, "duties", errors);
    }
    if let Some(domains) = get_field(map, "internal_domains") {
        validate_domain_list(domains, "internal_domains", errors);
    }
    if let Some(sites) = get_field(map, "passkey_sites") {
        validate_passkey_sites(sites, errors);
    }
    if let Some(channels) = get_field(map, "channels") {
        validate_channels(channels, errors);
    }
    if let Some(req_ch) = get_field(map, "teams_request_channel") {
        if !matches!(req_ch, Value::Null) {
            validate_request_channel(req_ch, errors);
        }
    }

    for bool_key in ["planner_enabled", "planner_writer", "planner_poll_enabled"] {
        if let Some(val) = get_field(map, bool_key) {
            if !matches!(val, Value::Bool(_)) {
                push_err(errors, "identity.yaml", bool_key, "must be boolean");
            }
        }
    }
    if get_field(map, "planner_writer").and_then(Value::as_bool) == Some(true)
        && get_field(map, "planner_enabled").and_then(Value::as_bool) != Some(true)
    {
        push_err(
            errors,
            "identity.yaml",
            "planner_writer",
            "requires planner_enabled",
        );
    }

    let id = address
        .split_once('@')
        .map(|(local, _)| local.to_string())
        .unwrap_or_default();

    Some(Identity {
        address,
        id,
        role,
        backend,
        trusted_senders,
    })
}

fn validate_required_address(map: &Mapping, key: &str, errors: &mut Vec<String>) -> String {
    let Some(val) = get_field(map, key) else {
        push_err(errors, "identity.yaml", key, "is required");
        return String::new();
    };
    if matches!(val, Value::Null) {
        push_err(errors, "identity.yaml", key, "is required");
        return String::new();
    }
    let Some(s) = val.as_str() else {
        push_err(errors, "identity.yaml", key, "must be text");
        return String::new();
    };
    let normalized = s.trim().to_ascii_lowercase();
    if !is_valid_address(&normalized) {
        push_err(errors, "identity.yaml", key, "invalid mailbox address");
        return String::new();
    }
    normalized
}

fn validate_required_non_empty_text(map: &Mapping, key: &str, errors: &mut Vec<String>) -> String {
    let Some(val) = get_field(map, key) else {
        push_err(errors, "identity.yaml", key, "is required");
        return String::new();
    };
    if matches!(val, Value::Null) {
        push_err(errors, "identity.yaml", key, "is required");
        return String::new();
    }
    let Some(s) = val.as_str() else {
        push_err(errors, "identity.yaml", key, "must be text");
        return String::new();
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        push_err(errors, "identity.yaml", key, "must not be empty");
        return String::new();
    }
    trimmed.to_string()
}

fn validate_optional_text(map: &Mapping, key: &str, errors: &mut Vec<String>) {
    if let Some(val) = get_field(map, key) {
        if !matches!(val, Value::Null | Value::String(_)) {
            push_err(errors, "identity.yaml", key, "must be text");
        }
    }
}

fn validate_role(map: &Mapping, errors: &mut Vec<String>) -> String {
    let role = validate_required_non_empty_text(map, "role", errors);
    if !role.is_empty() && !is_valid_slug(&role) {
        push_err(errors, "identity.yaml", "role", "invalid role slug");
        return String::new();
    }
    role
}

fn validate_use(
    map: &Mapping,
    available_backends: &BTreeSet<String>,
    errors: &mut Vec<String>,
) -> String {
    let Some(raw) = get_field(map, "use") else {
        push_err(errors, "identity.yaml", "use", "is required");
        return String::new();
    };
    if matches!(raw, Value::Null) {
        push_err(errors, "identity.yaml", "use", "is required");
        return String::new();
    }
    let Some(use_map) = check_allowed_keys(raw, "identity.yaml", "use", RULES_V1.use_keys, errors)
    else {
        return String::new();
    };

    let backend = validate_required_non_empty_text(use_map, "backend", errors);
    if !backend.is_empty() && !available_backends.contains(&backend) {
        push_err(
            errors,
            "identity.yaml",
            "use.backend",
            "unknown or unconfigured backend",
        );
    }

    let line = validate_required_non_empty_text(use_map, "line", errors);
    if !line.is_empty() && !is_valid_line_slug(&line) {
        push_err(errors, "identity.yaml", "use.line", "invalid line slug");
    }

    if let Some(model_val) = get_field(use_map, "model") {
        if !matches!(model_val, Value::Null) {
            match model_val.as_str().map(str::trim) {
                Some(s) if !s.is_empty() => {}
                _ => push_err(
                    errors,
                    "identity.yaml",
                    "use.model",
                    "must be non-empty text",
                ),
            }
        }
    }

    if let Some(key_val) = get_field(use_map, "key") {
        if !matches!(key_val, Value::Null) {
            match key_val.as_str().map(str::trim) {
                Some(s) if is_valid_safe_item_name(s) => {}
                _ => push_err(errors, "identity.yaml", "use.key", "invalid item name"),
            }
        }
    }

    if let Some(effort_val) = get_field(use_map, "effort") {
        if !matches!(effort_val, Value::Null) {
            match effort_val.as_str().map(str::trim) {
                Some(s) if RULES_V1.effort_levels.contains(&s) => {}
                _ => push_err(errors, "identity.yaml", "use.effort", "unsupported level"),
            }
        }
    }

    let main_supply = match get_field(use_map, "supply") {
        None | Some(Value::Null) => "key".to_string(),
        Some(v) => match v.as_str().map(str::trim) {
            Some(s) if RULES_V1.supplies.contains(&s) => s.to_string(),
            _ => {
                push_err(errors, "identity.yaml", "use.supply", "unsupported supply");
                "key".to_string()
            }
        },
    };

    if let Some(fallback_val) = get_field(use_map, "fallback") {
        if !matches!(fallback_val, Value::Null) {
            validate_fallbacks(fallback_val, &main_supply, available_backends, errors);
        }
    }

    backend
}

fn validate_fallbacks(
    raw: &Value,
    expected_supply: &str,
    available_backends: &BTreeSet<String>,
    errors: &mut Vec<String>,
) {
    let Some(seq) = raw.as_sequence() else {
        push_err(errors, "identity.yaml", "use.fallback", "must be a list");
        return;
    };
    for entry in seq {
        let Some(map) = check_allowed_keys(
            entry,
            "identity.yaml",
            "use.fallback",
            RULES_V1.fallback_keys,
            errors,
        ) else {
            continue;
        };
        let backend = validate_required_non_empty_text(map, "backend", errors);
        if !backend.is_empty() && !available_backends.contains(&backend) {
            push_err(
                errors,
                "identity.yaml",
                "use.fallback.backend",
                "unknown or unconfigured backend",
            );
        }
        let has_model = get_field(map, "model").is_some_and(|v| !matches!(v, Value::Null));
        let has_line = get_field(map, "line").is_some_and(|v| !matches!(v, Value::Null));
        if !has_model && !has_line {
            push_err(
                errors,
                "identity.yaml",
                "use.fallback",
                "requires model or line",
            );
        }
        if let Some(line_val) = get_field(map, "line") {
            if !matches!(line_val, Value::Null) {
                match line_val.as_str().map(str::trim) {
                    Some(s) if is_valid_line_slug(s) => {}
                    _ => push_err(
                        errors,
                        "identity.yaml",
                        "use.fallback.line",
                        "invalid line slug",
                    ),
                }
            }
        }
        if let Some(model_val) = get_field(map, "model") {
            if !matches!(model_val, Value::Null) {
                match model_val.as_str().map(str::trim) {
                    Some(s) if !s.is_empty() => {}
                    _ => push_err(
                        errors,
                        "identity.yaml",
                        "use.fallback.model",
                        "must not be empty",
                    ),
                }
            }
        }
        if let Some(effort_val) = get_field(map, "effort") {
            if !matches!(effort_val, Value::Null) {
                match effort_val.as_str().map(str::trim) {
                    Some(s) if RULES_V1.effort_levels.contains(&s) => {}
                    _ => push_err(
                        errors,
                        "identity.yaml",
                        "use.fallback.effort",
                        "unsupported level",
                    ),
                }
            }
        }
        if let Some(supply_val) = get_field(map, "supply") {
            if !matches!(supply_val, Value::Null) {
                match supply_val.as_str().map(str::trim) {
                    Some(s) if RULES_V1.supplies.contains(&s) && s == expected_supply => {}
                    _ => push_err(
                        errors,
                        "identity.yaml",
                        "use.fallback.supply",
                        "must match main supply",
                    ),
                }
            }
        }
    }
}

fn validate_budget(map: &Mapping, errors: &mut Vec<String>) {
    let Some(raw) = get_field(map, "budget") else {
        push_err(errors, "identity.yaml", "budget", "is required");
        return;
    };
    if matches!(raw, Value::Null) {
        push_err(errors, "identity.yaml", "budget", "is required");
        return;
    }
    let Some(budget_map) =
        check_allowed_keys(raw, "identity.yaml", "budget", RULES_V1.budget_keys, errors)
    else {
        return;
    };
    match get_field(budget_map, "monthly_usd") {
        Some(v) if is_finite_number(v, false, 0.0, 1_000_000.0) => {}
        _ => push_err(
            errors,
            "identity.yaml",
            "budget.monthly_usd",
            "must be a valid non-negative amount",
        ),
    }
    if let Some(wake) = get_field(budget_map, "wake_minutes") {
        let valid = matches!(wake, Value::Null)
            || wake.as_str().map(|s| s == "unlimited").unwrap_or(false)
            || is_finite_number(wake, true, 0.0, 1440.0);
        if !valid {
            push_err(
                errors,
                "identity.yaml",
                "budget.wake_minutes",
                "must be unlimited or positive minutes up to 1440",
            );
        }
    }
    for key in [
        "idle_minutes",
        "progress_check_minutes",
        "progress_idle_minutes",
        "progress_nudge_grace_minutes",
        "progress_command_minutes",
    ] {
        if let Some(val) = get_field(budget_map, key) {
            if !matches!(val, Value::Null) && !is_finite_number(val, true, 0.0, 1440.0) {
                push_err(
                    errors,
                    "identity.yaml",
                    "budget",
                    "invalid positive duration",
                );
            }
        }
    }
    if let Some(val) = get_field(budget_map, "unpriced_wake_usd") {
        if !matches!(val, Value::Null) && !is_finite_number(val, false, 0.0, 1000.0) {
            push_err(
                errors,
                "identity.yaml",
                "budget.unpriced_wake_usd",
                "invalid amount",
            );
        }
    }
}

fn validate_caps(raw: &Value, errors: &mut Vec<String>) {
    let Some(caps_map) =
        check_allowed_keys(raw, "identity.yaml", "caps", RULES_V1.caps_keys, errors)
    else {
        return;
    };
    for (key, low, high) in [
        ("sends_per_wake", 1i64, 1000i64),
        ("sends_per_hour", 1, 10_000),
        // Existing employee profiles use zero to disable the per-thread cap.
        ("thread_turns", 0, 1000),
        ("nudges_per_day", 0, 1000),
        ("failed_wakes", 1, 100),
        ("teams_posts_per_day", 1, 1000),
        ("teams_replies_per_thread_per_hour", 1, 1000),
        ("teams_mentions_per_message", 1, 1000),
    ] {
        if let Some(val) = get_field(caps_map, key) {
            if !matches!(val, Value::Null) && !is_whole_number_in_range(val, low, high) {
                push_err(
                    errors,
                    "identity.yaml",
                    "caps",
                    "invalid whole number limit",
                );
            }
        }
    }
    if let Some(val) = get_field(caps_map, "nudge_minutes") {
        if !matches!(val, Value::Null) && !is_finite_number(val, true, 0.0, 10_080.0) {
            push_err(
                errors,
                "identity.yaml",
                "caps.nudge_minutes",
                "invalid minutes",
            );
        }
    }
}

fn validate_person(raw: &Value, where_field: &str, errors: &mut Vec<String>) -> Option<String> {
    let map = check_allowed_keys(
        raw,
        "identity.yaml",
        where_field,
        RULES_V1.person_keys,
        errors,
    )?;
    let address = match get_field(map, "address") {
        None | Some(Value::Null) => {
            push_err(errors, "identity.yaml", where_field, "address is required");
            String::new()
        }
        Some(val) => match val.as_str() {
            Some(s) => {
                let norm = s.trim().to_ascii_lowercase();
                if is_valid_address(&norm) {
                    norm
                } else {
                    push_err(
                        errors,
                        "identity.yaml",
                        where_field,
                        "invalid mailbox address",
                    );
                    String::new()
                }
            }
            None => {
                push_err(errors, "identity.yaml", where_field, "address must be text");
                String::new()
            }
        },
    };
    if let Some(kind) = get_field(map, "kind") {
        if !matches!(kind, Value::Null) {
            match kind.as_str().map(str::trim) {
                Some(k) if RULES_V1.person_kinds.contains(&k) => {}
                _ => push_err(errors, "identity.yaml", where_field, "invalid person kind"),
            }
        }
    }
    if let Some(te) = get_field(map, "teams_enabled") {
        if !matches!(te, Value::Bool(_)) {
            push_err(
                errors,
                "identity.yaml",
                where_field,
                "teams_enabled must be boolean",
            );
        }
    }
    for key in ["name", "title", "department", "directory_id"] {
        if let Some(val) = get_field(map, key) {
            if !matches!(val, Value::Null | Value::String(_)) {
                push_err(errors, "identity.yaml", where_field, "text field invalid");
            }
        }
    }
    if address.is_empty() {
        None
    } else {
        Some(address)
    }
}

fn validate_people_list(
    raw: &Value,
    group_field: &str,
    self_address: &str,
    trusted_senders: &mut BTreeSet<String>,
    errors: &mut Vec<String>,
) {
    if matches!(raw, Value::Null) {
        return;
    }
    let Some(seq) = raw.as_sequence() else {
        push_err(errors, "identity.yaml", group_field, "must be a list");
        return;
    };
    let mut group_seen = BTreeSet::new();
    for item in seq {
        if let Some(addr) = validate_person(item, group_field, errors) {
            if !group_seen.insert(addr.clone()) {
                push_err(
                    errors,
                    "identity.yaml",
                    group_field,
                    "duplicate person address",
                );
                continue;
            }
            if !self_address.is_empty() && addr == self_address {
                push_err(
                    errors,
                    "identity.yaml",
                    group_field,
                    "self address must not appear in people",
                );
                continue;
            }
            trusted_senders.insert(addr);
        }
    }
}

fn validate_channels(raw: &Value, errors: &mut Vec<String>) {
    if matches!(raw, Value::Null) {
        return;
    }
    let Some(seq) = raw.as_sequence() else {
        push_err(errors, "identity.yaml", "channels", "must be a list");
        return;
    };
    for item in seq {
        let Some(map) = item.as_mapping() else {
            push_err(
                errors,
                "identity.yaml",
                "channels",
                "entry must be a mapping",
            );
            continue;
        };
        let Some(kind) = get_field(map, "kind").and_then(Value::as_str) else {
            push_err(
                errors,
                "identity.yaml",
                "channels",
                "kind is required and must be valid",
            );
            continue;
        };
        if !RULES_V1.channel_kinds.contains(&kind) {
            push_err(errors, "identity.yaml", "channels", "unsupported kind");
            continue;
        }
        let has_team = get_field(map, "team_id").is_some_and(|v| !matches!(v, Value::Null));
        let has_channel = get_field(map, "channel_id").is_some_and(|v| !matches!(v, Value::Null));
        if kind == "graph-channel" && (has_team != has_channel) {
            push_err(
                errors,
                "identity.yaml",
                "channels",
                "team_id and channel_id must be paired",
            );
        }
        for (k, v) in map.iter() {
            let Some(opt_name) = k.as_str() else {
                push_err(errors, "identity.yaml", "channels", "option name invalid");
                continue;
            };
            if opt_name == "kind" {
                continue;
            }
            if opt_name.is_empty() {
                push_err(errors, "identity.yaml", "channels", "option name empty");
                continue;
            }
            if kind == "graph-channel" && (opt_name == "team_id" || opt_name == "channel_id") {
                if !v.as_str().map(is_valid_graph_id).unwrap_or(false) {
                    push_err(
                        errors,
                        "identity.yaml",
                        "channels",
                        "invalid Graph identifier",
                    );
                }
                continue;
            }
            if kind == "graph-channel"
                && matches!(opt_name, "targets" | "subscribed_targets" | "post_targets")
            {
                validate_channel_targets(v, errors);
                continue;
            }
            if !matches!(v, Value::Bool(_) | Value::String(_) | Value::Number(_)) {
                push_err(
                    errors,
                    "identity.yaml",
                    "channels",
                    "option value must be scalar",
                );
            }
        }
    }
}

fn validate_channel_targets(raw: &Value, errors: &mut Vec<String>) {
    let seq = match raw {
        Value::Sequence(list) => list,
        Value::String(s) => {
            let Ok(parsed) = serde_json::from_str::<serde_json::Value>(s) else {
                push_err(errors, "identity.yaml", "channels", "invalid targets json");
                return;
            };
            let Some(arr) = parsed.as_array() else {
                push_err(
                    errors,
                    "identity.yaml",
                    "channels",
                    "targets must be a list",
                );
                return;
            };
            for item in arr {
                let Some(obj) = item.as_object() else {
                    push_err(
                        errors,
                        "identity.yaml",
                        "channels",
                        "target item must be an object",
                    );
                    continue;
                };
                for k in obj.keys() {
                    if k != "team_id" && k != "channel_id" {
                        push_err(errors, "identity.yaml", "channels", "unknown target key");
                    }
                }
                let ok_t = obj
                    .get("team_id")
                    .and_then(|v| v.as_str())
                    .is_some_and(is_valid_graph_id);
                let ok_c = obj
                    .get("channel_id")
                    .and_then(|v| v.as_str())
                    .is_some_and(is_valid_graph_id);
                if !ok_t || !ok_c {
                    push_err(
                        errors,
                        "identity.yaml",
                        "channels",
                        "target requires valid team_id and channel_id",
                    );
                }
            }
            return;
        }
        _ => {
            push_err(
                errors,
                "identity.yaml",
                "channels",
                "targets must be a list",
            );
            return;
        }
    };
    for item in seq {
        let Some(m) = check_allowed_keys(
            item,
            "identity.yaml",
            "channels",
            &["team_id", "channel_id"],
            errors,
        ) else {
            continue;
        };
        let ok_t = get_field(m, "team_id")
            .and_then(Value::as_str)
            .is_some_and(is_valid_graph_id);
        let ok_c = get_field(m, "channel_id")
            .and_then(Value::as_str)
            .is_some_and(is_valid_graph_id);
        if !ok_t || !ok_c {
            push_err(
                errors,
                "identity.yaml",
                "channels",
                "target requires valid team_id and channel_id",
            );
        }
    }
}

fn validate_request_channel(raw: &Value, errors: &mut Vec<String>) {
    let Some(m) = check_allowed_keys(
        raw,
        "identity.yaml",
        "teams_request_channel",
        &["team_id", "channel_id"],
        errors,
    ) else {
        return;
    };
    let ok_t = get_field(m, "team_id")
        .and_then(Value::as_str)
        .is_some_and(is_valid_graph_id);
    let ok_c = get_field(m, "channel_id")
        .and_then(Value::as_str)
        .is_some_and(is_valid_graph_id);
    if !ok_t || !ok_c {
        push_err(
            errors,
            "identity.yaml",
            "teams_request_channel",
            "invalid team_id or channel_id",
        );
    }
}

fn validate_text_list(raw: &Value, field: &str, errors: &mut Vec<String>) {
    if matches!(raw, Value::Null) {
        return;
    }
    let Some(seq) = raw.as_sequence() else {
        push_err(errors, "identity.yaml", field, "must be a list of text");
        return;
    };
    for item in seq {
        if !item.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false) {
            push_err(
                errors,
                "identity.yaml",
                field,
                "entry must be non-empty text",
            );
        }
    }
}

fn validate_domain_list(raw: &Value, field: &str, errors: &mut Vec<String>) {
    if matches!(raw, Value::Null) {
        return;
    }
    let Some(seq) = raw.as_sequence() else {
        push_err(errors, "identity.yaml", field, "must be a list of domains");
        return;
    };
    for item in seq {
        let ok = item
            .as_str()
            .map(|s| is_valid_domain(&s.trim().to_ascii_lowercase()))
            .unwrap_or(false);
        if !ok {
            push_err(errors, "identity.yaml", field, "invalid domain entry");
        }
    }
}

fn validate_passkey_sites(raw: &Value, errors: &mut Vec<String>) {
    if matches!(raw, Value::Null) {
        return;
    }
    let Some(seq) = raw.as_sequence() else {
        push_err(
            errors,
            "identity.yaml",
            "passkey_sites",
            "must be a list of host names",
        );
        return;
    };
    for item in seq {
        let ok = item
            .as_str()
            .map(|s| {
                let s = s.trim();
                is_valid_domain(s) && s.len() <= 56
            })
            .unwrap_or(false);
        if !ok {
            push_err(
                errors,
                "identity.yaml",
                "passkey_sites",
                "invalid host name",
            );
        }
    }
}

fn is_valid_slug(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_valid_line_slug(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
}

fn is_valid_safe_item_name(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|&b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'_' || b == b'-'
        })
}

fn is_valid_address(s: &str) -> bool {
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.contains('@') {
        return false;
    }
    let lbytes = local.as_bytes();
    if !(lbytes[0].is_ascii_lowercase() || lbytes[0].is_ascii_digit()) {
        return false;
    }
    if !lbytes.iter().all(|&b| {
        b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'+' | b'-')
    }) {
        return false;
    }
    is_valid_domain(domain)
}

fn is_valid_domain(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    for label in s.split('.') {
        let b = label.as_bytes();
        if b.is_empty() {
            return false;
        }
        let first_ok = b[0].is_ascii_lowercase() || b[0].is_ascii_digit();
        let last_ok = b[b.len() - 1].is_ascii_lowercase() || b[b.len() - 1].is_ascii_digit();
        if !first_ok || !last_ok {
            return false;
        }
        if !b
            .iter()
            .all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return false;
        }
    }
    true
}

fn is_valid_graph_id(raw: &str) -> bool {
    let s = raw.trim();
    !s.is_empty()
        && s.len() <= 512
        && !s.contains('/')
        && !s.contains("..")
        && !s.chars().any(|c| c.is_whitespace() || (c as u32) < 32)
}

fn is_finite_number(val: &Value, strictly_positive: bool, low: f64, high: f64) -> bool {
    let Some(num) = val.as_f64() else {
        return false;
    };
    if !num.is_finite() || num < low || num > high {
        return false;
    }
    if strictly_positive && num <= 0.0 {
        return false;
    }
    true
}

fn is_whole_number_in_range(val: &Value, low: i64, high: i64) -> bool {
    let Some(num) = val.as_i64() else {
        return false;
    };
    num >= low && num <= high
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    struct TempHome {
        path: PathBuf,
        _temp: tempfile::TempDir,
    }
    impl TempHome {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            Self {
                path: temp.path().to_owned(),
                _temp: temp,
            }
        }
        fn write(&self, name: &str, content: &str) {
            fs::write(self.path.join(name), content).expect("write fixture");
        }
    }

    fn base_identity_yaml() -> &'static str {
        r#"
address: Nova.Dev@example.com
name: Nova Dev
title: Software Engineer
department: Engineering
role: developer
use:
  backend: codex
  line: gpt-6-nova
  key: model.api_key
  effort: high
  supply: key
superior:
  address: Lead.One@example.com
  name: Lead One
principals:
  - address: Owner.One@example.com
    name: Owner One
    kind: human
subordinates:
  - address: Junior.One@example.com
    name: Junior One
colleagues:
  - address: Peer.One@example.com
    name: Peer One
budget:
  monthly_usd: 15.0
channels:
  - kind: local
    office: /tmp/fictional-post-office
  - kind: graph-mail
    tenant: tenant-example
    client_id: client-example
  - kind: graph-channel
    team_id: team-example
    channel_id: chan-example
internal_domains:
  - example.com
"#
    }

    #[test]
    fn thread_turns_accepts_the_legacy_disabled_value_only_for_that_limit() {
        let home = TempHome::new();
        for (setting, valid) in [
            ("thread_turns: 0", true),
            ("thread_turns: 12", true),
            ("thread_turns: 1000", true),
            ("thread_turns: -1", false),
            ("thread_turns: 1001", false),
            ("thread_turns: 0.5", false),
            ("sends_per_wake: 0", false),
        ] {
            let yaml = format!("{}\ncaps:\n  {setting}\n", base_identity_yaml());
            home.write("identity.yaml", &yaml);
            assert_eq!(Identity::load(&home.path).is_ok(), valid, "{setting}");
        }
    }

    #[test]
    fn loads_valid_identity_with_default_machine_and_checks_trust_scope() {
        let home = TempHome::new();
        home.write("identity.yaml", base_identity_yaml());

        let loaded = Identity::load(&home.path).expect("valid identity should load");
        assert_eq!(loaded.id(), "nova.dev");
        assert_eq!(loaded.role(), "developer");
        assert_eq!(loaded.backend(), "codex");

        // Trusted lists match case-insensitively with trimmed outer whitespace.
        assert!(loaded.trusted("owner.one@example.com"));
        assert!(loaded.trusted("  LEAD.ONE@EXAMPLE.COM "));
        assert!(loaded.trusted("junior.one@example.com"));
        assert!(loaded.trusted("peer.one@example.com"));

        // Self, unlisted same-domain, external senders, and malformed strings are refused.
        assert!(!loaded.trusted("nova.dev@example.com"));
        assert!(!loaded.trusted("unlisted@example.com"));
        assert!(!loaded.trusted("stranger@outside.example"));
        assert!(!loaded.trusted("Owner One <owner.one@example.com>"));
        assert!(!loaded.trusted(""));
    }

    #[test]
    fn loads_custom_backend_from_machine_yaml_and_rejects_invalid_machine() {
        let home = TempHome::new();
        let yaml = base_identity_yaml().replace("backend: codex", "backend: custom-acp");
        home.write("identity.yaml", &yaml);
        home.write(
            "machine.yaml",
            r#"
sandbox: bwrap
backends:
  custom-acp:
    argv:
      - /usr/bin/custom-acp
      - --stdio
    effort_option: reasoning_effort
"#,
        );

        let loaded = Identity::load(&home.path).expect("custom backend should validate");
        assert_eq!(loaded.backend(), "custom-acp");

        // Missing argv on an un-built-in backend must fail cleanly without leaking path.
        home.write(
            "machine.yaml",
            r#"
backends:
  custom-acp:
    effort_option: reasoning_effort
"#,
        );
        let err = Identity::load(&home.path).expect_err("custom backend without argv must fail");
        let msg = err.to_string();
        assert!(msg.contains("machine.yaml"), "msg={msg}");
        assert!(msg.contains("backends"), "msg={msg}");
        assert!(!msg.contains(&home.path.display().to_string()), "msg={msg}");
    }

    #[test]
    fn rejects_missing_invalid_fields_and_redacts_yaml_values_and_paths() {
        let home = TempHome::new();

        // 1. Missing identity.yaml
        let err = Identity::load(&home.path).expect_err("missing file must fail");
        let msg = err.to_string();
        assert!(msg.contains("identity.yaml"));
        assert!(!msg.contains(&home.path.display().to_string()));

        // 2. Invalid role, unknown channel, unknown backend, self in colleagues, unknown key.
        let secret_marker = "SECRET-SENTINEL-TOKEN-DO-NOT-ECHO";
        home.write(
            "identity.yaml",
            &format!(
                r#"
address: test.bot@example.com
name: {secret_marker}
role: Invalid_Role!
use:
  backend: nonexistent-backend
  line: BadLine
budget:
  monthly_usd: 10.0
channels:
  - kind: slack
colleagues:
  - address: test.bot@example.com
unexpected_field: {secret_marker}
"#
            ),
        );
        let err = Identity::load(&home.path).expect_err("invalid fields must fail");
        let msg = err.to_string();
        assert!(msg.contains("identity.yaml: field role"), "msg={msg}");
        assert!(
            msg.contains("identity.yaml: field use.backend"),
            "msg={msg}"
        );
        assert!(msg.contains("identity.yaml: field channels"), "msg={msg}");
        assert!(msg.contains("identity.yaml: field colleagues"), "msg={msg}");
        assert!(
            !msg.contains(secret_marker),
            "must not echo YAML content: {msg}"
        );
        assert!(
            !msg.contains(&home.path.display().to_string()),
            "must not echo private path: {msg}"
        );
    }

    #[test]
    fn rejects_export_log_dir_inside_home_and_unpaired_graph_channel() {
        let home = TempHome::new();
        home.write(
            "identity.yaml",
            r#"
address: graph.bot@example.com
name: Graph Bot
role: ops-engineer
use:
  backend: claude
  line: ops-line
budget:
  monthly_usd: 5.0
channels:
  - kind: graph-channel
    team_id: team-only
"#,
        );
        let inside = home.path.join("logs");
        home.write(
            "machine.yaml",
            &format!("export_log_dir: {}\n", inside.display()),
        );
        let err = Identity::load(&home.path).expect_err("must reject invalid home log & channel");
        let msg = err.to_string();
        assert!(
            msg.contains("machine.yaml: field export_log_dir"),
            "msg={msg}"
        );
        assert!(msg.contains("identity.yaml: field channels"), "msg={msg}");
        assert!(!msg.contains(&inside.display().to_string()), "msg={msg}");
    }
}
