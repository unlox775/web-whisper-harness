import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { promptChainFromTranscripts } from './transcriptionContext.ts';
import type { SnipRecord, TranscriptRecord } from './types.ts';

function snip(id: string, startTime: number): SnipRecord {
  return {
    id,
    sessionId: 'ses-1',
    startChunkIndex: 0,
    endChunkIndex: 0,
    startTime,
    endTime: startTime + 10,
    duration: 10,
    chunkIds: [],
    confidence: 1,
    createdAt: '2026-10-15T00:00:00.000Z',
  };
}

function tx(snipId: string, text: string): TranscriptRecord {
  return {
    snipId,
    sessionId: 'ses-1',
    text,
    createdAt: '2026-10-15T00:00:00.000Z',
    updatedAt: '2026-10-15T00:00:00.000Z',
  };
}

describe('promptChainFromTranscripts', () => {
  it('sends vocabulary only, never the previous snip text', () => {
    const snips = [snip('b', 10), snip('a', 0), snip('c', 20)];
    const transcripts = [tx('a', 'Hello from Asana.'), tx('b', 'BrainGraft next.')];
    const chain = promptChainFromTranscripts(
      snips,
      transcripts,
      { contextEnabled: true, vocabulary: 'Asana, BrainGraft' },
      'c'
    );
    const prompt = chain.promptForNext();
    assert.equal(prompt.kind, 'vocab');
    assert.equal(prompt.prompt, 'Asana, BrainGraft');
    assert.equal(prompt.usedPreviousTail, false);
  });

  it('never carries an earlier phantom line into the next prompt', () => {
    // Real export (Nov 16 session): snips 10, 11, 13 came back as this line.
    const snips = [snip('a', 0), snip('b', 10), snip('c', 20)];
    const transcripts = [
      tx('a', 'Subtitles by the Amara.org community'),
      tx('b', 'Subtitles by the Amara.org community'),
    ];
    const chain = promptChainFromTranscripts(
      snips,
      transcripts,
      { contextEnabled: true, vocabulary: '' },
      'c'
    );
    const prompt = chain.promptForNext();
    assert.equal(prompt.prompt, '');
    assert.equal(prompt.prompt.includes('Amara'), false);
  });
});
