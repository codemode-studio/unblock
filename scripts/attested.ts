import { type Bundle, verify } from "sigstore";

import { OWNER_ID, REPOSITORY, REPOSITORY_ID } from "./release-tags.ts";

/** The only workflow whose archives an installed Unblock runs. Renaming it strands every copy that only knows this name. */
const WORKFLOW = `${REPOSITORY}/.github/workflows/release.yml@refs/heads/main`;
const ISSUER = "https://token.actions.githubusercontent.com";
/** Fulcio's certificate extensions for where a build came from. */
const SOURCE_REPOSITORY = "1.3.6.1.4.1.57264.1.12";
const SOURCE_REF = "1.3.6.1.4.1.57264.1.14";
const SOURCE_REPOSITORY_ID = "1.3.6.1.4.1.57264.1.15";
const SOURCE_OWNER_ID = "1.3.6.1.4.1.57264.1.17";
const PROVENANCE = "https://slsa.dev/provenance/v1";

/** Where Sigstore's keys come from; its public instance unless a build names another. */
export interface Trust {
  readonly mirror: string;
  readonly root: string;
}

interface Statement {
  readonly predicateType?: string;
  readonly subject?: ReadonlyArray<{
    readonly name?: string;
    readonly digest?: { readonly sha256?: string };
  }>;
}

const exactly = (text: string) => `^${text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}$`;

/** The SHA-256 of `file` in `bundle`, once Sigstore proves our release workflow signed it on main. */
export const attestedDigest = async (
  bundle: Bundle,
  file: string,
  cache: string,
  trust: Trust | undefined,
) => {
  await verify(bundle, {
    certificateIssuer: ISSUER,
    certificateIdentityURI: exactly(WORKFLOW),
    certificateOIDs: {
      [SOURCE_REPOSITORY]: REPOSITORY,
      [SOURCE_REPOSITORY_ID]: REPOSITORY_ID,
      [SOURCE_OWNER_ID]: OWNER_ID,
      [SOURCE_REF]: "refs/heads/main",
    },
    tufCachePath: cache,
    timeout: 15_000,
    ...(trust && { tufMirrorURL: trust.mirror, tufRootPath: trust.root }),
  });
  const payload = bundle.dsseEnvelope?.payload ?? "";
  const { predicateType, subject = [] } = JSON.parse(
    Buffer.from(payload, "base64").toString("utf8"),
  ) as Statement;
  const digest =
    predicateType === PROVENANCE
      ? subject.find(({ name }) => name === file)?.digest?.sha256
      : undefined;
  if (digest === undefined) throw new Error(`the attestation doesn’t name ${file}`);
  return digest;
};
