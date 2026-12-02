'use strict';

const RUNTIME_CONTRACT_VERSION='house.runtime.slice1.v1';
const CANONICAL_RELATIONS=Object.freeze(['contains','blocks','depends_on','syncs_with','leads_to','derives_from']);
const LEGACY_RELATIONS=Object.freeze(['causes','based_on','constrains','governed_by']);
const TERMINAL_SIGNALS=Object.freeze(['close','expire','supersede','delete']);

function clone(v){return v==null?v:JSON.parse(JSON.stringify(v));}
function requiredText(v,label){const out=String(v==null?'':v).trim();if(!out)throw new Error(label+' required');return out;}
function uniqueStrings(v){return[...new Set((Array.isArray(v)?v:[]).map(x=>String(x||'').trim()).filter(Boolean))];}
function runtimeErr(message,code,extra={}){return Object.assign(new Error(message),{code,...extra});}

function normalizeNaPolicy(raw,label){
  const p=raw&&typeof raw==='object'?clone(raw):null;
  if(!p||!Object.keys(p).length)throw runtimeErr(label+' required',label.toUpperCase().replace(/[^A-Z0-9]+/g,'_')+'_REQUIRED');
  if(p.mode==='na'){
    return Object.freeze({mode:'na',reason:requiredText(p.reason,label+'.reason')});
  }
  return p;
}

function normalizeLifecycleMemoryPolicy(raw){
  const p=normalizeNaPolicy(raw,'lifecycleMemoryPolicy');
  if(p.mode==='na')return p;
  const significantEvents=uniqueStrings(p.significantEvents);
  const terminalSignals=uniqueStrings(p.terminalSignals);
  if(!significantEvents.length&&!terminalSignals.length){
    throw new Error('lifecycleMemoryPolicy significantEvents or terminalSignals required');
  }
  for(const x of terminalSignals)if(!TERMINAL_SIGNALS.includes(x))throw new Error('unknown lifecycle terminal signal: '+x);

  const terminalActionSignals={};
  const rawMap=p.terminalActionSignals&&typeof p.terminalActionSignals==='object'&&!Array.isArray(p.terminalActionSignals)
    ?p.terminalActionSignals
    :{};
  for(const [rawAction,rawSignal] of Object.entries(rawMap)){
    const action=requiredText(rawAction,'lifecycleMemoryPolicy terminal action');
    const signal=requiredText(rawSignal,'lifecycleMemoryPolicy terminal action signal');
    if(!terminalSignals.includes(signal)){
      throw runtimeErr(
        'terminal action '+action+' maps to undeclared terminal signal '+signal,
        'LIFECYCLE_TERMINAL_ACTION_INVALID',
        {action,signal}
      );
    }
    terminalActionSignals[action]=signal;
  }
  if(terminalSignals.length){
    if(!Object.keys(terminalActionSignals).length){
      throw runtimeErr(
        'lifecycleMemoryPolicy.terminalActionSignals required when terminalSignals are declared',
        'LIFECYCLE_TERMINAL_ACTION_REQUIRED'
      );
    }
    const mapped=new Set(Object.values(terminalActionSignals));
    for(const signal of terminalSignals){
      if(!mapped.has(signal)){
        throw runtimeErr(
          'terminal signal has no trusted action mapping: '+signal,
          'LIFECYCLE_TERMINAL_ACTION_REQUIRED',
          {signal}
        );
      }
    }
  }

  return Object.freeze({
    mode:'active',
    significantEvents,
    terminalSignals,
    terminalActionSignals:Object.freeze({...terminalActionSignals}),
    tombstonePolicy:requiredText(p.tombstonePolicy,'lifecycleMemoryPolicy.tombstonePolicy'),
    projectionIntent:requiredText(p.projectionIntent,'lifecycleMemoryPolicy.projectionIntent'),
    targetsPolicy:requiredText(p.targetsPolicy,'lifecycleMemoryPolicy.targetsPolicy'),
    sourceRefPolicy:requiredText(p.sourceRefPolicy,'lifecycleMemoryPolicy.sourceRefPolicy'),
    privacyPolicy:requiredText(p.privacyPolicy,'lifecycleMemoryPolicy.privacyPolicy')
  });
}

function normalizeHumanVisiblePolicy(raw){
  const p=normalizeNaPolicy(raw,'humanVisiblePolicy');
  if(p.mode==='na')return p;
  const eventTypes=p.eventTypes==='all'?'all':uniqueStrings(p.eventTypes);
  if(eventTypes!=='all'&&!eventTypes.length)throw new Error('humanVisiblePolicy.eventTypes required');
  return Object.freeze({
    mode:'settings-controlled',
    eventTypes,
    categoryPolicy:String(p.categoryPolicy||'event-type'),
    projectionIntent:String(p.projectionIntent||'human-visible')
  });
}

