/**
 * Issue #4919: a stop script reaches the server of its own checkout, and nobody else's.
 *
 * stop.sh and stop-server.sh took whatever listened on the port, and whatever number logs/server.pid held.
 * In a checkout without a `.env` the port is 3000, so a stop there ended the production server of another
 * checkout. Every situation the two can meet is a row here, with real processes; what must come of it is in
 * stop-owner-4919.oracle.ts. The processes, and the fence that keeps a wrong script from reaching a server
 * of this machine, are in stop-owner-4919-helpers.ts.
 *
 * @vitest-environment node
 */
import { describe, vi } from 'vitest';

import { VITEST_REGISTER, defineTableTest } from '@tests/helpers/table-test';
import { SCENES, SKIP, TIMEOUT, makeBox, observe } from './stop-owner-4919-helpers';
import { ANSWERS, answerFor } from './stop-owner-4919.oracle';

vi.setConfig({ testTimeout: TIMEOUT });

defineTableTest(
  {
    name: 'Issue #4919: what a stop does in each situation',
    axes: {
      situation: { values: Object.keys(ANSWERS), neutral: '11 nobody on P, no file', label: String },
      script: {
        values: ['stop.sh', 'stop-server.sh'],
        neutral: 'stop.sh',
        label: String,
        alike: [{ value: 'stop-server.sh', reason: 'the two scripts must give one answer (Issue #2488)' }],
      },
    },
    oracle: answerFor,
    run: async (row) => {
      const box = makeBox();
      return observe(box, String(row.script), await SCENES[String(row.situation)](box));
    },
  },
  { ...VITEST_REGISTER, describe: (name, body) => describe.skipIf(SKIP)(name, body) },
);
