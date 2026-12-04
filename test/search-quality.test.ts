import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { queryTerms } from '../src/content';
import { ingest, search } from '../src/store';
import type { Env } from '../src/types';

const target = 'https://docs.python.org/3/tutorial/controlflow.html';
const tutorial = `# 4. More Control Flow Tools — Python Documentation

## 4.2. for Statements

The for statement in Python iterates over the items of a sequence, such as a list or a string, in the order that they appear. Each item is assigned to the loop variable before the body executes. A for loop can visit every word in a list and print its length.

The range function produces a sequence of integers for numeric iteration. Its stop value is excluded. Iterating over a range does not require constructing a large list in memory.

## break and continue Statements

The break statement exits the innermost for or while loop. A continue statement proceeds with the next iteration. An else clause on a loop runs when iteration finishes without reaching break.

## Defining Functions

The def keyword introduces a function definition. A function can receive positional arguments and return a computed value. Default values supply arguments when a caller omits them.`;

async function put(url: string, markdown: string) {
  const now = Date.now();
  return ingest(env as Env, { url, markdown, source: 'origin', source_kind: 'live', completeness: 'complete', retrieved_at: now, verified_at: now });
}

describe('natural questions in a mixed documentation corpus', () => {
  it('keeps technical stopwords while removing question scaffolding', () => {
    expect(queryTerms('How do Python for loops work?')).toEqual(['python', 'for', 'loops']);
    expect(queryTerms('How does the in operator work in Python?')).toEqual(['in', 'operator', 'python']);
    expect(queryTerms('What is the future of work?')).toContain('work');
  });

  it('finds the for-statement tutorial among event-loop and generic work distractors', async () => {
    await put(target, tutorial);
    for (let i = 0; i < 12; i++) {
      await put(`https://async-${i}.example.org/events`, `# Python asyncio event loops ${i}

Python event loops schedule concurrent network operations. Event loops work with callbacks and futures for asynchronous I/O. This page explains how loops work in Python applications, with tasks, transport protocols and cancellation. Background work is dispatched through an executor, and the asyncio event loops coordinate completion of that work.`);
      await put(`https://agents-${i}.example.org/glossary`, `# Agent development glossary ${i}

Agents can use Python packages for automation. Their reasoning loops work through planning, action and observation. Python development combines tools and background work. These agent loops work with language models and external services. The glossary defines tools, context windows, model outputs and remote procedure calls.`);
    }
    for (const question of ['How do Python for loops work?', 'Python for loop', 'Python for loops']) {
      const results = await search(env as Env, question, 5);
      const relevant = results.find(result => result.url === target);
      expect(relevant, question).toBeDefined();
      expect(relevant!.match_type).toBe('exact');
      expect(relevant!.text).toMatch(/for statement|for loop/i);
      expect(tutorial.slice(relevant!.start, relevant!.end)).toBe(relevant!.text);
      expect(relevant!.text.length).toBeLessThanOrEqual(900);
    }
  });
});
