/*! Copyright (c) 2026 xueheyezi and WhaleCall contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import {excerpt,type Pair} from './persona.ts';

type Draft={item:string;user:string;answer?:{question:string;response:string;text:string};
  audio?:{question:string;response:string};total:number;pending:number};
export type Receipt=(played:boolean)=>void;

// ASR item IDs and synthesis question IDs are separate namespaces. Accept only
// a single completed utterance in the current listening interval. The two
// output streams must explicitly identify the same question AND response.
export class PlayedTurns {
  private save:(pair:Pair)=>void;
  private draft?:Draft;

  constructor(save:(pair:Pair)=>void) { this.save=save; }

  discard() { this.draft=undefined; }

  start(item:string) {
    this.draft={item,user:'',total:0,pending:0};
  }

  transcribed(item:string,text:unknown) {
    const d=this.draft;
    if (!d || d.user || (d.item && d.item!==item)) return this.discard();
    d.user=excerpt(text);
    if (!d.user) this.discard();
  }

  waitingText(question:string,response:string) {
    const audio=this.draft?.audio;
    return !!audio && audio.question===question && audio.response===response;
  }

  text(question:string,response:string,value:unknown) {
    const d=this.draft;
    if (!d) return;
    const text=excerpt(value);
    // Synthesis may skip parenthetical directions. Their audibility is unknown.
    if (/[()（）]/u.test(text)) return this.discard();
    if (!d.user || !text || !question || !response || d.answer) return this.discard();
    d.answer={question,response,text};
    this.finish(d);
  }

  frame():Receipt|undefined {
    const d=this.draft;
    if (!d) return;
    if (d.audio || !d.user) { this.discard(); return; }
    d.total++;
    d.pending++;
    let received=false;
    return played=>{
      if (this.draft!==d || received) return;
      received=true;
      if (!played) return this.discard();
      d.pending--;
      this.finish(d);
    };
  }

  ended(question:string,response:string) {
    const d=this.draft;
    if (!d) return;
    if (!d.total || !question || !response) return this.discard();
    d.audio={question,response};
    this.finish(d);
  }

  private finish(d:Draft) {
    if (!d.answer || !d.audio || d.pending) return;
    this.discard();
    if (d.answer.question!==d.audio.question || d.answer.response!==d.audio.response) return;
    this.save({user:d.user,assistant:d.answer.text});
  }
}
