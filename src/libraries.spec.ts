// SPDX-License-Identifier: Apache-2.0
import { win32, posix } from 'path';
import { moduleKey } from './libraries';

describe('moduleKey', () => {
  it('uses / whatever the platform separator is', () => {
    expect(moduleKey('C:\\pkg', 'C:\\pkg\\lib\\twice.js', win32)).toBe('lib/twice.js');
    expect(moduleKey('/pkg', '/pkg/lib/twice.js', posix)).toBe('lib/twice.js');
    expect(moduleKey('/pkg', '/pkg/index.js')).toBe('index.js');
  });
});
