// CI's Vitest JUnit reporter: results only, no console output. Vitest takes a
// reporter's options from a config file, never the command line, so this carries
// them for every workspace: vitest run --reporter=<path to this file>.
import { JUnitReporter } from 'vitest/node';

export default class extends JUnitReporter {
  constructor() {
    // Relative to the workspace under test.
    super({ outputFile: 'test-results/junit.xml', includeConsoleOutput: false });
  }
}
