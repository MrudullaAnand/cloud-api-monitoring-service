// Signs in with email + password and prints ONLY the ID token, so you can store it in a variable:
//
//   PowerShell: $env:TOKEN = npx tsx scripts/get-token.ts --email alice@example.com --password '...'
//   bash:       export TOKEN=$(npx tsx scripts/get-token.ts --email alice@example.com --password '...')
//
// (You can put the password in COGNITO_PASSWORD instead of --password.)
// Why the ID token and not the access token? The ID token carries the email and cognito:groups
// claims that the API reads. Tokens are valid for 1 hour; then run this again.
import { InitiateAuthCommand } from "@aws-sdk/client-cognito-identity-provider";
import { cognito, fail, fromEnv, readArgs } from "./cognito.js";

const clientId = fromEnv("APP_CLIENT_ID");
const { email, password } = readArgs();
if (!password) fail("Missing --password (or set COGNITO_PASSWORD).");

const response = await cognito.send(
  new InitiateAuthCommand({
    ClientId: clientId,
    AuthFlow: "USER_PASSWORD_AUTH",
    AuthParameters: { USERNAME: email, PASSWORD: password },
  }),
);
const token = response.AuthenticationResult?.IdToken;
if (!token) fail(`No token returned (challenge: ${response.ChallengeName ?? "none"}).`);
console.log(token);
