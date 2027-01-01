import {Icon} from './icon.jsx';
import {AppCard} from './app-preview.jsx';
import {htmlDocument,appPaths} from './preview.mjs';
import {chatTitle, commandInfo, approvalChild, approvalSummary, resultGrid, workflowReply} from './review.mjs';
import React from 'react';
import {isTableCandidate} from './table-report.mjs';

function Markdown({events, copyLabel, onCopy, apps, openReport, tr}) {  const root = {children: []}, stack = [root];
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
    if (apps && htmlDocument(text)) return <AppCard key={key} source={text} {...apps}/>;
    const copy = <button type="button" onClick={() => onCopy(text)}>{copyLabel}</button>;
    const report = openReport && isTableCandidate(text) &&
      <button type="button" onClick={()=>openReport(text)}>{tr('ui.table.import')}</button>;
    const lines = text.split('\n').length;
    // Long code/JSON collapses by default: a novice sees a plain
    // one-line explanation, the raw block is one tap away.
    if (tr && (lines > 12 || text.length > 800)) {
      return <details key={key} className="collapsed-block"><summary>{tr('ui.collapse.lines', {count: lines})}</summary>{copy}{report}{element}</details>;
    }
    return <React.Fragment key={key}>{copy}{report}{element}</React.Fragment>;
  }
  return <div>{root.children.map(node)}</div>;
}
function Sessions({sessions, labels, onSelect, onRename, onDelete, remoteCanDelete}) {
  return sessions.map(s => <div className="session-row" key={s.id}>
    <button data-title={s.title} data-backend={s.backend} aria-current={String(s.active)} onClick={() => onSelect(s)}>{s.untitled ? labels.newChat : chatTitle(s.title)}</button>
    <details className="session-menu"><summary aria-label={labels.options}><Icon name="more"/></summary><div>
      <button onClick={e => {e.currentTarget.closest('details').open=false; onRename(s);}}>{labels.rename}</button>
      {(s.backend !== 'goose' || remoteCanDelete) && <button onClick={e => {e.currentTarget.closest('details').open=false; onDelete(s);}}>{labels.delete}</button>}
    </div></details>
  </div>);
}
function WorkflowResult({path, code, markdown, tr}) {
  const grid = resultGrid(code.slice(8, -4));
  return <div className="workflow-result">
    <strong><Icon name="check" size={16}/> {tr('ui.review.complete')}</strong> · {path.split('/').pop()}
    {grid ? <>
      <dl>{grid.fields.map(([key,value]) =>
        <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}</dl>
      <table>
        <caption>{grid.caption || tr('ui.review.result')}</caption>
        <thead><tr>{grid.columns.map(key=><th scope="col" key={key}>{key}</th>)}</tr></thead>
        <tbody>{grid.rows.map((row,i)=><tr key={i}>
          {grid.columns.map(key=><td key={key}>{String(row[key])}</td>)}
        </tr>)}</tbody>
      </table>
    </> : markdown(code)}
    <details>
      <summary>{tr('ui.review.inspect')}</summary>
      <code>{path}</code>
      {grid && markdown(code)}
    </details>
  </div>;
}

function MessageBody({user, text, tr, markdown}) {
  const command = user && commandInfo(text, tr);
  if (command) return <div className="command-card">
    <small>{command.kind}</small>
    <div className="command-name">{command.name.replace(/\.(json|ya?ml)$/, '')}</div>
    <details><summary>{tr(command.values ? 'ui.review.raw' : 'ui.review.source')}</summary><pre>{text}</pre></details>
  </div>;
  const workflow = !user && workflowReply(text, tr);
  if (workflow?.code) return <WorkflowResult path={workflow.path} code={workflow.code} markdown={markdown} tr={tr}/>;
  if (workflow?.error) return <div role="alert" className="workflow-error">
    <strong>{tr('ui.review.failure')}</strong> · {workflow.path}<p>{workflow.error}</p>{tr('ui.review.retry')}
  </div>;
  return markdown(text);
}

function Transcript({openReport, messages, labels, eventsFor, onCopy, activity, routes, pendingActivity, activityLabels, tr, client, revise}) {
  return <>{messages.map(([user,text], i) => {
    const details = activity?.[i] || [];
    const apps = !user && revise ? {tr, client, revise} : null;
    const inline = apps && htmlDocument(text);
    const events = inline ? [] : eventsFor(text);
    const paths = apps && client ? appPaths(events, details) : [];
    return <article data-message-index={i} data-user={String(user)} key={i}>
      <strong>{user ? labels.user : labels.assistant}</strong>
      {!user && <MessageActivity details={details} route={routes?.[i]} labels={activityLabels} tr={tr}/>}
      <button onClick={() => onCopy(text)}>{labels.copy}</button>
      {inline ? <AppCard source={text} {...apps}/> :
        <MessageBody user={user} text={text} tr={tr} markdown={body=>
          <Markdown tr={tr} openReport={openReport} apps={apps} events={body===text?events:eventsFor(body)} copyLabel={labels.copyCode} onCopy={onCopy}/>
        }/>}
      {paths.map(path=><AppCard key={path} path={path} {...apps}/>)}
    </article>;
  })}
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
  return details.map(d => {
    const plain = d.kind === 'tool' ? tr('ui.tool.' + d.title) : null;
    const title = d.kind === 'thought' ? labels.thought
      : d.kind === 'route' ? tr(d.title)
      : plain && plain !== 'ui.tool.' + d.title ? plain : d.title;
    const raw = d.kind === 'tool' && d.input !== null
      ? d.title + '\n\n' + labels.input + '\n' + d.input + (d.output !== null ? '\n\n' + labels.output + '\n' + d.output : '')
      : d.body;
    return <details data-id={d.id} key={d.id}><summary>{title} · {d.kind === 'route' ? tr(d.status) : labels[d.status] || labels.running}</summary><pre>{raw}</pre></details>;
  });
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
function inputLabel(action, tool) {
  if (!action?.input || !tool?.startsWith('wasm_ui_') || !action.title.startsWith(tool + ' · ')) return null;
  const [plugin, operation] = tool.slice('wasm_ui_'.length).split('__');
  if (!plugin || !operation) return null;
  return { plugin, operation, description: action.title.slice(tool.length + 3) };
}

function Permission({tr, frame, labels, onSelect}) {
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
  const {backend, toolCall, options, rememberPluginTools} = frame.params;
  const remote = backend === 'goose';
  const child = approvalChild(frame.params);
  const view = !remote && frame.params.presentation;
  const action = view?.action;
  const tool = toolCall.rawInput?.tool;
  const t = key => tr('ui.review.' + key);
  // Plain explanation first; without a structured presentation the
  // raw title detail collapses so a novice is not faced with a wall
  // of paths and JSON.
  const [first, ...rest] = String(toolCall.title || '').split('\n');
  const detail = rest.join('\n').trim();
  const summary = action ? approvalSummary(tool, action.title, tr) : {head:first,notice:[],detail};
  const title = summary.head;
  const pluginTool = inputLabel(action, tool);
  const tools = view?.revision && rememberPluginTools?.length ? rememberPluginTools : [];
  let input = action?.input;
  if (input) {
    try { input = JSON.stringify(JSON.parse(input), null, 2); } catch { /* bounded preview */ }
  }
  return <div className="approval-card" key={String(frame.id)}>
    <div className="approval-tag"><span aria-hidden="true">◇</span>{t('request')} · {remote ? 'ACP' : tr('Local')}
      {child && <span className="approval-child"> · {tr('ui.project.kind.subAgent')} <bdi>{child.slice(0,10)}</bdi></span>}
    </div>
    {input && <small>{t(tool === 'mcp_call_tool' ? 'mcp' : 'plugin')}</small>}
    {pluginTool ? <>
      <h2><bdi>{pluginTool.plugin}</bdi> · <bdi>{pluginTool.operation}</bdi></h2>
      <div dir="auto">{pluginTool.description}</div>
    </> : <h2 dir="auto">{title}</h2>}
    {labels.plainExplain && <p className="permission-plain">{labels.plainExplain}</p>}
    {summary.notice.map((notice,i)=><p key={i} className="permission-notice">{notice}</p>)}
    {summary.detail && <details className="permission-detail"><summary>{labels.detailToggle}</summary><pre>{summary.detail}</pre></details>}
    {view?.reviewFailed && <p>{t('manual')}</p>}
    {view?.rule && <p>{view.rule}</p>}
    {view?.origins?.map(({purpose, origin, private:isPrivate},i) =>
      <div key={i} className="approval-origin">
        <small>{t(purpose)}</small><bdi>{origin}</bdi>
        {isPrivate && <strong>{t('private')}</strong>}
      </div>)}
    {!!view?.origins?.length && <p>{t('domain')} {tool==='manage_schedule' && t('schedule')}</p>}
    {tools.length > 0 && <p>{t('scope')}</p>}
    {input && action.clipped && <strong>{t('clipped')}</strong>}
    {input && <details className="approval-args">
      <summary>{t('args')}</summary>
      {pluginTool && <code>{tool}</code>}
      <pre>{input}</pre>
    </details>}
    {tools.length > 0 && <details>
      <summary>{tr('ui.cap.tool')} ({tools.length})</summary>
      <small>{t('version')} {view.revision}</small>
      <ul>{tools.map(name=><li key={name}>{name}</li>)}</ul>
    </details>}
    <div className="approval-buttons">{options.map(option =>
      <button type="button" key={option.optionId} data-kind={option.kind} onClick={() => onSelect(option)}>{label(option)}</button>
    )}</div>
  </div>;
}

export {Sessions, Transcript, Activity, MessageActivity, Permission, TaskPlan};
