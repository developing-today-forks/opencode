//! The per-payload tolerance policy (opencode#2770, decided 2026-11-29): additive list fields a
//! leaner server may omit decode as empty, the way the TS core consumers already guard with
//! `Schema.is`. Identity and core routing fields stay required. The oracle is the recorded lean
//! payload shapes from the issue: the F.7 parity fixture's `config.updated` with `data: {}` and
//! provider payloads without `models`.

use opencode_api_types::types::{ConfigUpdatedData, ProviderInfoWithModels};

#[test]
fn config_updated_data_tolerates_missing_sections() {
    let data: ConfigUpdatedData = serde_json::from_value(serde_json::json!({})).unwrap();
    assert!(data.sections.is_empty());
}

#[test]
fn config_updated_data_still_reads_present_sections() {
    let data: ConfigUpdatedData =
        serde_json::from_value(serde_json::json!({ "sections": ["a", "b"] })).unwrap();
    assert_eq!(data.sections, ["a", "b"]);
}

#[test]
fn provider_info_tolerates_missing_models() {
    let info: ProviderInfoWithModels = serde_json::from_value(serde_json::json!({
        "id": "prov",
        "name": "Prov",
        "activation": "auto",
        "package": "pkg",
    }))
    .unwrap();
    assert!(info.models.is_empty());
}

#[test]
fn provider_info_stays_strict_on_identity_and_routing() {
    // No `id`: an identity field, an error rather than a default.
    assert!(
        serde_json::from_value::<ProviderInfoWithModels>(serde_json::json!({
            "name": "Prov",
            "activation": "auto",
            "package": "pkg",
        }))
        .is_err()
    );
    // No `activation`: a core routing field, an error rather than a default.
    assert!(
        serde_json::from_value::<ProviderInfoWithModels>(serde_json::json!({
            "id": "prov",
            "name": "Prov",
            "package": "pkg",
        }))
        .is_err()
    );
}
