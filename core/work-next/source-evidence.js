'use strict';

const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const {spawnSync}=require('child_process');
const {carriedObligations}=require('./review-evidence');
const {createContextEnvelope,createContextReadReceipt,assertContextReadReceipt}=require('../core-next/context');

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function uniq(xs){return[...new Set((Array.isArray(xs)?xs:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function fail(code,message,extra={}){throw Object.assign(new Error(message||code),{code,...extra});}
function sha(buf){return crypto.createHash('sha256').update(buf).digest('hex');}
// Large binary evidence must be streamed; never hold a browser image in RAM.
function shaFile(fp){
  const hash=crypto.createHash('sha256'),fd=fs.openSync(fp,'r'),buffer=Buffer.allocUnsafe(1024*1024);
  try{
    for(;;){const n=fs.readSync(fd,buffer,0,buffer.length,null);if(!n)break;hash.update(buffer.subarray(0,n));}
    return hash.digest('hex');
  }finally{fs.closeSync(fd);}
}
// Baselines/finals remain separate immutable evidence paths but equal bytes
// within a round share a hard link, never a link to mutable production source.
function storeSnapshot(source,target,contentHash,seen){
  const mode=fs.statSync(source).mode&0o777,key=contentHash+'|'+mode;
  const known=seen.get(key);
  if(fs.existsSync(target)){
    if(shaFile(target)!==contentHash)fail('REVIEW_EVIDENCE_COLLISION','evidence path already differs: '+target);
    if(!known)seen.set(key,target);
    return;
  }
  if(known&&fs.existsSync(known)&&known!==target){
    fs.linkSync(known,target);
    return;
  }
  fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);
  if(shaFile(target)!==contentHash){
    try{fs.unlinkSync(target)}catch(_){}
    fail('REVIEW_SOURCE_CHANGED','source mutated during evidence copy: '+source);
  }
  seen.set(key,target);
}
function normPath(v){
  const raw=String(v||'').trim();
  if(!raw||!path.isAbsolute(raw))fail('BAD_PATH','review source must be an absolute path');
  const r=path.resolve(raw);
  return raw.endsWith(path.sep)?r.replace(/[\\/]?$/,path.sep):r;
}
function covers(root,fp){
  const r=String(root||''),p=String(fp||'');
  return r===p||(r.endsWith(path.sep)&&p.startsWith(r))||(p.endsWith(path.sep)&&r.startsWith(p));
}

function createSourceEvidence({dataDir,now=()=>new Date().toISOString(),maxStoredFileBytes=16*1024*1024,maxStoredRoundBytes=64*1024*1024,fileReadDeniedReason=()=>null}={}){
  if(!dataDir)throw new Error('dataDir required');
  if(!(Number(maxStoredFileBytes)>0)||!(Number(maxStoredRoundBytes)>0))throw new Error('positive review evidence budgets required');
  const root=path.join(dataDir,'work-review-evidence'),fileBudget=Number(maxStoredFileBytes),roundBudget=Number(maxStoredRoundBytes);
  const skipDirs=new Set(['.git','node_modules','.cache','.npm-cache','ms-playwright']);
  const receipts=new Map();

  const roundDir=(workId,round)=>path.join(root,String(workId),'round-'+String(Number(round||1)));
  const manifestFile=(workId,round)=>path.join(roundDir(workId,round),'manifest.json');
  const receiptKey=(actor,workId,round,sourceKey)=>[actor,workId,round,sourceKey].join('\u0000');
  const receiptFile=(actor,workId,round,sourceKey)=>path.join(roundDir(workId,round),'receipts',sha(Buffer.from(receiptKey(actor,workId,round,sourceKey)))+'.json');

  function sourceSnapshot(pathname){
    const fp=normPath(pathname),denied=fileReadDeniedReason(fp);
    if(denied)return {path:fp,deniedReason:denied,currentExists:false,currentHash:null};
    try{
      const st=fs.lstatSync(fp);
      if(st.isSymbolicLink())return {path:fp,deniedReason:'symbolic links are not review sources',currentExists:false,currentHash:null};
      if(st.isFile())return {path:fp,deniedReason:null,currentExists:true,currentHash:shaFile(fp),size:st.size};
      return {path:fp,deniedReason:'not a regular file',currentExists:false,currentHash:null};
    }catch(_){return {path:fp,deniedReason:null,currentExists:false,currentHash:null};}
  }
  function readManifest(workId,round){
    const file=manifestFile(workId,round);
    if(!fs.existsSync(file))return null;
    try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(_){return null;}
  }
  function writeManifest(m){
    const dir=roundDir(m.workRef,m.round);fs.mkdirSync(dir,{recursive:true});
    const file=manifestFile(m.workRef,m.round),tmp=file+'.tmp-'+process.pid+'-'+Date.now();
    fs.writeFileSync(tmp,JSON.stringify(m,null,2));fs.renameSync(tmp,file);
  }
  function claimAllows(raw,requested){
    const text=String(raw||''),claim=normPath(raw),req=normPath(requested);
    if(claim===req)return true;
    let directory=text.endsWith(path.sep);
    if(!directory){try{directory=fs.lstatSync(claim).isDirectory();}catch(_){}}
    return directory&&req.startsWith(claim.endsWith(path.sep)?claim:claim+path.sep);
  }
  function reviewPathAllowed(node,requested){
    const b=node&&node.body||{},round=Number(b.round||1),m=readManifest(node.id,round),req=normPath(requested);
    if((m&&m.claims||[]).some(claim=>claimAllows(claim,req)))return true;
    if(m&&m.externalChanges&&Object.keys(m.externalChanges).some(p=>normPath(p)===req))return true;
    if(m&&m.sealed&&m.sealed.scopeHashes&&Object.keys(m.sealed.scopeHashes).some(p=>normPath(p)===req))return true;
    if((b.resourceRefs||[]).some(r=>r&&r.kind==='file'&&r.scope==='filesystem'&&r.id&&claimAllows(r.id,req)))return true;
    return carriedObligations(b).some(ob=>ob&&ob.path&&normPath(ob.path)===req);
  }

  function readStoredReceipt(actor,workId,round,sourceKey){
    const file=receiptFile(actor,workId,round,sourceKey);
    try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(_){return null;}
  }
  function writeStoredReceipt(actor,workId,round,sourceKey,receipt){
    const file=receiptFile(actor,workId,round,sourceKey),dir=path.dirname(file);fs.mkdirSync(dir,{recursive:true});
    const tmp=file+'.tmp-'+process.pid+'-'+Date.now();
    fs.writeFileSync(tmp,JSON.stringify(receipt));fs.renameSync(tmp,file);
  }
  function walkClaim(raw){
    const claim=normPath(raw),denied=fileReadDeniedReason(claim);
    if(denied)fail('REVIEW_BASELINE_DENIED','review baseline denied: '+denied,{path:claim});
    if(!fs.existsSync(claim))return {claim,files:[],missing:true};
    const st=fs.lstatSync(claim);
    if(st.isSymbolicLink())fail('REVIEW_BASELINE_SYMLINK','review baseline never follows symlinks',{path:claim});
    if(st.isFile())return {claim,files:[claim],missing:false};
    if(!st.isDirectory())fail('REVIEW_BASELINE_BAD_PATH','review baseline claim is not a file/directory',{path:claim});
    const files=[];
    const walk=(dir)=>{
      const real=path.resolve(dir);
      if(skipDirs.has(path.basename(real)))return;
      if(real===path.resolve(root)||real.startsWith(path.resolve(root)+path.sep))return;
      for(const ent of fs.readdirSync(dir,{withFileTypes:true})){
        if(ent.isDirectory()&&skipDirs.has(ent.name))continue;
        const fp=path.join(dir,ent.name);
        if(ent.isSymbolicLink())continue;
        if(ent.isDirectory())walk(fp);
        else if(ent.isFile()){
          const why=fileReadDeniedReason(fp);
          if(why)fail('REVIEW_BASELINE_DENIED','review claim contains a protected path: '+fp+' · '+why,{path:fp});
          files.push(path.resolve(fp));
        }
      }
    };
    walk(claim.replace(/[\\/]$/,''));
    return {claim,files:files.sort(),missing:false};
  }

  function captureBaseline(workId,round,claims){
    const dir=roundDir(workId,round),baseDir=path.join(dir,'baseline');fs.mkdirSync(baseDir,{recursive:true});
    const m=readManifest(workId,round)||{version:3,workRef:String(workId),round:Number(round||1),createdAt:now(),claims:[],entries:{},reviewObservations:{}};
    const seen=new Map();let storedBytes=0;
    for(const row of Object.values(m.entries||{})){
      if(!row||!row.baselineHash||!row.baselineFile)continue;
      const prior=String(row.baselineFile);
      if(path.dirname(prior)!==baseDir||!fs.existsSync(prior))continue;
      const st=fs.lstatSync(prior);
      if(st.isFile()){
        const dedupeKey=String(row.baselineHash)+'|'+(st.mode&0o777);
        if(!seen.has(dedupeKey))storedBytes+=st.size;
        seen.set(dedupeKey,prior);
      }
    }

    for(const raw of uniq(claims)){
      const scan=walkClaim(raw),claim=scan.claim;
      if(!m.claims.includes(claim))m.claims.push(claim);
      if(scan.missing&&!claim.endsWith('/')&&!m.entries[claim])m.entries[claim]={path:claim,claimRoot:claim,baselineExists:false,baselineHash:null,baselineFile:null,capturedAt:now()};
      for(const fp of scan.files){
        if(m.entries[fp])continue;
        const snap=sourceSnapshot(fp);
        if(snap.deniedReason)fail('REVIEW_BASELINE_DENIED','review baseline denied: '+snap.deniedReason,{path:fp});
        const mode=fs.statSync(fp).mode&0o777,dedupeKey=snap.currentHash+'|'+mode,reusable=seen.has(dedupeKey);
        const storeFull=snap.size<=fileBudget&&(reusable||storedBytes+snap.size<=roundBudget);
        let baselineFile=null;
        if(storeFull){
          const key=sha(Buffer.from(fp)).slice(0,32);baselineFile=path.join(baseDir,key+'.bin');
          storeSnapshot(fp,baselineFile,snap.currentHash,seen);
          if(!reusable)storedBytes+=snap.size;
        }
        m.entries[fp]={
          path:fp,claimRoot:claim,baselineExists:true,baselineHash:snap.currentHash,
          baselineSize:snap.size,baselineStorage:storeFull?'full':'hash_only',
          baselineFile,capturedAt:now()
        };
      }
    }
    m.claims=uniq(m.claims);writeManifest(m);return clone(m);
  }

  function sealRound(workId,round,opts={}){
    const m=ensureManifest(workId,round),dir=roundDir(workId,round),finalDir=path.join(dir,'final');
    fs.rmSync(finalDir,{recursive:true,force:true});fs.mkdirSync(finalDir,{recursive:true});
    const paths=new Set(Object.keys(m.entries||{}));
    for(const claim of m.claims||[]){
      const scan=walkClaim(claim);
      for(const fp of scan.files)paths.add(fp);
      if(scan.missing&&!claim.endsWith('/')&&!m.entries[claim])m.entries[claim]={path:claim,claimRoot:claim,baselineExists:false,baselineHash:null,baselineFile:null,capturedAt:m.createdAt||now()};
    }
    const entries={},sealedAt=now(),seen=new Map();let storedBytes=0;
    for(const fp of [...paths].sort()){
      if(String(fp).endsWith('/'))continue;
      let entry=(m.entries||{})[fp];
      if(!entry){
        entry={path:fp,claimRoot:(m.claims||[]).find(c=>covers(c,fp))||fp,baselineExists:false,baselineHash:null,baselineFile:null,capturedAt:m.createdAt||sealedAt};
        m.entries[fp]=entry;
      }
      const snap=sourceSnapshot(fp);
      if(snap.deniedReason)fail('REVIEW_SEAL_DENIED','review final snapshot denied: '+snap.deniedReason,{path:fp});
      const before=!!entry.baselineExists,after=!!snap.currentExists,changed=before!==after||(before&&after&&entry.baselineHash!==snap.currentHash);
      if(!changed)continue;
      let finalFile=null,finalStorage=after?'hash_only':null;
      if(after){
        const mode=fs.statSync(fp).mode&0o777,dedupeKey=snap.currentHash+'|'+mode,reusable=seen.has(dedupeKey);
        const storeFull=snap.size<=fileBudget&&(reusable||storedBytes+snap.size<=roundBudget);
        if(storeFull){
          const key=sha(Buffer.from(fp)).slice(0,32);finalFile=path.join(finalDir,key+'.bin');
          storeSnapshot(fp,finalFile,snap.currentHash,seen);
          if(!reusable)storedBytes+=snap.size;
          finalStorage='full';
        }
      }
      entries[fp]={
        path:fp,claimRoot:entry.claimRoot||fp,
        baselineExists:before,baselineHash:entry.baselineHash||null,baselineFile:entry.baselineFile||null,
        baselineSize:entry.baselineSize==null?null:Number(entry.baselineSize),
        baselineStorage:entry.baselineStorage||((before&&entry.baselineFile)?'full':before?'hash_only':null),
        finalExists:after,finalHash:snap.currentHash||null,finalFile,
        finalSize:after?snap.size:null,finalStorage,sealedAt
      };
    }
    const scopeHashes={};
    for(const raw of uniq(opts&&Array.isArray(opts.scopePaths)?opts.scopePaths:[])){
      if(String(raw).endsWith('/')||String(raw).endsWith(path.sep))continue;
      const p=normPath(raw);if(entries[p])continue;
      const snap=sourceSnapshot(p);if(snap.deniedReason)continue;
      scopeHashes[p]={exists:!!snap.currentExists,hash:snap.currentHash||null,size:snap.size==null?null:Number(snap.size)};
    }
    m.externalChanges={};
    m.version=Math.max(3,Number(m.version||0));m.sealed={version:2,at:sealedAt,entries,scopeHashes};writeManifest(m);return clone(m.sealed);
  }
  function recordExternalChanges(workId,round,files=[],meta={}){
    const list=uniq(files).filter(p=>p&&!String(p).endsWith('/')&&!String(p).endsWith(path.sep)).map(normPath);
    if(!list.length)return null;
    const m=ensureManifest(workId,round);
    if(!m.externalChanges||typeof m.externalChanges!=='object')m.externalChanges={};
    const at=now();
    for(const p of list){
      const snap=sourceSnapshot(p);if(snap.deniedReason)continue;
      m.externalChanges[p]={path:p,at,sourceRef:meta.sourceRef||null,reason:meta.reason||'external_write',hash:snap.currentHash||null,exists:!!snap.currentExists,size:snap.size==null?null:Number(snap.size)};
    }
    writeManifest(m);return clone(m.externalChanges);
  }

  function legacyClaims(body){
    const out=[];
    for(const fp of Object.keys(body&&body.coding&&body.coding.fileClaims||{}))out.push(fp);
    for(const r of body&&Array.isArray(body.resourceRefs)?body.resourceRefs:[])if(r&&r.kind==='file'&&r.scope==='filesystem'&&r.id)out.push(r.id);
    return uniq(out);
  }
  const makeDrift=(p,ch,ex,h,sz,snap,sealedAt,extRef)=>({kind:'post_seal_source_drift',required:true,sourceKey:'drift-'+sha(Buffer.from(p)).slice(0,24),path:p,change:ch,baselineHash:h||null,finalHash:h||null,currentHash:snap.currentHash||null,currentExists:!!snap.currentExists,finalExists:!!ex,baselineFile:null,finalFile:null,baselineSize:sz??null,finalSize:sz??null,currentSize:snap.size==null?null:Number(snap.size),sealedAt:sealedAt||null,drifted:true,...(extRef?{externalSourceRef:extRef}:{}),locator:'item_read mode=review_source files=["'+p.replace(/"/g,'\\"')+'"]'});
  function roundSources(node){
    const b=node&&node.body||{},round=Number(b.round||1),m=readManifest(node.id,round);
    if(!m){
      const postReviseUnclaimed=b.stage==='coding'&&round>1&&Array.isArray(b.rounds)&&b.rounds.length>0&&Object.keys(b.coding&&b.coding.fileClaims||{}).length===0;
      if(postReviseUnclaimed){
        const prevM=readManifest(node.id,round-1),sources=[],issues=[],seen=new Set();
        if(prevM&&prevM.sealed){
          const chk=(p,ex,h,sz)=>{if(seen.has(p))return;seen.add(p);const snap=sourceSnapshot(p);if(snap.deniedReason){issues.push({kind:'review_source_denied',path:p,note:snap.deniedReason});return;}if(Boolean(ex)===Boolean(snap.currentExists)&&(!ex||String(h||'')===String(snap.currentHash||'')))return;sources.push(makeDrift(p,!ex&&snap.currentExists?'added_since_last_round':ex&&!snap.currentExists?'deleted_since_last_round':'modified_since_last_round',ex,h,sz,snap,prevM.sealed.at));};
          for(const row of Object.values(prevM.sealed.entries||{}))if(row&&row.path)chk(String(row.path),!!row.finalExists,row.finalHash||null,row.finalSize??null);
          for(const [p,ref] of Object.entries(prevM.sealed.scopeHashes||{}))if(ref)chk(String(p),!!ref.exists,ref.hash||null,ref.size??null);
        }
        return {round,legacyFallback:false,manifest:null,sources,issues,warnings:[]};
      }
      const sources=[],issues=[],seen=new Set();
      for(const claim of legacyClaims(b)){
        try{
          const scan=walkClaim(claim);
          for(const fp of scan.files){
            if(seen.has(fp))continue;seen.add(fp);
            const snap=sourceSnapshot(fp);
            if(snap.deniedReason){issues.push({kind:'review_source_denied',path:fp,note:snap.deniedReason});continue;}
            sources.push({
              kind:'round_source_current_full',required:true,sourceKey:sha(Buffer.from(fp)).slice(0,24),path:fp,
              change:'legacy_full_current',baselineHash:null,currentHash:snap.currentHash,currentExists:snap.currentExists,
              baselineFile:null,locator:'item_read mode=review_source files=["'+fp.replace(/"/g,'\\"')+'"]'
            });
          }
        }catch(e){issues.push({kind:'review_source_unavailable',path:claim,note:e.message});}
      }
      return {round,legacyFallback:true,manifest:null,sources,issues,warnings:[{kind:'review_baseline_legacy_fallback',required:false,note:'no baseline manifest; reviewer must read current full source'}]};
    }
    if(m.sealed&&m.sealed.entries&&typeof m.sealed.entries==='object'){
      const issues=[],sources=[];
      for(const row of Object.values(m.sealed.entries)){
        if(!row||!row.path)continue;
        const fp=String(row.path),snap=sourceSnapshot(fp);
        if(snap.deniedReason){issues.push({kind:'review_source_denied',path:fp,note:snap.deniedReason});continue;}
        const before=!!row.baselineExists,after=!!row.finalExists,change=!before&&after?'added':before&&!after?'deleted':'modified';
        const drifted=Boolean(m.externalChanges&&m.externalChanges[fp])||after!==!!snap.currentExists||(after&&snap.currentExists&&String(row.finalHash||'')!==String(snap.currentHash||''));
        sources.push({
          kind:'round_source_diff',required:true,sourceKey:sha(Buffer.from(fp)).slice(0,24),path:fp,change,
          baselineHash:row.baselineHash||null,finalHash:row.finalHash||null,currentHash:snap.currentHash||null,currentExists:!!snap.currentExists,finalExists:after,
          baselineFile:row.baselineFile||null,finalFile:row.finalFile||null,
          baselineSize:row.baselineSize==null?null:Number(row.baselineSize),finalSize:row.finalSize==null?null:Number(row.finalSize),currentSize:snap.size==null?null:Number(snap.size),
          baselineStorage:row.baselineStorage||((before&&row.baselineFile)?'full':before?'hash_only':null),
          finalStorage:row.finalStorage||((after&&row.finalFile)?'full':after?'hash_only':null),
          sealedAt:row.sealedAt||m.sealed.at||null,drifted,
          locator:'item_read mode=review_source files=["'+fp.replace(/"/g,'\\"')+'"]'
        });
      }
      const seen=new Set(sources.map(x=>x.path));
      for(const [fp,ref] of Object.entries(m.sealed.scopeHashes||{})){if(!ref||seen.has(fp))continue;const snap=sourceSnapshot(fp);if(snap.deniedReason){issues.push({kind:'review_source_denied',path:fp,note:snap.deniedReason});seen.add(fp);continue;}if(Boolean(ref.exists)===Boolean(snap.currentExists)&&(!ref.exists||String(ref.hash||'')===String(snap.currentHash||'')))continue;seen.add(fp);sources.push(makeDrift(fp,!ref.exists&&snap.currentExists?'added_after_seal':ref.exists&&!snap.currentExists?'deleted_after_seal':'modified_after_seal',ref.exists,ref.hash,ref.size,snap,m.sealed.at));}
      for(const [fp,ext] of Object.entries(m.externalChanges||{})){if(!ext||seen.has(fp))continue;const snap=sourceSnapshot(fp);seen.add(fp);if(snap.deniedReason){issues.push({kind:'review_source_denied',path:fp,note:snap.deniedReason});continue;}sources.push(makeDrift(fp,'external_change_after_seal',false,null,null,snap,m.sealed.at,ext.sourceRef));}
      return {round,legacyFallback:false,manifest:m,sources,issues,warnings:[]};
    }
    const paths=new Set(Object.keys(m.entries||{})),issues=[];
    for(const claim of m.claims||[])try{for(const fp of walkClaim(claim).files)paths.add(fp);}catch(e){issues.push({kind:'review_source_unavailable',path:claim,note:e.message});}
    const sources=[];
    for(const fp of [...paths].sort()){
      const entry=(m.entries||{})[fp]||{path:fp,claimRoot:(m.claims||[]).find(c=>covers(c,fp))||fp,baselineExists:false,baselineHash:null,baselineFile:null};
      const snap=sourceSnapshot(fp);
      if(snap.deniedReason){issues.push({kind:'review_source_denied',path:fp,note:snap.deniedReason});continue;}
      const before=!!entry.baselineExists,after=!!snap.currentExists,changed=before!==after||(before&&after&&entry.baselineHash!==snap.currentHash);
      if(!changed)continue;
      const change=!before&&after?'added':before&&!after?'deleted':'modified';
      sources.push({
        kind:'round_source_diff',required:true,sourceKey:sha(Buffer.from(fp)).slice(0,24),path:fp,change,
        baselineHash:entry.baselineHash||null,currentHash:snap.currentHash||null,currentExists:after,
        baselineFile:entry.baselineFile||null,
        baselineSize:entry.baselineSize==null?null:Number(entry.baselineSize),currentSize:snap.size==null?null:Number(snap.size),
        baselineStorage:entry.baselineStorage||((before&&entry.baselineFile)?'full':before?'hash_only':null),
        locator:'item_read mode=review_source files=["'+fp.replace(/"/g,'\\"')+'"]'
      });
    }
    for(const [fp,ext] of Object.entries(m.externalChanges||{})){if(!ext||sources.some(x=>x.path===fp))continue;const snap=sourceSnapshot(fp);if(snap.deniedReason){issues.push({kind:'review_source_denied',path:fp,note:snap.deniedReason});continue;}sources.push(makeDrift(fp,'external_change',false,null,null,snap,null,ext.sourceRef));}
    return {round,legacyFallback:false,manifest:m,sources,issues,warnings:[]};
  }

  function ensureManifest(workId,round){
    const m=readManifest(workId,round)||{version:3,workRef:String(workId),round:Number(round||1),createdAt:now(),claims:[],entries:{},reviewObservations:{}};
    if(!m.entries||typeof m.entries!=='object')m.entries={};
    if(!Array.isArray(m.claims))m.claims=[];
    if(!m.reviewObservations||typeof m.reviewObservations!=='object')m.reviewObservations={};
    if(Number(m.version||0)<3)m.version=3;
    return m;
  }
  function recordObservation(node,src){
    const round=Number(node.body&&node.body.round||1),m=ensureManifest(node.id,round);
    m.reviewObservations[src.sourceKey]={sourceKey:src.sourceKey,path:src.path,observedHash:src.currentHash||null,observedExists:src.currentExists!==false,observedAt:now()};
    writeManifest(m);return src;
  }
  function observedSources(node){
    const b=node&&node.body||{},round=Number(b.round||1),m=readManifest(node.id,round),out=[];
    for(const row of Object.values(m&&m.reviewObservations||{})){
      if(!row||!row.path||!row.sourceKey||!reviewPathAllowed(node,row.path))continue;
      const snap=sourceSnapshot(row.path);
      out.push({kind:'reviewer_current_source',required:false,sourceKey:row.sourceKey,path:snap.path,change:'reviewer_current_full',baselineHash:null,currentHash:snap.currentHash,currentExists:snap.currentExists,deniedReason:snap.deniedReason,observedHash:row.observedHash||null,observedAt:row.observedAt||null,locator:'item_read mode=review_source files=["'+snap.path.replace(/"/g,'\\"')+'"]'});
    }
    return out;
  }
  function carriedSources(node,actor){
    const b=node&&node.body||{},round=Number(b.round||1),out=[];
    for(const ob of carriedObligations(b)){
      if(!ob||!ob.path)continue;
      const snap=sourceSnapshot(ob.path),sourceKey='carry-'+sha(Buffer.from(String(ob.id)+'|'+snap.path)).slice(0,24);
      const required=!!snap.deniedReason||!ob.sourceEvidenceVerified||String(ob.reviewer||'')!==String(actor||'')||String(ob.evidenceHash||'')!==String(snap.currentHash||'');
      out.push({
        kind:'carried_review_source_current',sourceKey,path:snap.path,change:'carried_current_full',
        baselineHash:null,currentHash:snap.currentHash,currentExists:snap.currentExists,deniedReason:snap.deniedReason,
        obligationId:ob.id,sourceRound:ob.sourceRound,priorEvidenceHash:ob.evidenceHash||null,
        priorReviewer:ob.reviewer||null,sourceEvidenceVerified:!!ob.sourceEvidenceVerified,required,
        locator:'item_read mode=review_source files=["'+snap.path.replace(/"/g,'\\"')+'"]',round
      });
    }
    return out;
  }
  function sourceProjection(src,round){
    return src.obligationId
      ?{round:Number(round||0),path:src.path,change:src.change,currentHash:src.currentHash,currentExists:!!src.currentExists,deniedReason:src.deniedReason||null,obligationId:src.obligationId,sourceRound:Number(src.sourceRound||0),priorEvidenceHash:src.priorEvidenceHash||null}
      :{round:Number(round||0),path:src.path,change:src.change,baselineHash:src.baselineHash,finalHash:src.finalHash||null,finalExists:src.finalExists!==false,sealedAt:src.sealedAt||null,drifted:src.drifted===true,currentHash:src.currentHash,currentExists:src.currentExists!==false,baselineSize:src.baselineSize??null,finalSize:src.finalSize??null,currentSize:src.currentSize??null,baselineStorage:src.baselineStorage||null,finalStorage:src.finalStorage||null};
  }
  function envelopeFor(node,src){
    const round=Number(node.body&&node.body.round||1),projection=sourceProjection(src,round);
    return createContextEnvelope({
      action:'review_source',completeness:'full',
      source:{ref:'work:'+node.id+':review-source:'+src.sourceKey,digest:sha(Buffer.from(JSON.stringify(projection))),kind:'review-source'},
      projection,authority:[{kind:'canonical-work',ref:'house:work:'+node.id}],
      sourceLocators:[{kind:'file',ref:src.path,locator:src.path}],omitted:[],requiredSources:[],readObligations:[]
    });
  }
  function receiptState(actor,node,src){
    const round=Number(node.body&&node.body.round||1),key=receiptKey(actor,node.id,round,src.sourceKey);
    let rec=receipts.get(key);
    if(!rec){rec=readStoredReceipt(actor,node.id,round,src.sourceKey);if(rec)receipts.set(key,rec);}
    if(!rec)return 'absent';
    try{assertContextReadReceipt(rec,{actor,action:'review_source',envelope:envelopeFor(node,src)});return 'resolved';}
    catch(_){return 'stale';}
  }
  function recordReceipt(actor,node,src){
    const round=Number(node.body&&node.body.round||1),env=envelopeFor(node,src),rec=createContextReadReceipt({actor,action:'review_source',envelope:env,at:now()});
    receipts.set(receiptKey(actor,node.id,round,src.sourceKey),rec);
    writeStoredReceipt(actor,node.id,round,src.sourceKey,rec);
    return rec;
  }

  function status(actor,node){
    const base=roundSources(node),carried=carriedSources(node,actor),observed=observedSources(node),sources=[],missing=[...base.issues.map(x=>({...x,satisfied:false,required:true,freshness:'absent'}))];
    for(const src of base.sources){
      const freshness=receiptState(actor,node,src),satisfied=freshness==='resolved';sources.push({...src,satisfied,required:true,freshness});
      if(!satisfied)missing.push({...src,satisfied:false,required:true,freshness});
    }
    for(const src of carried){
      let freshness=src.deniedReason?'absent':receiptState(actor,node,src),satisfied=!src.required||freshness==='resolved';
      if(!src.required&&freshness==='absent')freshness='resolved';
      sources.push({...src,satisfied,freshness});
      if(!satisfied)missing.push({...src,satisfied:false,freshness});
    }
    for(const src of observed){
      const freshness=src.deniedReason?'absent':receiptState(actor,node,src);
      sources.push({...src,satisfied:freshness==='resolved',required:false,freshness});
    }
    const driftedSources=sources.filter(x=>x&&x.drifted===true);
    return {...base,sources,missing,driftedSources,ready:base.issues.length===0&&missing.length===0};
  }
  function catalog(actor,node,precomputedStatus=null){
    const st=precomputedStatus||status(actor,node);
    return (st.sources||[]).map(src=>({
      ref:'review-source:'+src.sourceKey,kind:'source',observationKind:'source',freshness:src.freshness||'absent',
      path:src.path,hash:src.currentHash||null,scope:[src.path],note:src.change||src.kind
    }));
  }

  function readSource(actor,node,requested){
    if(!node||!node.body||node.body.stage!=='review')fail('REVIEW_SOURCE_STAGE','review_source is only readable during formal review');
    const req=normPath(requested),denied=fileReadDeniedReason(req);
    if(denied)fail('REVIEW_SOURCE_DENIED','review source denied: '+denied,{path:req});
    const base=roundSources(node),roundMatches=base.sources.filter(x=>x.path===req),carryMatches=carriedSources(node,actor).filter(x=>x.path===req);
    if(!roundMatches.length&&!carryMatches.length&&!reviewPathAllowed(node,req)){
      fail('REVIEW_SOURCE_OUT_OF_SCOPE','review_source 只能读取当前工作声明或继承义务覆盖的源码',{path:req});
    }
    let observationMatches=observedSources(node).filter(x=>x.path===req);
    if(!roundMatches.length&&!carryMatches.length&&!observationMatches.length){
      const snap=sourceSnapshot(req);if(snap.deniedReason)fail('REVIEW_SOURCE_DENIED',snap.deniedReason,{path:req});
      const sourceKey='observe-'+sha(Buffer.from(req)).slice(0,24);
      recordObservation(node,{kind:'reviewer_current_source',required:false,sourceKey,path:req,change:'reviewer_current_full',baselineHash:null,currentHash:snap.currentHash,currentExists:snap.currentExists,locator:'item_read mode=review_source files=["'+req.replace(/"/g,'\"')+'"]'});
      observationMatches=observedSources(node).filter(x=>x.path===req);
    }
    const matches=[...roundMatches,...carryMatches,...observationMatches];
    let roundDiff='';
    if(roundMatches.length){
      const src=roundMatches[0],sealed=src.sealedAt!=null||src.finalHash!=null||src.finalExists===false;
      if(src.kind==='post_seal_source_drift'){
        roundDiff=['[post-seal source drift: file changed after round seal / via external write]','- sealed: exists='+String(!!src.finalExists)+' sha256='+String(src.finalHash||'none'),'+ current: exists='+String(!!src.currentExists)+' sha256='+String(src.currentHash||'none')].join('\n');
      }else{
      const beforeStored=!!(src.baselineFile&&fs.existsSync(src.baselineFile));
      const afterStored=sealed
        ?!!(src.finalExists&&src.finalFile&&fs.existsSync(src.finalFile))
        :!!(src.currentHash&&fs.existsSync(src.path)&&Number(src.currentSize||0)<=fileBudget);
      const hashOnly=(src.baselineExists&&!beforeStored)||(sealed&&src.finalExists&&!afterStored)||(!sealed&&src.currentExists&&!afterStored);
      if(hashOnly){
        const afterHash=sealed?src.finalHash:src.currentHash,afterSize=sealed?src.finalSize:src.currentSize,afterExists=sealed?src.finalExists:src.currentExists;
        roundDiff=[
          '[hash-only review source: content exceeds evidence byte budget]',
          '- before: exists='+String(!!src.baselineExists)+' size='+String(src.baselineSize??'unknown')+' sha256='+String(src.baselineHash||'none'),
          '+ after: exists='+String(!!afterExists)+' size='+String(afterSize??'unknown')+' sha256='+String(afterHash||'none')
        ].join('\n');
      }else{
        const before=beforeStored?src.baselineFile:'/dev/null';
        const after=sealed?(afterStored?src.finalFile:'/dev/null'):(src.currentHash&&fs.existsSync(src.path)?src.path:'/dev/null');
        const d=spawnSync('diff',['-u','--label',src.path+' (before)','--label',src.path+(sealed?' (round final)':' (after)'),before,after],{encoding:'utf8',maxBuffer:16*1024*1024});
        if(d.error||![0,1].includes(d.status))fail('REVIEW_DIFF_FAILED','unable to build review diff: '+String(d.error&&d.error.message||d.stderr||d.status));
        roundDiff=String(d.stdout||'')||'(no content diff; re-read review context)';
      }
      }
    }
    let currentFull='';
    const sealedDrift=roundMatches.some(x=>x&&x.drifted===true);
    if(carryMatches.length||observationMatches.length||sealedDrift){
      const snap=sourceSnapshot(req);
      if(snap.deniedReason)fail('REVIEW_SOURCE_DENIED',snap.deniedReason,{path:req});
      if(snap.currentExists){
        currentFull=Number(snap.size||0)>fileBudget
          ?'[hash-only current source: size='+String(snap.size)+' sha256='+String(snap.currentHash||'none')+']'
          :fs.readFileSync(req,'utf8');
      }else currentFull='(current file is missing)';
    }
    const proofReceipts=matches.map(src=>recordReceipt(actor,node,src));
    const primary=carryMatches[0]||roundMatches[0]||observationMatches[0];
    return {
      source:{...clone(primary),baselineFile:undefined,finalFile:undefined,diff:roundMatches.length&&(carryMatches.length||observationMatches.length||sealedDrift)?roundDiff+'\n\n【交工后当前完整源码】\n'+currentFull:roundMatches.length?roundDiff:currentFull,
        proofs:matches.map(src=>({kind:src.kind,sourceKey:src.sourceKey,obligationId:src.obligationId||null,sourceRound:src.sourceRound||null,currentHash:src.currentHash,currentExists:src.currentExists!==false}))},
      receipt:proofReceipts[0],receipts:proofReceipts
    };
  }
  function assertReady(actor,node){
    const s=status(actor,node);
    if(!s.ready)fail('REVIEW_SOURCE_READ_REQUIRED','formal review still has unread/invalid source evidence',{missing:s.missing});
    return s;
  }

  return Object.freeze({root,captureBaseline,sealRound,recordExternalChanges,roundSources,carriedSources,observedSources,status,catalog,readSource,assertReady});
}

module.exports={createSourceEvidence};
