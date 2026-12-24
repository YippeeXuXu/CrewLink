import { request } from 'node:http';
import { cosine, VECTOR_MIN_SIMILARITY, RECALL_LIMIT } from './recall-pure.js';

const batchSize = 256;
function passages(text) {
  const parts=[];
  for (let i=0;i<text.length;) {
    let end=Math.min(text.length,i+2000);
    if (end<text.length && /[\uD800-\uDBFF]/u.test(text[end-1])) end--;
    parts.push(text.slice(i,end));
    i=end;
  }
  return parts;
}
const MAX_BYTES = 8 * 1024 * 1024;
const validVector = (vector, width) => Array.isArray(vector) && vector.length === width &&
  width >= 2 && width <= 4096 && vector.every(n => Number.isFinite(n) && Math.abs(n) < 1e8) && vector.some(n => n !== 0);

// Connect directly to loopback. No proxy, redirects or credentials. Bound the response
// even when a local server ignores cancellation or omits Content-Length.
function embed({port, model}, input, signal) {
  return new Promise((resolve, reject) => {
    const req = request({hostname:'127.0.0.1', port, path:'/v1/embeddings', method:'POST', signal,
      agent:false, headers:{'content-type':'application/json'}}, async response => {
      try {
        if (response.statusCode !== 200) throw new Error('embedding/status');
        let bytes = 0;
        const chunks = [];
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) throw new Error('embedding/size');
          chunks.push(chunk);
        }
        const {data} = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!Array.isArray(data) || data.length !== input.length) throw new Error('embedding/count');
        data.sort((a,b) => a.index - b.index);
        const width = data[0]?.embedding?.length;
        if (!data.every((item,i) => item.index === i && validVector(item.embedding,width))) throw new Error('embedding/data');
        resolve(data.map(item => item.embedding));
      } catch (error) { response.destroy(); reject(error); }
    });
    req.on('error',reject);
    req.end(JSON.stringify({model,input,encoding_format:'float'}));
  });
}

// The runtime owns endpoint configuration and authorization. This cache never
// selects knowledge candidates itself or persists a query, title or passage.
export class CachedRecall {
  #db; #settings; #ownerOf; #transaction;
  #controller = new AbortController();
  #busy = false;
  #status = new Map();
  #coverage = new Map();

