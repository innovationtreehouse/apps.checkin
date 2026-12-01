import { TestEnvironment } from 'jest-environment-jsdom';
import { withHostTimezone } from './hostTimezone.mjs';

export default withHostTimezone(TestEnvironment);
