const {execFileSync} = require('node:child_process');

function newer(previous, current) {
  function parse(version) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected major.minor.patch');
    return version.split('.').map(Number);
  }
  const from = parse(previous), to = parse(current);
  const index = to.findIndex((part, i) => part !== from[i]);
  return index !== -1 && to[index] > from[index];
}

if (require.main === module) {
  const before = process.env.BEFORE;
  let sign = false;
  try {
    if (!/^[a-f0-9]{40}$/.test(before)) throw Error('Missing push base');
    const current = require('../extension/manifest.json').version;
    sign = /^0+$/.test(before) || newer(JSON.parse(execFileSync('git',
      ['show', before + ':extension/manifest.json'], {encoding:'utf8'})).version, current);
  } catch (error) {
    console.warn('::warning::Skipping Firefox signing. ' + error.message.split('\n')[0]);
  }
  console.log('sign_firefox=' + sign);
}
module.exports = newer;
