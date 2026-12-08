// Shared bits for the Cognito scripts (create-test-user, make-admin, get-token).
// They use your default AWS CLI profile and region (~/.aws/config), like Terraform does.
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { parseArgs } from "node:util";

export const cognito = new CognitoIdentityProviderClient({});

/** Reads an environment variable or stops with a message that says how to set it. */
export function fromEnv(name: "USER_POOL_ID" | "APP_CLIENT_ID"): string {
  const value = process.env[name];
  if (!value) {
    const output = name === "USER_POOL_ID" ? "user_pool_id" : "app_client_id";
    fail(
      `${name} is not set. Get it from Terraform:\n` +
        `  PowerShell: $env:${name} = terraform -chdir=infra output -raw ${output}\n` +
        `  bash:       export ${name}=$(terraform -chdir=infra output -raw ${output})`,
    );
  }
  return value;
}

/** --email is required by every script; --password is optional. */
export function readArgs(): { email: string; password: string | undefined } {
  const { values } = parseArgs({ options: { email: { type: "string" }, password: { type: "string" } } });
  if (!values.email) fail("Missing --email, e.g. npx tsx scripts/<script>.ts --email alice@example.com");
  return { email: values.email, password: values.password ?? process.env["COGNITO_PASSWORD"] };
}

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
