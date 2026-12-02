import * as cbor from './cbor.ts';
import {
  CertificateHasTooManyDelegationsErrorCode,
  CertificateNotAuthorizedErrorCode,
  CertificateTimeErrorCode,
  CertificateVerificationErrorCode,
  DerKeyLengthMismatchErrorCode,
  DerPrefixMismatchErrorCode,
  ProtocolError,
  LookupErrorCode,
  TrustError,
  UnknownError,
  HashTreeDecodeErrorCode,
  UNREACHABLE_ERROR,
  MissingLookupValueErrorCode,
  UnexpectedErrorCode,
  CertificateNotAuthorizedForSubnetErrorCode,
} from './errors.ts';
import { Principal } from '#principal';
import { compare as uint8Compare } from '#candid';
import * as bls from './utils/bls.ts';
import { decodeTime } from './utils/leb.ts';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { uint8Equals } from './utils/buffer.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import type { HttpAgent } from './agent/http/index.ts';
import type { Agent } from './agent/api.ts';
import { IC_STATE_ROOT_DOMAIN_SEPARATOR } from './constants.ts';

const MINUTES_TO_MSEC = 60 * 1000;
const HOURS_TO_MINUTES = 60;
const DAYS_TO_HOURS = 24;
const DAYS_TO_MINUTES = DAYS_TO_HOURS * HOURS_TO_MINUTES;

const DEFAULT_CERTIFICATE_MAX_AGE_IN_MINUTES = 5;
const DEFAULT_CERTIFICATE_MAX_MINUTES_IN_FUTURE = 5;
// For now, we don't want to set a strict timeout on the certificate delegation freshness,
// so we set the max age really far in the past.
const DEFAULT_CERTIFICATE_DELEGATION_MAX_AGE_IN_MINUTES = 30 * DAYS_TO_MINUTES;

export interface Cert {
  tree: HashTree;
  signature: Uint8Array;
  delegation?: Delegation;
}

export enum NodeType {
  Empty = 0,
  Fork = 1,
  Labeled = 2,
  Leaf = 3,
  Pruned = 4,
}

export type NodePath = Array<Uint8Array | string>;
export type NodeLabel = Uint8Array & { __nodeLabel__: void };
export type NodeValue = Uint8Array & { __nodeValue__: void };
export type NodeHash = Uint8Array & { __nodeHash__: void };

export type EmptyHashTree = [NodeType.Empty];
export type ForkHashTree = [NodeType.Fork, HashTree, HashTree];
export type LabeledHashTree = [NodeType.Labeled, NodeLabel, HashTree];
export type LeafHashTree = [NodeType.Leaf, NodeValue];
export type PrunedHashTree = [NodeType.Pruned, NodeHash];

export type HashTree =
  | EmptyHashTree
  | ForkHashTree
  | LabeledHashTree
  | LeafHashTree
  | PrunedHashTree;

/**
 * Make a human readable string out of a hash tree.
 * @param tree The hash tree to convert to a string
 */
export function hashTreeToString(tree: HashTree): string {
  const indent = (s: string) =>
    s
      .split('\n')
      .map(x => `  ${x}`)
      .join('\n');
  function labelToString(label: Uint8Array): string {
    const decoder = new TextDecoder(undefined, { fatal: true });
    try {
      return JSON.stringify(decoder.decode(label));
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (e) {
      return `data(...${label.byteLength} bytes)`;
    }
  }

  switch (tree[0]) {
    case NodeType.Empty:
      return '()';
    case NodeType.Fork: {
      if (tree[1] instanceof Array && tree[2] instanceof Array) {
        const left = hashTreeToString(tree[1]);
        const right = hashTreeToString(tree[2]);
        return `sub(\n left:\n${indent(left)}\n---\n right:\n${indent(right)}\n)`;
      }
      throw UnknownError.fromCode(new HashTreeDecodeErrorCode('Invalid tree structure for fork'));
    }
    case NodeType.Labeled: {
      if (tree[1] instanceof Uint8Array && tree[2] instanceof Array) {
        const label = labelToString(tree[1]);
        const sub = hashTreeToString(tree[2]);
        return `label(\n label:\n${indent(label)}\n sub:\n${indent(sub)}\n)`;
      }
      throw UnknownError.fromCode(
        new HashTreeDecodeErrorCode('Invalid tree structure for labeled'),
      );
    }
    case NodeType.Leaf: {
      if (!tree[1]) {
        throw UnknownError.fromCode(new HashTreeDecodeErrorCode('Invalid tree structure for leaf'));
      } else if (Array.isArray(tree[1])) {
        return JSON.stringify(tree[1]);
      }
      return `leaf(...${tree[1].byteLength} bytes)`;
    }
    case NodeType.Pruned: {
      if (!tree[1]) {
        throw UnknownError.fromCode(
          new HashTreeDecodeErrorCode('Invalid tree structure for pruned'),
        );
      } else if (Array.isArray(tree[1])) {
        return JSON.stringify(tree[1]);
      }

      return `pruned(${bytesToHex(new Uint8Array(tree[1]))}`;
    }
    default: {
      return `unknown(${JSON.stringify(tree[0])})`;
    }
  }
}

interface Delegation extends Record<string, unknown> {
  subnet_id: Uint8Array;
  certificate: Uint8Array;
}

/**
 * Lexicographic byte order, as required for hash tree labels by the IC interface specification:
 * the first differing byte decides, and if one label is a prefix of the other, the shorter one is
 * smaller.
 * @param a the first label
 * @param b the second label
 * @returns true if `a` sorts strictly after `b`
 */
function isBufferGreaterThan(a: Uint8Array, b: Uint8Array): boolean {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return a[i] > b[i];
    }
  }
  return a.length > b.length;
}

