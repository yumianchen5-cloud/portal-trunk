'use strict';
// Old construction logs (markdown files in the work-log folder) linked to Work by the card id in the file name.
// A file links to a card only when an 8-hex token in its name is the prefix of exactly one work id.
// Nothing is guessed from titles or file contents. Read-only: these files stay where they are.
const fs=require('fs');
const path=require('path');

const cache=new Map(); // dir -> {dirMtime, files: Map(name -> {mtimeMs, entry})}

function tokensOf(name){
  const out=new Set(),re=/(?:^|[-_.])([0-9a-f]{8})(?=[-_.]|$)/gi;let m;
  while((m=re.exec(name)))out.add(m[1].toLowerCase());
  return [...out];
}
function parseFile(file,stat){
  let raw='';try{raw=fs.readFileSync(file,'utf8');}catch(_){return null;}
  const lines=raw.split('\n'),headIdx=lines.findIndex(l=>/^#\s+/.test(l));
  const title=headIdx>=0?lines[headIdx].replace(/^#\s+/,'').trim():path.basename(file);
  const rest=lines.slice(headIdx+1).join('\n').replace(/\n{3,}/g,'\n\n').trim();
  return{path:file,file:path.basename(file),at:new Date(stat.mtimeMs).toISOString(),title,excerpt:rest.slice(0,600),truncated:rest.length>600,body:raw};
}
function scan(dir){
  let dirStat;try{dirStat=fs.statSync(dir);}catch(_){return [];}
  let c=cache.get(dir);if(!c){c={dirMtime:-1,names:[],files:new Map()};cache.set(dir,c);}
  if(c.dirMtime!==dirStat.mtimeMs){
    try{c.names=fs.readdirSync(dir).filter(n=>n.endsWith('.md')&&!n.startsWith('.'));}catch(_){c.names=[];}
    c.dirMtime=dirStat.mtimeMs;
  }
  const out=[];
  for(const name of c.names){
    if(!tokensOf(name).length)continue;
    const file=path.join(dir,name);let st;try{st=fs.statSync(file);}catch(_){continue;}
    if(!st.isFile())continue;
    const hit=c.files.get(name);
    if(hit&&hit.mtimeMs===st.mtimeMs){out.push(hit.entry);continue;}
    const entry=parseFile(file,st);if(!entry)continue;
    c.files.set(name,{mtimeMs:st.mtimeMs,entry});out.push(entry);
  }
  return out;
}
// Returns archive entries with the work ids they belong to: [{...entry, workRefs:[id…]}].
function archiveLogs(dir,workIds){
  if(!dir)return [];
  const ids=[...new Set((workIds||[]).map(String))];
  const out=[];
  for(const e of scan(dir)){
    const refs=[];
    for(const t of tokensOf(e.file)){const hits=ids.filter(id=>id.toLowerCase().startsWith(t));if(hits.length===1&&!refs.includes(hits[0]))refs.push(hits[0]);}
    if(refs.length)out.push({...e,workRefs:refs});
  }
  return out;
}
module.exports={archiveLogs,tokensOf};
