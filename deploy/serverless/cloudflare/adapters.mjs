import {anthropicAtom} from './sources/anthropic-native.mjs';
export async function transformResponse(ref,response){
 if(ref==='codex-public-atom'||/^hub-[a-z0-9-]{1,75}$/.test(ref))return response;
 if(['anthropic-news','anthropic-engineering'].includes(ref))return anthropicAtom(ref,{upstreamResponse:response,fullText:false});
 throw Error('source-not-allowed');
}
