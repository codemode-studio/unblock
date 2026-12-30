import { keptSecretsToPlainText, withKeptSecrets } from "@unblock/orchestration-shared/keptSecrets";
import { expect, it } from "vite-plus/test";

const link = "[STRIPE_SECRET_KEY](un-secret://v1/%2Fhome%2Fana%2F.un%2Fa%20b%2FSTRIPE_SECRET_KEY)";

it("tells the agent where a pasted secret is, and names it alone everywhere else", () => {
  const told = withKeptSecrets(`Use ${link} for the order`);
  expect(told).toMatch(/^Use \[secret STRIPE_SECRET_KEY\] for the order\n\n<secrets>\n/);
  expect(told).toContain(
    '{"name":"STRIPE_SECRET_KEY","file":"/home/ana/.un/a b/STRIPE_SECRET_KEY"}',
  );
  expect(keptSecretsToPlainText(`Use ${link}`)).toBe("Use STRIPE_SECRET_KEY");
  expect(withKeptSecrets("Use $STRIPE_SECRET_KEY")).toBe("Use $STRIPE_SECRET_KEY");
});
