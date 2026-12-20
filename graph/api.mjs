import { JeraClient, intentId } from '../scripts/client.mjs';
import { canonicalJSON, lexicons, validateRecord } from '../contracts/registry.mjs';
import { digest as hash, fields, name } from '../views/definition.mjs';
import { runtimeBindings } from '../views/evaluate.mjs';
import { citation, observe, postId, relations } from './index.mjs';

const { ref, digest } = lexicons.find(entry => entry.ref === 'contribution.v1');
const lexicon = { ref, digest };
const normalize = text => text.normalize('NFC').toLowerCase();

function resolve(nodes, pin) {
  fields(pin, ['id', 'revision']);
  const found = nodes.get(pin.id);
  if (!found || found.node.ref.revision !== pin.revision) throw Object.assign(new Error('Source unavailable or revision changed.'), { code: 'REF_UNAVAILABLE' });
  return found;
}

function search({ nodes, edges }, input) {
  fields(input, ['text', 'limit', 'source'], ['text']);
  const { text, source, limit = 20 } = input;
  if (typeof text !== 'string' || !text.trim() || text.length > 512 ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid graph search.');
  if (source !== undefined) name(source);
  const terms = normalize(text).trim().split(/\s+/);
  const hits = [];
  for (const { node, row } of nodes.values()) {
    if (source && node.source !== source) continue;
    const title = normalize([node.semantic, node.path, node.title, node.author, node.declaredAuthor].join(' '));
    const body = row.record.body.normalize('NFC');
    const content = normalize(body);
    if (!terms.every(t => title.includes(t) || content.includes(t))) continue;
    const start = Math.max(0, content.indexOf(terms[0]) - 60);
    hits.push({ ...node, excerpt: body.slice(start, start + 200), score: terms.filter(t => title.includes(t)).length });
  }
  hits.sort((a, b) => b.score - a.score || (b.at ?? 0) - (a.at ?? 0) || a.ref.id.localeCompare(b.ref.id));
  // One explicit step only. Describing something does not establish equivalence.
  const page = hits.slice(0, limit);
  const ids = new Set(page.map(hit => hit.ref.id));
  const describes = edges.filter(e => e.relation === 'describes' && !e.current && ids.has(e.from.id));
  return { hits: page, more: hits.length > limit, describes: describes.map(edge => ({
    edge, subject: nodes.get(edge.to.id).node,
  })) };
}

function compose(graph, config, input) {
  const reply = Object.hasOwn(input, 'parent');
  fields(input, [reply ? 'parent' : 'destination', 'body', 'links']);
  if (!Array.isArray(input.links) || input.links.length > 16) throw new Error('Invalid links.');
  let source, audienceId, parentId = null;
  if (reply) {
    const { node } = resolve(graph.nodes, input.parent);
    if (node.kind !== 'post') throw new Error('Replies require a post.');
    source = node.source;
    audienceId = node.audience;
    parentId = node.post;
  } else {
    name(input.destination);
    const destination = config.bindings.audiences[input.destination];
    if (!destination) throw new Error('Unknown destination.');
    source = destination.source;
    audienceId = destination.id;
  }
  const binding = config.bindings.sources[source];
  if (!graph.sources.some(entry => entry.source === source && entry.state === 'complete')) {
    throw new Error('Destination unavailable.');
  }
  if (!audienceId || !Object.values(config.bindings.audiences).some(a => a.source === source && a.id === audienceId)) {
    throw new Error('An explicitly bound private destination is required.');
  }
  const references = input.links.map(link => {
    fields(link, ['relation', 'ref']);
    if (!relations.includes(link.relation)) throw new Error('Unknown relation.');
    const { node } = resolve(graph.nodes, link.ref);
    if (node.kind === 'file') {
      // Never infer a disclosure grant from local filesystem access.
      const allowed = config.share?.[node.source];
      if (!Array.isArray(allowed) || !allowed.some(alias => {
        name(alias);
        const audience = config.bindings.audiences[alias];
        return audience?.source === source && audience.id === audienceId;
      })) throw new Error('File citation not granted for this audience.');
    } else if (node.source !== source || node.audience !== audienceId) {
      throw new Error('Citations require the same post audience and origin.');
    }
    return citation(link.relation, node.ref);
  });
  const payload = { purpose: 'reflect', body: input.body, references };
  validateRecord(lexicon, payload);
  return { source, origin: binding.origin, author: binding.principal, parent: parentId, audience: audienceId, lexicon, payload };
}

// Config comes from the operator host. The request never chooses roots or credentials.
export async function graphRequest(config, operation, input, env = process.env) {
  fields(config, ['bindings', 'share'], ['bindings']);
  const bindings = runtimeBindings(config.bindings);
  const policy = { bindings, share: structuredClone(config.share) };
  const request = structuredClone(input);
  const credentials = { ...env };
  const graph = await observe(bindings, credentials);
  const { nodes, edges, sources, warnings } = graph;
  const result = data => ({ version: 1, sources, warnings, ...data });
  switch (operation) {
    case 'search': return result(search(graph, request));
    case 'read': {
      const { node, row } = resolve(nodes, request);
      return result({ node, record: row.record });
    }
    case 'links': {
      const { node } = resolve(nodes, request);
      const links = edges.filter(e => e.from.id === node.ref.id || e.to.id === node.ref.id);
      const peers = new Set(links.flatMap(e => [e.from.id, e.to.id]));
      peers.delete(node.ref.id);
      return result({ node, links, peers: [...peers].map(id => nodes.get(id).node) });
    }
    case 'prepare': {
      const preview = compose(graph, policy, request);
      return result({ plan: { intent: intentId(), request, preview } });
    }
    case 'publish': {
      fields(request, ['intent', 'request', 'preview']);
      const { intent, preview } = request;
      if (typeof intent !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(intent)) throw new Error('Invalid intent.');
      const current = compose(graph, policy, request.request);
      if (canonicalJSON(current) !== canonicalJSON(preview)) throw Object.assign(new Error('Publication context changed.'), { code: 'PLAN_CHANGED' });
      const { author, source, origin, ...envelope } = current;
      const client = new JeraClient(origin, credentials[bindings.sources[source].tokenEnv]);
      const { result: posted } = await client.publishRecord({ intent, ...envelope });
      if (!posted?.id || posted.author !== author || posted.lexicon !== ref || posted.lexiconDigest !== digest ||
          posted.intent !== intent || posted.deleted || posted.visibility !== 'private' ||
          posted.parent !== envelope.parent || posted.audience !== envelope.audience ||
          canonicalJSON(posted.payload) !== canonicalJSON(envelope.payload)) throw Object.assign(new Error('Publication unconfirmed.'), { code: 'PUBLICATION_UNCONFIRMED' });
      const pin = { id: postId(origin, posted.id), revision: hash(posted) };
      return result({ receipt: { intent, author, ref: pin, post: posted.id, parent: posted.parent, audience: posted.audience } });
    }
    default: throw new Error('Unknown graph operation.');
  }
}
