/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Windows AVSDK and PortAudio use different identifiers and opposite directions.
export type Lines = { receiveLine:string; sendLine:string };
export const lineNames = /^(CABLE(?:-[A-D])?|HI-FI CABLE)$/;

export function endpoint(name:unknown, side:'INPUT'|'OUTPUT') {
  if (typeof name!=='string' || name.length>256) return null;
  const match=/^(CABLE(?:[- ][A-D])?|HI-FI CABLE) (INPUT|OUTPUT) \((?:\d+- )?VB-AUDIO(?: [^()\r\n]+)?\)$/i.exec(name);
  if (!match || match[2].toUpperCase()!==side) return null;
  return match[1].toUpperCase().replace(/^CABLE /,'CABLE-');
}

type Device = {id?:unknown;name?:unknown};
type Routing = {ready?:unknown;selection?:{input?:Device;output?:Device}};

function nativeLine(device:Device|undefined,side:'INPUT'|'OUTPUT') {
  if (!device || typeof device.id!=='number' || !Number.isInteger(device.id) ||
      device.id<=0 || device.id>0x7fffffff) return null;
  return endpoint(device.name,side);
}

// A ready flag alone can also describe the real microphone or an unrelated pair.
export function nativeRoutes(value:unknown):Lines|null {
  const routing=value as Routing|null;
  if (routing?.ready!==true) return null;
  const sendLine=nativeLine(routing.selection?.input,'OUTPUT');
  const receiveLine=nativeLine(routing.selection?.output,'INPUT');
  return receiveLine && sendLine && receiveLine!==sendLine ? {receiveLine,sendLine} : null;
}