export type VerifyFunc = (
  pk: Uint8Array,
  sig: Uint8Array,
  msg: Uint8Array,
) => Promise<boolean> | boolean;

export type TargetPrincipal =
  | {
      /**
       * The effective canister ID of the request when verifying a response, or
       * the signing canister ID when verifying a certified variable.
       */
      canisterId: Principal;
    }
  | {
      /**
       * The effective subnet ID of the request when verifying a response, or
       * the subnet ID when verifying a certificate from a subnet.
       */
      subnetId: Principal;
    };

export interface CreateCertificateOptions {
  /**
   * The bytes encoding the certificate to be verified
   */
  certificate: Uint8Array;
  /**
   * The root key against which to verify the certificate
   * (normally, the root key of the IC main network)
   */
  rootKey: Uint8Array;
  /**
   * The principal for which the certificate is being verified.
   */
  principal: TargetPrincipal;
  /**
   * BLS Verification strategy. Default strategy uses bls12_381 from `@noble/curves`
   */
  blsVerify?: VerifyFunc;

  /**
   * The maximum age of the certificate in minutes. Default is 5 minutes.
   * This is used to verify the time the certificate was signed, particularly for validating Delegation certificates, which can live for longer than the default window of +/- 5 minutes. If the certificate is
   * older than the specified age, it will fail verification.
   * @default 5
   */
  maxAgeInMinutes?: number;

  /**
   * Overrides the maxAgeInMinutes setting and skips comparing the client's time against the certificate. Used for scenarios where the machine's clock is known to be out of sync, or for inspecting expired certificates.
   * @default false
   */
  disableTimeVerification?: boolean;

  /**
   * The agent used to sync time with the IC network, if the certificate fails the freshness check.
   * If the agent does not implement the {@link HttpAgent.getTimeDiffMsecs}, {@link HttpAgent.hasSyncedTime}, and {@link HttpAgent.syncTime} methods,
   * time will not be synced in case of a freshness check failure.
   * @default undefined
   */
  agent?: Agent;
}

export class Certificate {
  public cert: Cert;
  #disableTimeVerification: boolean = false;
  #agent: Pick<HttpAgent, 'getTimeDiffMsecs' | 'hasSyncedTime' | 'syncTime'> | undefined =
    undefined;

  /**
   * Create a new instance of a certificate, automatically verifying it.
   * @param {CreateCertificateOptions} options {@link CreateCertificateOptions}
   * @throws {Error} if the verification of the certificate fails
   */
  public static async create(options: CreateCertificateOptions): Promise<Certificate> {
    const cert = Certificate.createUnverified(options);

    await cert.verify();
    return cert;
  }

  private static createUnverified(options: CreateCertificateOptions): Certificate {
    return new Certificate(
      options.certificate,
      options.rootKey,
      options.principal,
      options.blsVerify ?? bls.blsVerify,
      options.maxAgeInMinutes,
      options.disableTimeVerification,
      options.agent,
    );
  }

  private constructor(
    certificate: Uint8Array,
    private _rootKey: Uint8Array,
    private _principal: TargetPrincipal,
    private _blsVerify: VerifyFunc,
    private _maxAgeInMinutes: number = DEFAULT_CERTIFICATE_MAX_AGE_IN_MINUTES,
    disableTimeVerification: boolean = false,
    agent?: Agent,
  ) {
    this.#disableTimeVerification = disableTimeVerification;
    this.cert = cbor.decode(certificate);

    if (agent && 'getTimeDiffMsecs' in agent && 'hasSyncedTime' in agent && 'syncTime' in agent) {
      this.#agent = agent as Pick<HttpAgent, 'getTimeDiffMsecs' | 'hasSyncedTime' | 'syncTime'>;
    }
  }

