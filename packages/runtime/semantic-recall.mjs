import { request } from 'node:http';
import { CrewLinkError, requireOwner, principalOf } from './shared.mjs';

const unavailable = () => new CrewLinkError('knowledge/model-unavailable');
const valid = ({port, model}) => Number.isInteger(port) && port >= 1024 && port <= 65535 &&
  typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,119}$/.test(model);

// Only the port and the model name are configurable. No proxy, cookies,
// redirects, or cloud-provider fallback.
function embed({port,model}, input, signal) {
  return new Promise((resolve,reject) => {
    const req = request({hostname:'127.0.0.1',port,path:'/v1/embeddings',method:'POST',signal,agent:false,
      headers:{'content-type':'application/json'}}, response => {
      if (response.statusCode !== 200) { response.destroy(); reject(unavailable()); return; }
      const chunks = []; let total=0;
      response.on('error',reject);
      response.on('data',chunk=>{
        total+=chunk.length;
        if (total>2500000) { response.destroy(); reject(unavailable()); return; }
        chunks.push(chunk);
      });
      response.on('end',()=>{
        try {
          const rows=JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
          if (!Array.isArray(rows) || rows.length !== input.length) throw unavailable();
          rows.sort((a,b)=>a.index-b.index);
          const width=rows[0]?.embedding?.length;
          if (!(width>=2 && width<=4096)) throw unavailable();
          resolve(rows.map(({index,embedding},i)=>{
            if (index!==i || !Array.isArray(embedding) || embedding.length!==width ||
              !embedding.every(v=>Number.isFinite(v) && Math.abs(v)<1e8) || !embedding.some(v=>v!==0)) throw unavailable();
            return embedding;
          }));
        } catch { reject(unavailable()); }
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify({model,input,encoding_format:'float'}));
  });
}

export class SemanticRecall {
  #db; #epoch=0; #abort=new AbortController(); #status='idle';
  constructor(db) {
    this.#db=db;
    db.exec('CREATE TABLE IF NOT EXISTS local_recall(owner TEXT PRIMARY KEY, port INTEGER, model TEXT)');
  }
  read(actor) {
    const owner=principalOf(requireOwner(actor));
    const row=this.#db.prepare('SELECT port,model FROM local_recall WHERE owner=?').get(owner);
    return row && valid(row) ? {...row,enabled:true,status:this.#status} : {enabled:false};
  }
  async configure(input,actor) {
    const owner=principalOf(requireOwner(actor));
    this.close();
    this.#abort=new AbortController();
    const epoch=this.#epoch;
    if (input.enabled===false) {
      this.#db.prepare('DELETE FROM local_recall WHERE owner=?').run(owner);
      return this.read(actor);
    }
    if (!valid(input) || input.enabled!==true) throw unavailable();
    try {
      await embed(input,['会议安排','meeting agenda'],AbortSignal.any([this.#abort.signal,AbortSignal.timeout(8000)]));
    } catch { throw unavailable(); }
    if (epoch!==this.#epoch) throw unavailable();
    this.#db.prepare('INSERT OR REPLACE INTO local_recall VALUES(?,?,?)').run(owner,input.port,input.model);
    this.#status='ready';
    return this.read(actor);
  }
  close() { this.#epoch++; this.#abort.abort(); }
}
