// v0.1.17: every spec file removes the temp repos and dirs it made (spec/helpers.ts tempRepo /
// tempDir), even one that forgets its own afterEach(cleanupTemp): `npm test` leaves no
// /tmp/cswarm-spec-* behind.
import { afterAll } from 'vitest'

import { cleanupTemp } from './helpers'

afterAll(() => cleanupTemp())
