// SPDX-License-Identifier: MIT
import { once } from 'node:events';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { modelBrokerService } from '../goal-model-broker-service.js';
import { modelBrokerClient } from '../model-broker-client.js';
import { requestModelBroker } from '../model-broker-transport.js';
import { digestOf } from '../agent-commitment.js';

// Both endpoints belong to this Controller lifetime. Publish neither the
// pipe capability nor its address in Goal records, receipts or child env.
export async function connectWindowsProfileBroker({ policy, currentGoal, authorize, acquire, funding,
  directory, checkpointHost, readAssessment }) {
  if (policy?.Version !== 2 || typeof currentGoal !== 'function' || typeof authorize !== 'function' ||
      typeof acquire !== 'function' || funding?.executionOnly !== true) throw Error('WINDOWS_BROKER_HOST_REQUIRED');
  const evidence = digestOf(policy);
  const address = '\\\\.\\pipe\\jinka-profile-' + randomUUID();
  const token = randomBytes(32);
  let closing;
  const server = modelBrokerService({ evidence, directory, currentGoal, authorize, acquire, funding,
    checkpointHost, readAssessment,
    authenticateMessage(message) {
      return typeof message?.Token === 'string' && /^[a-f0-9]{64}$/.test(message.Token) &&
        timingSafeEqual(token, Buffer.from(message.Token, 'hex'));
    }
  });
  server.listen(address);
  await once(server, 'listening');
  const rpc = (Action, body, signal) => {
    if (closing) throw Error('WINDOWS_BROKER_CLOSED');
    return requestModelBroker(address, {...body, Action, PolicySHA256:evidence, Token:token.toString('hex')}, signal);
  };
  return {...modelBrokerClient({rpc,evidence,executionOnly:true}), policy, executionOnly:true,
    get enabled() { return !closing && Date.parse(policy.ExpiresAt) > Date.now(); },
    close() {
      closing ??= new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
      return closing;
    }
  };
}
