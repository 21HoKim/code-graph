/**
 * codegraph/timed-stop — a test that stops a program after a fixed time.
 *
 * Defect: how far a program has come after half a second depends on the machine. On a slow one (a CI runner, above all
 * Windows, where starting Python alone can take a second) it is stopped before it did what the test looks for, and the
 * test fails now and then with nothing wrong.
 *
 * Basis: the tests of Run & Trace stop real programs, on every system (.github/workflows/platforms.yml).
 *
 * What it reports, in the tests: `kill` called from the function given to `setTimeout`, or right after a wait of a
 * fixed time (`await sleep(500)`).
 *
 * Fix: stop the program when it has got there: on its first counted calls in the live feed, a line it prints, a file it
 * writes, the end of the other program that talks to it. For a program that may hang, the limit is the `timeout` of
 * `spawn` or of the test.
 *
 *   wrong:  setTimeout(() => program.kill('SIGTERM'), 4000);
 *   right:  await client.ended; server.kill('SIGTERM');
 */

const WAITS = new Set(['setTimeout', 'sleep', 'wait', 'delay']);
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression']);

const isTimer = (node) => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && WAITS.has(node.callee.name);

/** `await sleep(500);` */
const waits = (statement) => statement?.type === 'ExpressionStatement' && statement.expression.type === 'AwaitExpression' && isTimer(statement.expression.argument);

export default {
  meta: {
    type: 'problem',
    docs: { description: 'No program stopped after a fixed time' },
    messages: { timed: 'Stopped after a fixed time: on a slow machine the program has not got there yet. Stop it on what it did (its first counted calls, a line it prints), and limit a hang with `timeout`.' },
  },
  create(context) {
    return {
      CallExpression(node) {
        const c = node.callee;
        if (c.type !== 'MemberExpression' || c.computed || c.property.name !== 'kill') return;
        for (let at = node; at.parent; at = at.parent) {
          if (FUNCTIONS.has(at.type)) {
            if (isTimer(at.parent) && at.parent.arguments[0] === at) context.report({ node, messageId: 'timed' });
            return;
          }
          if (at.type === 'ExpressionStatement' && at.parent.type === 'BlockStatement') {
            const { body } = at.parent;
            if (waits(body[body.indexOf(at) - 1])) return void context.report({ node, messageId: 'timed' });
          }
        }
      },
    };
  },
};
