import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

import {
  fulcioHandler,
  type HandlerFn,
  initializeCA,
  initializeCTLog,
  initializeTLog,
  rekorHandler,
} from "@sigstore/mock";
import { initializeTUFRepo, tufHandlers } from "@tufjs/repo-mock";
import { attest } from "sigstore";

import { OWNER_ID, REPOSITORY_ID } from "../release-tags.ts";

const PREDICATE = "https://slsa.dev/provenance/v1";

export interface Identity {
  readonly repository: string;
  readonly workflow: string;
  readonly ref: string;
  readonly repositoryId: string;
}

export const OURS: Identity = {
  repository: "codemode-studio/unblock",
  workflow: ".github/workflows/release.yml",
  ref: "refs/heads/main",
  repositoryId: REPOSITORY_ID,
};

const pair = (curve: string) => crypto.generateKeyPairSync("ec", { namedCurve: curve });

const idOf = (raw: Buffer) => ({
  keyId: crypto.createHash("sha256").update(raw).digest("base64"),
});

const base64 = (bytes: ArrayBufferView) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The token GitHub gives a job of `identity`, which the fake certificate authority takes at its word. */
const tokenOf = ({ repository, workflow, ref, repositoryId }: Identity) =>
  [
    base64url({ alg: "none" }),
    base64url({
      iss: "https://token.actions.githubusercontent.com",
      sub: `https://github.com/${repository}/${workflow}@${ref}`,
      repository,
      ref,
      repository_id: repositoryId,
      repository_owner_id: OWNER_ID,
    }),
    "",
  ].join(".");

interface ProposedEntry {
  readonly apiVersion: string;
  readonly kind: string;
  readonly spec: {
    readonly proposedContent: {
      readonly envelope: string;
      readonly verifiers: ReadonlyArray<string>;
    };
  };
}
interface Envelope {
  readonly payload: string;
  readonly signatures: ReadonlyArray<{ readonly sig: string }>;
}

const hashOf = (data: string | Buffer) => ({
  algorithm: "sha256",
  value: crypto.createHash("sha256").update(data).digest("hex"),
});

/** The entry Rekor keeps for an envelope it was sent, which the mock would store as it came. */
const logged = (request: string) => {
  const { apiVersion, kind, spec } = JSON.parse(request) as ProposedEntry;
  const { envelope, verifiers } = spec.proposedContent;
  const { payload, signatures } = JSON.parse(envelope) as Envelope;
  return JSON.stringify({
    apiVersion,
    kind,
    spec: {
      envelopeHash: hashOf(envelope),
      payloadHash: hashOf(Buffer.from(payload, "base64")),
      signatures: signatures.map(({ sig }, index) => ({
        signature: sig,
        verifier: verifiers[index],
      })),
    },
  });
};

/**
 * A whole Sigstore of our own: a certificate authority, its logs and the repository its keys come
 * from. What it signs passes the same verification as a real release, for a build told to trust it.
 */
export const fakeSigstore = async (folder: string) => {
  const ctLog = await initializeCTLog(pair("prime256v1"));
  const ca = await initializeCA(pair("secp384r1"), ctLog);
  const handlers = new Map<string, HandlerFn>();
  const server = http.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const handler = handlers.get(request.url ?? "");
      if (handler === undefined) return response.writeHead(404).end();
      const answer = await handler(Buffer.concat(chunks).toString("utf8"));
      response.writeHead(answer.statusCode, {
        "content-type": answer.contentType ?? "application/octet-stream",
      });
      return response.end(answer.response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
  const tlog = await initializeTLog(url, pair("prime256v1"));
  const fulcio = fulcioHandler(ca);
  const rekor = rekorHandler(tlog);
  handlers.set(fulcio.path, fulcio.fn);
  handlers.set(rekor.path, (request) => rekor.fn(logged(request)));

  const start = new Date(Date.now() - 60_000).toISOString();
  const key = (raw: Buffer) => ({
    rawBytes: raw.toString("base64"),
    keyDetails: "PKIX_ECDSA_P256_SHA_256",
    validFor: { start },
  });
  const trustedRoot = JSON.stringify({
    mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
    tlogs: [
      {
        baseUrl: url,
        hashAlgorithm: "SHA2_256",
        publicKey: key(tlog.publicKey),
        logId: idOf(tlog.publicKey),
      },
    ],
    certificateAuthorities: [
      {
        subject: { organization: "sigstore.mock", commonName: "sigstore" },
        uri: url,
        certChain: { certificates: [{ rawBytes: base64(ca.rootCertificate) }] },
        validFor: { start },
      },
    ],
    ctlogs: [
      {
        baseUrl: url,
        hashAlgorithm: "SHA2_256",
        publicKey: key(ctLog.publicKey),
        logId: idOf(ctLog.publicKey),
      },
    ],
    timestampAuthorities: [],
  });
  const repository = initializeTUFRepo([{ name: "trusted_root.json", content: trustedRoot }]);
  for (const { path: at, fn } of tufHandlers(repository, {
    metadataPathPrefix: "",
    targetPathPrefix: "/targets",
  })) {
    handlers.set(at, async () => {
      const { statusCode, response } = fn();
      return { statusCode, response: response.toString() };
    });
  }
  fs.mkdirSync(folder, { recursive: true });
  const root = path.join(folder, "sigstore-root.json");
  fs.writeFileSync(root, JSON.stringify(repository.rootMeta.toJSON()));

  return {
    trust: { mirror: url, root },
    /** The attestation of `files` as a job of `identity` would make it. */
    attest: (files: Readonly<Record<string, string>>, identity = OURS) =>
      attest(
        Buffer.from(
          JSON.stringify({
            _type: "https://in-toto.io/Statement/v1",
            subject: Object.entries(files).map(([name, sha256]) => ({ name, digest: { sha256 } })),
            predicateType: PREDICATE,
            predicate: {},
          }),
        ),
        "application/vnd.in-toto+json",
        { fulcioURL: url, rekorURL: url, identityToken: tokenOf(identity) },
      ),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};
