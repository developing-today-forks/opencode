//! The per-payload tolerance policy (opencode#2770, decided 2026-11-29): additive list fields a
//! leaner server may omit decode as empty, the way the TS core consumers already guard with
//! `Schema.is`. Identity and core routing fields stay required. The oracle is the recorded lean
//! payload shapes from the issue: the F.7 parity fixture's `config.updated` with `data: {}` and
//! provider payloads without `models`.

use opencode_api_types::types::{
    ConfigUpdatedData, ProviderInfoWithModels, RouteAttemptTargetTotal, SessionInfo, SessionListOutput,
    SessionUsageUpdated,
};

// Oracle: literal public wire contract from #3211. Unknown totals are null,
// known subtotals/counts survive decoding, and explicit zero is still numeric.
fn cost_cases() -> [(serde_json::Value, serde_json::Value, u64); 4] {
    // JSON literals follow the JS wire representation: integral zero, not the
    // serde_json-specific distinction between Number(0.0) and Number(0).
    [
        (serde_json::Value::Null, serde_json::json!(0), 1),
        (serde_json::Value::Null, serde_json::json!(0.25), 1),
        (serde_json::json!(0), serde_json::json!(0), 0),
        (serde_json::json!(0.25), serde_json::json!(0.25), 0),
    ]
}

fn tokens() -> serde_json::Value {
    serde_json::json!({"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}})
}

#[test]
fn session_get_and_list_deserialize_nullable_authoritative_cost() {
    for (cost, known, unknown) in cost_cases() {
        let authority = serde_json::json!({
            "cost": cost, "knownCost": known, "unknownCostRequests": unknown,
            "cacheSavings": 0, "tokens": tokens(),
        });
        let payload = serde_json::json!({
            "id": "ses_cost", "projectID": "proj_cost", "cost": 0,
            "costAuthoritative": authority, "tokens": tokens(),
            "time": {"created": 0, "updated": 0}, "location": {"directory": "/project"},
        });
        let session: SessionInfo = serde_json::from_value(payload.clone()).expect("nullable session get cost");
        assert_eq!(serde_json::to_value(session).unwrap()["costAuthoritative"], authority);
        let list: SessionListOutput = serde_json::from_value(serde_json::json!({
            "data": [payload], "cursor": {},
        }))
        .expect("nullable session list cost");
        assert_eq!(list.data.len(), 1);
        assert_eq!(serde_json::to_value(&list.data[0]).unwrap()["costAuthoritative"], authority);
    }
}

#[test]
fn live_usage_event_deserializes_nullable_authoritative_cost() {
    for (cost, known, unknown) in cost_cases() {
        let authority = serde_json::json!({
            "cost": cost, "knownCost": known, "unknownCostRequests": unknown,
            "cacheSavings": 0, "tokens": tokens(),
        });
        let event: SessionUsageUpdated = serde_json::from_value(serde_json::json!({
            "id": "evt_cost", "created": 0, "type": "session.usage.updated",
            "data": {"sessionID": "ses_cost", "cost": 0, "tokens": tokens(), "costAuthoritative": authority},
        }))
        .expect("nullable live usage cost");
        assert_eq!(serde_json::to_value(event).unwrap()["data"]["costAuthoritative"], authority);
    }
}

#[test]
fn route_stats_deserializes_nullable_total_and_retains_unknown_count() {
    for (cost, known, unknown) in cost_cases() {
        let total: RouteAttemptTargetTotal = serde_json::from_value(serde_json::json!({
            "providerID": "test", "modelID": "m", "attempts": 1,
            "avgFirstTokenMs": null, "avgTokensPerSecond": null, "successes": 1,
            "failures": 0, "policyRejections": 0, "timeouts": 0,
            "tokensInput": 0, "tokensOutput": 0, "tokensReasoning": 0,
            "tokensCacheRead": 0, "tokensCacheWrite": 0,
            "costUsd": cost, "knownCostUsd": known, "unknownCostRequests": unknown,
            "cacheSavingsUsd": 0, "sessions": 1, "first": 0, "last": 1,
            "lastSuccess": 0, "lastFailure": null,
        }))
        .expect("nullable route stats total");
        let encoded = serde_json::to_value(total).unwrap();
        assert_eq!(encoded["costUsd"], cost);
        assert_eq!(encoded["knownCostUsd"], serde_json::json!(known));
        assert_eq!(encoded["unknownCostRequests"], serde_json::json!(unknown));
    }
}

#[test]
fn config_updated_data_tolerates_missing_sections() {
    let data: ConfigUpdatedData = serde_json::from_value(serde_json::json!({})).unwrap();
    assert!(data.sections.is_empty());
}

#[test]
fn config_updated_data_still_reads_present_sections() {
    let data: ConfigUpdatedData = serde_json::from_value(serde_json::json!({ "sections": ["a", "b"] })).unwrap();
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
