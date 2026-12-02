'use strict';
// Shared provider usage normalization. No dependency on chat or a private host.
function normalizedUsage(usage){
  const u=usage&&typeof usage==='object'?usage:{},inputDetails=u.input_tokens_details||u.inputTokensDetails||{},promptDetails=u.prompt_tokens_details||u.promptTokensDetails||{};
  const input=Number(u.input_tokens??u.inputTokens??u.prompt_tokens??u.promptTokens??0)||0;
  const output=Number(u.output_tokens??u.outputTokens??u.completion_tokens??u.completionTokens??0)||0;
  const cacheRead=Number(u.cache_read_input_tokens??u.cacheReadInputTokens??u.cacheReadTokens??u.cachedInputTokens??u.prompt_cache_hit_tokens??u.promptCacheHitTokens??promptDetails.cached_tokens??promptDetails.cachedTokens??inputDetails.cached_tokens??inputDetails.cachedTokens??0)||0;
  const cacheCreate=Number(u.cache_creation_input_tokens??u.cacheCreationInputTokens??u.cacheWriteTokens??u.prompt_cache_creation_tokens??promptDetails.cache_write_tokens??inputDetails.cache_write_tokens??0)||0;
  const missRaw=u.cacheMissInputTokens??u.prompt_cache_miss_tokens??u.promptCacheMissTokens??u.cache_miss_input_tokens;
  const hasMiss=missRaw!==undefined&&missRaw!==null&&Number.isFinite(Number(missRaw));
  // A compatible relay can report all input in inputTokens and the non-hit
  // portion in cacheMissInputTokens, including tokens just written to cache.
  // Native Anthropic input_tokens instead excludes both read and write lanes.
  const reportedTotal=u.total_tokens??u.totalTokens;
  const combinedMiss=hasMiss&&Number(missRaw)+cacheRead===input;
  const inclusiveTotal=reportedTotal!=null&&input+output===Number(reportedTotal);
  const inclusive=u.prompt_tokens!=null||u.promptTokens!=null||u.prompt_cache_hit_tokens!=null||
    promptDetails.cached_tokens!=null||promptDetails.cachedTokens!=null||inputDetails.cached_tokens!=null||inputDetails.cachedTokens!=null||
    (combinedMiss&&inclusiveTotal);
  const uncached=hasMiss
    ?Math.max(0,Number(missRaw)-(inclusive&&combinedMiss?cacheCreate:0))
    :Math.max(0,input-(inclusive?cacheRead+cacheCreate:0));
  const observed=Math.max(input,cacheRead+uncached+cacheCreate);
  return{inputTokens:input,uncachedInputTokens:uncached,observedInputTokens:observed,outputTokens:output,cacheReadTokens:cacheRead,cacheCreationTokens:cacheCreate,cacheReadRate:observed>0?cacheRead/observed:null};
}

function aggregateNormalizedUsage(parts){
  const rows=(parts||[]).map(normalizedUsage),sum=key=>rows.reduce((n,r)=>n+(Number(r&&r[key])||0),0);
  const out={inputTokens:sum('inputTokens'),uncachedInputTokens:sum('uncachedInputTokens'),observedInputTokens:sum('observedInputTokens'),outputTokens:sum('outputTokens'),cacheReadTokens:sum('cacheReadTokens'),cacheCreationTokens:sum('cacheCreationTokens'),providerRequestCount:rows.length};
  out.cacheReadRate=out.observedInputTokens>0?out.cacheReadTokens/out.observedInputTokens:null;
  return out;
}

module.exports={normalizedUsage,aggregateNormalizedUsage};
