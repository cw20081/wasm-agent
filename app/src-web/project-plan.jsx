import React from 'react';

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
