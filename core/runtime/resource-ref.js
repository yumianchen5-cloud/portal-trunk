'use strict';

// ResourceRef is the shared evidence identifier, not a new owner of the underlying resource.
const RESOURCE_KINDS=Object.freeze([
  'runtime','contract','store','file','node','event','relation','setting','artifact','provider'
]);
function text(v,label){const out=String(v==null?'':v).trim();if(!out)throw new Error(label+' required');return out;}
function normalizeResourceRef(raw){
  const r=raw&&typeof raw==='object'?raw:{},kind=text(r.kind,'resource kind');
  if(!RESOURCE_KINDS.includes(kind))throw new Error('unknown resource kind: '+kind);
  const id=text(r.id,'resource id'),scope=String(r.scope||'house').trim()||'house';
  const version=r.version==null?null:String(r.version);
  const subpath=r.subpath==null?null:String(r.subpath).trim()||null;
  return Object.freeze({scheme:'house',kind,scope,id,version,subpath});
}
function baseKey(r){
  return ['house',encodeURIComponent(r.scope),encodeURIComponent(r.kind),encodeURIComponent(r.id),
    r.subpath?encodeURIComponent(r.subpath):''].join(':');
}
function resourceIdentityKey(raw){return baseKey(normalizeResourceRef(raw));}
function resourceKey(raw){
  const r=normalizeResourceRef(raw);
  return baseKey(r)+(r.version==null?'':'@'+encodeURIComponent(r.version));
}
function sameResource(a,b,{ignoreVersion=true}={}){
  const x=normalizeResourceRef(a),y=normalizeResourceRef(b);
  return x.scheme===y.scheme&&x.kind===y.kind&&x.scope===y.scope&&x.id===y.id&&
    x.subpath===y.subpath&&(ignoreVersion||x.version===y.version);
}
// Collision is a question about the same underlying target, not the resource's declared version.
// A declared whole resource collides with every child; two disjoint children do not.
function overlaps(a,b){
  const x=normalizeResourceRef(a),y=normalizeResourceRef(b);
  if(x.kind!==y.kind||x.scope!==y.scope)return false;
  const canonical=p=>p.split(String.fromCharCode(92)).join('/').split('/').filter(Boolean).join('/');
  const nested=(px,py)=>px===py||px.startsWith(py+'/')||py.startsWith(px+'/');
  // File claims may name a whole directory as their id and a nested file as another id.
  // Compare canonical paths; segment boundaries prevent /repo/a from colliding with /repo/abc.
  if(x.kind==='file'&&x.id.startsWith('/')&&y.id.startsWith('/')){
    const path=require('path').posix;
    const full=r=>path.resolve(r.id,r.subpath||'.');
    return nested(full(x),full(y));
  }
  if(x.id!==y.id)return false;
  if(x.subpath===null||y.subpath===null)return true;
  return nested(canonical(x.subpath),canonical(y.subpath));
}
module.exports={RESOURCE_KINDS,normalizeResourceRef,resourceIdentityKey,resourceKey,sameResource,overlaps};