  /**
   * Lookup a path in the certificate tree, using {@link lookup_path}.
   * @param path The path to lookup.
   * @returns The result of the lookup.
   */
  public lookup_path(path: NodePath): LookupResult {
    return lookup_path(path, this.cert.tree);
  }

  /**
   * Lookup a subtree in the certificate tree, using {@link lookup_subtree}.
   * @param path The path to lookup.
   * @returns The result of the lookup.
   */
  public lookup_subtree(path: NodePath): SubtreeLookupResult {
    return lookup_subtree(path, this.cert.tree);
  }

  private async verify(): Promise<void> {
    const rootHash = await reconstruct(this.cert.tree);
    const derKey = await this._checkDelegationAndGetKey(this.cert.delegation);
    const sig = this.cert.signature;
    const key = extractDER(derKey);
    const msg = concatBytes(IC_STATE_ROOT_DOMAIN_SEPARATOR, rootHash);

    const lookupTime = lookupResultToBuffer(this.lookup_path(['time']));
    if (!lookupTime) {
      // Should never happen - time is always present in IC certificates
      throw ProtocolError.fromCode(
        new CertificateVerificationErrorCode('Certificate does not contain a time'),
      );
    }

    // Certificate time verification checks
    if (!this.#disableTimeVerification) {
      const timeDiffMsecs = this.#agent?.getTimeDiffMsecs() ?? 0;
      const maxAgeInMsec = this._maxAgeInMinutes * MINUTES_TO_MSEC;
      const now = new Date();
      const adjustedNow = now.getTime() + timeDiffMsecs;
      const earliestCertificateTime = adjustedNow - maxAgeInMsec;
      const latestCertificateTime =
        adjustedNow + DEFAULT_CERTIFICATE_MAX_MINUTES_IN_FUTURE * MINUTES_TO_MSEC;

      const certTime = decodeTime(lookupTime);

      const isCertificateTimePast = certTime.getTime() < earliestCertificateTime;
      const isCertificateTimeFuture = certTime.getTime() > latestCertificateTime;

      if (
        (isCertificateTimePast || isCertificateTimeFuture) &&
        this.#agent &&
        !this.#agent.hasSyncedTime()
      ) {
        await this._syncTime();
        return await this.verify();
      }

      if (isCertificateTimePast) {
        throw TrustError.fromCode(
          new CertificateTimeErrorCode(this._maxAgeInMinutes, certTime, now, timeDiffMsecs, 'past'),
        );
      } else if (isCertificateTimeFuture) {
        if (this.#agent?.hasSyncedTime()) {
          // This case should never happen, and it signals a bug in either the replica or the local system.
          throw UnknownError.fromCode(
            new UnexpectedErrorCode(
              'System time has been synced with the IC network, but certificate is still too far in the future.',
            ),
          );
        }
        throw TrustError.fromCode(
          new CertificateTimeErrorCode(5, certTime, now, timeDiffMsecs, 'future'),
        );
      }
    }

    try {
      const sigVer = await this._blsVerify(key, sig, msg);
      if (!sigVer) {
        throw TrustError.fromCode(new CertificateVerificationErrorCode('Invalid signature'));
      }
    } catch (err) {
      throw TrustError.fromCode(
        new CertificateVerificationErrorCode('Signature verification failed', err),
      );
    }
  }

  private async _checkDelegationAndGetKey(d: Delegation | undefined): Promise<Uint8Array> {
    if (!d) {
      return this._rootKey;
    }

    const cert = Certificate.createUnverified({
      certificate: d.certificate,
      rootKey: this._rootKey,
      principal: this._principal,
      blsVerify: this._blsVerify,
      disableTimeVerification: this.#disableTimeVerification,
      maxAgeInMinutes: DEFAULT_CERTIFICATE_DELEGATION_MAX_AGE_IN_MINUTES,
      agent: this.#agent as HttpAgent,
    });

    if (cert.cert.delegation) {
      throw ProtocolError.fromCode(new CertificateHasTooManyDelegationsErrorCode());
    }

    await cert.verify();

    let subnetId: Principal;

    if (isCanisterPrincipal(this._principal)) {
      const canisterId = this._principal.canisterId;
      subnetId = Principal.fromUint8Array(d.subnet_id);

      const canisterInRange = check_canister_ranges({
        canisterId,
        subnetId,
        tree: cert.cert.tree,
      });
      if (!canisterInRange) {
        throw TrustError.fromCode(new CertificateNotAuthorizedErrorCode(canisterId, subnetId));
      }
    } else if (isSubnetPrincipal(this._principal)) {
      subnetId = this._principal.subnetId;
    } else {
      throw UNREACHABLE_ERROR;
    }

    const publicKeyLookup = lookupResultToBuffer(
      cert.lookup_path(['subnet', subnetId.toUint8Array(), 'public_key']),
    );
    if (!publicKeyLookup) {
      if (isSubnetPrincipal(this._principal)) {
        throw TrustError.fromCode(new CertificateNotAuthorizedForSubnetErrorCode(subnetId));
      } else {
        throw TrustError.fromCode(
          new MissingLookupValueErrorCode(
            `Could not find subnet key for subnet ID ${subnetId.toText()}`,
          ),
        );
      }
    }
    return publicKeyLookup;
  }

