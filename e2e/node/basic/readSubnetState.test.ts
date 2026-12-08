import { HttpAgent, check_canister_ranges } from '@icp-sdk/core/agent';
import { Principal } from '@icp-sdk/core/principal';
import { describe, it, expect, vi } from 'vitest';
import { utf8ToBytes } from '@noble/hashes/utils.js';

const MINUTES_TO_MSEC = 60_000;

vi.setConfig({ testTimeout: 30_000 });

// Existing mainnet canisters for testing
const WHOAMI_CANISTER = 'ivcos-eqaaa-aaaab-qablq-cai';
const NNS_GOVERNANCE_CANISTER = 'rrkah-fqaaa-aaaaa-aaaaq-cai';

const createMainnetAgent = async () => {
  return HttpAgent.createSync({ host: 'https://icp-api.io' });
};

describe('getSubnetIdFromCanister', () => {
  it('should get the subnet ID for a canister', async () => {
    const agent = await createMainnetAgent();
    const canisterId = Principal.fromText(WHOAMI_CANISTER);

    const subnetId = await agent.getSubnetIdFromCanister(WHOAMI_CANISTER);

    // Two calls with the same canister ID, as text or as a Principal, return the same subnet ID
    const subnetId2 = await agent.getSubnetIdFromCanister(canisterId);
    expect(subnetId2.toText()).toEqual(subnetId.toText());

    // The canister's subnet is not pinned: subnet splitting and merging can move a canister to a
    // different subnet. Instead, check that the returned subnet's own certified canister ranges
    // contain the canister.
    const { verifiedCertificate } = await agent.readState(
      { subnetId },
      { paths: [[utf8ToBytes('canister_ranges'), subnetId.toUint8Array()]] },
    );
    const tree = verifiedCertificate.cert.tree;
    expect(check_canister_ranges({ canisterId, subnetId, tree })).toBe(true);
    // A canister that lives on the root subnet is not in this subnet's ranges.
    expect(
      check_canister_ranges({
        canisterId: Principal.fromText(NNS_GOVERNANCE_CANISTER),
        subnetId,
        tree,
      }),
    ).toBe(false);
  });

  it('should get the subnet ID for a canister in the root subnet', async () => {
    const agent = await createMainnetAgent();
    const subnetId = await agent.getSubnetIdFromCanister(NNS_GOVERNANCE_CANISTER);
    expect(subnetId.toText()).toEqual(
      'tdb26-jop6k-aogll-7ltgs-eruif-6kk7m-qpktf-gdiqx-mxtrf-vb5e6-eqe',
    );
  });

  it('should fail if the canister is not found', async () => {
    const agent = await createMainnetAgent();
    await expect(agent.getSubnetIdFromCanister('aaaaa-aa')).rejects.toThrow();
  });
});

describe('readSubnetState', () => {
  it('should read time from subnet state', async () => {
    const agent = await createMainnetAgent();

    // First get a subnet ID from a known canister
    const subnetId = await agent.getSubnetIdFromCanister(WHOAMI_CANISTER);

    // Then read the subnet state
    const response = await agent.readSubnetState(subnetId, {
      paths: [[utf8ToBytes('time')]],
    });

    expect(response.certificate).toBeDefined();

    // Just try to parse the certificate to ensure it's valid
    const subnetTime = agent.parseTimeFromResponse(response);
    expect(subnetTime).toBeGreaterThan(0);
    // Sanity check: just check that the subnet time is not
    // in the past or future by more than 5 minutes
    const now = Date.now();
    expect(Math.abs(subnetTime - now)).toBeLessThanOrEqual(5 * MINUTES_TO_MSEC);
  });
});
