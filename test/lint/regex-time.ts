// Cases of codegraph/regex-time (test/lint-rules.test.ts): a line ending in "reported" is reported, no other line.

// two parts that can take the same character
export const pair = /^(\w+)\s*=\s*(.*?)\s*$/; // reported
export const pairFixed = /^(\w+)\s*=/;
export const message = /^(\w+):\s+(.*)$/; // reported
export const messageFixed = /^(\w+):\s+(\S.*|)$/;
export const key = /^([^:]+?)\s*:/; // reported
export const keyFixed = /^([^:\s](?:[^:]*[^:\s])?)\s*:/;

// a start tried again along the same run
export const trailing = /\/+$/; // reported
export const trailingFixed = /(?<!\/)\/+$/;
export const spaced = /\s+([&*])/g; // reported
export const spacedFixed = /(?<!\s)\s+([&*])/g;
export const named = /([A-Za-z_]\w*)\s*=/g; // reported
export const namedFixed = /\b([A-Za-z_]\w*)\s*=/g;
export const directive = /^\s*#/m; // reported
export const directiveFixed = /^[ \t]*#/m;

// from here to the end
export const args = /\(.*$/; // reported
export const argsFixed = /\(.*/s;

// a repetition inside a repetition
export const nested = /^(?:a+)+$/; // reported
export const nestedFixed = /^a+$/;

// the pattern written as a string
export const constructed = new RegExp('\\s+([&*])', 'g'); // reported
export const called = RegExp(`\\/+$`); // reported
export const constructedFixed = new RegExp('(?<!\\s)\\s+([&*])', 'g');

// what the code builds while it runs, or flags it computes: not known here
const name = 'x';
export const built = new RegExp(`\\s+${name}`);
declare const flags: string;
export const flagged = new RegExp('\\s+x', flags);

// linear
export const identifier = /^[A-Za-z_]\w*$/;
export const leading = /^\s*\w+/;
