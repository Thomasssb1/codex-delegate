import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { reverseList } from './reverse-list.js';

describe('reverseList', () => {
  it('returns null when reversing an empty (null) list', () => {
    assert.strictEqual(reverseList(null), null);
  });

  it('returns the same single node with null next when reversing a single-node list', () => {
    const node = { value: 1, next: null };

    const head = reverseList(node);

    assert.strictEqual(head, node);
    assert.strictEqual(head.value, 1);
    assert.strictEqual(head.next, null);
  });

  it('reverses a multi-node list reusing the original nodes, preserving values and ending with null', () => {
    const first = { value: 1, next: null };
    const second = { value: 2, next: null };
    const third = { value: 3, next: null };
    first.next = second;
    second.next = third;

    const head = reverseList(first);

    assert.strictEqual(head, third);
    assert.strictEqual(head.next, second);
    assert.strictEqual(head.next.next, first);
    assert.deepStrictEqual(
      [head.value, head.next.value, head.next.next.value],
      [3, 2, 1],
    );
    assert.strictEqual(head.next.next.next, null);
  });
});
