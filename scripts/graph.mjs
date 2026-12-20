#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { graphRequest } from '../graph/api.mjs';

const [config, operation, file] = process.argv.slice(2);
if (!config || !['search', 'read', 'links', 'prepare', 'publish'].includes(operation) || !file) {
  console.error('Usage: node scripts/graph.mjs config.json search|read|links|prepare|publish request.json|-');
  process.exitCode = 2;
} else {
  try {
    const policy = JSON.parse(await readFile(config, 'utf8'));
    let input = '';
    if (file === '-') {
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) input += chunk;
    } else input = await readFile(file, 'utf8');
    console.log(JSON.stringify(await graphRequest(policy, operation, JSON.parse(input))));
  } catch (error) {
    // Input, local paths and upstream messages may contain protected data.
    console.error(JSON.stringify({ error: error.code ?? 'GRAPH_REQUEST_FAILED', operation }));
    process.exitCode = 1;
  }
}
