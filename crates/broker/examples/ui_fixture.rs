//! Synthetic recovery-only vault for local UI tests. Never use real credentials here.
fn main() {
    let vault = vault::Vault::generate().unwrap();
    let mut file = vault::VaultFile::new([9; 32]);
    let (slot, recovery) = vault.add_recovery_slot().unwrap();
    file.slots.push(slot);
    let mut cfg = llm::ProviderConfig::new(
        llm::ProviderKind::OpenAi,
        std::env::args().nth(2).as_deref().unwrap_or("p5-main"),
    );
    cfg.base_url = std::env::args()
        .nth(1)
        .unwrap_or("http://127.0.0.1:8081/v1".into());
    cfg.context_limit = Some(
        std::env::var("WASM_AGENT_FIXTURE_CONTEXT_LIMIT")
            .ok()
            .map(|limit| limit.parse().expect("numeric fixture context limit"))
            .unwrap_or(128000)
    );
    if let Ok(max) = std::env::var("WASM_AGENT_FIXTURE_OUTPUT_LIMIT") {
        cfg.max_tokens = max.parse().expect("numeric fixture output limit");
    }
    if let Some(proxy) = std::env::args().find(|arg| arg.starts_with("--isolated-proxy=")) {
        cfg.extension_proxy = true;
        cfg.userscript_proxy = proxy.ends_with("userscript");
    }
    let isolated_plan = std::env::args().any(|arg| arg == "--isolated-plan");
    let plan_credential = isolated_plan.then(|| {
        cfg.kind = llm::ProviderKind::ChatGptPlan;
        cfg.base_url = cfg.kind.default_base_url().into();
        let credential = serde_json::json!({
            "access_token":"fake-plan-token", "expires_at": 4_102_444_800_000i64,
            "auth_kind":"callback"
        });
        serde_json::to_string(&vault.seal(
            "blob:provider/chatgpt-plan/credential", credential.to_string().as_bytes(),
        ).unwrap()).unwrap()
    });
    file.blobs.insert(
        "provider_config".into(),
        vault
            .seal("provider_config", &serde_json::to_vec(&cfg).unwrap())
            .unwrap(),
    );
    file.blobs.insert(
        "api_key".into(),
        vault.seal("api_key", if isolated_plan { b"auto" } else { b"p5-fake-api-key" }).unwrap(),
    );
    if std::env::args().any(|arg| arg == "--stale-session") {
        let registry = serde_json::json!({"active":{}, "handoffs":{}, "selectedSession":"local:deleted-session"});
        file.blobs.insert(
            "remote_registry".into(),
            vault
                .seal("remote_registry", &serde_json::to_vec(&registry).unwrap())
                .unwrap(),
        );
    }
    if std::env::args().any(|arg| arg == "--legacy-acp") {
        let origin = cfg.base_url.trim_end_matches("/v1");
        for (label, endpoint, secret) in [
            ("remote_goose", "/acp/one", "test-acp-one"),
            ("acp_delegate", "/acp/two", "test-acp-two"),
        ] {
            let profile = serde_json::json!({
                "enabled":true,"endpoint":format!("{origin}{endpoint}"),"cwd":"/test","secret":secret
            });
            file.blobs.insert(
                label.into(),
                vault
                    .seal(label, &serde_json::to_vec(&profile).unwrap())
                    .unwrap(),
            );
        }
    }
    if let Some(names) =
        std::env::args().find_map(|arg| arg.strip_prefix("--mock-acp=").map(String::from))
    {
        let origin = cfg.base_url.trim_end_matches("/v1");
        let connection = if std::env::args().any(|arg| arg == "--userscript") { "userscript" } else { "direct" };
        let servers = names
            .split(',')
            .enumerate()
            .map(|(i, name)| {
                serde_json::json!({
                    "id":format!("mock-{i}"),"name":name,
                    "profile":{"enabled":true,"connection":connection,"endpoint":format!("{origin}/acp/{i}"),
                               "cwd":"/test","secret":format!("test-acp-{i}")}
                })
            })
            .collect::<Vec<_>>();
        let catalog = serde_json::json!({"selected":"mock-0","servers":servers});
        file.blobs.insert(
            "acp_servers".into(),
            vault
                .seal("acp_servers", &serde_json::to_vec(&catalog).unwrap())
                .unwrap(),
        );
    }
    // Coupled imported copy: still carries the one-time backup slot, so
    // settings must offer one-click decoupling. --backup-slot
    let backup_code = if std::env::args().any(|arg| arg == "--backup-slot") {
        let key = vault::RecoveryKey::generate().unwrap();
        file.slots
            .push(vault.add_recovery_slot_with_key(&key, b"backup").unwrap());
        Some(key.to_display().to_string())
    } else {
        None
    };

    // --routes: three saved profiles on distinct endpoints/kinds plus
    // task-type routing (high -> strong, low/fallback -> cheap), so UI
    // tests can prove cross-provider routing without real credentials.
    if std::env::args().any(|arg| arg == "--routes") {
        let origin = cfg.base_url.trim_end_matches("/v1").to_owned();
        let mut strong = llm::ProviderConfig::new(llm::ProviderKind::OpenRouter, "strong-model");
        strong.base_url = format!("{origin}/strong/v1");
        strong.context_limit = Some(128000);
        let mut cheap = llm::ProviderConfig::new(llm::ProviderKind::OpenAi, "cheap-model");
        cheap.base_url = format!("{origin}/cheap/v1");
        cheap.context_limit = Some(128000);
        let mut decision = llm::ProviderConfig::new(llm::ProviderKind::OpenAi, "decision-model");
        decision.base_url = format!("{origin}/decision/systemone");
        let entries = [
            ("default", "Main", cfg.clone(), "p5-fake-api-key"),
            ("strong", "Strong", strong, "strong-fake-key"),
            ("cheap", "Cheap", cheap, "cheap-fake-key"),
            ("decision", "Decision", decision, "decision-fake-key"),
        ];
        for (id, _name, profile_cfg, key) in &entries {
            file.blobs.insert(
                format!("provider/{id}/config"),
                vault
                    .seal(
                        &format!("provider/{id}/config"),
                        &serde_json::to_vec(profile_cfg).unwrap(),
                    )
                    .unwrap(),
            );
            file.blobs.insert(
                format!("provider/{id}/key"),
                vault
                    .seal(&format!("provider/{id}/key"), key.as_bytes())
                    .unwrap(),
            );
        }
        let index = serde_json::json!({
            "active": "default",
            "default": "default",
            "entries": entries.iter().map(|(id, name, _, _)| {
                serde_json::json!({"id": id, "name": name})
            }).collect::<Vec<_>>(),
        });
        file.blobs.insert(
            "provider/index".into(),
            vault
                .seal("provider/index", &serde_json::to_vec(&index).unwrap())
                .unwrap(),
        );
        let routes = serde_json::json!({
            "candidates": [
                {"profile":"strong","model":"strong-model","capabilities":{"toolCalling":true,"reasoning":true,"contextTokens":128000},"ratings":{"general":4,"coding":5,"reasoning":5,"cost":5,"latency":4}},
                {"profile":"cheap","model":"cheap-primary","capabilities":{"toolCalling":true,"contextTokens":128000},"ratings":{"general":2,"coding":2,"reasoning":1,"cost":1,"latency":1}},
                {"profile":"cheap","model":"cheap-model","capabilities":{"toolCalling":true,"contextTokens":128000},"ratings":{"general":3,"coding":3,"reasoning":2,"cost":2,"latency":2}},
            ]
        });
        file.blobs.insert(
            "model_routes".into(),
            vault
                .seal("model_routes", &serde_json::to_vec(&routes).unwrap())
                .unwrap(),
        );
        let system_one = serde_json::json!({"enabled":true,"profile":"decision","model":"decision-model"});
        file.blobs.insert("system_one".into(),vault.seal("system_one",&serde_json::to_vec(&system_one).unwrap()).unwrap());
    }
    if std::env::args().any(|arg| arg == "--locale=en") {
        let prefs = serde_json::json!({"locale": "en", "light": false, "idle_minutes": 15});
        file.blobs.insert(
            "ui_preferences".into(),
            vault
                .seal("ui_preferences", &serde_json::to_vec(&prefs).unwrap())
                .unwrap(),
        );
    }
    println!(
        "{}",
        serde_json::json!({"vault":file.to_json().unwrap(),"recovery":recovery.to_display().as_str(),"backupCode":backup_code,"planCredential":plan_credential})
    );
}
