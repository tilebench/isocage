// SPDX-License-Identifier: Apache-2.0
/** isocage's limits when the caller sets none. */
export const DEFAULT_EXPRESSION_TIMEOUT = 1000;
export const DEFAULT_EXPRESSION_MEMORY_MB = 64;
export const DEFAULT_SCRIPT_MEMORY_MB = 128;
export const DEFAULT_POOL_SIZE = 4;
/** A pooled worker is replaced after this many runs. */
export const DEFAULT_MAX_RUNS = 200;
/** An idle worker is closed after this long. */
export const DEFAULT_IDLE_MS = 5 * 60 * 1000;
/** Added to a run's timeout before the pool gives up on a worker that never answers: it loads the host's module first. */
export const DEFAULT_SETUP_ALLOWANCE = 5000;
/** How long a worker asked to close has to end by itself, before it is terminated. */
export const DEFAULT_CLOSE_GRACE_MS = 2000;

/** A range of addresses as `net.BlockList.addSubnet` takes it. */
export type AddressRange = readonly [address: string, prefix: number, family: 'ipv4' | 'ipv6'];

/**
 * What a script's HTTP calls may not reach unless the caller gives its own list: unspecified, private, shared
 * (carrier-grade NAT), loopback, link-local (cloud metadata), IETF protocol assignments, benchmarking, multicast and
 * reserved IPv4; and unspecified, loopback, NAT64, unique-local, link-local and multicast IPv6. IPv4 written as IPv6
 * (`::ffff:127.0.0.1`) is checked as IPv4.
 */
export const DEFAULT_BLOCKED_RANGES: readonly AddressRange[] = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
];