  private async _syncTime(): Promise<void> {
    if (!this.#agent) {
      return;
    }

    if (isCanisterPrincipal(this._principal)) {
      await this.#agent.syncTime({ canisterId: this._principal.canisterId });
    } else {
      await this.#agent.syncTime({ subnetId: this._principal.subnetId });
    }
  }
}

function isSubnetPrincipal<T extends TargetPrincipal>(
  principal: T,
): principal is T & { subnetId: Principal } {
  return 'subnetId' in principal;
}

function isCanisterPrincipal<T extends TargetPrincipal>(
  principal: T,
): principal is T & { canisterId: Principal } {
  return 'canisterId' in principal;
}

const DER_PREFIX = hexToBytes(
  '308182301d060d2b0601040182dc7c0503010201060c2b0601040182dc7c05030201036100',
);
const KEY_LENGTH = 96;

function extractDER(buf: Uint8Array): Uint8Array {
  const expectedLength = DER_PREFIX.byteLength + KEY_LENGTH;
  if (buf.byteLength !== expectedLength) {
    throw ProtocolError.fromCode(new DerKeyLengthMismatchErrorCode(expectedLength, buf.byteLength));
  }
  const prefix = buf.slice(0, DER_PREFIX.byteLength);
  if (!uint8Equals(prefix, DER_PREFIX)) {
    throw ProtocolError.fromCode(new DerPrefixMismatchErrorCode(DER_PREFIX, prefix));
  }

  return buf.slice(DER_PREFIX.byteLength);
}

/**
 * Utility function to constrain the type of a lookup result
 * @param result the result of a lookup
 * @returns {Uint8Array | undefined} the value if the lookup was found, `undefined` otherwise
 */
export function lookupResultToBuffer(result: LookupResult): Uint8Array | undefined {
  if (result.status !== LookupPathStatus.Found) {
    return undefined;
  }

  if (result.value instanceof Uint8Array) {
    return result.value;
  }

  return undefined;
}

/**
 * Throws unless the hash tree node `t` is an array of `arity` elements (its tag included) and, if
 * `bytes` is given, holds a byte array after its tag, of exactly `bytes` bytes unless that is 0.
 * @param t the node to check
 * @param arity the number of elements the node must have
 * @param bytes whether (and at which length) the node must hold a byte array after its tag
 */
function checkNode(t: HashTree, arity: number, bytes?: number): void {
  const b = t[1];
  if (
    !Array.isArray(t) ||
    t.length !== arity ||
    (bytes !== undefined && !(b instanceof Uint8Array && (!bytes || b.length === bytes)))
  ) {
    throw ProtocolError.fromCode(new HashTreeDecodeErrorCode('Malformed hash tree node'));
  }
}

/**
 * Computes the root hash of a hash tree.
 *
 * Every node is validated on the way: it must have the arity of its tag, and a pruned node must
 * hold a 32-byte digest. Without this the root hash would not bind a single tree, since a label
 * and its child's digest (or a fork's two child digests) could be split at another offset while
 * hashing the same bytes.
 * @param t The hash tree to reconstruct
 * @returns the root hash of the tree
 */
export async function reconstruct(t: HashTree): Promise<Uint8Array> {
  switch (t?.[0]) {
    case NodeType.Empty:
      checkNode(t, 1);
      return sha256(domain_sep('ic-hashtree-empty'));
    case NodeType.Pruned:
      checkNode(t, 2, 32);
      return t[1];
    case NodeType.Leaf:
      checkNode(t, 2, 0);
      return sha256(concatBytes(domain_sep('ic-hashtree-leaf'), t[1]));
    case NodeType.Labeled:
      checkNode(t, 3, 0);
      return sha256(concatBytes(domain_sep('ic-hashtree-labeled'), t[1], await reconstruct(t[2])));
    case NodeType.Fork:
      checkNode(t, 3);
      return sha256(
        concatBytes(
          domain_sep('ic-hashtree-fork'),
          await reconstruct(t[1]),
          await reconstruct(t[2]),
        ),
      );
    default:
      throw ProtocolError.fromCode(new HashTreeDecodeErrorCode('Unknown hash tree node tag'));
  }
}

