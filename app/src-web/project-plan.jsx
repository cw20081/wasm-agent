import React from 'react';
import { ProjectFlowDiagram } from './project-diagrams.jsx';

export const lines = (value) =>
  value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

export function Flow({ steps }) {
  return (
    <ol className="project-flow">
      {steps.map((label, i) => (
        <li key={i}>{label}</li>
      ))}
    </ol>
  );
}

export function ProjectPlan({ source, tr }) {
  const sections = source.split(/(?:~~~|```)mermaid\s*\n([\s\S]*?)\n(?:~~~|```)/);
  return (
    <div className="project-outline" tabIndex={0}>
      {sections.map((part, index) => {
        if (index % 2 === 0)
          return lines(part).map((line, i) => {
            const task = /^- \[([xX ])\] (.+)$/.exec(line);
            if (task)
              return (
                <p key={i}>
                  {task[1] === ' ' ? '☐' : '✓'} {tr(task[2])}
                </p>
              );
            return line.startsWith('# ') ? <h2 key={i}>{tr(line.slice(2))}</h2> : <p key={i}>{line}</p>;
          });
        const [header, ...edges] = lines(part);
        if (!/^flowchart (LR|TD)$/.test(header) || !edges.every((edge) => edge.includes('-->')))
          return <pre key={index}>{part}</pre>;
        return (
          <div key={index}>
            {edges.map((edge, i) => (
              <Flow
                key={i}
                steps={edge
                  .split('-->')
                  .map((label) => tr(label.trim().replace(/^\w+\["(.+)"\]$/, '$1')))}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}

// Show only the declared execution order. An action list alone does not imply
// a sequence or a dependency between actions.
export function Workflow({ project, tr, focus, select }) {
  const t = (key) => tr('ui.project.' + key);
  if (!project) return <p className="design-muted">{t('emptyFlow')}</p>;
  const { flow, actions, plan } = project;
  const goals = lines(plan).filter((line) => /^- \[[ xX]\] /.test(line));
  return (
    <div className="workflow-map">
      {goals.length > 0 && (
        <section>
          <h3>{t('checklist')}</h3>
          {goals.map((goal, i) => (
            <p key={i}>
              {goal[3] === ' ' ? '○' : '✓'} {tr(goal.slice(6))}
            </p>
          ))}
        </section>
      )}
      <h3>{t('flow')}</h3>
      {select && flow.length > 0 && <p className="design-muted">{t('focusHint')}</p>}
      <p className="design-muted">{t('diagramDeclared')}</p>
      {flow.length ? (
        <>
        <ProjectFlowDiagram project={project} tr={tr} focus={focus} select={select}/>
        <ol>
          {flow.map(({ kind, label, target, branches }, index) => (
            <li key={index} data-kind={kind}>
              <span className="step-number">{index + 1}</span>
              <div className="step-body">
                {select && (
                  <button
                    type="button"
                    className="step-select"
                    aria-label={t('focus') + ' ' + (index + 1) + ' · ' + tr(label)}
                    aria-pressed={focus === index + 1}
                    onClick={() => select(index + 1)}
                  />
                )}
                <span className="step-kind">
                  {t('kind.' + (kind === 'sub-agent' ? 'subAgent' : kind))}
                </span>
                <strong>{tr(label)}</strong>
                {target && <small>{target}</small>}
                {Object.entries(branches || {}).map(([when, next]) => (
                  <span className="step-branch" key={when}>
                    {tr(when)} → {next} · {tr(flow[next - 1].label)}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ol>
        </>
      ) : (
        <>
          {plan.includes('mermaid') ? (
            <ProjectPlan source={plan.slice(plan.search(/(?:~~~|```)mermaid/))} tr={tr} />
          ) : (
            <p>{t('flowIncomplete')}</p>
          )}
          {actions.size > 0 && (
            <>
              <h3>{t('actions')}</h3>
              {[...actions].map(([key, action]) => (
                <p key={key}>
                  {t('kind.' + action.kind)} · {action.value}
                </p>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}
