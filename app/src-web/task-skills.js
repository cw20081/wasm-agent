import skills from '../generated/project-skills.json';

export function taskPrompt(name, input, remote) {
  if (!Object.hasOwn(skills, name)) throw Error();
  const skill = skills[name];
  // ACP servers need not implement the local /skill command.
  const instruction = remote
    ? '# Loaded Skill: ' + name + ' (ACP)\n\n' + skill.split('\n---\n')[1].trim()
    : '/skill ' + name;
  return instruction + '\n' + input;
}