/**
 * Creates a domain separator for hashing by encoding the input string
 * with its length as a prefix.
 * @param s - The input string to encode.
 * @returns A Uint8Array containing the encoded domain separator.
 */
export function domain_sep(s: string): Uint8Array {
  const len = new Uint8Array([s.length]);
  const str = new TextEncoder().encode(s);
  return concatBytes(len, str);
}

function pathToLabel(path: NodePath): NodeLabel {
  return (typeof path[0] === 'string' ? utf8ToBytes(path[0]) : path[0]) as NodeLabel;
}

export enum LookupPathStatus {
  Unknown = 'Unknown',
  Absent = 'Absent',
  Found = 'Found',
  Error = 'Error',
}

export interface LookupPathResultAbsent {
  status: LookupPathStatus.Absent;
}

export interface LookupPathResultUnknown {
  status: LookupPathStatus.Unknown;
}

export interface LookupPathResultFound {
  status: LookupPathStatus.Found;
  value: Uint8Array;
}

export interface LookupPathResultError {
  status: LookupPathStatus.Error;
}

export type LookupResult =
  | LookupPathResultAbsent
  | LookupPathResultUnknown
  | LookupPathResultFound
  | LookupPathResultError;

export enum LookupSubtreeStatus {
  Absent = 'Absent',
  Unknown = 'Unknown',
  Found = 'Found',
}

export interface LookupSubtreeResultAbsent {
  status: LookupSubtreeStatus.Absent;
}

export interface LookupSubtreeResultUnknown {
  status: LookupSubtreeStatus.Unknown;
}

export interface LookupSubtreeResultFound {
  status: LookupSubtreeStatus.Found;
  value: HashTree;
}

export type SubtreeLookupResult =
  | LookupSubtreeResultAbsent
  | LookupSubtreeResultUnknown
  | LookupSubtreeResultFound;

export enum LookupLabelStatus {
  Absent = 'Absent',
  Unknown = 'Unknown',
  Found = 'Found',
  Less = 'Less',
  Greater = 'Greater',
}

export interface LookupLabelResultAbsent {
  status: LookupLabelStatus.Absent;
}

export interface LookupLabelResultUnknown {
  status: LookupLabelStatus.Unknown;
}

export interface LookupLabelResultFound {
  status: LookupLabelStatus.Found;
  value: HashTree;
}

export interface LookupLabelResultGreater {
  status: LookupLabelStatus.Greater;
}

export interface LookupLabelResultLess {
  status: LookupLabelStatus.Less;
}

export type LabelLookupResult =
  | LookupLabelResultAbsent
  | LookupLabelResultUnknown
  | LookupLabelResultFound
  | LookupLabelResultGreater
  | LookupLabelResultLess;

/**
 * Lookup a path in a tree. If the path is a subtree, use {@link lookup_subtree} instead.
 * @param path the path to look up
 * @param tree the tree to search
 * @returns {LookupResult} the result of the lookup
 */
export function lookup_path(path: NodePath, tree: HashTree): LookupResult {
  if (path.length === 0) {
    switch (tree[0]) {
      case NodeType.Empty: {
        return {
          status: LookupPathStatus.Absent,
        };
      }

      case NodeType.Leaf: {
        if (!tree[1]) {
          throw UnknownError.fromCode(
            new HashTreeDecodeErrorCode('Invalid tree structure for leaf'),
          );
        }

        if (tree[1] instanceof Uint8Array) {
          return {
            status: LookupPathStatus.Found,
            value: tree[1].slice(tree[1].byteOffset, tree[1].byteLength + tree[1].byteOffset),
          };
        }

        throw UNREACHABLE_ERROR;
      }

      case NodeType.Pruned: {
        return {
          status: LookupPathStatus.Unknown,
        };
      }

      case NodeType.Labeled:
      case NodeType.Fork: {
        return {
          status: LookupPathStatus.Error,
        };
      }

      default: {
        throw UNREACHABLE_ERROR;
      }
    }
  }

  const label = pathToLabel(path);
  const lookupResult = find_label(label, tree);

  switch (lookupResult.status) {
    case LookupLabelStatus.Found: {
      return lookup_path(path.slice(1), lookupResult.value);
    }

    case LookupLabelStatus.Absent:
    case LookupLabelStatus.Greater:
    case LookupLabelStatus.Less: {
      return {
        status: LookupPathStatus.Absent,
      };
    }

    case LookupLabelStatus.Unknown: {
      return {
        status: LookupPathStatus.Unknown,
      };
    }

    default: {
      throw UNREACHABLE_ERROR;
    }
  }
}

