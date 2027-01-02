#!/usr/bin/env bash
# Deterministic loopback fixtures only: no subscription, paid model or API key.
# A failing or timed-out scenario fails the job; continue the remaining cases
# so the artifact contains per-scenario logs/screenshots for debugging.
set -euo pipefail
cd "$(dirname "$0")/.."
export DIST="${DIST:-$PWD/app/dist-release}"
export BACKGROUND_DIST="${BACKGROUND_DIST:-$DIST}"
root="${CI_E2E_OUTPUT:-${TMPDIR:-/tmp}/wasm-agent-ci-e2e}"
mkdir -p "$root"
root="$(cd "$root" && pwd)"
failed=0
run() {
    local name="$1"; shift
    mkdir -p "$root/$name"
    echo "::group::$name"
    if OUTPUT="$root/$name" timeout --kill-after=10s 8m "$@" 2>&1 | tee "$root/$name/test.log"; then
        echo "PASS $name"
    else
        echo "::error::Failed browser regression: $name"
        failed=1
    fi
    echo '::endgroup::'
}
run locale node tools/locale-browser-e2e.cjs
run designer-partial node tools/app-designer-partial-e2e.cjs
run designer-validation node tools/app-designer-validation-e2e.cjs
run designer-startup node tools/app-designer-startup-regression-e2e.cjs
run dictation node tools/app-dictation-e2e.cjs
run app-recipe node tools/app-order-recipe-e2e.cjs
run app-sandbox node tools/app-sandbox-browser-e2e.cjs
run custom-skill node tools/custom-skill-e2e.cjs
run voice node tools/voice-provider-browser-e2e.cjs
run debug-log node tools/debug-log-e2e.cjs
run debug-multitab node tools/debug-log-multitab-e2e.cjs
run debug-userscript env COMPANION_TEST_MODE=userscript node tools/debug-companion-browser-e2e.cjs
if [[ -n "${FIREFOX_EXECUTABLE:-}" && -n "${COMPANION_XPI:-}" ]] || [[ "${CI_REQUIRE_FIREFOX:-0}" == 1 ]]; then
    run debug-firefox env COMPANION_TEST_MODE=extension COMPANION_TEST_ENGINE=firefox node tools/debug-companion-browser-e2e.cjs
else
    echo "SKIP debug-firefox (provide FIREFOX_EXECUTABLE and COMPANION_XPI; mandatory in CI)"
fi
run background-revocation node tools/background-revocation-browser-e2e.cjs
run owner-isolation env PLUGIN_TRACE_CORRELATION=1 node tools/plugin-owner-browser-e2e.cjs
run delegated-campaign env CAMPAIGN_RECOVERY=1 node tools/plugin-owner-browser-e2e.cjs
run routed-model node tools/report-routing-browser-e2e.cjs
run route-cancel env REPORT_ROUTE_CANCEL=1 node tools/report-routing-browser-e2e.cjs
run route-cancel-userscript env REPORT_ROUTE_CANCEL=1 REPORT_COMPANION=userscript node tools/report-routing-browser-e2e.cjs
run rate-limit env REPORT_429=1 node tools/report-routing-browser-e2e.cjs
run stream-interrupt env REPORT_STREAM_DROP=1 node tools/report-routing-browser-e2e.cjs
exit "$failed"
