/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { once } from 'node:events';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

export async function fakeBridge(t) {
  const token = randomBytes(32).toString('hex');
  const binding = { enabled:true, selfId:'10000001', peerId:'10000002', personaId:'demo-persona',
    sessionId:'demo-session', autoAnswer:false, allowDial:true };
  const state = { bootId:'boot-a', selfId:binding.selfId, eventSeq:1, host:{
    bootId:'av-a', ready:true, routeReady:true, nativeProfile:{id:'qq-win32-9.9.36-53644-x64'},
    audioRouting:{ready:true,selection:{
      input:{id:12,name:'CABLE-A Output (VB-Audio Cable A)'},
      output:{id:34,name:'CABLE Input (VB-Audio Virtual Cable)'},
    }},
  }, call:null };
  const capabilities = Object.fromEntries(['accept','reject','hangup','dial'].map(action =>
    ['private.' + action, {status:'supported'}]));
  const commands = [];
  const controller = {
    status: () => state,
    getEvents: () => ({bootId:state.bootId,nextSeq:state.eventSeq,events:[]}),
    probe: () => ({ bootId:state.bootId, selfId:state.selfId, capabilities }),
    control(operation, body) {
      commands.push({operation, ...body});
      return { status:'submitted', callId:body.callId ?? 'outgoing-a', operation, requestId:body.requestId };
    },
  };
  const server = process.env.WHALECALL_HTTP_MODULE
    ? (await import(pathToFileURL(process.env.WHALECALL_HTTP_MODULE).href)).createHttpServer(controller, token)
    : createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
      const respond = (data, code = 200) => res.writeHead(code,{'Content-Type':'application/json'})
        .end(JSON.stringify({ ok:true, protocolVersion:1, data }));
      if (req.method === 'GET' && req.url === '/v1/status') return respond(controller.status());
      if (req.method === 'GET' && req.url.startsWith('/v1/events?')) return respond(controller.getEvents());
      if (req.method === 'GET' && req.url === '/v1/capabilities') return respond(controller.probe());
      const match = /^\/v1\/calls\/(dial|accept|hangup|reject)$/.exec(req.url);
      if (!match || req.method !== 'POST') return res.writeHead(404).end();
      let text = '';
      for await (const chunk of req) text += chunk;
      respond(controller.control(match[1], JSON.parse(text)), 202);
    });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return { disconnect: () => server.closeAllConnections(), binding:{...binding,port:server.address().port}, token, state, capabilities, commands, controller,
    incoming: { id:'incoming-a', kind:'private', media:'audio', direction:'incoming', phase:'ringing',
      callerUin:binding.peerId, peerUin:binding.peerId, peerIdentitySource:'native-invite', acceptReady:true },
    outgoing: { id:'outgoing-a', kind:'private', media:'audio', direction:'outgoing', phase:'dialing',
      peerUin:binding.peerId, peerIdentitySource:'verified-dial' } };
}
