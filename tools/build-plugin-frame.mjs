import {readFileSync,writeFileSync} from 'node:fs';
const template=readFileSync('plugin-frame.html','utf8');
const bootstrap=readFileSync('generated/plugin-frame.js','utf8');
if (/<\/script/i.test(bootstrap)) throw Error('Plugin bootstrap contains a closing script tag');
writeFileSync('generated/plugin-frame.html',template.replace('<!-- PLUGIN_BOOTSTRAP -->',()=>'<script>'+bootstrap+'</script>'));
