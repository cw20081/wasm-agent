// Same gettext-style catalogs embedded by the Rust ui-i18n crate.
const supported=['zh-Hant','en'];
// Only the primary browser locale zh-TW selects Traditional Chinese.
let locale=(navigator.language || '').toLowerCase()==='zh-tw'?'zh-Hant':'en';
document.documentElement.lang=locale;
const catalogs=Object.fromEntries(await Promise.all(supported.map(async locale=>{
 const response=await fetch(new URL(`runtime/locales/${locale}.json`,document.baseURI),{cache:'no-cache'});
 if(!response.ok)throw new Error(`Unable to load ${locale} translations: HTTP ${response.status}`);
 return[locale,await response.json()];
})));
const textNodes=[],attributes=[];
export function t(source,args={}){source=String(source);const catalog=catalogs[locale];const template=Object.hasOwn(catalog,source)?catalog[source]:source;let index=0;return template.replace(/\{([^{}]*)\}/g,(match,key)=>{key=key||String(index++);return Object.hasOwn(args,key)?String(args[key]):match;});}
export function searchTerms(...keys) {
 return supported.flatMap(lang=>keys.map(key=>catalogs[lang][key] || '')).join(' ');
}
export function currentLocale(){return locale;}
export function bindStatic(root=document){
 const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
 while(walker.nextNode()){const node=walker.currentNode,source=node.textContent.trim();if(Object.hasOwn(catalogs['zh-Hant'],source)){textNodes.push({node,source,before:node.textContent.match(/^\s*/)[0],after:node.textContent.match(/\s*$/)[0]});}}
 for(const node of root.querySelectorAll('[aria-label],[placeholder],[title]'))for(const name of ['aria-label','placeholder','title']){const source=node.getAttribute(name);if(source&&Object.hasOwn(catalogs['zh-Hant'],source))attributes.push({node,name,source});}
 // Display labels differ from provider values; never translate option values.
 for(const node of root.querySelectorAll('#effort option')){const source={none:'ui.none.da5930e5',minimal:'ui.minimal.8b5f2a61',low:'ui.low.aa9e366f',medium:'ui.medium.a567bdaa',high:'ui.high.b1c27820',xhigh:'ui.extra_high.8672864e'}[node.value];if(source){node.setAttribute('value',node.value);node.textContent=t(source);textNodes.push({node:node.firstChild,source,before:'',after:''});}}
 setLocale(locale);
}
export function setLocale(value){
 if(!supported.includes(value))throw new Error('Unsupported UI locale');locale=value;document.documentElement.lang=locale;
 for(const {node,source,before,after}of textNodes)if(node.isConnected)node.textContent=before+t(source)+after;
 for(const {node,name,source}of attributes)if(node.isConnected)node.setAttribute(name,t(source));
 const select=document.getElementById('language');if(select)select.value=locale;
}
