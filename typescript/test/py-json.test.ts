// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

// Numbers as Python's json.dumps writes them (values from CPython 3.12). The
// differential test checks generated documents; these pin the edges.
import { expect, it } from 'vitest';
import { pyJsonDumps } from '../src/py-json.ts';

it('writes floats as Python repr does: an exponent below 1e-4, two exponent digits', () => {
  const cases: Array<[number, string]> = [
    [1.3462177819726015e-5, '1.3462177819726015e-05'],
    [-2.5e-5, '-2.5e-05'],
    [1e-7, '1e-07'],
    [0.0001, '0.0001'],
    [0.00012, '0.00012'],
    [0.5, '0.5'],
    [1e21, '1e+21'],
    [8.095131334082935e84, '8.095131334082935e+84'],
    [123, '123'],
    // JavaScript has no int/float split: an integral value is written as Python writes an int.
    [1e16, '10000000000000000'],
  ];
  expect(cases.map(([value]) => pyJsonDumps(value))).toEqual(cases.map(([, text]) => text));
});
