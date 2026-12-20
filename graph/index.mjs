// A disposable projection. Never persist a second copy of source text or grants.
import { parseDocument } from 'yaml';
import { validateRecord } from '../contracts/registry.mjs';
import { digest } from '../views/definition.mjs';
import { evaluateView } from '../views/evaluate.mjs';

export const relations = Object.freeze(['describes', 'relates', 'supports', 'questions', 'extends', 'corrects', 'supersedes']);
export const postId = (origin, id) => digest(['post', origin, id]);
export const citation = (relation, ref) => ({
  uri: `jera:graph:v1:${relation}:${ref.id}`, revision: ref.revision,
});

function metadata(body) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body);
  if (!match) return {};
  try {
    const doc = parseDocument(match[1], { schema: 'core', customTags: [] });
    if (!doc.errors.length && !doc.warnings.length) {
      const data = doc.toJS({ maxAliasCount: 0 });
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    }
  } catch { /* Unsupported metadata leaves the source readable. */ }
  return null;
}

export async function observe(bindings, env) {
  const { output } = await evaluateView({
    schemaVersion: 1, id: 'agent-graph', version: 1, sources: Object.keys(bindings.sources),
    select: { lexicons: [] }, presentation: { order: 'newest-first', group: 'thread' }, compose: null,
  }, bindings, null, env);
  const nodes = new Map(), byKey = new Map(), local = new Map(), warnings = [];
  for (const row of output.records) {
    if (row.deleted) continue;
    const file = row.access.type === 'local';
    const meta = file ? metadata(row.record.body) : {};
    if (!meta) warnings.push({ source: row.source, path: row.id, code: 'INVALID_METADATA' });
    const semantic = typeof meta?.id === 'string' && meta.id.trim() ? meta.id : null;
    const id = file
      ? digest([row.source, semantic ? 'node' : 'path', semantic ?? row.id])
      : postId(bindings.sources[row.source].origin, row.id);
    const ref = { id, revision: row.revision };
    if (nodes.has(ref.id)) throw new Error('Ambiguous graph identity. Check duplicate node IDs or origins.');
    const info = file
      ? { kind: 'file', path: row.id, semantic, title: typeof meta?.title === 'string' ? meta.title : null,
          declaredAuthor: typeof meta?.author === 'string' ? meta.author : null }
      : { kind: 'post', post: row.id, author: row.record.author, audience: row.record.audience, at: row.at };
    const node = { ref, source: row.source, ...info };
    nodes.set(ref.id, { node, row, meta });
    byKey.set(row.key, node);
    if (semantic) local.set(JSON.stringify([row.source, semantic]), node);
  }

  const edges = [];
  for (const { node, row, meta } of nodes.values()) {
    const add = (target, relation, kind, note, revision) => {
      if (!target) return;
      const changed = revision && revision !== target.ref.revision;
      edges.push({
        from: node.ref, to: changed ? { id: target.ref.id, revision } : target.ref,
        relation, kind, ...(node.author && { author: node.author }), ...(note && { note }),
        ...(changed && { current: target.ref }),
      });
    };
    if (node.kind === 'file') {
      for (const edge of Array.isArray(meta?.edges) ? meta.edges : []) {
        if (typeof edge?.target !== 'string' || typeof edge.type !== 'string') continue;
        add(local.get(JSON.stringify([node.source, edge.target])), edge.type, 'declared',
          typeof edge.note === 'string' ? edge.note : undefined);
      }
      continue;
    }
    add(byKey.get(row.parent), 'reply', 'thread');
    if (row.lexicon?.ref !== 'contribution.v1') continue;
    try { validateRecord(row.lexicon, row.record.payload); }
    catch { warnings.push({ source: row.source, post: row.id, code: 'UNKNOWN_CONTRIBUTION' }); continue; }
    for (const link of row.record.payload.references) {
      const match = /^jera:graph:v1:([a-z]+):([a-f0-9]{64})$/.exec(link.uri);
      if (!match || !relations.includes(match[1])) continue;
      const target = nodes.get(match[2])?.node;
      // A reference cannot fetch its target or silently follow a newer version.
      if (/^[a-f0-9]{64}$/.test(link.revision)) add(target, match[1], 'citation', undefined, link.revision);
    }
  }
  return { nodes, edges, sources: output.sources, warnings };
}