function normalizeCapabilitySpec(raw){
  const s=raw&&typeof raw==='object'?{...raw}:{};
  return Object.freeze({
    id:requiredText(s.id,'capability id'),
    owner:requiredText(s.owner,'capability owner'),
    version:Number(s.version||1),
    description:String(s.description||'').trim(),
    publicContract:clone(s.publicContract||{}),
    schemaRef:s.schemaRef?String(s.schemaRef):null,
    validatorRef:s.validatorRef?String(s.validatorRef):null,
    policyRef:s.policyRef?String(s.policyRef):null
  });
}

function normalizeTypeSpec(raw){
  const s=raw&&typeof raw==='object'?{...raw}:{};
  return Object.freeze({
    id:requiredText(s.id,'type id'),
    domain:requiredText(s.domain,'type domain'),
    owner:requiredText(s.owner,'type owner'),
    version:Number(s.version||1),
    capabilities:uniqueStrings(s.capabilities),
    fields:clone(s.fields||[]),
    projection:clone(s.projection||{}),
    queryIndexFields:uniqueStrings(s.queryIndexFields),
    resourcePolicy:clone(s.resourcePolicy||{}),
    schemaRef:s.schemaRef?String(s.schemaRef):null,
    validatorRef:s.validatorRef?String(s.validatorRef):null,
    policyRef:s.policyRef?String(s.policyRef):null,
    lifecycleMemoryPolicy:normalizeLifecycleMemoryPolicy(s.lifecycleMemoryPolicy),
    humanVisiblePolicy:normalizeHumanVisiblePolicy(s.humanVisiblePolicy)
  });
}

function normalizeDomainSpec(raw){
  const s=raw&&typeof raw==='object'?{...raw}:{};
  const transitions=s.transitions&&typeof s.transitions==='object'?{...s.transitions}:{};
  const create=typeof s.create==='function'?s.create:null;
  const createEventType=create?requiredText(s.createEventType,'domain createEventType'):null;
  const permissions=s.permissions&&typeof s.permissions==='object'?clone(s.permissions):{};
  const eventTypes={};
  const rawEventTypes=s.eventTypes&&typeof s.eventTypes==='object'&&!Array.isArray(s.eventTypes)?s.eventTypes:{};
  for(const [rawAction,rawEventType] of Object.entries(rawEventTypes)){
    const action=requiredText(rawAction,'domain event action');
    if(typeof transitions[action]!=='function'){
      throw runtimeErr('domain event type maps an unregistered action: '+action,'DOMAIN_EVENT_ACTION_UNREGISTERED',{action});
    }
    eventTypes[action]=requiredText(rawEventType,'domain event type');
  }
  for(const action of Object.keys(transitions)){
    if(typeof transitions[action]!=='function')continue;
    if(!eventTypes[action]){
      throw runtimeErr('domain action has no canonical event type: '+action,'DOMAIN_EVENT_TYPE_REQUIRED',{action});
    }
  }
  return Object.freeze({
    id:requiredText(s.id,'domain id'),
    owner:requiredText(s.owner,'domain owner'),
    canonicalWriter:requiredText(s.canonicalWriter,'domain canonicalWriter'),
    version:Number(s.version||1),
    stateSchema:clone(s.stateSchema||{}),
    transitions,
    create,
    createEventType,
    eventTypes:Object.freeze({...eventTypes}),
    permissions,
    capabilities:uniqueStrings(s.capabilities),
    mutationPolicy:clone(s.mutationPolicy||{}),
    projection:clone(s.projection||{}),
    queryIndexFields:uniqueStrings(s.queryIndexFields),
    resourcePolicy:clone(s.resourcePolicy||{}),
    schemaRef:s.schemaRef?String(s.schemaRef):null,
    validatorRef:s.validatorRef?String(s.validatorRef):null,
    policyRef:s.policyRef?String(s.policyRef):null,
    lifecycleMemoryPolicy:normalizeLifecycleMemoryPolicy(s.lifecycleMemoryPolicy),
    humanVisiblePolicy:normalizeHumanVisiblePolicy(s.humanVisiblePolicy),
    consumerPolicies:clone(s.consumerPolicies||{})
  });
}