/**
 * Lookup a subtree in a tree.
 * @param path the path to look up
 * @param tree the tree to search
 * @returns {SubtreeLookupResult} the result of the lookup
 */
export function lookup_subtree(path: NodePath, tree: HashTree): SubtreeLookupResult {
  if (path.length === 0) {
    return {
      status: LookupSubtreeStatus.Found,
      value: tree,
    };
  }

  const label = pathToLabel(path);
  const lookupResult = find_label(label, tree);

  switch (lookupResult.status) {
    case LookupLabelStatus.Found: {
      return lookup_subtree(path.slice(1), lookupResult.value);
    }

    case LookupLabelStatus.Unknown: {
      return {
        status: LookupSubtreeStatus.Unknown,
      };
    }

    case LookupLabelStatus.Absent:
    case LookupLabelStatus.Greater:
    case LookupLabelStatus.Less: {
      return {
        status: LookupSubtreeStatus.Absent,
      };
    }

    default: {
      throw UNREACHABLE_ERROR;
    }
  }
}

/**
 * If the tree is a fork, flatten it into an array of trees
 * @param {HashTree} t the tree to flatten
 * @returns {HashTree[]} the flattened tree
 */
export function flatten_forks(t: HashTree): Array<LabeledHashTree | LeafHashTree | PrunedHashTree> {
  switch (t[0]) {
    case NodeType.Empty:
      return [];
    case NodeType.Fork:
      return flatten_forks(t[1]).concat(flatten_forks(t[2]));
    default:
      return [t];
  }
}

/**
 * Find a label in a tree
 * @param label the label to find
 * @param tree the tree to search
 * @returns {LabelLookupResult} the result of the label lookup
 */
export function find_label(label: NodeLabel, tree: HashTree): LabelLookupResult {
  switch (tree[0]) {
    // if we have a labelled node, compare the node's label to the one we are
    // looking for
    case NodeType.Labeled:
      // if the label we're searching for is greater than this node's label,
      // we need to keep searching
      if (isBufferGreaterThan(label, tree[1])) {
        return {
          status: LookupLabelStatus.Greater,
        };
      }

      // if the label we're searching for is equal this node's label, we can
      // stop searching and return the found node
      if (uint8Equals(label, tree[1])) {
        return {
          status: LookupLabelStatus.Found,
          value: tree[2],
        };
      }

      // if the label we're searching for is not greater than or equal to this
      // node's label, then it's less than this node's label, and we can stop
      // searching because we've looked too far
      return {
        status: LookupLabelStatus.Less,
      };

    // if we have a fork node, we need to search both sides, starting with the left
    case NodeType.Fork: {
      // search in the left node
      const leftLookupResult = find_label(label, tree[1]);

      switch (leftLookupResult.status) {
        // if the label we're searching for is greater than the left node lookup,
        // we need to search the right node
        case LookupLabelStatus.Greater: {
          const rightLookupResult = find_label(label, tree[2]);

          // if the label we're searching for is less than the right node lookup,
          // then we can stop searching and say that the label is provably Absent
          if (rightLookupResult.status === LookupLabelStatus.Less) {
            return {
              status: LookupLabelStatus.Absent,
            };
          }

          // if the label we're searching for is less than or equal to the right
          // node lookup, then we let the caller handle it
          return rightLookupResult;
        }

        // if the left node returns an uncertain result, we need to search the
        // right node
        case LookupLabelStatus.Unknown: {
          const rightLookupResult = find_label(label, tree[2]);

          // if the label we're searching for is less than the right node lookup,
          // then we also need to return an uncertain result
          if (rightLookupResult.status === LookupLabelStatus.Less) {
            return {
              status: LookupLabelStatus.Unknown,
            };
          }

          // if the label we're searching for is less than or equal to the right
          // node lookup, then we let the caller handle it
          return rightLookupResult;
        }

        // if the label we're searching for is not greater than the left node
        // lookup, or the result is not uncertain, we stop searching and return
        // whatever the result of the left node lookup was, which can be either
        // Found or Absent
        default: {
          return leftLookupResult;
        }
      }
    }

    // if we encounter a Pruned node, we can't know for certain if the label
    // we're searching for is present or not
    case NodeType.Pruned:
      return {
        status: LookupLabelStatus.Unknown,
      };

    // if the current node is Empty, or a Leaf, we can stop searching because
    // we know for sure that the label we're searching for is not present
    default:
      return {
        status: LookupLabelStatus.Absent,
      };
  }
}

