//! Argument allowlist of the runner socket protocol, in one place.
//!
//! The runner uses it in `Runner::request`. The desktop bridge includes this
//! file through `#[path]` only in its tests, to check that every payload the
//! app sends (`desktop/tests/fixtures/rpc-contract.json`) passes both the
//! bridge validation and this allowlist. Depends only on `serde_json`.
use serde_json::Value;

/// Keys each operation accepts; `None` means unknown operation.
pub fn allowed_args(op: &str) -> Option<&'static [&'static str]> {
    Some(match op {
        // workspaceAfter is still accepted, and ignored, so a 1.3.x app can
        // connect while this runner keeps serving its sessions.
        "status" => &["workspaceAfter"],
        "orchestration_tree" => &[],
        "orchestration_detail" => &["id","after","limit"],
        "orchestration_review_result" => &["id","generation","cursor"],
        "orchestration_cancel_pending" => &["id","messageId","generation"],
        "orchestration_set" => &["id","generation","enabled","maxChildren"],
        "get_settings" => &[],
        "set_settings" => &["maxConcurrentSessions", "pulsoAutoAccess"],
        "set_provider_signals" => &["enabled"],
        // «Borrar automáticamente la salida guardada…» (historyAutoPurgeVersion 1).
        "set_history_auto_purge" => &["enabled"],
        "rename_session" => &["id", "title"],
        "native_binding" => &["id"],
        "resume_native" => &["id", "sourceId", "rows", "cols"],
        "shutdown" | "diagnostic_preview" | "telemetry" | "refresh_quotas" => &[],
        "start_codex" => &["id", "title", "kind", "cwd", "rows", "cols"],
        "codex_state" => &["id"],
        "codex_request" => &["id", "requestId"],
        "codex_resume" => &["id", "generation"],
        "codex_turn" | "codex_command" => &["id", "commandId", "turnId", "attemptId", "generation", "prompt"],
        "codex_interrupt" => &["id", "turnId", "attemptId", "generation"],
        "codex_permission" => &["id", "requestId", "generation", "decision", "nativeConfirmed"],
        "start" => &["id", "title", "kind", "rows", "cols", "cwd"],
        "input" => &["id", "data"],
        "resize" => &["id", "rows", "cols"],
        "stop" => &["id", "generation"],
        "interrupt" => &["id"],
        "purge_history" | "compact_history" => &["id", "confirmed"],
        "release" => &["id", "confirmed", "generation"],
        "events" => &["after", "limit"],
        "session_events" => &["id", "after", "limit"],
        // Start cursor of a session's last maxBytes of saved output (sessionTailVersion 1).
        "session_tail_start" => &["id", "maxBytes"],
        "history_usage" => &[],
        "terminal_live" => &["id", "after", "limit"],
        "mark_seen" => &["items"],
        _ => return None,
    })
}

/// `set_settings` values: an optional limit from 1 to 8 and an optional
/// boolean `pulsoAutoAccess` (settingsVersion 2).
pub fn settings_args(args: &Value) -> Result<(Option<u64>, Option<bool>), &'static str> {
    let limit = match args.get("maxConcurrentSessions") {
        None => None,
        Some(value) => Some(value.as_u64().filter(|n| (1..=8).contains(n)).ok_or("maxConcurrentSessions must be an integer from 1 to 8")?),
    };
    let auto = match args.get("pulsoAutoAccess") {
        None => None,
        Some(value) => Some(value.as_bool().ok_or("pulsoAutoAccess must be a boolean")?),
    };
    Ok((limit, auto))
}

/// `session_tail_start`: bounds of `maxBytes` (stored bytes). The floor is one
/// page (no saved row is larger), so the tail always holds the newest row.
pub const TAIL_MIN_BYTES: u64 = 256 * 1024;
pub const TAIL_MAX_BYTES: u64 = 16 * 1024 * 1024;
pub const TAIL_DEFAULT_BYTES: u64 = 4 * 1024 * 1024;

/// `session_tail_start` value: `maxBytes`, optional (default 4 MiB), an integer
/// from 256 KiB to 16 MiB.
pub fn session_tail_args(args: &Value) -> Result<u64, &'static str> {
    match args.get("maxBytes") {
        None => Ok(TAIL_DEFAULT_BYTES),
        Some(value) => value.as_u64().filter(|n| (TAIL_MIN_BYTES..=TAIL_MAX_BYTES).contains(n)).ok_or("maxBytes must be an integer from 262144 to 16777216"),
    }
}

/// `set_provider_signals` value: `enabled`, required and strictly boolean.
pub fn provider_signals_args(args: &Value) -> Result<bool, &'static str> {
    args.get("enabled").and_then(Value::as_bool).ok_or("enabled must be a boolean")
}