function normalizeIdentitySpec(raw){
  const s=raw&&typeof raw==='object'?{...raw}:{};
  return Object.freeze({
    id:requiredText(s.id,'identity id'),
    kind:requiredText(s.kind,'identity kind'),
    capabilities:uniqueStrings(s.capabilities),
    policyRefs:uniqueStrings(s.policyRefs),
    domain:s.domain==null?null:requiredText(s.domain,'identity domain'),
    schemaRef:s.schemaRef?String(s.schemaRef):null,
    validatorRef:s.validatorRef?String(s.validatorRef):null,
    policyRef:s.policyRef?String(s.policyRef):null,
    version:Number(s.version||1)
  });
}

function normalizeConnectorSpec(raw){
  const s=raw&&typeof raw==='object'?{...raw}:{};
  return Object.freeze({
    id:requiredText(s.id,'connector id'),
    capability:requiredText(s.capability,'connector capability'),
    schemaRef:s.schemaRef?String(s.schemaRef):null,
    validatorRef:s.validatorRef?String(s.validatorRef):null,
    policyRef:s.policyRef?String(s.policyRef):null,
    version:Number(s.version||1)
  });
}

function normalizeNamedRefSpec(raw,label){
  const s=raw&&typeof raw==='object'?{...raw}:{};
  return Object.freeze({
    id:requiredText(s.id,label+' id'),
    owner:requiredText(s.owner||'runtime',label+' owner'),
    version:Number(s.version||1),
    description:String(s.description||'')
  });
}

function normalizeConsumerSpec(raw){
  const s=raw&&typeof raw==='object'?raw:{};
  if(typeof s.plan!=='function')throw new Error('consumer plan required');
  return Object.freeze({
    id:requiredText(s.id,'consumer id'),
    policyField:s.policyField?requiredText(s.policyField,'consumer policyField'):null,
    policyKey:s.policyKey?requiredText(s.policyKey,'consumer policyKey'):null,
    version:Number(s.version||1),
    plan:s.plan
  });
}

function normalizeTargetTransitionSpec(raw){
  const s=raw&&typeof raw==='object'?raw:{};
  if(typeof s.apply!=='function')throw new Error('target transition apply required');
  return Object.freeze({
    id:requiredText(s.id,'target transition id'),
    fromDomain:requiredText(s.fromDomain,'target transition fromDomain'),
    toDomain:requiredText(s.toDomain,'target transition toDomain'),
    sourceAction:requiredText(s.sourceAction,'target transition sourceAction'),
    targetAction:requiredText(s.targetAction,'target transition targetAction'),
    eventType:requiredText(s.eventType,'target transition eventType'),
    canonicalWriter:requiredText(s.canonicalWriter,'target transition canonicalWriter'),
    toType:s.toType==null?null:String(s.toType),
    version:Number(s.version||1),
    apply:s.apply
  });
}

function identityIsActive(identityPolicy,actor){
  if(!identityPolicy)return false;
  if(typeof identityPolicy.isIdentityActive==='function')return !!identityPolicy.isIdentityActive(actor);
  if(typeof identityPolicy.isActiveIdentity==='function')return !!identityPolicy.isActiveIdentity(actor);
  if(typeof identityPolicy.isActive==='function')return !!identityPolicy.isActive(actor);
  return true;
}

function identityPolicyProjection(identityPolicy,{actor,rule=null,action=null,domain=null,resource=null,kind=null}={}){
  const active=identityIsActive(identityPolicy,actor);
  if(!active)return Object.freeze({active:false,permission:false,relevance:false,routing:[]});
  const ctx={actor,rule,action,domain,resource:clone(resource),kind};
  const raw=identityPolicy&&typeof identityPolicy.projectAccess==='function'?identityPolicy.projectAccess(ctx):null;
  const permission=raw&&typeof raw.permission==='boolean'?raw.permission:null;
  const relevance=raw&&typeof raw.relevance==='boolean'
    ?raw.relevance
    :(identityPolicy&&typeof identityPolicy.isRelevant==='function'?!!identityPolicy.isRelevant(ctx):null);
  const routing=raw&&raw.routing!=null
    ?uniqueStrings(raw.routing)
    :(identityPolicy&&typeof identityPolicy.routingFor==='function'?uniqueStrings(identityPolicy.routingFor(ctx)):[]);
  return Object.freeze({active:true,permission,relevance,routing});
}

function permissionAllows(spec,actor,action,identityPolicy,context={}){
  if(!identityIsActive(identityPolicy,actor))return false;
  const rule=spec&&spec.permissions&&spec.permissions[action];
  if(rule==null)return false;
  const projected=identityPolicyProjection(identityPolicy,{actor,rule,action,domain:spec.id,resource:context.target||context.resource||context.row||null,kind:context.kind||null});
  if(projected.permission!=null)return projected.permission;
  if(rule==='any-house-member')return !!(typeof identityPolicy.isHouseMember==='function'&&identityPolicy.isHouseMember(actor));
  if(rule==='owner')return !!(typeof identityPolicy.isOwner==='function'&&identityPolicy.isOwner(actor));
  if(Array.isArray(rule))return rule.includes(actor);
  if(typeof identityPolicy.allowsPermission==='function'){
    return !!identityPolicy.allowsPermission({actor,rule,action,domain:spec.id,...context});
  }
  return false;
}

