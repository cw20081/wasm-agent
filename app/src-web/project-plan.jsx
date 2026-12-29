import React, { useState } from 'react';
import { Modal, Button, Textarea, Stack } from '@mantine/core';

const lines = (value) =>
  value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

function Flow({ steps }) {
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

export function ProjectPlanner({ tr, close, draft }) {
  const [goals, setGoals] = useState('');
  const [steps, setSteps] = useState('');
  const flow = lines(steps);
  const t = (key) => tr('ui.project.' + key);
  function submit(e) {
    e.preventDefault();
    const diagram = flow
      .map((label, i) => 'N' + i + '["' + label.replaceAll('"', "'") + '"]')
      .join(' --> ');
    const plan = [tr('ui.app.start'), ...lines(goals).map((goal) => '- [ ] ' + goal)];
    if (diagram) plan.push('~~~mermaid', 'flowchart LR', diagram, '~~~');
    draft(plan.join('\n'));
  }
  return (
    <Modal opened onClose={close} title={t('create')} size="lg">
      <form className="project-planner" onSubmit={submit}>
        <Stack>
          <Textarea
            required
            label={t('goals')}
            description={t('onePerLine')}
            autosize
            minRows={3}
            maxRows={8}
            value={goals}
            onChange={(e) => setGoals(e.currentTarget.value)}
            maxLength={3000}
          />
          <Textarea
            label={t('steps')}
            description={t('optional')}
            autosize
            minRows={2}
            maxRows={8}
            value={steps}
            onChange={(e) => setSteps(e.currentTarget.value)}
            maxLength={2000}
          />
          {flow.length > 0 && <Flow steps={flow} />}
          <Button type="submit" disabled={!lines(goals).length}>
            {t('draft')}
          </Button>
        </Stack>
      </form>
    </Modal>
  );
}
