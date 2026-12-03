import { Schema } from './index';

export default function getP2pServicesSchema() {
  return {
    type: 'object',
    headerText: 'Peer-to-Peer (P2P) Services',
    stepText: 'P2P Services',
    customValidation: ['p2pServices'],
    properties: {
      p2pServices: {
        type: 'object',
        fullWidth: true,
        rows: 4,
      },
    },
  } as Schema;
}
