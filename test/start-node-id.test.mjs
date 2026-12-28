import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { withCanonicalStartNodeId } from '../dist/template-start-node.js';
import { interactFailure } from '../dist/interact-result.js';
import { ConvocoreClient } from '../dist/convocore-client.js';

// 2026-12-28: an agent created with nodes [{ id: "start", type: "start" }] answered every message "Start node not found".
const nodes = () => [
  { id: 'start', type: 'start', instructions: 'Hi' },
  { id: 'b', instructions: 'B', childrenNodes: [{ nodeId: 'start', condition: 'back' }, { nodeId: 'c' }] },
];

describe('start node id', () => {
  it('is always __start__, and links follow', () => {
    const out = withCanonicalStartNodeId(nodes());
    assert.equal(out[0].id, '__start__');
    assert.equal(out[0].instructions, 'Hi');
    assert.deepEqual(out[1].childrenNodes, [{ nodeId: '__start__', condition: 'back' }, { nodeId: 'c' }]);
  });
  it('leaves a correct graph and other values alone', () => {
    const good = [{ id: '__start__', type: 'start' }, { id: 'x' }];
    assert.equal(withCanonicalStartNodeId(good), good);
    assert.equal(withCanonicalStartNodeId(undefined), undefined);
  });
  it('is applied to create, update and import', async () => {
    const client = new ConvocoreClient({ workspaceSecret: 'x', apiRegion: 'eu-gcp' });
    const sent = [];
    client.request = async (_url, init) => (sent.push(JSON.parse(init.body)), {});
    await client.createAgent({ agent: { title: 't', nodes: nodes() } });
    await client.updateAgent('a', { agent: { nodes: nodes() } });
    await client.updateAgent('a', { agent: { title: 'only' } });
    await client.importAgentTemplate({ agentData: { nodes: nodes() } }, 'n');
    assert.equal(sent[0].agent.nodes[0].id, '__start__');
    assert.equal(sent[1].agent.nodes[0].id, '__start__');
    assert.deepEqual(sent[2], { agent: { title: 'only' } });
    assert.equal(sent[3].agentTemplate.agentData.nodes[0].id, '__start__');
  });
  it('an agent that cannot answer is a failure with the repair, not a reply', () => {
    const turn = { assistantText: 'Error: Start node not found', closeCode: 1000, turns: [], actions: [], metadata: null, uiEngineSnapshot: null, timedOut: false };
    assert.match(interactFailure(turn, 'hi'), /__start__.*update_agent/);
    assert.equal(interactFailure({ ...turn, assistantText: 'Hello' }, 'hi'), null);
  });
});