/**
 * Ported from https://github.com/dfinity/response-verification/blob/a4b8b46bcf93f44ac30b5698e60bfd245e33ad4e/packages/ic-certification/src/hash_tree/mod.rs#L527-L541.
 * @param path the path to prepend to the paths of the tree
 * @param tree the tree to list the paths of
 * @returns the paths of the tree
 */
function list_paths(path: Array<NodeLabel>, tree: HashTree): Array<Array<NodeLabel>> {
  switch (tree[0]) {
    case NodeType.Empty | NodeType.Pruned: {
      return [];
    }
    case NodeType.Leaf: {
      return [path];
    }
    case NodeType.Fork: {
      return list_paths(path, tree[1]).concat(list_paths(path, tree[2]));
    }
    case NodeType.Labeled: {
      const label = tree[1];
      const subtree = tree[2];
      const pathWithLabel = [...path, label];
      return list_paths(pathWithLabel, subtree);
    }
    default: {
      throw UNREACHABLE_ERROR;
    }
  }
}

export interface CheckCanisterRangesParams {
  canisterId: Principal;
  subnetId: Principal;
  tree: HashTree;
}

/**
 * Canister ranges in the form of an array of [start, end] principal tuples,
 * usually decoded from the certificate.
 */
export type CanisterRanges = Array<[Principal, Principal]>;

/**
 * Check if a canister ID falls within the canister ranges of a given subnet
 * @param params the parameters with which to check the canister ranges
 * @param params.canisterId the canister ID to check
 * @param params.subnetId the subnet ID from which to check the canister ranges
 * @param params.tree the hash tree in which to lookup the subnet's canister ranges
 * @returns {boolean} `true` if the canister is in the range, `false` otherwise
 */
export function check_canister_ranges(params: CheckCanisterRangesParams): boolean {
  const rangesLookupValue = lookupCanisterRanges(params);
  const ranges = decodeCanisterRanges(rangesLookupValue);

  const { canisterId } = params;
  const canisterInRange = ranges.some(r => r[0].ltEq(canisterId) && r[1].gtEq(canisterId));
  return canisterInRange;
}

/**
 * The CBOR encoding of an empty canister range list. {@link lookupCanisterRanges} returns a copy of
 * it when no shard can contain the requested canister ID; decoding the copy yields no ranges, so the
 * canister is treated as out of range.
 */
const EMPTY_CANISTER_RANGES: Uint8Array = cbor.encode([]);

/**
 * Lookup the canister ranges using the `/canister_ranges/<subnet_id>/<ranges>` path.
 * Certificates returned by `/api/v4/canister/<effective_canister_id>/call`
 * and `/api/v3/canister/<effective_canister_id>/read_state` use this path.
 *
 * If the new lookup is not found, it tries the fallback lookup with {@link lookupCanisterRangesFallback}.
 * @param params the parameters with which to lookup the canister ranges
 * @param params.subnetId the subnet ID to lookup the canister ranges for
 * @param params.tree the tree to search
 * @param params.canisterId the canister ID to check
 * @returns the encoded canister ranges. Use {@link decodeCanisterRanges} to decode them.
 * @see https://internetcomputer.org/docs/references/ic-interface-spec#http-read-state
 * @see https://internetcomputer.org/docs/references/ic-interface-spec#state-tree-canister-ranges
 */
export function lookupCanisterRanges(params: CheckCanisterRangesParams): Uint8Array {
  const { subnetId, tree, canisterId } = params;

  const canisterRangeShardsLookup = lookup_subtree(
    ['canister_ranges', subnetId.toUint8Array()],
    tree,
  );
  if (canisterRangeShardsLookup.status !== LookupSubtreeStatus.Found) {
    return lookupCanisterRangesFallback(subnetId, tree);
  }

  const canisterRangeShards = canisterRangeShardsLookup.value;

  const shardPaths = getCanisterRangeShardPaths(canisterRangeShards);
  if (shardPaths.length === 0) {
    throw ProtocolError.fromCode(new CertificateNotAuthorizedErrorCode(canisterId, subnetId));
  }
  shardPaths.sort(uint8Compare);

  const shardDivision = getCanisterRangeShardPartitionPoint(shardPaths, canisterId);
  if (shardDivision < 0) {
    // The canister ID is smaller than every shard's starting canister ID, so no shard can contain
    // it. Return an empty range set so the caller treats the canister as out of range, consistent
    // with a canister ID that falls past the end of the covered ranges. Return a copy, as the normal
    // lookup path does, so a caller mutating the result cannot corrupt the shared constant.
    return EMPTY_CANISTER_RANGES.slice();
  }
  const maxPotentialShard = shardPaths[shardDivision];

  const canisterRange = getCanisterRangeFromShards(maxPotentialShard, canisterRangeShards);

  return canisterRange;
}

