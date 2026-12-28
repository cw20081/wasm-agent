import React from 'react';
import {isTableCandidate} from './table-report.mjs';

function Markdown({events, copyLabel, onCopy, openReport, tr}) {
  const root = {children: []}, stack = [root];
  for (const [op, value] of events) {
    const parent = stack.at(-1);
    if (op === 'open' || op === 'link') {
      const node = {tag: op === 'link' ? 'a' : value, children: [], href: op === 'link' ? value : undefined};
      parent.children.push(node); stack.push(node);
    } else if (op === 'close') { if (stack.length > 1) stack.pop(); }
    else if (op === 'text') parent.children.push(value);
    else if (op === 'code') parent.children.push({tag:'code', children:[value]});
    else if (op === 'break' || op === 'rule') parent.children.push({tag:op === 'break' ? 'br' : 'hr', children:[]});
  }
  function node(item, key) {
    if (typeof item === 'string') return item;
    const props = {key};
    if (item.tag === 'a') {
      try { const u = new URL(item.href, location.href); if (['http:', 'https:', 'mailto:'].includes(u.protocol)) {props.href=u.href; props.target='_blank'; props.rel='noopener noreferrer';} } catch {}
    }
    const element = React.createElement(item.tag, props, ...item.children.map(node));
    if (item.tag !== 'pre') return element;
    const text = item.children.map(function extract(x) { return typeof x === 'string' ? x : x.children.map(extract).join(''); }).join('');
    return <React.Fragment key={key}><button type="button" onClick={() => onCopy(text)}>{copyLabel}</button>
      {openReport && isTableCandidate(text) &&
        <button type="button" onClick={()=>openReport(text)}>{tr('ui.table.import')}</button>}
      {element}</React.Fragment>;
  }
  return <div>{root.children.map(node)}</div>;
}
function Sessions({sessions, labels, onSelect, onRename, onDelete, remoteCanDelete}) {
  return sessions.map(s => <div className="session-row" key={s.id}>
    <button data-title={s.title} data-backend={s.backend} aria-current={String(s.active)} onClick={() => onSelect(s)}>{s.untitled ? labels.newChat : s.title}</button>
    <details className="session-menu"><summary aria-label={labels.options}><svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg></summary><div>
      <button onClick={e => {e.currentTarget.closest('details').open=false; onRename(s);}}>{labels.rename}</button>
      {(s.backend !== 'goose' || remoteCanDelete) && <button onClick={e => {e.currentTarget.closest('details').open=false; onDelete(s);}}>{labels.delete}</button>}
    </div></details>
  </div>);
}
function Transcript({openReport, messages, labels, eventsFor, onCopy, activity, routes, pendingActivity, activityLabels, tr}) {
  return <>{messages.map(([user,text], i) => <article data-message-index={i} data-user={String(user)} key={i}><strong>{user ? labels.user : labels.assistant}</strong>{!user&&<MessageActivity details={activity?.[i]||[]} route={routes?.[i]} labels={activityLabels} tr={tr}/>}<button onClick={() => onCopy(text)}>{labels.copy}</button><Markdown tr={tr} openReport={openReport} events={eventsFor(text)} copyLabel={labels.copyCode} onCopy={onCopy}/></article>)}
    <MessageActivity details={pendingActivity||[]} labels={activityLabels} tr={tr}/></>;
}
function TaskPlan({plan, tr, onOpen, busy}) {
  if (!plan?.items?.length) return null;
  const completed = plan.items.filter(item => item.status === 'completed').length;
  return <details className="inline-activity task-plan">
    <summary>{tr('ui.task_plan.title')} · {plan.title} · {completed}/{plan.items.length}</summary>
    <ol className="inline-activity-items">
      {plan.items.map(item => <li key={item.id}>
        <strong>{item.goal}</strong> · {tr('ui.task_plan.status.' + item.status)}
        <div>{tr('ui.task_plan.accept')} · {item.accept}</div>
        {item.depends_on?.length > 0 && <div>{tr('ui.task_plan.dependencies')} · {item.depends_on.join(', ')}</div>}
        {item.evidence && <p>{item.evidence}</p>}
        {item.outcome && <details><summary>{tr('ui.task_plan.worker_result')}</summary><pre>{item.outcome}</pre></details>}
        {item.remote_server && <div>ACP · {item.remote_server}{item.child_session ? " · " + item.child_session : ""}</div>}
        {item.child_session && !item.remote_server && !['queued', 'running'].includes(item.status) &&
          <button disabled={busy} onClick={() => onOpen(item.child_session)}>{tr('ui.task_plan.open_child')}</button>}
      </li>)}
    </ol>
  </details>;
}
function Activity({details, labels, tr}) {
  return details.map(d => <details data-id={d.id} key={d.id}><summary>{d.kind === 'thought' ? labels.thought : d.kind === 'route' ? tr(d.title) : d.title} · {d.kind === 'route' ? tr(d.status) : labels[d.status] || labels.running}</summary><pre>{d.kind === 'tool' && d.input !== null ? labels.input+'\n'+d.input+(d.output !== null ? '\n\n'+labels.output+'\n'+d.output : '') : d.body}</pre></details>);
}
function MessageActivity({details, route, labels, tr}) {
  if (!details.length && !route) return null;
  return <details className="inline-activity turn-activity">
    <summary>{tr('ui.tools_reasoning.d2255ad9')} · {details.length}{route&&<span className="message-system"> · {tr('ui.system_one.route.'+route)}</span>}</summary>
    <div className="inline-activity-items">
      {route && <div>{tr('ui.system_one.turn_route')}：{tr('ui.system_one.route.'+route)}</div>}
      <Activity tr={tr} details={details} labels={labels}/>
    </div>
  </details>;
}
function Permission({frame, labels, onSelect}) {
  if (!frame) return null;
  // A remembered grant for an installed plugin covers all of that
  // plugin's tools in this chat; the runtime names the plugin in
  // rememberPlugin so the button states that scope. The UI never
  // decides rememberability itself.
  const label = option => frame.params.rememberDomain && option.kind === 'allow_once' && labels.allow_once_only
    ? labels.allow_once_only
    : frame.params.rememberDomain && option.kind === 'allow_always' && labels.allow_and_remember_domain
    ? labels.allow_and_remember_domain
    : option.kind === 'allow_always' && frame.params.rememberPlugin && labels.allow_always_plugin
    ? labels.allow_always_plugin.replace('{}', frame.params.rememberPlugin)
    : labels[option.kind] || option.name;
  return <><h2>{frame.params.backend === 'goose' ? 'ACP · ' : 'Local · '}{frame.params.toolCall.title}</h2>{frame.params.options.map(option => <button key={option.optionId} data-kind={option.kind} onClick={() => onSelect(option)}>{label(option)}</button>)}</>;
}

export {Sessions, Transcript, Activity, MessageActivity, Permission, TaskPlan};
