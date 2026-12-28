import documents from '../../skills/document-qa/SKILL.md';
import report from '../../skills/numeric-report/SKILL.md';
import team from '../../skills/campaign-role/SKILL.md';

const skills = { documents, report, team };

export function taskPrompt(task, input, remote) {
  const skill = skills[task];
  const name = skill.match(/^name: (.+)$/m)[1];
  // ACP servers need not implement the local /skill command.
  const instruction = remote ? '# Loaded Skill: ' + name + ' (ACP)\n\n' + skill.split('\n---\n')[1].trim() : '/skill ' + name;
  return instruction + '\n' + input;
}
