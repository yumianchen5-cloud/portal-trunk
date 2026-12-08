'use strict';
// Compact tool evidence consumed by both chat and Run.
function toolResultPreview(payload={}){
  const detail=payload.detailText??payload.error??payload.output??payload.message??payload.structuredContent??'';
  const text=typeof detail==='string'?detail:JSON.stringify(detail);
  return text.length>2400?text.slice(0,1800)+' … '+text.slice(-600):text;
}

module.exports={toolResultPreview};