/// `set_history_auto_purge` value: the same single strict boolean `enabled`.
pub fn history_auto_purge_args(args: &Value) -> Result<bool, &'static str> {
    provider_signals_args(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn provider_signals_args_are_one_strict_boolean() {
        assert_eq!(provider_signals_args(&json!({"enabled":false})), Ok(false));
        for bad in [json!({}), json!({"enabled":1}), json!({"enabled":"true"}), json!({"enabled":null})] { assert!(provider_signals_args(&bad).is_err(), "{bad}"); }
        assert_eq!(allowed_args("set_provider_signals"), Some(&["enabled"][..]));
    }
    #[test]
    fn history_auto_purge_args_are_one_strict_boolean() {
        assert_eq!(history_auto_purge_args(&json!({"enabled":true})), Ok(true));
        for bad in [json!({}), json!({"enabled":0}), json!({"enabled":"false"}), json!({"enabled":null})] { assert!(history_auto_purge_args(&bad).is_err(), "{bad}"); }
        assert_eq!(allowed_args("set_history_auto_purge"), Some(&["enabled"][..]));
    }
    #[test]
    fn session_tail_args_are_optional_and_bounded() {
        assert_eq!(session_tail_args(&json!({"id":"s"})), Ok(4 * 1024 * 1024));
        assert_eq!(session_tail_args(&json!({"maxBytes":262144})), Ok(262144));
        assert_eq!(session_tail_args(&json!({"maxBytes":16777216})), Ok(16777216));
        for bad in [json!({"maxBytes":262143}), json!({"maxBytes":16777217}), json!({"maxBytes":"4194304"}), json!({"maxBytes":-1}), json!({"maxBytes":1.5}), json!({"maxBytes":null})] {
            assert!(session_tail_args(&bad).is_err(), "{bad}");
        }
        assert_eq!(allowed_args("session_tail_start"), Some(&["id", "maxBytes"][..]));
    }
    #[test]
    fn settings_args_are_optional_and_strict() {
        assert_eq!(settings_args(&json!({})), Ok((None, None)));
        assert_eq!(settings_args(&json!({"maxConcurrentSessions":8,"pulsoAutoAccess":false})), Ok((Some(8), Some(false))));
        for bad in [json!({"maxConcurrentSessions":0}), json!({"maxConcurrentSessions":"2"}), json!({"pulsoAutoAccess":1}), json!({"pulsoAutoAccess":null})] {
            assert!(settings_args(&bad).is_err(), "{bad}");
        }
        assert!(allowed_args("register_project").is_none());
        assert!(allowed_args("set_settings").unwrap().contains(&"pulsoAutoAccess"));
    }
}

// Restricted operations never enter allowed_args.
pub fn orchestration_args(args:&Value)->Result<(&str,&str,bool,usize), &'static str>{
    let id=args["id"].as_str().filter(|id|!id.is_empty() && id.len()<=64 && id.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'-')).ok_or("ID inválido")?;
    let generation=args["generation"].as_str().filter(|g|!g.is_empty() && g.len()<=128).ok_or("Generación inválida")?;
    let enabled=args["enabled"].as_bool().ok_or("enabled inválido")?;
    let max=args["maxChildren"].as_u64().filter(|n|(1..=7).contains(n)).ok_or("Cuota inválida")?;
    Ok((id,generation,enabled,max as usize))
}

pub const ORCHESTRATION_MESSAGING_VERSION:u8=1;

/// Never merge this allowlist into allowed_args or bridge_fields.
pub fn restricted_args(op:&str,args:&Value)->Result<(), &'static str>{
    let keys:&[&str]=match op{
        "orchestration_launch"=>&["provider","cwd","title","prompt","idempotencyKey"],
        "orchestration_receipt"=>&["idempotencyKey"],
        "orchestration_children"=>&[],
        "orchestration_send"=>&["sessionId","text","idempotencyKey"],
        "orchestration_wait"=>&["sessionId","afterEvent","timeoutMs"],
        "orchestration_report"=>&["turnId","status","result","idempotencyKey"],
        "orchestration_results"=>&["sessionId","after","maxBytes"],
        _=>return Err("Operación restringida desconocida"),
    };
    if args.as_object().map(|a|a.len())!=Some(keys.len()){return Err("Argumentos inválidos")}
    for &k in keys {
        if matches!(k,"after"|"afterEvent"|"timeoutMs"|"maxBytes"){
            let n=args[k].as_u64().ok_or("Se requiere entero")?;
            if !match k {"timeoutMs"=>n<=30000,"maxBytes"=>(1..=8192).contains(&n),_=>n<=9007199254740991} {return Err("Fuera de límites")}
            continue
        }
        let s=args[k].as_str().ok_or("Se requiere texto")?;
        if s.trim().is_empty() || s.contains('\0') || !match k {
            "provider"=>s=="codex",
            "prompt"=>s.len()<=16384,
            "text"|"result"=>s.len()<=8192,
            "status"=>matches!(s,"completed"|"failed"|"blocked"|"partial"|"success"),
            "turnId"=>s.len()<=256,
            "title"=>s.chars().count()<=120 && !s.chars().any(char::is_control),
            "cwd"=>s.len()<=4096 && !s.chars().any(char::is_control),
            _=>s.len()<=128,
        } {return Err("Argumento fuera de límites")}
    }
    Ok(())
}

pub const ORCHESTRATION_UI_VERSION:u8=1;
pub fn ui_args<'a>(op:&str,args:&'a Value)->Result<&'a str,&'static str>{
    let id=args["id"].as_str().filter(|id|!id.is_empty() && id.len()<=64 && id.bytes().all(|c|c.is_ascii_alphanumeric()||c==b'-')).ok_or("ID inválido")?;
    match op {
        "orchestration_detail" if args["after"].as_u64().is_some_and(|n|n<=9007199254740991)
            && args["limit"].as_u64().is_some_and(|n|(1..=32).contains(&n))=>Ok(id),
        "orchestration_review_result" if args["cursor"].as_u64().is_some_and(|n|(1..=9007199254740991).contains(&n))
            && args["generation"].as_str().is_some_and(|s|!s.trim().is_empty() && s.len()<=128 && !s.chars().any(char::is_control))=>Ok(id),
        "orchestration_cancel_pending" if ["messageId","generation"].iter().all(|&k|
            args[k].as_str().is_some_and(|s|!s.trim().is_empty() && s.len()<=128 && !s.chars().any(char::is_control)))=>Ok(id),
        _=>Err("Argumentos de orquestación inválidos"),
    }
}
