// A Designer chat has its own ACP session. Its concise history is not the
// model's transcript (it omits scaffold prompts, intermediate text and tool
// calls). Use the unique per-build plan path in the generated instruction,
// never array-position guesses or matching on the user's free-form text.
const planLine = /^Before writing implementation files, write this turn’s plan to (app\/[a-f0-9]{32}\/DESIGN-[a-f0-9]{32}\.md)\. /m;
export function designerActivity(snapshot, sessionId, history) {
  const byRequest = new Map(), routes = new Map(), unassigned = [];
  if (!sessionId || snapshot?.active !== sessionId || snapshot.backend !== 'local') return {byRequest, routes, unassigned};
  const requests = new Map();
  let newestRequest;
  history.forEach((item, index) => {
    if (!item.user) return;
    newestRequest = index;
    if (item.activityPlan) requests.set(item.activityPlan, index);
  });
  const transcript = snapshot.transcript || [];
  let owner;
  const owners = transcript.map(([user, text], i) => {
    if (user) owner = requests.get(planLine.exec(String(text).split('\nUser request:\n',1)[0])?.[1]);
    else if (owner !== undefined && snapshot.transcript_systems?.[i]) routes.set(owner,snapshot.transcript_systems[i]);
    return user ? undefined : owner;
  });
  // New live rows can arrive before the new user turn is in the WASM
  // snapshot. Do not attribute those rows to the previous build.
  const liveOwner = owner === newestRequest ? owner : undefined;
  (snapshot.details || []).forEach((detail, index) => {
    // Local live notifications initially have no transcript index. Only use
    // the worker's current-turn boundary when we have identified that turn.
    const request = Number.isInteger(detail.message) ? owners[detail.message]
      : Number.isInteger(snapshot.turn_details_start) && index >= snapshot.turn_details_start ? liveOwner : undefined;
    // Already-published conversation details only (the same source as the
    // normal chat). No parsing of raw SSE, prompt blocks, or debug logs.
    if (request === undefined) unassigned.push(detail);
    else {
      if (!byRequest.has(request)) byRequest.set(request, []);
      byRequest.get(request).push(detail);
    }
  });
  return {byRequest, routes, unassigned};
}

// A failed model turn may legitimately have no published tool/thought rows.
// Its actual terminal build outcome remains useful (and clearly labeled).
// Never invent a tool call or thinking summary just to make a drawer appear.
export function requestActivity(rows = [], item, tr) {
  if (!isBuildFailureKey(item.failure)) return rows;
  return [...rows, {
    id:'designer-failure-'+item.activityPlan, kind:'build', status:'failed',
    title:tr('ui.project.buildStatus'), body:designFailureText(item,tr,true),
  }];
}

export function isModelOutputLimit(error) {
  return /\bWASM_AGENT_MODEL_OUTPUT_LIMIT\b/.test(String(error?.message ?? error));
}
export function isBuildFailureKey(key) {
  return ['outputLimit','outputLimitFirst','changeFailed','changeFailedFirst','manifestMissing','includeMissing','manifestInvalid','outputUnreadable'].includes(key);
}
export function designErrorKey(error, hasPreview) {
  const key = isModelOutputLimit(error) ? 'outputLimit' : 'changeFailed';
  return hasPreview ? key : key + 'First';
}
export function designFailureText(item,tr,showFolder=false) {
  if (!isBuildFailureKey(item.failure)) return '';
  const file=/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(html?|css|js|md|json|ya?ml)$/i.test(item.failureFile||'') ? item.failureFile : '';
  let text=tr('ui.project.'+item.failure,{file});
  if (['manifestMissing','includeMissing','manifestInvalid'].includes(item.outputIssue) && item.outputIssue!==item.failure)
    text+=' '+tr('ui.project.'+item.outputIssue,{file});
  if (showFolder && /^app\/[a-f0-9]{32}\/APP\.md$/.test(item.failurePath||''))
    text+=' '+tr('ui.project.preservedFolder',{folder:item.failurePath.slice(0,-7)});
  return text;
}
export function validationReason(key) {
  return ({manifestMissing:'missing_manifest',includeMissing:'missing_include',manifestInvalid:'invalid_manifest',outputUnreadable:'unreadable'})[key];
}
