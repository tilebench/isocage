// SPDX-License-Identifier: Apache-2.0
/**
 * A time limit as isolated-vm and Node's timers take it: isolated-vm refuses a fraction, and neither takes more than a
 * signed 32-bit number.
 */
export const wholeTimeout = (timeout: number): number => Math.min(Math.ceil(timeout), 2 ** 31 - 1);
