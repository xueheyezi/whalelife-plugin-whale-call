/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
export const binding={selfId:'10000001',peerId:'10000002',sessionId:'demo-session',personaId:'demo-persona'};
export const profile={...binding,enabled:true,style:'语气轻快，称呼对方小渔',background:'一起看过萤火虫',
  recentPairs:3,rememberCalls:true,shareWithChat:true};
export function messages(key='ext-1',user='今晚看月亮吗',assistant='小渔，等云散了就去呀',patch={}) {
  const {selfId,peerId,sessionId,personaId}=binding;
  const route={session:sessionId,channel:'qq',account:selfId,peer:'direct:'+peerId,external_message_id:key};
  const base={...route,type:'message',origin:{channel:'qq',plugin:'qq'},sender:peerId,
    persona_id:personaId,persona_revision:'version-a'};
  return [{...base,role:'user',text:user,...patch},{...base,role:'assistant',text:assistant,...patch},
    {...route,type:'channel_receipt',direction:'in',text:assistant,status:'sent',...patch}];
}

export function speak(s,n,user,assistant) {
  const ids={question_id:'q'+n,response_id:'r'+n};
  const input='conversation.item.input_audio_transcription.';
  s.send(input+'started',{item_id:'i'+n});
  s.send(input+'completed',{item_id:'i'+n,transcript:user});
  s.send('response.output_text.done',{...ids,text:assistant});
  s.output('started',n,{response_id:''});
  s.output('delta',n,{delta:Buffer.alloc(1920,6).toString('base64')});
  s.output('done',n);
}
