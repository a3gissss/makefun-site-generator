// The program the harness runs (node22): reads every case from /input/cases.json, answers each one alone with run()
// from solve.js, and writes /output/answers.json, one answer per case in the cases' order. Outside a container
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for /input and /output.

import { openSync, readFileSync, writeSync, closeSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';

setFlagsFromString('--no-incremental-marking');
setFlagsFromString('--single-threaded-gc');

const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: (input: unknown) => unknown };

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(`${INPUT_DIR}/cases.json`, 'utf8')) as ({ id: string; input: unknown } | null)[];
// Each answer is written as soon as it is made, and each case let go once answered.
const fd = openSync(`${OUTPUT_DIR}/answers.json`, 'w');
for (let k = 0; k < cases.length; k++) {
  const answer = JSON.stringify(run(cases[k]!.input));
  cases[k] = null;
  writeSync(fd, `${k === 0 ? '[' : ','}${answer}`);
}
writeSync(fd, cases.length === 0 ? '[]' : ']');
closeSync(fd);