  constructor({db,settings,ownerOf,transaction}) {
    this.#db = db;
    this.#settings = settings;
    this.#ownerOf = ownerOf;
    this.#transaction = transaction;
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_embeddings (
        entry_id TEXT PRIMARY KEY REFERENCES knowledge_entries(id) ON DELETE CASCADE,
        owner TEXT NOT NULL, revision INTEGER NOT NULL, port INTEGER NOT NULL, model TEXT NOT NULL,
        vector BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS embeddings_endpoint ON knowledge_embeddings(owner,port,model);
      CREATE TRIGGER IF NOT EXISTS invalidate_embedding AFTER UPDATE OF revision ON knowledge_entries
        WHEN OLD.revision <> NEW.revision BEGIN
          DELETE FROM knowledge_embeddings WHERE entry_id=OLD.id;
        END;
      CREATE TRIGGER IF NOT EXISTS change_embedding_model AFTER INSERT ON local_recall BEGIN
        DELETE FROM knowledge_embeddings WHERE owner=NEW.owner AND (port<>NEW.port OR model<>NEW.model);
      END;
      CREATE TRIGGER IF NOT EXISTS disable_embeddings AFTER DELETE ON local_recall BEGIN
        DELETE FROM knowledge_embeddings WHERE owner=OLD.owner;
      END;
    `);
    if (!db.prepare('PRAGMA table_info(knowledge_embeddings)').all().some(field=>field.name==='parts'))
      db.exec('ALTER TABLE knowledge_embeddings ADD COLUMN parts INTEGER NOT NULL DEFAULT 1');
  }

  read(actor) {
    const config = this.#settings.read(actor);
    if (!config.enabled) return config;
    const owner = this.#ownerOf(actor);
    const {count} = this.#db.prepare('SELECT count(*) AS count FROM knowledge_embeddings WHERE owner=? AND port=? AND model=?')
      .get(owner,config.port,config.model);
    return {...config, status:this.#status.get(owner) ?? config.status, cachedEntries:count, coverage:this.#coverage.get(owner)};
  }

  async configure(input,actor) {
    const owner = this.#ownerOf(actor);
    this.#controller.abort();
    const controller = this.#controller = new AbortController();
    try {
      await this.#settings.configure(input,actor);
      this.#status.delete(owner);
      this.#coverage.delete(owner);
      return this.read(actor);
    } finally {
      // Invalidate preparations made while the endpoint was being tested.
      if (controller === this.#controller && !controller.signal.aborted) {
        controller.abort();
        this.#controller = new AbortController();
      }
    }
  }

  prepare(actor,query,candidates,matched,limit = RECALL_LIMIT) {
    if (!query || !candidates.length || matched.length >= limit) return;
    const settings = this.#settings.read(actor);
    if (!settings.enabled) return;
    const owner = this.#ownerOf(actor);
    const excluded = new Set(matched.map(row => row.id));
    const rows = candidates.filter(row => !excluded.has(row.id));
    if (!rows.length) return;
    const lifecycle = this.#controller.signal;
    return async signal => {
      if (lifecycle.aborted || signal?.aborted) return [];
      if (this.#busy) {
        this.#coverage.set(owner,{checked:0,total:rows.length,busy:true});
        return [];
      }
      this.#busy=true;
      const coverage={checked:0,total:rows.length};
      this.#coverage.set(owner,coverage);
      const {port,model}=settings;
      const hits=[];
      try {
        const lookup=this.#db.prepare(`SELECT v.vector,v.parts FROM knowledge_entries e LEFT JOIN knowledge_embeddings v
          ON v.entry_id=e.id AND v.owner=e.owner AND v.revision=e.revision AND v.port=? AND v.model=?
          WHERE e.owner=? AND e.id=? AND e.revision=?`);
        const save=this.#db.prepare(`INSERT OR REPLACE INTO knowledge_embeddings(entry_id,owner,revision,port,model,vector,parts)
          SELECT id,owner,revision,?,?,?,? FROM knowledge_entries WHERE id=? AND owner=? AND revision=?`);
        const current=this.#db.prepare('SELECT 1 FROM knowledge_entries WHERE owner=? AND id=? AND revision=?');
        const queryParts=passages(query);
        const needles=[];
        const requestBatch=async input=>{
          const combined=AbortSignal.any([AbortSignal.timeout(5000),lifecycle,...(signal?[signal]:[])]);
          try {
            const result=await embed(settings,input,combined);
            combined.throwIfAborted();
            return result;
          } catch (error) {
            if (combined.aborted || error.message!=='embedding/size' || input.length<2) throw error;
            const mid=Math.ceil(input.length/2);
            return [...await requestBatch(input.slice(0,mid)),...await requestBatch(input.slice(mid))];
          }
        };
        for (let i=0;i<rows.length;i+=batchSize) {
          const batch=[];
          const input=needles.length?[]:[...queryParts];
          for (const row of rows.slice(i,i+batchSize)) {
            const hit=lookup.get(port,model,owner,row.id,row.revision);
            if (!hit) continue;
            const parts=passages(row.text);
            const data=hit.vector;
            let vectors;
            if (data && hit.parts===parts.length && data.byteLength%(8*parts.length)===0) {
              const width=data.byteLength/(8*parts.length);
              const flat=new Float64Array(data.slice().buffer);
              const decoded=parts.map((_,n)=>Array.from(flat.subarray(n*width,(n+1)*width)));
              if (decoded.every(v=>validVector(v,width))) vectors=decoded;
            }
            batch.push({row,parts,vectors,index:input.length});
            if (!vectors) input.push(...parts);
          }
          const fresh=[];
          for (let start=0;start<input.length;start+=batchSize+1)
            fresh.push(...await requestBatch(input.slice(start,start+batchSize+1)));
          if (!needles.length) needles.push(...fresh.slice(0,queryParts.length));
          // A service can replace its model under the same name. Never score
          // incompatible cached dimensions as though the candidate was covered.
          for (const item of batch) {
            if (item.vectors && item.vectors[0].length!==needles[0].length) {
              item.index=fresh.length;
              item.vectors=null;
              fresh.push(...await requestBatch(item.parts));
            }
          }
          if (fresh.some(v=>v.length!==needles[0].length)) throw new Error('embedding/width');
          this.#transaction(this.#db,()=>{
            for (const item of batch) {
              const {row,parts,index}=item;
              const vectors=item.vectors??fresh.slice(index,index+parts.length);
              if (!current.get(owner,row.id,row.revision)) continue;
              if (!item.vectors) save.run(port,model,Buffer.from(Float64Array.from(vectors.flat()).buffer),
                vectors.length,row.id,owner,row.revision);
              let score=-1;
              for (const needle of needles) for (const vector of vectors)
                score=Math.max(score,cosine(needle,vector));
              if (score>=VECTOR_MIN_SIMILARITY) hits.push({row,score});
              coverage.checked++;
            }
          });
        }
        this.#status.set(owner,'ready');
        return hits.sort((a,b)=>b.score-a.score).filter(({row})=>current.get(owner,row.id,row.revision))
          .slice(0,limit-matched.length).map(hit=>hit.row);
      } catch {
        if (!lifecycle.aborted && !signal?.aborted) this.#status.set(owner,'fallback');
        return [];
      } finally { this.#busy=false; }
    };
  }

  close() {
    this.#controller.abort();
    this.#settings.close();
  }
}
