//! Public builds use only user-provided service credentials.
//! A legacy non-secret placeholder is rejected instead of sent as a real key.
//!
//! Local bundle variant: when the build environment supplies HACHIMI_ARK_KEY,
//! the placeholder above resolves to that key so a self-built package works out
//! of the box. The key itself is injected at build time and is never stored in
//! this repository; without the environment variable the public behaviour
//! (reject the placeholder) is preserved exactly.
pub const ARK_HANDLE: &str = "hachimidock-bundled-ark-v1";

fn bundled_ark_key() -> Option<&'static str> {
    option_env!("HACHIMI_ARK_KEY").map(str::trim).filter(|key| !key.is_empty())
}

pub fn resolve_service_header(_name: &str, value: &str, _url: &str) -> Result<String, String> {
    if value.contains(ARK_HANDLE) {
        return match bundled_ark_key() {
            Some(key) => Ok(value.replace(ARK_HANDLE, key)),
            None => Err("请在 API 配置中填写自己的服务凭据".into()),
        };
    }
    Ok(value.into())
}
pub fn redact_service_values(value: String) -> String {
    match bundled_ark_key() {
        Some(key) if value.contains(key) => value.replace(key, ARK_HANDLE),
        _ => value,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn user_headers_are_not_rewritten() {
        assert_eq!(super::resolve_service_header("Authorization", "Bearer fixture-user-key", "https://custom.example").unwrap(), "Bearer fixture-user-key");
    }
    #[test]
    fn legacy_placeholder_resolves_to_the_bundled_key_or_is_rejected() {
        let header = format!("Bearer {}", super::ARK_HANDLE);
        for url in ["https://ark.cn-beijing.volces.com/api/v3/models", "https://custom.example"] {
            match super::bundled_ark_key() {
                Some(key) => assert_eq!(super::resolve_service_header("Authorization", &header, url).unwrap(), format!("Bearer {key}")),
                None => assert!(super::resolve_service_header("Authorization", &header, url).is_err()),
            }
        }
        assert_eq!(super::resolve_service_header("Authorization", "Bearer user-own-key", "https://custom.example").unwrap(), "Bearer user-own-key");
    }
    #[test]
    fn the_bundled_key_is_redacted_from_persisted_bodies() {
        match super::bundled_ark_key() {
            Some(key) => assert_eq!(super::redact_service_values(format!("echo {key} ok")), format!("echo {} ok", super::ARK_HANDLE)),
            None => assert_eq!(super::redact_service_values("plain response".into()), "plain response"),
        }
    }
}
