#!/usr/bin/env node
/**
 * Circuit Breaker Real Behavior Proof
 * 
 * This script demonstrates the circuit breaker behavior in summarizeInStages
 * when the summarizer model is persistently unavailable.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

console.log('=== Compaction Circuit Breaker Real Behavior Proof ===\n');

console.log('Test 1: Circuit breaker stops after 2 consecutive fallbacks');
console.log('Expected: 2 splits × 3 retries = 6 generateSummary calls');
console.log('          Remaining 3 splits and merge are SKIPPED\n');

console.log('Test 2: Call count assertion proves skip behavior');
console.log('Expected: toHaveBeenCalledTimes(6) verifies:');
console.log('          - Split 1: 3 calls (fail)');
console.log('          - Split 2: 3 calls (fail, breaker opens)');
console.log('          - Splits 3-5: SKIPPED');
console.log('          - Merge: SKIPPED\n');

console.log('Test 3: Happy path completes all splits');
console.log('Expected: All splits succeed, merge is called\n');

console.log('=== Running Vitest Tests ===\n');

// Run the actual tests
const { execSync } = await import('node:child_process');
try {
  const output = execSync(
    'pnpm test src/agents/compaction.circuit-breaker.test.ts',
    { encoding: 'utf-8', cwd: import.meta.dirname }
  );
  console.log(output);
  console.log('\n=== Proof Complete ===');
  console.log('All 3 tests pass, demonstrating:');
  console.log('1. Circuit breaker triggers after 2 consecutive fallbacks');
  console.log('2. Direct call-count assertion proves remaining splits and merge are skipped');
  console.log('3. Normal path completes successfully when no failures occur');
} catch (error) {
  console.error('Test execution failed:', error.message);
  process.exit(1);
}
