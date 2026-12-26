/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {once} from 'node:events';
import {WebSocketServer, WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';

export const asr='conversation.item.input_audio_transcription.';
export const tts='response.output_audio.';
export const sample=(value=5000,length=1920)=>{
  const pcm=Buffer.alloc(length);
  for(let i=0;i+1<length;i+=2) pcm.writeInt16LE(value,i);
  return pcm.toString('base64');
};

export async function fakeSeed(t,{manual=false}={}) {
  const key=randomUUID();
  const server=new WebSocketServer({host:'127.0.0.1',port:0,path:'/voice'});
  await once(server,'listening');
  const url='ws://127.0.0.1:'+server.address().port+'/voice';
  const sessions=[];
  const input=[];
  const times=[];
  const events=type=>input.filter(e=>e.type===type);
  const send=(type,fields={})=>sessions.at(-1).socket.send(JSON.stringify({type,...fields}));
  const output=(event,turn,fields={})=>send(tts+event,{response_id:'r'+turn,question_id:'q'+turn,...fields});
  server.on('connection',(socket,req)=>{
    sessions.push({socket,authorized:req.headers['x-api-key']===key});
    socket.on('message',data=>{
      const event=JSON.parse(data.toString());
      input.push(event);
      if (event.type==='input_audio_buffer.append') times.push(performance.now());
      if (!manual && event.type==='session.create') socket.send(JSON.stringify({type:'session.created',session:{id:'temporary'}}));
      if (event.type==='session.close') socket.send(JSON.stringify({type:'session.closed'}));
    });
  });
  t.after(async()=>{
    const closed=once(server,'close');
    for (const ws of server.clients) ws.terminate();
    server.close();
    await closed;
  });
  return {key,url,input,times,events,send,output,sessions,
    options:{voice:'test_voice',open:()=>new WebSocket(url,{headers:{'X-Api-Key':key}})}};
}
