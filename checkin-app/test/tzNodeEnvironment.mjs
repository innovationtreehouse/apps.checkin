import { TestEnvironment } from 'jest-environment-node';
import { withHostTimezone } from './hostTimezone.mjs';

export default withHostTimezone(TestEnvironment);