function readPermissionAllows(spec,actor,identityPolicy,context={}){
  if(!identityIsActive(identityPolicy,actor))return false;
  const resource=context.resource||context.target||context.row||null;
  const row=context.row||resource;
  const kind=context.kind||'node';
  const rule=spec&&spec.permissions&&spec.permissions.read;
  if(rule==null)return false;
  const projected=identityPolicyProjection(identityPolicy,{actor,rule,action:'read',domain:spec.id,resource,kind});
  if(projected.permission!=null)return projected.permission;
  if(identityPolicy&&typeof identityPolicy.canReadFact==='function'){
    return !!identityPolicy.canReadFact({
      actor,kind,row:clone(row),resource:clone(resource),domainSpec:spec,
      store:clone(context.store||null),typeSpec:clone(context.typeSpec||null)
    });
  }
  return permissionAllows(spec,actor,'read',identityPolicy,{...context,resource,row,kind});
}

// 每个 factory 自己持有一个闭包 brand，并把原始 credential 放在 WeakMap。
// actorFrom 每次都重新向 authority 解析 credential：已签出的 context 不会把撤销状态缓存住。
function createAuthContextFactory(resolveCredential){
  if(typeof resolveCredential!=='function')throw new Error('credential resolver required');
  const brand=Symbol('house.runtime.auth-context.instance');
  const credentialByContext=new WeakMap();

  function resolveActor(credential){
    const resolved=resolveCredential(credential);
    if(resolved&&typeof resolved==='object'&&resolved.active===false){
      const err=new Error('authenticated identity inactive');
      err.code='AUTH_IDENTITY_INACTIVE';
      throw err;
    }
    const actor=typeof resolved==='string'?resolved:resolved&&resolved.actor;
    return requiredText(actor,'authenticated actor');
  }

  function fromCredential(credential){
    const who=resolveActor(credential);
    const context=Object.freeze({actor:who,[brand]:true});
    credentialByContext.set(context,credential);
    return context;
  }

  function actorFrom(auth){
    if(!auth||auth[brand]!==true||!credentialByContext.has(auth)){
      const err=new Error('authenticated runtime context required');
      err.code='AUTH_CONTEXT_REQUIRED';
      throw err;
    }
    const who=resolveActor(credentialByContext.get(auth));
    if(String(auth.actor||'').trim()!==who){
      const err=new Error('authenticated identity changed; issue a new context');
      err.code='AUTH_IDENTITY_CHANGED';
      throw err;
    }
    return who;
  }

  return Object.freeze({fromCredential,actorFrom});
}

function assertCanonicalSemanticEvent(event){
  if(!event||typeof event!=='object'||Array.isArray(event))throw new Error('semanticEvent required');
  const allowed=new Set(['eventType','summary','payload']);
  const extra=Object.keys(event).filter(k=>!allowed.has(k));
  if(extra.length){
    throw runtimeErr(
      'semanticEvent contains caller-controlled canonical fields: '+extra.join(','),
      'SEMANTIC_EVENT_FIELD_FORBIDDEN',
      {fields:extra}
    );
  }
  const eventType=requiredText(event.eventType,'semanticEvent.eventType');
  const summary=requiredText(event.summary,'semanticEvent.summary');
  const payload=event.payload==null?{}:clone(event.payload);
  if(payload==null||typeof payload!=='object'||Array.isArray(payload)){
    throw runtimeErr('semanticEvent.payload must be an object','SEMANTIC_EVENT_PAYLOAD_INVALID');
  }
  return{eventType,summary,payload};
}

module.exports={
  RUNTIME_CONTRACT_VERSION,
  CANONICAL_RELATIONS,
  LEGACY_RELATIONS,
  TERMINAL_SIGNALS,
  normalizeLifecycleMemoryPolicy,
  normalizeHumanVisiblePolicy,
  normalizeCapabilitySpec,
  normalizeTypeSpec,
  normalizeDomainSpec,
  normalizeIdentitySpec,
  normalizeConnectorSpec,
  normalizeNamedRefSpec,
  normalizeConsumerSpec,
  normalizeTargetTransitionSpec,
  identityIsActive,
  identityPolicyProjection,
  permissionAllows,
  readPermissionAllows,
  createAuthContextFactory,
  assertCanonicalSemanticEvent
};