/**
 * Lookup the canister ranges using the `/subnet/<subnet_id>/canister_ranges` path.
 * Certificates returned by `/api/v3/canister/<effective_canister_id>/call`
 * and `/api/v2/canister/<effective_canister_id>/read_state` use this path.
 * @param subnetId the subnet ID to lookup the canister ranges for
 * @param tree the tree to search
 * @returns the encoded canister ranges. Use {@link decodeCanisterRanges} to decode them.
 * @see https://internetcomputer.org/docs/references/ic-interface-spec#http-read-state
 */
export function lookupCanisterRangesFallback(subnetId: Principal, tree: HashTree): Uint8Array {
  const lookupResult = lookup_path(['subnet', subnetId.toUint8Array(), 'canister_ranges'], tree);
  if (lookupResult.status !== LookupPathStatus.Found) {
    throw ProtocolError.fromCode(
      new LookupErrorCode(
        `Could not find canister ranges for subnet ${subnetId.toText()}`,
        lookupResult.status,
      ),
    );
  }
  return lookupResult.value;
}

/**
 * Decode canister ranges from CBOR-encoded buffer
 * @param lookupValue the CBOR-encoded value read from the certificate
 * @returns an array of canister range tuples [start, end]
 */
export function decodeCanisterRanges(lookupValue: Uint8Array): CanisterRanges {
  const ranges_arr = cbor.decode<Array<[Uint8Array, Uint8Array]>>(lookupValue);
  const ranges: CanisterRanges = ranges_arr.map(v => [
    Principal.fromUint8Array(v[0]),
    Principal.fromUint8Array(v[1]),
  ]);
  return ranges;
}

function getCanisterRangeShardPaths(canisterRangeShards: HashTree): Array<NodeLabel> {
  const shardPaths: Array<NodeLabel> = [];

  for (const path of list_paths([], canisterRangeShards)) {
    const firstLabel = path[0];
    if (!firstLabel) {
      throw ProtocolError.fromCode(new CertificateVerificationErrorCode('Path is invalid'));
    }
    shardPaths.push(firstLabel);
  }

  return shardPaths;
}

/**
 * Finds the shard that may contain the given canister ID.
 *
 * The sharded `/canister_ranges/<subnet_id>/<canister_id>` layout keys each shard by the first
 * canister ID it covers, and the shards partition the subnet's canister ranges without overlap.
 * The shard that may contain a target canister ID is therefore the one whose label is the greatest
 * shard start that is less than or equal to the target (a floor lookup).
 * @param shardPaths Ascending-sorted array of shard path labels to search through.
 * @param canisterId The canister ID to locate.
 * @returns The index of the greatest shard label that is `<=` the canister ID, or `-1` when the
 * canister ID is smaller than every shard label (no shard can contain it).
 */
function getCanisterRangeShardPartitionPoint(
  shardPaths: Array<NodeLabel>,
  canisterId: Principal,
): number {
  const canisterIdBytes = canisterId.toUint8Array();
  let left = 0;
  let right = shardPaths.length - 1;
  let result = -1;

  // Binary search for the greatest shard label that is <= canisterId (floor lookup).
  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    if (uint8Compare(shardPaths[mid], canisterIdBytes) <= 0) {
      // shardPaths[mid] <= canisterId: a candidate floor; search the right half for a greater one.
      result = mid;
      left = mid + 1;
    } else {
      // shardPaths[mid] > canisterId: search the left half.
      right = mid - 1;
    }
  }

  return result;
}

function getCanisterRangeFromShards(
  maxShardPath: NodeLabel,
  canisterRangeShards: HashTree,
): Uint8Array {
  const canisterRange = lookup_path([maxShardPath], canisterRangeShards);
  if (canisterRange.status !== LookupPathStatus.Found) {
    throw ProtocolError.fromCode(
      new LookupErrorCode(
        `Could not find canister range for shard ${maxShardPath.toString()}`,
        canisterRange.status,
      ),
    );
  }
  return canisterRange.value;
}

/**
 * Get the subnet ID from a certificate
 * If the certificate has a delegation, it returns the subnet ID from the delegation.
 * If the certificate has no delegation, it returns the root subnet ID.
 * @param certificate the certificate to get the subnet ID from
 * @param rootKey the root key to use to get the subnet ID
 * @returns the subnet ID
 */
export function getSubnetIdFromCertificate(certificate: Cert, rootKey: Uint8Array): Principal {
  if (certificate.delegation) {
    return Principal.fromUint8Array(certificate.delegation.subnet_id);
  }
  // If certificate has no delegation, it comes from the root subnet
  return Principal.selfAuthenticating(rootKey);
}
