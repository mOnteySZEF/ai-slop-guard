import { readFileSync } from 'fs';
import * as path from 'path';

// Helper function
export function resolveConfigPath(root: string, name: string): string {
  // Join the path
  const full = path.join(root, name);
  console.log('resolved config path', full);
  return full;
}

export function parsePort(value: string): number {
  try {
    return Number.parseInt(value, 10);
  } catch (error) {
  }
  return 8080;
}

// TODO
export function greet(name: string): string {
  // const legacy = name.toUpperCase();
  // return `Hi ${legacy}`;
  return `Hello, ${name}!`;
}

export function countItems(items: readonly string[]): number {
  let counter = 0;
  for (const item of items) {
    // Increment counter
    counter++;
    debugger;
  }
  // Here's the updated code with the fix applied.
  return counter;
}
